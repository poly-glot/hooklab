/**
 * Tests for the script runner service.
 *
 * Tests script execution in the sandboxed Deno Worker.
 * Requires --allow-net --allow-env --allow-read --unstable-worker-options flags.
 *
 * Table-driven where possible. Each execution test is
 * [label, script, assertFn(result)].
 */

import { assertEquals } from "@std/assert";
import {
  MAX_CONCURRENT_SCRIPTS,
  MAX_SCRIPT_MESSAGE_LENGTH,
  WORKER_SHUTDOWN_TIME,
} from "../../config.ts";
import {
  readWorkerMessage,
  runScript as runScriptOnce,
} from "../script-runner.ts";
import type { ScriptRequest, ScriptResult } from "../../types.ts";

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function runScript(
  script: string,
  request: ScriptRequest,
): Promise<ScriptResult> {
  const result = await runScriptOnce(script, request);
  if (!result.busy) return result;

  await delay(100);
  return runScript(script, request);
}

const BASE_REQUEST: ScriptRequest = {
  method: "POST",
  headers: { "content-type": "application/json" },
  query: { key: "value" },
  body: '{"test":true}',
  url: "http://localhost/w/test",
};

// ── Input validation (no worker spawned) ────────────────────────────

const inputValidationCases: [string, string | null, boolean, string?][] = [
  // [label, script, expectSuccess, errorContains?]
  ["empty string", "", false, "empty or invalid"],
  ["null script", null as unknown as string, false, "empty or invalid"],
  ["script exceeding 65536 bytes", "x".repeat(65537), false, "too large"],
];

for (const [label, script, expectSuccess, errorContains] of inputValidationCases) {
  Deno.test(`runScript input validation: ${label}`, async () => {
    const result = await runScript(script as string, BASE_REQUEST);
    assertEquals(result.success, expectSuccess);
    if (errorContains) {
      assertEquals(
        result.error?.toLowerCase().includes(errorContains.toLowerCase()),
        true,
        `expected error containing "${errorContains}", got: ${result.error}`,
      );
    }
  });
}

// ── Successful script execution ─────────────────────────────────────

const successCases: [string, string, (r: ScriptResult) => void][] = [
  [
    "returns custom status and body",
    'return { status: 201, headers: {"Content-Type": "application/json"}, body: JSON.stringify({created: true}) };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.status, 201);
      assertEquals(JSON.parse(r.response!.body).created, true);
    },
  ],
  [
    "returns minimal response (status only)",
    "return { status: 204 };",
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.status, 204);
    },
  ],
  [
    "returns undefined (fallback to default)",
    "// no return",
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.status, 200);
    },
  ],
  [
    "reads request.method",
    'return { status: 200, body: request.method };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.body, "POST");
    },
  ],
  [
    "reads request.query",
    'return { status: 200, body: request.query.key };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.body, "value");
    },
  ],
  [
    "reads request.body",
    'return { status: 200, body: request.body };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.body, '{"test":true}');
    },
  ],
  [
    "reads request.headers",
    'return { status: 200, body: request.headers["content-type"] };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.body, "application/json");
    },
  ],
  [
    "uses Date.now()",
    'return { status: 200, body: String(typeof Date.now()) };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.body, "number");
    },
  ],
  [
    "uses JSON.stringify",
    'return { status: 200, body: JSON.stringify({a:1}) };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.body, '{"a":1}');
    },
  ],
  [
    "uses Math",
    'return { status: 200, body: String(Math.max(1,2,3)) };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.body, "3");
    },
  ],
  [
    "async script with await",
    'const x = await Promise.resolve(42); return { status: 200, body: String(x) };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.body, "42");
    },
  ],
];

for (const [label, script, assertFn] of successCases) {
  Deno.test(`runScript success: ${label}`, async () => {
    const result = await runScript(script, BASE_REQUEST);
    assertFn(result);
  });
}

// ── Script error handling ───────────────────────────────────────────

const errorCases: [string, string][] = [
  ["runtime error (undefined var)", "return undefinedVariable;"],
  ["type error", "null.property;"],
  ["syntax error in body", "return {{{;"],
  ["throw string", 'throw "custom error";'],
  ["throw Error", 'throw new Error("boom");'],
];

for (const [label, script] of errorCases) {
  Deno.test(`runScript error: ${label}`, async () => {
    const result = await runScript(script, BASE_REQUEST);
    assertEquals(result.success, false);
    assertEquals(typeof result.error, "string");
    assertEquals(result.error!.length > 0, true);
  });
}

