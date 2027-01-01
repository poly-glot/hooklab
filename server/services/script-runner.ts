/**
 * Script Runner Service
 *
 * Executes each user script in its own Deno process with no permissions.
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
} from "../config.ts";
import type { ScriptInput, ScriptRequest, ScriptResult } from "../types.ts";
import {
  exceedsHeaderLimits,
  sanitizeHeaders,
  sanitizeStatusCode,
} from "../utils/sanitizers.ts";

const SCRIPT_COMMAND = new URL("../workers/run-script.sh", import.meta.url);
const INHERITED_VARIABLES = ["DENO_DIR", "HOME", "PATH"];

let runningScripts = 0;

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

export function readScriptMessage(message: string): ScriptResult {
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

function inheritedEnvironment(): Record<string, string> {
  return Object.fromEntries(
    INHERITED_VARIABLES.flatMap((name) => {
      const value = Deno.env.get(name);
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

async function readFirstLine(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";

  for await (const chunk of stream) {
    const part = decoder.decode(chunk, { stream: true });
    text += part;
    if (part.includes("\n") || text.length > MAX_SCRIPT_MESSAGE_LENGTH) break;
  }

  return text.split("\n", 1)[0];
}

function kill(process: Deno.ChildProcess): void {
  try {
    process.kill("SIGKILL");
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
}

async function runInProcess(input: ScriptInput): Promise<ScriptResult> {
  const process = new Deno.Command(SCRIPT_COMMAND, {
    clearEnv: true,
    env: inheritedEnvironment(),
    stderr: "null",
    stdin: "piped",
    stdout: "piped",
  }).spawn();
  const delivery = new Blob([JSON.stringify(input)]).stream()
    .pipeTo(process.stdin)
    .catch(() => {});

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    kill(process);
  }, SCRIPT_GLOBAL_TIMEOUT);

  try {
    const message = await readFirstLine(process.stdout);

    return timedOut
      ? failure(
        `Script execution timed out (${SCRIPT_GLOBAL_TIMEOUT / 1000}s limit)`,
      )
      : readScriptMessage(message);
  } finally {
    clearTimeout(timeout);
    kill(process);
    await Promise.all([delivery, process.status]);
  }
}

export async function runScript(
  script: string,
  request: ScriptRequest
): Promise<ScriptResult> {
  // Pre-validate inputs before starting a process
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

  if (runningScripts >= MAX_CONCURRENT_SCRIPTS) {
    return { ...failure("Too many scripts are running"), busy: true };
  }
  runningScripts++;

  try {
    return await runInProcess({ script, request });
  } catch (error) {
    console.error("[ScriptRunner] Could not run the script process:", error);
    return failure(null);
  } finally {
    runningScripts--;
  }
}
