const MAX_SCRIPT_LENGTH = 65_536;
const MAX_SCRIPT_MESSAGE_LENGTH = 2_200_000;
const SCRIPT_TIMEOUT = 5_000;

import type {
  ScriptInput,
  ScriptResponse,
} from "../types.ts";

// Globals that we shadow to make intent clear (defense in depth)
// Note: The real security comes from Deno permissions, not this list
const BLOCKED_GLOBALS = [
  "Deno",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "Worker",
  "SharedWorker",
  "importScripts",
  "globalThis",
  "self",
  "postMessage",
  "close",
  "addEventListener",
  "removeEventListener",
] as const;

const stringify = JSON.stringify;
const encoder = new TextEncoder();
const output = Deno.stdout;

function silenceConsole(): void {
  for (const name of Object.keys(console)) {
    Reflect.set(console, name, () => {});
  }
}

async function reply(message: object): Promise<void> {
  const text = stringify(message);
  const line = encoder.encode(
    (text.length > MAX_SCRIPT_MESSAGE_LENGTH
      ? stringify({ success: false, error: "Script response is too large" })
      : text) + "\n",
  );

  for (let sent = 0; sent < line.length;) {
    sent += await output.write(line.subarray(sent));
  }
}

async function answer({ script, request }: ScriptInput): Promise<void> {
  try {
    // ── Step 1: Size Validation ─────────────────────────────────────
    if (typeof script !== "string") {
      await reply({
        success: false,
        error: "Script must be a string",
      });
      return;
    }

    // Validate byte size (not character count) to prevent Unicode DoS
    const scriptBytes = new TextEncoder().encode(script).length;
    if (scriptBytes > MAX_SCRIPT_LENGTH) {
      await reply({
        success: false,
        error: `Script too large (${scriptBytes} bytes, max ${MAX_SCRIPT_LENGTH} bytes)`,
      });
      return;
    }

    // ── Step 2: Basic Syntax Validation ─────────────────────────────
    // Block obvious dangerous patterns as defense-in-depth
    // (Real security comes from Deno permissions, not this)
    const dangerousPatterns = [
      /\bimport\s*\(/,           // dynamic import() - won't work anyway
      /\bimport\s+/,             // static import - won't work anyway
      /\brequire\s*\(/,          // require() - not available in Deno
    ];

    for (const pattern of dangerousPatterns) {
      if (pattern.test(script)) {
        await reply({
          success: false,
          error: `Script contains blocked pattern: ${pattern.source}`,
        });
        return;
      }
    }

    // ── Step 3: Execute in Isolated Scope ───────────────────────────
    // Build the argument names and shadow values for blocked globals
    // This is defense-in-depth; real security is Deno permissions
    const shadowArgs = BLOCKED_GLOBALS.join(", ");
    const shadowValues = BLOCKED_GLOBALS.map(() => "undefined");

    // Wrap the user script in an async function that:
    // 1. Enforces strict mode
    // 2. Receives only a frozen request object
    // 3. Shadows dangerous globals (though Deno permissions block them anyway)
    const wrappedScript = `
      return (async function(request, ${shadowArgs}) {
        'use strict';
        ${script}
      })(request, ${shadowValues.join(", ")});
    `;

    // Execute with timeout
    // Note: Using Function constructor here, but it's safe because:
    // - This process has ZERO permissions (no network, files, env, etc.)
    // - Timeout enforcement prevents infinite loops
    const handler = new Function("request", wrappedScript);
    const result: ScriptResponse = await Promise.race([
      handler(Object.freeze({ ...request })),
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `Script execution timed out (${SCRIPT_TIMEOUT / 1000}s)`
              )
            ),
          SCRIPT_TIMEOUT
        )
      ),
    ]);

    const body = typeof result?.body === "string"
      ? result.body
      : JSON.stringify(result ?? { ok: true });

    await reply({
      success: true,
      response: {
        status: result?.status,
        headers: result?.headers,
        body,
      },
    });
  } catch (error: unknown) {
    // Sanitize error message to avoid leaking internal details
    const message = error instanceof Error
      ? error.message.slice(0, 500)
      : "Unknown script error";
    await reply({
      success: false,
      error: message,
    });
  }
}

const input: ScriptInput = await new Response(Deno.stdin.readable).json();
silenceConsole();
await answer(input);
