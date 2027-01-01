# 011 - Sandboxed Script Execution

## Feature Name
Sandboxed Script Execution Engine

## Description
A secure execution environment for user-defined JavaScript scripts in which every script runs in its own Deno process with no permissions. Scripts are analyzed for dangerous patterns, wrapped in a strict-mode IIFE with blocked globals, executed with dual timeout layers, and have their output validated and sanitized before being returned as HTTP responses.

## User Stories
- As a platform operator, I want user scripts to run in a sandbox with no file, network, or system access, so that the platform is secure.
- As a platform operator, I want scripts to have execution time limits, so that one user's script cannot monopolize server resources.
- As a platform operator, I want response output to be sanitized, so that scripts cannot perform header injection or set dangerous cookies.
- As a developer, I want meaningful error messages when my script fails, so that I can debug issues.

## Components Involved
- `server/services/script-runner.ts` -- Process lifecycle, outer 10s timeout, output validation
- `server/workers/run-script.sh` -- Starts the process with its flags and memory limits
- `server/workers/script-process.ts` -- Script analysis, wrapping, execution
- `server/utils/sanitizers.ts` -- Status and header rules, applied by the script runner

## Architecture

### Two-Layer Timeout
1. **Inner timeout** (5 seconds): `Promise.race` inside the script process between script execution and a setTimeout rejection
2. **Outer timeout** (10 seconds): In script-runner.ts, a setTimeout that kills the process with SIGKILL

The outer timeout is the one that always holds. A script cannot catch SIGKILL, so an endless loop stops at once.

### Why a Process and Not a Worker
A Worker shares a process with the server. One script that filled the heap, or that reached a `node:` module and aborted, stopped the whole server with it. Deno also gives no event for a Worker that has really stopped, so each place had to stay taken for 2.5 seconds after its script had finished.

With a process per script, those scripts stop only themselves, and a place is free as soon as the process has ended.

### Concurrency Cap
`MAX_CONCURRENT_SCRIPTS` (20) limits the script processes on one server instance. Past the cap, `runScript` starts nothing and returns `busy: true`, and the webhook replies with 503 and `Retry-After: 3`. The cap is shared by every endpoint on the instance.

### Limits on One Process
`run-script.sh` sets them before it starts Deno:

| Limit | Value | Purpose |
|-------|-------|---------|
| V8 heap (`--max-old-space-size`) | 64 MiB | Objects and strings |
| `oom_score_adj` (where allowed) | 1000 | When the container runs out of memory, the kernel ends a script and not the server |
| `nice` | 10 | The server gets the CPU first |

`oom_score_adj` applies where the platform allows it. macOS has no such setting, and the Cloud Run sandbox may refuse it. A refusal does not stop the script: the heap limit, the missing permissions and the 10-second timeout still hold.

Memory outside the heap, such as typed arrays, has no limit of its own. `ulimit -d` looks like one, but it counts memory that Deno reserves and never touches, and that amount depends on the processor: about 350 MiB on arm64 and over 700 MiB on amd64. A limit of 448 MiB worked on a laptop and stopped every script on amd64, which CI and Cloud Run use.

Twenty scripts that each fill their memory need more than a 512 MiB container has. Without `oom_score_adj` the kernel stopped the server in that test, and with it the server kept answering (measured in `denoland/deno:alpine-2.5.6`). Whether Cloud Run lets the kernel choose, or replaces the instance, has not been tested.

### Cost
Starting a process takes longer than starting a Worker, and throughput is higher because places are freed at once. Measured on a laptop, in the built image with 1 CPU and 512 MiB:

| | Worker | Process |
|---|---|---|
| Median of 100 runs | 15 ms | 20 ms |
| p95 | 24 ms | 25 ms |
| Scripts a second | 8 | 42 to 46 |

### Execution Pipeline
```
Script:  Pattern Analysis -> Wrapping in IIFE -> new Function() ->
         Promise.race (5s timer) -> One line of JSON on stdout
Server:  Text and Length Check -> JSON.parse -> Body Type and Size Check ->
         Status Clamp -> Header Sanitization
```

The server sends the script and the request as JSON on stdin. The process answers with one line of JSON of at most `MAX_SCRIPT_MESSAGE_LENGTH` characters (2,200,000, which leaves room for a 1 MB body whose quotes are all escaped). The server reads up to the first line end or that limit, then kills the process. Console output is switched off, so that it cannot mix with the reply.

A script can write to stdout itself. The server treats the line as untrusted and applies the same checks, so the script gains nothing that its own return value would not give it.

## Security Measures

### Permissions of a Script
The process starts with no `--allow-*` flag and with `--no-prompt`, so network, files, environment, programs, FFI and system information are all denied. `--no-remote` and `--no-npm` stop it from importing code from the internet, which Deno otherwise allows from a few hosts without a permission. The server's environment variables are not passed on, apart from `PATH` and the library path.

### Permission of the Server
The server needs `--allow-run` for exactly one file, `server/workers/run-script.sh`. The file ignores its arguments and always starts the same program with the same flags. Never allow `deno` itself: code in the server could then start Deno with every permission. The container gives the server no write permission, so it cannot change the file.

Deno in the Alpine image needs the `LD_LIBRARY_PATH` that the image sets, and a program with one allowed file may not pass that variable on. The server sends its value as `DENO_LIBRARY_PATH`, and `run-script.sh` restores the name. On other systems the value is empty.

### No Storage Between Scripts
Deno gives a script `caches` and `localStorage` without asking for a permission, and keeps their data in folders that every script shares. One endpoint's script could read what another had stored there, and fill the disk.

`run-script.sh` points `TMPDIR` and `DENO_DIR` at a path that cannot exist, so opening either store fails. Deno has no flag that turns them off. Removing them from the global object is not enough: a script can rebuild `caches` from `CacheStorage.prototype`, or start a nested Worker, which has a fresh global object. `sessionStorage` lives in the memory of the process and ends with it. `indexedDB` and `Deno.openKv` do not exist.

`DENO_DIR` also holds the compiled form of each TypeScript module, including one that a script imports from a `data:` address. `DENO_EMIT_CACHE_MODE=disable` tells Deno not to save it. Without that setting Deno retries the missing folder, and each script starts about 155 ms later. Deno compiles `script-process.ts` again for each script, which makes no measurable difference.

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
- A process that ends without a reply is returned as `{ success: false, error: "Script execution error" }`
- The process is always killed after execution (success, failure, or timeout)

## Dependencies
- `deno` on the `PATH`, and a POSIX shell
- `--allow-run=server/workers/run-script.sh` for the server

## Current Status
**Implemented** -- Fully functional with dual timeout layers, a concurrency cap, and output sanitization on the server.

## Technical Notes
- `new Function("request", wrappedScript)` is used for dynamic code evaluation. This is intentional and the only way to execute user scripts without `eval`.
- Each script gets a new process (no pooling) and has no store to write to, so no script sees what an earlier one left behind.