// ── Blocked patterns ────────────────────────────────────────────────

const blockedPatternCases: [string, string][] = [
  ["dynamic import()", 'const m = import("http://evil.com");'],
  ["static import", 'import foo from "bar";'],
  ["require()", 'const fs = require("fs");'],
];

for (const [label, script] of blockedPatternCases) {
  Deno.test(`runScript blocked pattern: ${label}`, async () => {
    const result = await runScript(script, BASE_REQUEST);
    assertEquals(result.success, false);
    assertEquals(
      result.error?.toLowerCase().includes("blocked"),
      true,
      `expected 'blocked' in error, got: ${result.error}`,
    );
  });
}

// ── Response sanitization ───────────────────────────────────────────

const sanitizationCases: [string, string, (r: ScriptResult) => void][] = [
  [
    "invalid status code gets clamped",
    "return { status: 9999 };",
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.status, 599);
    },
  ],
  [
    "negative status code gets clamped to 200",
    "return { status: -1 };",
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.status, 200);
    },
  ],
  [
    "non-numeric status defaults to 200",
    'return { status: "ok" };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.status, 200);
    },
  ],
  [
    "blocked header (set-cookie) is filtered",
    'return { status: 200, headers: {"Set-Cookie": "evil", "X-Ok": "yes"}, body: "ok" };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.headers["Set-Cookie"], undefined);
      assertEquals(r.response!.headers["X-Ok"], "yes");
    },
  ],
  [
    "CRLF in header value is stripped",
    'return { status: 200, headers: {"X-Inject": "val\\r\\nEvil: hdr"}, body: "ok" };',
    (r) => {
      assertEquals(r.success, true);
      assertEquals(r.response!.headers["X-Inject"], "valEvil: hdr");
    },
  ],
  [
    "non-string body gets JSON.stringified",
    "return { status: 200, body: {key: 'val'} };",
    (r) => {
      assertEquals(r.success, true);
      // non-string body → the worker JSON.stringifies the full result
      const parsed = JSON.parse(r.response!.body);
      assertEquals(typeof parsed, "object");
    },
  ],
];

for (const [label, script, assertFn] of sanitizationCases) {
  Deno.test(`runScript sanitization: ${label}`, async () => {
    const result = await runScript(script, BASE_REQUEST);
    assertFn(result);
  });
}

const LARGE_ARRAY_REPLY = `{ success: true, response: {
  status: 200,
  headers: new Uint8Array(5_000_000),
  body: "forged",
} }`;

const channelCases: [string, string][] = [
  ["postMessage on the real global", "real.postMessage(reply);"],
  [
    "the runtime's internal operations",
    `const { ops, serialize } = real.Deno[real.Deno.internal].core;
     ops.op_worker_post_message({ data: serialize(reply), transferables: [] });`,
  ],
];

for (const [label, send] of channelCases) {
  Deno.test(`runScript: a script cannot reply through ${label}`, async () => {
    const result = await runScript(
      `const real = Function("return this")();
       const reply = ${LARGE_ARRAY_REPLY};
       ${send}
       return {};`,
      BASE_REQUEST,
    );

    assertEquals(result.success, false);
  });
}

Deno.test("runScript: a reply over the message limit is refused by the Worker", async () => {
  const result = await runScript(
    `return { headers: { "X-Large": "x".repeat(3_000_000) }, body: "ok" };`,
    BASE_REQUEST,
  );

  assertEquals(result, {
    success: false,
    error: "Script response is too large",
  });
});

