# 011 - Sandboxed Script Execution

## Feature Name
Sandboxed Script Execution Engine

## Description
A secure execution environment for user-defined JavaScript scripts using Deno Workers with zero permissions. Scripts are analyzed for dangerous patterns, wrapped in a strict-mode IIFE with blocked globals, executed with dual timeout layers, and have their output validated and sanitized before being returned as HTTP responses.

## User Stories
- As a platform operator, I want user scripts to run in a sandbox with no file, network, or system access, so that the platform is secure.
- As a platform operator, I want scripts to have execution time limits, so that one user's script cannot monopolize server resources.
- As a platform operator, I want response output to be sanitized, so that scripts cannot perform header injection or set dangerous cookies.
- As a developer, I want meaningful error messages when my script fails, so that I can debug issues.

## Components Involved
- `server/services/script-runner.ts` -- Worker lifecycle management, outer 10s timeout, output validation
- `server/workers/sandbox.worker.ts` -- Script analysis, wrapping, execution
- `server/utils/sanitizers.ts` -- Status and header rules, applied by the script runner

## Architecture

### Two-Layer Timeout
1. **Inner timeout** (5 seconds): `Promise.race` inside the worker between script execution and a setTimeout rejection
2. **Outer timeout** (10 seconds): In script-runner.ts, a setTimeout that forcibly terminates the worker

The outer timeout is the one that always holds. `terminate()` returns at once, but Deno waits about 2 seconds before it stops a script that never yields (measured on Deno 2.5.6), and the script uses CPU until then.

### Concurrency Cap
`MAX_CONCURRENT_SCRIPTS` (20) limits the Workers on one server instance. Past the cap, `runScript` starts no Worker and returns `busy: true`, and the webhook replies with 503 and `Retry-After: 3`. The cap is shared by every endpoint on the instance.

Every Worker is terminated as soon as it replies, fails or times out, and keeps its place for `WORKER_SHUTDOWN_TIME` (2.5 seconds) after that. A script can return at once and leave a timer that loops, and Deno has no event for a Worker that has really stopped, so the server cannot tell which Workers are still busy. The cost is throughput: one instance runs about 8 scripts a second.

### What Deno Cannot Limit
- **Memory.** `deno.permissions` has no heap setting, and a Worker shares the process with the server. When a script exhausts the V8 heap, the whole process exits (measured on Deno 2.5.6, exit code 133) and `onerror` never runs. Every request on that instance fails until Cloud Run replaces it.
- **CPU.** A Worker can use a full core until it is stopped. A script can also start Workers of its own, which hold no place in the cap. They have no more permissions than the script, and they stop when it does (measured on Deno 2.5.6: four looping ones stopped within 2.5 seconds).

Both are known limits. The follow-up is to run scripts in a separate process or service with its own memory and CPU limits, so that a script can only take down the place it runs in.

### Execution Pipeline
```
Worker:  Pattern Analysis -> Wrapping in IIFE -> new Function() ->
         Promise.race (5s timer) -> One JSON string back to the runner
Server:  Text and Length Check -> JSON.parse -> Body Type and Size Check ->
         Status Clamp -> Header Sanitization
```

The Worker sends one JSON string of at most `MAX_SCRIPT_MESSAGE_LENGTH` characters (2,200,000, which leaves room for a 1 MB body whose quotes are all escaped). Before it runs a script it takes its own reference to `postMessage`, then deletes `postMessage` and Deno's internal operations from the global object. A script that could post an object of its own would make the server copy and walk it on the main thread, and a large one stopped every other request or exhausted the heap.

The server still treats the message as untrusted: it refuses anything that is not a string within the limit before it parses it.

## Security Measures

### Deno Worker Permissions (all denied)
```typescript
{
  net: false, read: false, write: false, env: false,
  run: false, ffi: false, sys: false
}
```

### No Storage Between Scripts
Deno gives a script `caches` without asking for a permission, and keeps its data in a folder that every script shares. One endpoint's script could read what another had stored there, and fill the disk.

