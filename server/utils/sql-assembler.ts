/**
 * SQL fragment validator + assembler.
 *
 * Replaces the substring-validator pattern with a structural one: the LLM
 * never gets to write the full SQL string. It returns small fragments
 * (column list, optional extra-WHERE, GROUP/ORDER BY, LIMIT) and the
 * backend assembles them inside a fixed safety scaffold:
 *
 *   SELECT {select_columns}
 *   FROM hooklab.executions
 *   WHERE user_id = @userId
 *     AND execution_timestamp >= @startTime
 *     AND execution_timestamp < @endTime
 *     AND ({where_extra | "TRUE"})
 *   [GROUP BY {group_by}]
 *   [ORDER BY {order_by}]
 *   LIMIT min({limit}, REPORT_MAX_ROWS)
 */

import { BQ_DATASET, BQ_TABLE, REPORT_MAX_ROWS } from "../config.ts";
import type { GeminiSQLFragments } from "../types.ts";
import {
  BRACKET_KEYWORDS,
  CAST_TYPES,
  DATE_PARTS,
  PLAIN_KEYWORDS,
  REPORT_COLUMNS,
  REPORT_FUNCTIONS,
  RESERVED_WORDS,
  VALUE_KEYWORDS,
  WEEKDAYS,
} from "./report-sql.ts";

const TABLE = `${BQ_DATASET}.${BQ_TABLE}`;
const FRAGMENT_MAX_CHARS = 1000;

const DATED_LITERALS: ReadonlySet<string> = new Set(["DATE", "TIMESTAMP"]);

const SPACE = /[ \t\r\n]+/y;
const TEXT =
  /[rR]?(?:'(?:[^'\\\r\n]|\\[^\r\n])*'|"(?:[^"\\\r\n]|\\[^\r\n])*")/y;
const NUMBER = /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.])/y;
const WORD = /[A-Za-z_]\w*/y;
const ARRAY_ITEM = /\[(?:SAFE_)?OFFSET\(\d+\)\]/iy;
const SYMBOL = /<=|>=|<>|!=|<(?!<)|>(?!>)|-(?!-)|\/(?!\*)|[=+*,()]/y;

type TokenKind = "arrayItem" | "number" | "space" | "symbol" | "text" | "word";

type FragmentField =
  | "group_by"
  | "order_by"
  | "select_columns"
  | "where_extra";

interface Token {
  kind: TokenKind;
  text: string;
}

const TOKEN_PATTERNS: [TokenKind, RegExp][] = [
  ["space", SPACE],
  ["text", TEXT],
  ["number", NUMBER],
  ["word", WORD],
  ["arrayItem", ARRAY_ITEM],
  ["symbol", SYMBOL],
];

function readToken(fragment: string, position: number): Token | null {
  for (const [kind, pattern] of TOKEN_PATTERNS) {
    pattern.lastIndex = position;
    const match = pattern.exec(fragment);
    if (match) return { kind, text: match[0] };
  }

  return null;
}

function tokenize(fragment: string): Token[] | null {
  const tokens: Token[] = [];

  for (let position = 0; position < fragment.length;) {
    const token = readToken(fragment, position);
    if (!token) return null;

    position += token.text.length;
    if (token.kind !== "space") tokens.push(token);
  }

  return tokens;
}

function isWord(token: Token | undefined, word: string): boolean {
  return token?.kind === "word" && token.text.toUpperCase() === word;
}

function depthAfter(depth: number, { kind, text }: Token): number {
  if (kind !== "symbol") return depth;
  if (text === "(") return depth + 1;
  return text === ")" ? depth - 1 : depth;
}

function readColumnNames(tokens: Token[]): Set<string> {
  const names = new Set<string>();
  let depth = 0;

  tokens.forEach((token, index) => {
    if (depth === 0 && isWord(tokens[index - 1], "AS")) {
      names.add(token.text.toLowerCase());
    }
    depth = depthAfter(depth, token);
  });

  return names;
}

function opensCallTo(
  tokens: Token[],
  bracketIndex: number,
  name: string,
): boolean {
  return tokens[bracketIndex]?.text === "(" &&
    isWord(tokens[bracketIndex - 1], name);
}

function followsExtractedPart(tokens: Token[], index: number): boolean {
  const partIndex = tokens[index - 1]?.text === ")" ? index - 4 : index - 1;

  return opensCallTo(tokens, partIndex - 1, "EXTRACT") &&
    isDateSyntax(tokens, partIndex);
}

function isDateSyntax(tokens: Token[], index: number): boolean {
  const word = tokens[index].text.toUpperCase();
  if (word === "FROM") return followsExtractedPart(tokens, index);
  if (word === "WEEK" && tokens[index + 1]?.text === "(") {
    return WEEKDAYS.has(tokens[index + 2]?.text.toUpperCase());
  }
  if (WEEKDAYS.has(word)) return opensCallTo(tokens, index - 1, "WEEK");
  if (word === "DATE") return opensCallTo(tokens, index - 1, "EXTRACT");

  return DATE_PARTS.has(word) && tokens[index + 1]?.text !== "(";
}

function isFirstHaving(tokens: Token[], index: number): boolean {
  return tokens.findIndex((token) => isWord(token, "HAVING")) === index;
}

type WordRole = "keyword" | "value" | "valuePrefix" | null;

