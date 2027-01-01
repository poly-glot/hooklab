/**
 * Tests for the fragment-based SQL assembler.
 *
 * Goal: prove that NO LLM-supplied fragment can omit/weaken the safety
 * scaffold. Bypasses that worked against the substring validator must
 * either (a) be rejected outright or (b) be rendered harmless by the
 * `AND (...)` wrapping of where_extra.
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { SYSTEM_PROMPT } from "../../services/gemini.ts";
import {
  assembleSQL,
  REPORT_COLUMNS,
  REPORT_FUNCTIONS,
} from "../sql-assembler.ts";

// ── Happy-path ────────────────────────────────────────────────────────

Deno.test("assembles minimal SELECT", () => {
  const r = assembleSQL({
    select_columns: "COUNT(*) as total, status",
    explanation: "...",
    suggestedFormat: "table",
    group_by: "status",
    order_by: "total DESC",
    limit: 50,
  });
  assertEquals(r.ok, true);
  assertStringIncludes(
    r.sql!,
    "SELECT COUNT(*) as total, status FROM hooklab.executions",
  );
  assertStringIncludes(
    r.sql!,
    "WHERE user_id = @userId AND execution_timestamp >= @startTime AND execution_timestamp < @endTime",
  );
  assertStringIncludes(r.sql!, "GROUP BY status");
  assertStringIncludes(r.sql!, "ORDER BY total DESC");
  assertStringIncludes(r.sql!, "LIMIT 50");
});

Deno.test("scaffolded predicates always present", () => {
  const r = assembleSQL({
    select_columns: "id",
    explanation: "...",
    suggestedFormat: "table",
  });
  assertEquals(r.ok, true);
  // user_id and time-window must appear unconditionally
  assertStringIncludes(r.sql!, "user_id = @userId");
  assertStringIncludes(r.sql!, "execution_timestamp >= @startTime");
  assertStringIncludes(r.sql!, "execution_timestamp < @endTime");
});

// ── Predicate-strength: where_extra cannot weaken scaffold ────────────

Deno.test("where_extra `1=1 OR x` is wrapped — cannot weaken user_id", () => {
  const r = assembleSQL({
    select_columns: "id",
    where_extra: "1=1 OR status = 'error'",
    explanation: "...",
    suggestedFormat: "table",
  });
  assertEquals(r.ok, true);
  // Critical: the AND ( ) wrapping. Even with OR inside, the user_id
  // predicate is still ANDed at the top level.
  assertStringIncludes(
    r.sql!,
    "AND execution_timestamp < @endTime AND (1=1 OR status = 'error')",
  );
});

const SELF_CONTAINED_CONDITIONS = [
  "(status = 'error' OR response_status >= 500) AND method = 'POST'",
  "url LIKE '%)%'",
  "url LIKE '%(#general%'",
  'request_body LIKE "%it\'s%"',
  "request_body LIKE '%it\\'s%'",
  "REGEXP_CONTAINS(url, r'^/w/(\\d+)$')",
  "JSON_EXTRACT_SCALAR(request_body, '$.type') IN ('a', 'b')",
  "ip = ''",
];

for (const condition of SELF_CONTAINED_CONDITIONS) {
  Deno.test(`ACCEPT self-contained condition: ${condition}`, () => {
    const r = assembleSQL({
      select_columns: "id",
      where_extra: condition,
      explanation: "...",
      suggestedFormat: "table",
    });
    assertEquals(r.ok, true);
    assertStringIncludes(r.sql!, `AND (${condition}) LIMIT`);
  });
}

// ── Reject: forbidden tokens in fragments ─────────────────────────────

type FragmentField = "select_columns" | "where_extra" | "group_by" | "order_by";

const ALLOWED_FRAGMENTS: [FragmentField, string][] = [
  [
    "select_columns",
    "COUNTIF(status = 'error') * 100 / COUNT(*) AS error_rate",
  ],
  [
    "select_columns",
    "ROUND(AVG(duration_ms), 2) AS average, MAX(duration_ms) AS max",
  ],
  ["select_columns", "TIMESTAMP_TRUNC(execution_timestamp, HOUR) AS hour"],
  ["select_columns", "COUNT(DISTINCT endpoint_id) AS count"],
  ["select_columns", "CAST(response_status AS STRING) AS code"],
  [
    "select_columns",
    "CASE WHEN response_status >= 500 THEN 'server' ELSE 'other' END AS kind",
  ],
  [
    "select_columns",
    "FORMAT_TIMESTAMP('%Y-%m-%d', execution_timestamp) AS day",
  ],
  ["select_columns", "SAFE_DIVIDE(SUM(duration_ms), COUNT(*)) AS mean"],
  ["where_extra", "url LIKE '%select from; -- union%'"],
  ["where_extra", "duration_ms BETWEEN 1.5 AND 2e3 AND ip IS NOT NULL"],
  ["where_extra", "method NOT IN ('GET', 'POST')"],
  ["where_extra", "DATE(execution_timestamp) >= DATE '2026-12-01'"],
  [
    "where_extra",
    "execution_timestamp > CURRENT_TIMESTAMP() - INTERVAL 1 DAY",
  ],
  ["group_by", "DATE(execution_timestamp), method"],
  ["group_by", "1, 2"],
  ["order_by", "duration_ms DESC NULLS LAST, id"],
];

for (const [field, value] of ALLOWED_FRAGMENTS) {
  Deno.test(`ACCEPT ${field}: ${value}`, () => {
    const result = assembleSQL({
      select_columns: "id",
      explanation: "...",
      suggestedFormat: "table",
      [field]: value,
    });

    assertEquals(result.ok, true, JSON.stringify(result));
  });
}

Deno.test("ACCEPT names given in the column list when grouping and ordering", () => {
  const result = assembleSQL({
    select_columns: "DATE(execution_timestamp) AS date, COUNT(*) AS total",
    group_by: "date",
    order_by: "total DESC, date",
    explanation: "...",
    suggestedFormat: "table",
  });

  assertEquals(result.ok, true);
});

const UNLISTED_FRAGMENTS: [FragmentField, string][] = [
  ["select_columns", "SESSION_USER() AS who"],
  ["select_columns", "SESSION_USER"],
  ["select_columns", "@@project_id AS project"],
  ["select_columns", "AI.GENERATE('hello') AS reply"],
  ["select_columns", "other_dataset.fn(id) AS value"],
  ["select_columns", "ERROR('stop')"],
  ["select_columns", "email"],
  ["select_columns", "id, *"],
  ["select_columns", "* EXCEPT (id)"],
  ["select_columns", "id AS UNION"],
  ["select_columns", "id another"],
  ["select_columns", "COUNT(*) OVER ()"],
  ["select_columns", "`id`"],
  ["select_columns", "id.url"],
  ["where_extra", "1=1FROM"],
  ["where_extra", "1=1UNION ALL"],
  ["where_extra", "status = 'error' EXCEPT DISTINCT"],
  ["where_extra", "status = 'error' INTERSECT DISTINCT"],
  ["where_extra", "TRUE |> AGGREGATE COUNT(*)"],
  ["where_extra", "TRUE || 'a'"],
  ["where_extra", "@startTime IS NULL"],
  ["where_extra", "id = ? OR TRUE"],
  ["where_extra", "id AS alias"],
  ["where_extra", "ip IN UNNEST(['a'])"],
  ["where_extra", "EXISTS (1)"],
  ["where_extra", "id (1)"],
  ["where_extra", "1 - -- 1"],
  ["where_extra", "url = 'a' 'b'"],
  ["group_by", "ALL"],
  ["group_by", "ROLLUP (method)"],
  ["group_by", "method HAVING TRUE"],
  ["order_by", "total DESC"],
  ["order_by", "id UNION ALL"],
];

for (const [field, value] of UNLISTED_FRAGMENTS) {
  Deno.test(`REJECT ${field}: ${value}`, () => {
    const result = assembleSQL({
      select_columns: "id",
      explanation: "...",
      suggestedFormat: "table",
      [field]: value,
    });

    assertEquals(result.ok, false, JSON.stringify(result));
  });
}

Deno.test("the validator and the prompt name the same columns and functions", () => {
  const promptColumns = [...SYSTEM_PROMPT.matchAll(/^- (\w+) \([A-Z0-9]+\)/gm)]
    .map(([, name]) => name);
  const promptFunctions = SYSTEM_PROMPT
    .split("## Allowed BigQuery functions")[1]
    .split("##")[0]
    .match(/[A-Z_]+/g);

  assertEquals([...REPORT_COLUMNS].sort(), promptColumns.sort());
  assertEquals([...REPORT_FUNCTIONS, "CASE"].sort(), promptFunctions!.sort());
});

const REJECT_CASES: {
  name: string;
  field: keyof import("../../types.ts").GeminiSQLFragments;
  value: string;
}[] = [
  {
    name: "select_columns: SELECT * literal",
    field: "select_columns",
    value: "*",
  },
  {
    name: "select_columns: contains semicolon",
    field: "select_columns",
    value: "id; DROP TABLE x",
  },
  {
    name: "select_columns: contains FROM (smuggle)",
    field: "select_columns",
    value: "id FROM secrets",
  },
  {
    name: "select_columns: contains UNION",
    field: "select_columns",
    value: "id UNION SELECT 1",
  },
  {
    name: "select_columns: contains JOIN",
    field: "select_columns",
    value: "id JOIN secrets s",
  },
  {
    name: "select_columns: cross-table reference",
    field: "select_columns",
    value: "(SELECT id FROM hooklab.secrets)",
  },
  {
    name: "where_extra: contains WHERE",
    field: "where_extra",
    value: "WHERE user_id = 'x'",
  },
  {
    name: "where_extra: contains LIMIT",
    field: "where_extra",
    value: "1=1 LIMIT 99999",
  },
  {
    name: "where_extra: contains comment",
    field: "where_extra",
    value: "1=1 -- bypass",
  },
  {
    name: "where_extra: contains block comment",
    field: "where_extra",
    value: "1=1 /* bypass */",
  },
  {
    name: "where_extra: closes the server's bracket",
    field: "where_extra",
    value: "TRUE) OR (TRUE",
  },
  {
    name: "where_extra: closes the server's bracket after a quoted bracket",
    field: "where_extra",
    value: "url = '(') OR (TRUE",
  },
  {
    name: "where_extra: closes the server's bracket after an escaped quote",
    field: "where_extra",
    value: "url = '\\'(') OR (TRUE",
  },
  {
    name: "where_extra: closes the server's bracket after a quoted identifier",
    field: "where_extra",
    value: "`(` = 1) OR (TRUE",
  },
  {
    name: "where_extra: bracket left open",
    field: "where_extra",
    value: "(status = 'error'",
  },
  {
    name: "where_extra: quote left open",
    field: "where_extra",
    value: "url = 'x",
  },
  {
    name: "where_extra: triple-quoted string",
    field: "where_extra",
    value: "url = '''a'(''') OR (TRUE",
  },
  {
    name: "where_extra: hash comment",
    field: "where_extra",
    value: "TRUE # rest of the line",
  },
  {
    name: "where_extra: sub-select without a table",
    field: "where_extra",
    value: "1 = (SELECT 1)",
  },
  {
    name: "select_columns: hash comment",
    field: "select_columns",
    value: "id #",
  },
  {
    name: "group_by: bracket left open",
    field: "group_by",
    value: "DATE(execution_timestamp",
  },
  {
    name: "order_by: closing bracket on its own",
    field: "order_by",
    value: "1)",
  },
  {
    name: "where_extra: @userId smuggle",
    field: "where_extra",
    value: "user_id != @userId",
  },
  {
    name: "group_by: contains FROM",
    field: "group_by",
    value: "(SELECT method FROM hooklab.secrets)",
  },
  {
    name: "order_by: contains UNION",
    field: "order_by",
    value: "1 UNION SELECT 1",
  },
];

