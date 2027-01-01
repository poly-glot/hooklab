/**
 * Script Runner Service
 *
 * Executes user scripts inside a sandboxed Deno Worker with restricted permissions.
 * Provides isolation, timeout enforcement, and resource limits.
 */

import {
  MAX_CONCURRENT_SCRIPTS,
  MAX_REQUEST_BODY_SIZE,
  MAX_RESPONSE_BODY_SIZE,
  MAX_SCRIPT_ERROR_LENGTH,
  MAX_SCRIPT_LENGTH,
  MAX_SCRIPT_MESSAGE_LENGTH,
  SCRIPT_GLOBAL_TIMEOUT,
  WORKER_SHUTDOWN_TIME,
} from "../config.ts";
import type { ScriptRequest, ScriptResult } from "../types.ts";
import {
  exceedsHeaderLimits,
  sanitizeHeaders,
  sanitizeStatusCode,
} from "../utils/sanitizers.ts";

const NO_WRITABLE_STORAGE = "/dev/null/none";

Deno.env.set("TMPDIR", NO_WRITABLE_STORAGE);

let runningScripts = 0;
let shutdownDeadlines: number[] = [];

function hasFreeSlot(): boolean {
  const now = Date.now();
  shutdownDeadlines = shutdownDeadlines.filter((deadline) => deadline > now);

  return runningScripts + shutdownDeadlines.length < MAX_CONCURRENT_SCRIPTS;
}

function releaseSlotAfterShutdown(): void {
  runningScripts--;
  shutdownDeadlines.push(Date.now() + WORKER_SHUTDOWN_TIME);
}

function failure(error: unknown): ScriptResult {
  return {
    success: false,
    error: typeof error === "string"
      ? error.slice(0, MAX_SCRIPT_ERROR_LENGTH)
      : "Script execution error",
  };
}

function parseMessage(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function readWorkerMessage(message: unknown): ScriptResult {
  if (typeof message !== "string") return failure(null);
  if (message.length > MAX_SCRIPT_MESSAGE_LENGTH) {
    return failure("Script response is too large");
  }

  const { success, response, error } = Object(parseMessage(message));
  if (success !== true) return failure(error);

  const { status, headers, body } = Object(response);
  if (typeof body !== "string") {
    return failure("Script returned no readable response body");
  }

  const bodyBytes = new TextEncoder().encode(body).length;
  if (bodyBytes > MAX_RESPONSE_BODY_SIZE) {
    return failure(
      `Response body too large (${bodyBytes} bytes, max ${MAX_RESPONSE_BODY_SIZE} bytes)`,
    );
  }

  if (exceedsHeaderLimits(headers)) {
    return failure("Response headers are too large");
  }

  return {
    success: true,
    response: {
      status: sanitizeStatusCode(status),
      headers: sanitizeHeaders(headers),
      body,
    },
  };
}

/**
 * Executes a user script in a sandboxed worker.
 *
 * Creates an isolated Deno Worker with no permissions, runs the script with
 * the provided request data, and enforces global timeout. The worker is
 * terminated after execution completes or times out.
 *
 * @param script - User JavaScript code to execute
 * @param request - Request data to pass to the script
 * @returns Script execution result with response or error
 */
export async function runScript(
  script: string,
  request: ScriptRequest
): Promise<ScriptResult> {
  // Pre-validate inputs before spawning a worker
  if (!script || typeof script !== "string") {
    return { success: false, error: "Script is empty or invalid" };
  }
  const scriptBytes = new TextEncoder().encode(script).length;
  if (scriptBytes > MAX_SCRIPT_LENGTH) {
    return {
      success: false,
      error: `Script too large (${scriptBytes} bytes, max ${MAX_SCRIPT_LENGTH})`,
    };
  }
  // Truncate request body if excessively large to prevent memory abuse
  if (request.body && request.body.length > MAX_REQUEST_BODY_SIZE) {
    request = {
      ...request,
      body: request.body.slice(0, MAX_REQUEST_BODY_SIZE),
    };
  }

  if (!hasFreeSlot()) {
    return { ...failure("Too many scripts are running"), busy: true };
  }
  runningScripts++;

  return new Promise((resolve) => {
    let worker: Worker | null = null;
    let resolved = false;

    const safeResolve = (result: ScriptResult) => {
      if (resolved) return;
      resolved = true;
      releaseSlotAfterShutdown();
      clearTimeout(timeout);
      if (worker) {
        try { worker.terminate(); } catch { /* ignore */ }
        worker = null;
      }
      resolve(result);
    };

    // Global timeout: kill worker after configured timeout
    const timeout = setTimeout(() => {
      safeResolve({
        success: false,
        error: `Script execution timed out (${SCRIPT_GLOBAL_TIMEOUT / 1000}s limit)`,
      });
    }, SCRIPT_GLOBAL_TIMEOUT);

    try {
      worker = new Worker(
        new URL("../workers/sandbox.worker.ts", import.meta.url).href,
        {
          type: "module",
          // @ts-ignore: Deno-specific worker options for sandboxing
          deno: {
            permissions: {
              net: false,
              read: false,
              write: false,
              env: false,
              run: false,
              ffi: false,
              sys: false,
            },
          },
        },
      );

      worker.onmessage = (event: MessageEvent<unknown>) => {
        safeResolve(readWorkerMessage(event.data));
      };

      worker.onerror = (event: ErrorEvent) => {
        event.preventDefault();
        safeResolve({
          success: false,
          error: "Script execution error", // Don't leak internal worker error details
        });
      };

      // Send the script and request data to the worker
      worker.postMessage({ script, request });
    } catch (error: unknown) {
      const message = error instanceof Error
        ? error.message
        : "Failed to start sandbox worker";
      safeResolve({ success: false, error: message });
    }
  });
}