function wordRole(
  tokens: Token[],
  index: number,
  depth: number,
  columnNames: ReadonlySet<string>,
  field: FragmentField,
): WordRole {
  const word = tokens[index].text.toUpperCase();
  const name = tokens[index].text.toLowerCase();
  const next = tokens[index + 1];

  if (isWord(tokens[index - 1], "AS")) {
    const isAllowed = depth > 0
      ? CAST_TYPES.has(word)
      : field === "select_columns" && !RESERVED_WORDS.has(word);
    return isAllowed ? "value" : null;
  }
  if (word === "HAVING") {
    return field === "group_by" && depth === 0 && isFirstHaving(tokens, index)
      ? "keyword"
      : null;
  }
  if (
    next?.text === "(" && !WEEKDAYS.has(tokens[index + 2]?.text.toUpperCase())
  ) {
    if (REPORT_FUNCTIONS.has(word)) return "valuePrefix";
    return BRACKET_KEYWORDS.has(word) ? "keyword" : null;
  }
  if (REPORT_COLUMNS.has(name) || columnNames.has(name)) return "value";
  if (DATED_LITERALS.has(word) && next?.kind === "text") return "valuePrefix";
  if (VALUE_KEYWORDS.has(word)) return "value";

  return BRACKET_KEYWORDS.has(word) || PLAIN_KEYWORDS.has(word) ||
      isDateSyntax(tokens, index)
    ? "keyword"
    : null;
}

function isCountAll(tokens: Token[], index: number): boolean {
  return isWord(tokens[index - 2], "COUNT") &&
    tokens[index - 1].text === "(" && tokens[index + 1]?.text === ")";
}

function findProblem(
  tokens: Token[],
  columnNames: ReadonlySet<string>,
  field: FragmentField,
): string | null {
  let depth = 0;
  let followsValue = false;

  for (const [index, token] of tokens.entries()) {
    const { kind, text } = token;
    const role = kind === "word"
      ? wordRole(tokens, index, depth, columnNames, field)
      : null;
    if (kind === "word" && !role) return "contains a name that is not allowed";

    const startsValue = kind === "number" || kind === "text" ||
      text === "(" || role === "valuePrefix" ||
      (role === "value" && !VALUE_KEYWORDS.has(text.toUpperCase()));
    if (followsValue && startsValue) {
      return "two values need an operator between them";
    }
    if (kind === "arrayItem" && !followsValue) {
      return "an array position needs a value before it";
    }
    if (text === "*" && !followsValue && !isCountAll(tokens, index)) {
      return "* not allowed in column list";
    }

    depth = depthAfter(depth, token);
    if (depth < 0) return "brackets must close inside the fragment";

    followsValue = kind === "number" || kind === "text" ||
      kind === "arrayItem" || text === ")" || role === "value";
  }

  return depth === 0 ? null : "brackets must close inside the fragment";
}

export interface FragmentValidationError {
  field: string;
  reason: string;
  value: string;
}

/** Discriminated union — narrows `result.sql` and `result.errors`
 *  without non-null assertions at the call site. */
export type AssembleResult =
  | { ok: true; sql: string }
  | { ok: false; errors: FragmentValidationError[] };

function checkFragment(
  field: FragmentField,
  value: string | undefined,
  columnNames: ReadonlySet<string>,
): FragmentValidationError | null {
  if (!value) return null;
  if (value.length > FRAGMENT_MAX_CHARS) {
    return {
      field,
      reason: `fragment too long (>${FRAGMENT_MAX_CHARS} chars)`,
      value: value.slice(0, 80),
    };
  }

  const tokens = tokenize(value);
  const reason = tokens
    ? findProblem(tokens, columnNames, field)
    : "contains a character that is not allowed";

  return reason ? { field, reason, value } : null;
}

/**
 * Validates the LLM-supplied fragments and assembles the final SQL.
 * Returns either a safe SQL string or a structured list of validation
 * errors (the route turns these into a 422 with a generic message).
 */
export function assembleSQL(fragments: GeminiSQLFragments): AssembleResult {
  const errors: FragmentValidationError[] = [];

  const selectCols = (fragments.select_columns || "").trim();
  const whereExtra = fragments.where_extra?.trim();
  const groupBy = fragments.group_by?.trim();
  const orderBy = fragments.order_by?.trim();
  if (!selectCols) {
    errors.push({ field: "select_columns", reason: "required", value: "" });
  }

  const noNames: ReadonlySet<string> = new Set();
  const columnNames = selectCols.length > FRAGMENT_MAX_CHARS
    ? noNames
    : readColumnNames(tokenize(selectCols) ?? []);

  const checks = [
    checkFragment("select_columns", selectCols, noNames),
    checkFragment("where_extra", whereExtra, noNames),
    checkFragment("group_by", groupBy, columnNames),
    checkFragment("order_by", orderBy, columnNames),
  ];
  errors.push(...checks.filter((error) => error !== null));

  // limit: clamp to bounds. Parse as text so a numeric-string
  // like "50" is honoured (some small models emit JSON with stringified
  // numbers). Falls back to REPORT_MAX_ROWS for null/undefined/NaN.
  const n = Number.parseFloat(String(fragments.limit));
  const requested = Number.isFinite(n) ? Math.floor(n) : REPORT_MAX_ROWS;
  const limit = Math.max(1, Math.min(requested, REPORT_MAX_ROWS));

  if (errors.length > 0) return { ok: false, errors };

  // Assemble. Note `AND (...)` wrapping of where_extra — even if the LLM
  // returns `1=1 OR x`, it cannot weaken the scaffolded user_id filter.
  const wherePart = whereExtra ? ` AND (${whereExtra})` : "";
  const groupPart = groupBy ? ` GROUP BY ${groupBy}` : "";
  const orderPart = orderBy ? ` ORDER BY ${orderBy}` : "";

  const sql = `SELECT ${selectCols} ` +
    `FROM ${TABLE} ` +
    `WHERE user_id = @userId ` +
    `AND execution_timestamp >= @startTime ` +
    `AND execution_timestamp < @endTime` +
    wherePart +
    groupPart +
    orderPart +
    ` LIMIT ${limit}`;

  return { ok: true, sql };
}