const workerMessageCases: [string, unknown, (r: ScriptResult) => void][] = [
  [
    "an object instead of text fails the run",
    { success: true, response: { body: "ok" } },
    (r) => assertEquals(r.success, false),
  ],
  [
    "text over the limit fails the run before it is parsed",
    "x".repeat(MAX_SCRIPT_MESSAGE_LENGTH + 1),
    (r) => assertEquals(r.error, "Script response is too large"),
  ],
  [
    "text that is not JSON fails the run",
    "{",
    (r) => assertEquals(r.success, false),
  ],
  ["null fails the run", "null", (r) => assertEquals(r.success, false)],
  [
    "a missing response fails the run",
    JSON.stringify({ success: true }),
    (r) => assertEquals(r.success, false),
  ],
  [
    "a body that is not a string fails the run",
    JSON.stringify({ success: true, response: { body: 42 } }),
    (r) => assertEquals(r.success, false),
  ],
  [
    "a body over the size limit fails the run",
    JSON.stringify({ success: true, response: { body: "x".repeat(1_048_577) } }),
    (r) => assertEquals(r.error?.includes("too large"), true),
  ],
  [
    "an error that is not a string is replaced",
    JSON.stringify({ success: false, error: { nested: true } }),
    (r) => assertEquals(r, { success: false, error: "Script execution error" }),
  ],
  [
    "a headers array is replaced by the default header",
    JSON.stringify({ success: true, response: { headers: ["a"], body: "" } }),
    (r) =>
      assertEquals(r.response?.headers, { "Content-Type": "application/json" }),
  ],
  [
    "headers over the limits fail the run",
    JSON.stringify({
      success: true,
      response: { headers: { "X-Large": "x".repeat(20_000) }, body: "" },
    }),
    (r) => assertEquals(r.error, "Response headers are too large"),
  ],
  [
    "status and headers are cleaned",
    JSON.stringify({
      success: true,
      response: {
        status: 99999,
        headers: { "Set-Cookie": "a=1", "X-Ok": "yes" },
        body: "ok",
      },
    }),
    (r) =>
      assertEquals(r, {
        success: true,
        response: { status: 599, headers: { "X-Ok": "yes" }, body: "ok" },
      }),
  ],
];

for (const [label, message, assertFn] of workerMessageCases) {
  Deno.test(`readWorkerMessage: ${label}`, () => {
    assertFn(readWorkerMessage(message));
  });
}

Deno.test("runScript sanitization: a Headers object falls back to the default header", async () => {
  const result = await runScript(
    'return { status: 200, headers: new Headers({ "X-Ok": "yes" }), body: "ok" };',
    BASE_REQUEST,
  );

  assertEquals(result.response?.headers, { "Content-Type": "application/json" });
});

// ── Request body truncation ─────────────────────────────────────────

Deno.test("runScript: truncates oversized request body", async () => {
  const largeBody = "x".repeat(1_048_576 + 100); // slightly over 1MB
  const request: ScriptRequest = {
    ...BASE_REQUEST,
    body: largeBody,
  };
  const result = await runScript(
    "return { status: 200, body: String(request.body.length) };",
    request,
  );
  assertEquals(result.success, true);
  // Body should be truncated to MAX_REQUEST_BODY_SIZE (1MB)
  assertEquals(result.response!.body, String(1_048_576));
});

// ── Request immutability ────────────────────────────────────────────

Deno.test("runScript: request object is frozen", async () => {
  const result = await runScript(
    `
    try {
      request.method = "HACKED";
      return { status: 200, body: request.method };
    } catch(e) {
      return { status: 200, body: "frozen" };
    }
    `,
    BASE_REQUEST,
  );
  assertEquals(result.success, true);
  // In strict mode, assigning to frozen object throws
  assertEquals(result.response!.body, "frozen");
});

function runMany(count: number, script: string): Promise<ScriptResult[]> {
  return Promise.all(
    Array.from(
      { length: count },
      () => runScriptOnce(script, BASE_REQUEST),
    ),
  );
}

function countBusy(results: ScriptResult[]): number {
  return results.filter((result) => result.busy).length;
}

Deno.test("runScript: scripts over the concurrency cap are refused, then accepted again", async () => {
  await delay(WORKER_SHUTDOWN_TIME);
  const results = await runMany(MAX_CONCURRENT_SCRIPTS + 3, "return {};");

  assertEquals(results.filter((r) => r.success).length, MAX_CONCURRENT_SCRIPTS);
  assertEquals(countBusy(results), 3);

  await delay(WORKER_SHUTDOWN_TIME);
  assertEquals(countBusy(await runMany(1, "return {};")), 0);
});

Deno.test("runScript: a script that loops after it returns keeps its place", async () => {
  await delay(WORKER_SHUTDOWN_TIME);
  const looping = await runMany(
    MAX_CONCURRENT_SCRIPTS,
    "setTimeout(() => { while (true) {} }, 0); return {};",
  );

  assertEquals(countBusy(looping), 0);
  assertEquals(countBusy(await runMany(5, "return {};")), 5);
});

Deno.test("runScript: a loop that never yields is stopped by the 10-second timeout", async () => {
  await delay(WORKER_SHUTDOWN_TIME);
  const result = await runScript("while (true) {}", BASE_REQUEST);

  assertEquals(result.success, false);
  assertEquals(result.error?.includes("timed out (10s limit)"), true);
  assertEquals(countBusy(await runMany(MAX_CONCURRENT_SCRIPTS, "return {};")), 1);
});