`script-runner.ts` points `TMPDIR` at a path that cannot exist, so opening a cache fails. Removing `caches` from the global object is not enough: a script can rebuild the object from `CacheStorage.prototype`, or start a nested Worker, which has a fresh global object. `localStorage`, `sessionStorage`, `indexedDB` and `Deno.openKv` do not exist in a Worker.

Deno also saves the compiled form of a TypeScript module that a script imports from a `data:` address. No script can read it back, but it takes space. In the image, `/deno-dir` belongs to root and the server runs as `deno`, so nothing is saved. In local development these files still go to the Deno cache.

### Source Code Analysis (blocked patterns)
| Pattern | Reason |
|---------|--------|
| `\bimport\s*\(` | Dynamic import |
| `\bimport\s+` | Static import |
| `\brequire\s*\(` | Node.js require |

These checks give the author a clear error. They are not a security boundary: a script can build the same text at run time.

### Global Shadowing
These identifiers are passed as `undefined` parameters to the IIFE:
`Deno`, `fetch`, `XMLHttpRequest`, `WebSocket`, `Worker`, `SharedWorker`, `importScripts`, `globalThis`, `self`, `postMessage`, `close`, `addEventListener`, `removeEventListener`

`eval` and `Function` are not shadowed, so a script can reach the real global object through `Function("return this")()`. `Deno` and `fetch` exist there, and every call that needs a permission throws `NotCapable`. The permissions are the boundary; the shadowing only makes the intent clear.

### Output Sanitization (on the server)
- **Status code**: Clamped to integer in range [200, 599]. A 1xx status is not a final reply, and the server cannot send one
- **Response body**: Max 1 MB (1,048,576 bytes)
- **Script size**: Max 64 KB (65,536 bytes)
- **Header names**: Must match `/^[a-zA-Z0-9\-]+$/`
- **Header values**: CRLF characters stripped (prevents header injection). A header whose value has a control character or a character outside Latin-1 is left out, because HTTP cannot carry it
- **Header limits**: 50 headers, 100 characters for a name, 8,192 for a value, 16,384 in total. Past any of them the run fails
- **Blocked headers**: `Set-Cookie`, `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials`, and the headers that act on a whole origin: `Alt-Svc`, `Clear-Site-Data`, `NEL`, `Report-To`, `Service-Worker-Allowed`. Also the headers that frame the message, which the server sets itself (`Connection`, `Content-Length`, `Keep-Alive`, `Proxy-Connection`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`), the ones that open a sign-in prompt (`WWW-Authenticate` and the `Proxy-` and `Authentication-Info` headers), `Refresh`, which redirects the browser after it has shown the page, and `Content-Security-Policy-Report-Only`, which makes the browser send reports to an address the script chooses
- **Allowed on purpose**: `Location`, because a webhook may answer with a redirect, and `Link`
- **Error messages**: Truncated to 500 characters

## Data Model
See [003 - Script Editor](003-script-editor.md) for ScriptRequest and ScriptResponse interfaces.

## Business Rules
- Scripts execute in strict mode (`"use strict"`)
- The request object is frozen (`Object.freeze`) before passing to the script
- If the script returns no body, `JSON.stringify(result)` is used as fallback
- If headers returned by the script are invalid (non-object, non-string values), the default `Content-Type: application/json` is used
- An uncaught error in the Worker is returned as `{ success: false, error }`. Running out of memory is not caught; see "What Deno Cannot Limit"
- The worker is always terminated after execution (success, failure, or timeout)

## Dependencies
- Deno runtime with Worker support
- `--unstable-worker-options` flag for Deno permission sandboxing

## Current Status
**Implemented** -- Fully functional with dual timeout layers, a concurrency cap, and output sanitization on the server.

## Technical Notes
- The Dockerfile runs Deno with `--unstable-worker-options` to enable per-worker permission configuration.
- `new Function("request", wrappedScript)` is used for dynamic code evaluation. This is intentional and the only way to execute user scripts without `eval`.
- The worker is created fresh for each script execution (no pooling), which has a cold-start cost. With no store to write to, no script sees what an earlier one left behind.
- The `@ts-ignore` comment on the worker creation options acknowledges that `deno.permissions` is a Deno-specific extension not in the standard Worker API types.
