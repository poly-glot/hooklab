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

const TABLE = `${BQ_DATASET}.${BQ_TABLE}`;
const FRAGMENT_MAX_CHARS = 1000;

export const REPORT_COLUMNS: ReadonlySet<string> = new Set([
  "duration_ms",
  "endpoint_id",
  "execution_timestamp",
  "id",
  "ip",
  "method",
  "query_params",
  "request_body",
  "request_headers",
  "response_body",
  "response_status",
  "status",
  "url",
  "user_id",
]);

export const REPORT_FUNCTIONS: ReadonlySet<string> = new Set([
  "ABS",
  "AVG",
  "CAST",
  "COALESCE",
  "CONCAT",
  "COUNT",
  "COUNTIF",
  "CURRENT_TIMESTAMP",
  "DATE",
  "DATE_DIFF",
  "FORMAT_TIMESTAMP",
  "IF",
  "JSON_EXTRACT",
  "JSON_EXTRACT_SCALAR",
  "LENGTH",
  "LOWER",
  "MAX",
  "MIN",
  "REGEXP_CONTAINS",
  "ROUND",
  "SAFE_DIVIDE",
  "SUBSTR",
  "SUM",
  "TIMESTAMP_DIFF",
  "TIMESTAMP_TRUNC",
  "UPPER",
]);

function words(list: string): ReadonlySet<string> {
  return new Set(list.split(/\s+/));
}

const CAST_TYPES = words("BOOL DATE FLOAT64 INT64 NUMERIC STRING TIMESTAMP");
const DATED_LITERALS = words("DATE TIMESTAMP");
const VALUE_KEYWORDS = words("CURRENT_TIMESTAMP END FALSE NULL TRUE");
const BRACKET_KEYWORDS = words(
  "AND BETWEEN CASE DISTINCT ELSE IN LIKE NOT OR THEN WHEN",
);
const PLAIN_KEYWORDS = words(
  `AS ASC DAY DESC FIRST HOUR INTERVAL IS LAST MICROSECOND MILLISECOND MINUTE
   MONTH NULLS QUARTER SECOND WEEK YEAR`,
);

const RESERVED_WORDS = words(
  `ALL AND ANY ARRAY AS ASC ASSERT_ROWS_MODIFIED AT BETWEEN BY CASE CAST COLLATE
   CONTAINS CREATE CROSS CUBE CURRENT DEFAULT DEFINE DESC DISTINCT ELSE END ENUM
   ESCAPE EXCEPT EXCLUDE EXISTS EXTRACT FALSE FETCH FOLLOWING FOR FROM FULL
   GROUP GROUPING GROUPS HASH HAVING IF IGNORE IN INNER INTERSECT INTERVAL INTO
   IS JOIN LATERAL LEFT LIKE LIMIT LOOKUP MERGE NATURAL NEW NO NOT NULL NULLS OF
   ON OR ORDER OUTER OVER PARTITION PRECEDING PROTO QUALIFY RANGE RECURSIVE
   RESPECT RIGHT ROLLUP ROWS SELECT SET SOME STRUCT TABLESAMPLE THEN TO TREAT
   TRUE UNBOUNDED UNION UNNEST USING WHEN WHERE WINDOW WITH WITHIN`,
);

const SPACE = /[ \t\r\n]+/y;
const TEXT =
  /[rR]?(?:'(?:[^'\\\r\n]|\\[^\r\n])*'|"(?:[^"\\\r\n]|\\[^\r\n])*")/y;
const NUMBER = /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.])/y;
const WORD = /[A-Za-z_]\w*/y;
const SYMBOL = /<=|>=|<>|!=|<(?!<)|>(?!>)|-(?!-)|\/(?!\*)|[=+*,()]/y;

type TokenKind = "number" | "space" | "symbol" | "text" | "word";

interface Token {
  kind: TokenKind;
  text: string;
}

const TOKEN_PATTERNS: [TokenKind, RegExp][] = [
  ["space", SPACE],
  ["text", TEXT],
  ["number", NUMBER],
  ["word", WORD],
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

type WordRole = "keyword" | "value" | "valuePrefix" | null;

function wordRole(
  tokens: Token[],
  index: number,
  depth: number,
  columnNames: ReadonlySet<string>,
  namesColumns: boolean,
): WordRole {
  const word = tokens[index].text.toUpperCase();
  const name = tokens[index].text.toLowerCase();
  const next = tokens[index + 1];

  if (isWord(tokens[index - 1], "AS")) {
    const isAllowed = depth > 0
      ? CAST_TYPES.has(word)
      : namesColumns && !RESERVED_WORDS.has(word);
    return isAllowed ? "value" : null;
  }
  if (next?.text === "(") {
    if (REPORT_FUNCTIONS.has(word)) return "valuePrefix";
    return BRACKET_KEYWORDS.has(word) ? "keyword" : null;
  }
  if (REPORT_COLUMNS.has(name) || columnNames.has(name)) return "value";
  if (DATED_LITERALS.has(word) && next?.kind === "text") return "valuePrefix";
  if (VALUE_KEYWORDS.has(word)) return "value";

  return BRACKET_KEYWORDS.has(word) || PLAIN_KEYWORDS.has(word)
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
  namesColumns: boolean,
): string | null {
  let depth = 0;
  let followsValue = false;

  for (const [index, token] of tokens.entries()) {
    const { kind, text } = token;
    const role = kind === "word"
      ? wordRole(tokens, index, depth, columnNames, namesColumns)
      : null;
    if (kind === "word" && !role) return "contains a name that is not allowed";

    const startsValue = kind === "number" || kind === "text" ||
      text === "(" || role === "valuePrefix" ||
      (role === "value" && !VALUE_KEYWORDS.has(text.toUpperCase()));
    if (followsValue && startsValue) {
      return "two values need an operator between them";
    }
    if (text === "*" && !followsValue && !isCountAll(tokens, index)) {
      return "* not allowed in column list";
    }

    depth = depthAfter(depth, token);
    if (depth < 0) return "brackets must close inside the fragment";

    followsValue = kind === "number" || kind === "text" || text === ")" ||
      role === "value";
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
  field: string,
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
    ? findProblem(tokens, columnNames, field === "select_columns")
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

  // limit: clamp to bounds. Coerce via Number() so a numeric-string
  // like "50" is honoured (some small models emit JSON with stringified
  // numbers). Falls back to REPORT_MAX_ROWS for null/undefined/NaN.
  const n = Number(fragments.limit);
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