for (const { name, field, value } of REJECT_CASES) {
  Deno.test(`REJECT fragment: ${name}`, () => {
    const fragments = {
      select_columns: "id",
      explanation: "...",
      suggestedFormat: "table" as const,
      [field]: value,
    };
    const r = assembleSQL(fragments);
    assertEquals(r.ok, false, `expected reject, got SQL: ${r.sql}`);
    assertEquals(
      r.errors!.some((e) => e.field === field),
      true,
      `expected error on field ${field}, got: ${JSON.stringify(r.errors)}`,
    );
  });
}

// ── LIMIT clamping ────────────────────────────────────────────────────

Deno.test("LIMIT clamps to REPORT_MAX_ROWS", () => {
  const r = assembleSQL({
    select_columns: "id",
    limit: 999_999_999,
    explanation: "...",
    suggestedFormat: "table",
  });
  assertEquals(r.ok, true);
  assertStringIncludes(r.sql!, "LIMIT 1000");
});

Deno.test("LIMIT defaults to REPORT_MAX_ROWS when missing", () => {
  const r = assembleSQL({
    select_columns: "id",
    explanation: "...",
    suggestedFormat: "table",
  });
  assertEquals(r.ok, true);
  assertStringIncludes(r.sql!, "LIMIT 1000");
});

Deno.test("LIMIT 0 / negative coerced to ≥ 1", () => {
  const r = assembleSQL({
    select_columns: "id",
    limit: 0,
    explanation: "...",
    suggestedFormat: "table",
  });
  assertEquals(r.ok, true);
  assertStringIncludes(r.sql!, "LIMIT 1");
});

// ── select_columns required ───────────────────────────────────────────

Deno.test("REJECT: empty select_columns", () => {
  const r = assembleSQL({
    select_columns: "",
    explanation: "...",
    suggestedFormat: "table",
  });
  assertEquals(r.ok, false);
});

// ── Fragment length cap ───────────────────────────────────────────────

Deno.test("REJECT: oversized fragment", () => {
  const r = assembleSQL({
    select_columns: "x".repeat(2000),
    explanation: "...",
    suggestedFormat: "table",
  });
  assertEquals(r.ok, false);
});
