# Hooklab

A webhook testing and debugging platform. Create endpoints, inspect incoming HTTP requests as they arrive, write custom response scripts and ask questions about your traffic -- all from your browser. Built with React, Deno and Firebase.

---

## Table of Contents

1. [What is Hooklab?](#what-is-hooklab)
2. [Key Features](#key-features)
3. [Quick Start](#quick-start)
4. [Architecture](#architecture)
5. [Reporting Chat](#reporting-chat)
6. [Data Model](#data-model)
7. [Technology Stack](#technology-stack)
8. [Security](#security)
9. [Known Limits](#known-limits)
10. [Project Structure](#project-structure)
11. [Scripts Reference](#scripts-reference)
12. [Firebase Setup](#firebase-setup)
13. [Deployment](#deployment)
14. [Environment Variables](#environment-variables)
15. [DevContainer](#devcontainer)
16. [Contributing](#contributing)
17. [License](#license)

---

## What is Hooklab?

When integrating with third-party APIs, webhooks are often a "black box" -- you configure a URL, wait for a callback, and hope for the best. Hooklab makes that process visible and programmable:

- **Create** a unique webhook endpoint in seconds.
- **Receive** any HTTP request and inspect headers, body, query parameters, and metadata.
- **Script** custom responses with a built-in JavaScript editor that runs in a Deno process of its own.
- **Copy** any captured request as a cURL command or a `fetch` snippet to repeat it elsewhere.
- **Ask** questions about your traffic in plain English with the reporting chat.

Whether you are prototyping a Stripe integration, debugging a GitHub webhook, or testing an IoT callback, Hooklab shows you what arrived and lets you decide what to send back.

---

## Key Features

| Feature                  | Description                                                                                  |
|--------------------------|----------------------------------------------------------------------------------------------|
| **Instant endpoints**    | Create a unique URL (e.g. `https://your-domain/w/{id}`) that accepts any HTTP method         |
| **Request inspector**    | View headers, body, query params, and response for every request; copy as cURL or `fetch`    |
| **Scriptable responses** | Write JavaScript to return dynamic responses based on request data                           |
| **Sandboxed execution**  | Each script runs in its own Deno process with every permission denied                        |
| **Real-time updates**    | A Firestore listener pushes new requests to the inspector while the endpoint is live         |
| **Authentication**       | Anonymous guest, Google, email and password, and a passwordless email link                   |
| **Guest mode**           | Try the platform instantly with seeded demo data -- no account required                      |
| **Search and filter**    | Search endpoints by name or URL; filter by active or closed status                           |
| **Reporting chat**       | Ask questions about your webhook traffic; Gemini writes query fragments and BigQuery runs them |

---

## Quick Start

### Prerequisites

| Requirement      | Version used | Notes                                                                                                |
|------------------|--------------|------------------------------------------------------------------------------------------------------|
| **Node.js**      | 22           | CI and the devcontainer use 22 ([Download](https://nodejs.org/))                                     |
| **Java**         | 21           | Required for the Firebase emulators; the devcontainer and CI use 21 ([SDKMAN](https://sdkman.io/))   |
| **Deno**         | 2            | Required for the API server; the Dockerfile pins 2.5.6 ([Install](https://docs.deno.com/runtime/getting_started/installation/)) |

The Firebase CLI (`firebase-tools` 13) is a root dev dependency, so `npm run install:all` installs it and the npm scripts need no global install.

### 1. Clone and install

```bash
git clone <repository-url>
cd hooklab

# Install root and client dependencies
npm run install:all
```

### 2. Start the development environment

```bash
npm start
```

This starts the Firebase emulators and the Vite dev server together. Once running:

| Service         | URL                   |
|-----------------|-----------------------|
| **Application** | http://localhost:5173 |
| **Emulator UI** | http://localhost:4000 |

The Vite dev server proxies `/api/*` and `/w/*` requests to the Deno API server on port 3000. Start that server in a second terminal:

```bash
deno task dev:server
```

The task points the server at the Auth and Firestore emulators. `deno task dev` starts the same server and a second Vite server; do not run it alongside `npm start`.

The Firebase emulators run on these ports:

| Emulator   | Port   |
|------------|--------|
| Hosting    | 5002   |
| Auth       | 9099   |
| Firestore  | 8080   |
| Emulator UI | 4000  |

### 3. Run the tests

```bash
npm test
```

This runs the client Vitest suite (including the Firestore rules tests) and every server Deno test inside a Firestore emulator. See the [Scripts Reference](#scripts-reference) for the other test commands.

### 4. Build for production

```bash
npm run build
```

Output goes to the `client/dist/` directory.

---

## Architecture

### System Overview

Hooklab uses a hybrid architecture: Firebase handles authentication, data storage, and static hosting, while a Deno server on Cloud Run receives webhooks, runs user scripts, answers reporting questions and runs the scheduled jobs.

<p align="center">
  <img src="diagrams/01-system-overview.svg" alt="System Overview" />
</p>

> The system overview and component diagrams still draw a Cloud Functions box. This repository has no Cloud Functions. Guest seeding, request-log deletion and the daily cleanup run on the Deno server.

**How it works:**

1. **Firebase Hosting** serves the Vite-built React SPA from `client/dist`. Rewrites send `/api/**` and `/w/**` to the Cloud Run service `hooklab-api` in `europe-west2`.
2. **Firebase Auth** issues tokens for anonymous guests, Google, email and password, and passwordless email links. The client sends the ID token as a Bearer token, and the server verifies it against Google's public certificates.
3. **Firestore** (the named database `hooklab`) stores users, endpoints, execution logs and chat conversations. The web app edits endpoints and reads endpoints and executions directly through the client SDK, under the security rules. It creates and deletes endpoints through the API, so that the server applies the limits.
4. **Cloud Run** hosts the Deno API server (Hono framework):
   - **Auth routes** (`/api/auth/me`, `/api/auth/seed`) -- profile lookup and guest demo data
   - **Email link route** (`/api/email-auth/send-link`) -- sends the passwordless sign-in email through Resend
   - **Endpoint routes** (`/api/endpoints/*`) -- endpoint and request-log REST API; the web app uses it to create and delete endpoints and to delete request logs
   - **Webhook receiver** (`/w/:endpointId`) -- catches any HTTP method, runs the endpoint's script, records the request
   - **Reporting routes** (`/api/reports/*`) -- the reporting chat
   - **Internal routes** (`/api/internal/cleanup`, `/api/internal/aggregate`) -- scheduled jobs
5. **Script process** -- each user script runs in its own Deno process with every permission denied. A 5-second timer inside it stops scripts that await, and the server kills the process after 10 seconds.
6. **Google APIs over REST** -- the server has no Firebase Admin SDK. It calls Firestore, BigQuery, Vertex AI and Identity Toolkit directly, using an access token from the Cloud Run metadata server. Its Firestore writes use the service account, so the security rules do not apply to them.

### What happens to a webhook

1. Any HTTP method to `/w/{endpointId}` reaches one public handler. No authentication is needed.
2. The server reads the endpoint from Firestore. An unknown id returns 404, and so does a disabled endpoint.
3. More than 100 requests a minute to one endpoint return 429. So does every request past the owner's daily limit: 100 a day for guests and 10,000 for registered users, across all their endpoints. A body over 1 MiB returns 413.
4. If the endpoint has a script, it runs in the sandbox and its status, headers and body become the reply. If the script fails or times out, the caller gets status 500 with `{"error":"Script execution failed"}`.
5. If the endpoint has no script, the stored default status, content type and body are returned.
6. The request and reply are written to the Firestore `executions` collection and streamed to BigQuery. Both writes run after the reply is built, and a failure is only logged.

New endpoints are created with a default script, so the stored default reply applies only after the script is cleared.

### Component Architecture

<p align="center">
  <img src="diagrams/02-component-architecture.svg" alt="Component Architecture" />
</p>

### User Journey

<p align="center">
  <img src="diagrams/03-user-journey.svg" alt="User Journey" />
</p>

---

## Reporting Chat

The dashboard has a reporting page at `/dashboard/reports`. You ask a question, choose a time window and an output format, and get a result built from your own webhook traffic. The design is in `specs/024-bigquery-gemini-reporting.md`.

- **Data.** Every webhook execution is streamed to a BigQuery table (`hooklab.executions` by default), including request and response bodies.
- **The model does not write the SQL.** Gemini (`gemini-2.0-flash` on Vertex AI by default) returns JSON fragments: the columns to select, an extra condition, group by, order by and a limit. `server/utils/sql-assembler.ts` validates them and assembles the query.
- **The server owns the safety clauses.** It writes the `user_id` filter, the time window and the `LIMIT` itself, passing them as query parameters. The model's extra condition is wrapped in `AND (...)`, so it can narrow the result but not widen it. Fragments are read token by token, and only the table's columns, the functions named in the prompt, plain values and basic operators pass, so a fragment cannot step outside that wrapper.
- **Checks before a query runs.** A dry run estimates the scan, and a query estimated over 500 MiB is refused. The real job is capped again with `maximumBytesBilled`. Results are limited to 1,000 rows.
- **Windows.** 7, 30, 90 or 180 days. Guests get 7 days only.
- **Daily limits** (per UTC day, enforced on the server): guests get 2 queries and 100 MiB scanned; registered users get 50 queries and 5 GiB. A question counts as soon as it is sent to the model, even when it cannot be answered, and a user at the limit is refused before the model is called. Queries from one user must be at least 2 seconds apart, tracked in memory on each server instance.
- **Output.** Table, CSV, JSON, chart or summary. The summary format makes a second model call with a preview of at most 20 rows. Body and header columns are dropped from that preview.
- **History.** Each successful query is saved in `report_history`. Conversations are stored per user in Firestore.
- **Local development.** With the Firestore emulator set, the chat queries Firestore instead of BigQuery and uses canned fragments instead of Gemini. Setting `LOCAL_LLM_URL` routes the model calls to a local OpenAI-compatible server; that is not a supported production path.

---

## Data Model

The application uses Cloud Firestore in a database named `hooklab`.

### Database Structure

```
users/
  {userId}/
    email: string
    isAnonymous: boolean
    displayName: string
    createdAt: timestamp
    lastLoginAt: timestamp
    endpointCount: number         # written by the server only
    seeded: boolean               # set by the server when guest demo data was created
    quotas: map                   # on older documents only; nothing reads it
    conversations/
      {conversationId}/           # reporting chat
        name: string
        createdAt: timestamp
        updatedAt: timestamp
        messages/
          {messageId}/
            role: string          # "user" or "assistant"
            content: string
            timestamp: timestamp
            error: string
            reportData: map

endpoints/
  {endpointId}/
    userId: string
    name: string
    script: string
    isActive: boolean
    defaultStatusCode: number     # default 200
    defaultContentType: string    # default "application/json"
    defaultBody: string           # default '{"ok": true}'
    totalExecutions: number       # set to 0 on creation; nothing increments it
    createdAt: timestamp
    updatedAt: timestamp

executions/                       # written by the server only
  {executionId}/
    endpointId: string
    userId: string
    method: string                # GET, POST, PUT, DELETE, etc.
    url: string
    headers: map
    query: map
    body: string
    ip: string                    # the x-forwarded-for header, or "unknown"
    responseStatus: number
    responseBody: string
    status: string                # "success" below 400, otherwise "error"
    duration: number              # milliseconds
    timestamp: timestamp

analytics/                        # written by /api/internal/aggregate; readable by any signed-in user
  {YYYYMMDD}/
    date, totalExecutions, successfulExecutions, failedExecutions,
    averageExecutionTime, endpointStats, updatedAt

report_history/                   # server only; no client access
report_quotas/                    # server only; no client access
webhook_quotas/                   # server only; one count for each owner and UTC day
```

Firestore has five composite indexes, defined in `firestore.indexes.json`.

### Field Reference

| Collection   | Key Field             | Description                                                                 |
|--------------|-----------------------|-----------------------------------------------------------------------------|
| `users`      | `isAnonymous`         | `false` only for a registered account; a guest's token cannot set it        |
| `users`      | `endpointCount`       | Endpoints the user has; the limit counts the endpoints themselves           |
| `endpoints`  | `script`              | User-defined JavaScript executed on each incoming request                   |
| `endpoints`  | `defaultStatusCode`   | Reply status used when the endpoint has no script                           |
| `executions` | `responseStatus`      | HTTP status code returned to the caller                                     |
| `executions` | `timestamp`           | When the webhook request was received                                       |

---

## Technology Stack

### Frontend

Versions are the ranges declared in `client/package.json`.

| Technology   | Version   | Purpose                                                                        |
|--------------|-----------|--------------------------------------------------------------------------------|
| React        | ^19.0.0   | UI framework                                                                   |
| TypeScript   | ^5.7.0    | Type safety                                                                    |
| Vite         | ^6.0.0    | Dev server and build tool                                                      |
| Radix UI     | ^1.1 / ^2.1 | Headless components (Avatar, Dialog, Dropdown Menu, Label, Scroll Area, Separator, Slot) |
| React Router | ^7.1.0    | Client-side routing                                                            |
| Sonner       | ^1.7.1    | Toast notifications                                                            |
| Lucide React | ^0.469.0  | Icon library                                                                   |
| Firebase SDK | ^11.2.0   | Auth and Firestore                                                             |

### Backend (API Server)

Versions are the ranges declared in `server/deno.json`.

| Technology   | Version   | Purpose                                                                  |
|--------------|-----------|--------------------------------------------------------------------------|
| Deno         | 2         | Runtime with built-in TypeScript and a permissions model (Dockerfile pins 2.5.6) |
| Hono         | ^4        | Lightweight web framework                                                |
| Deno.Command | Built-in  | Sandboxed script execution with every permission denied                  |
| Resend       | REST API  | Sends the passwordless sign-in email                                     |

### Google Cloud and Firebase Services

| Service            | Purpose                                                                  |
|--------------------|--------------------------------------------------------------------------|
| Firebase Hosting   | Static SPA hosting; rewrites `/api/**` and `/w/**` to Cloud Run          |
| Firebase Auth      | Anonymous, Google, email and password, and email link sign-in            |
| Cloud Firestore    | Document database for users, endpoints, executions and chat history      |
| Cloud Run          | Runs the Deno API server                                                 |
| BigQuery           | Stores streamed executions for the reporting chat                        |
| Vertex AI (Gemini) | Turns a question into query fragments                                    |

### Infrastructure

| Tool          | Purpose                                                            |
|---------------|--------------------------------------------------------------------|
| Docker        | Containerised Deno API server for Cloud Run                        |
| GitHub Actions | CI and CD workflows in `.github/workflows/`                        |
| DevContainers | Reproducible development environment                               |

### Testing

Versions are the ranges declared in `client/package.json`.

| Tool                         | Version   | Purpose                               |
|------------------------------|-----------|---------------------------------------|
| Deno test runner             | Built-in  | Server unit tests                     |
| Vitest                       | ^3.0.0    | Client unit and hook tests            |
| Playwright                   | ^1.58.2   | End-to-end tests                      |
| Testing Library (React)      | ^16.1.0   | React component testing              |
| @firebase/rules-unit-testing | ^4.0.1    | Firestore security rules tests        |
| @vitest/coverage-v8          | ^3.0.0    | Code coverage                         |

---

## Security

The application implements multiple layers of security.

### Firestore Security Rules

Defined in `firestore.rules`:

| Rule                         | Description                                                                                          |
|------------------------------|------------------------------------------------------------------------------------------------------|
| **Default deny**             | All reads and writes are denied unless explicitly allowed                                            |
| **Owner-only reads**         | Users, endpoints, executions and chat history can be read only by their owner                        |
| **Analytics**                | Any signed-in user can read `analytics`; no client can write it                                      |
| **Field allow-lists**        | Creates and updates on users and endpoints may only contain the listed fields                        |
| **Immutable fields**         | `createdAt` cannot change; endpoints also keep `userId` and `totalExecutions` |
| **Server-managed fields**    | A client cannot set or change `endpointCount`, `quotas` or `seeded` on a user document               |
| **Account tier**             | A guest cannot mark their own document as a registered account                                       |
| **Endpoint creation**        | Clients cannot create endpoints; the API does, after checking the limit (10 for guests, 50 for registered users) |
| **Execution write lockdown** | Clients cannot write executions; only the server can                                                 |
| **Input validation**         | Endpoint names must be non-empty strings of at most 100 characters; scripts are limited to 65,536    |
| **Server-only collections**  | `report_history`, `report_quotas` and `webhook_quotas` have no client rules                                     |

The rules tests in `client/src/__tests__/firestore.rules.spec.ts` run against the Firestore emulator. They do not cover the chat subcollections.

### Script Sandboxing

User-defined webhook response scripts each run in their own Deno process, started by `server/workers/run-script.sh` without any permission:

| Permission            | Status  |
|-----------------------|---------|
| Network access        | Denied  |
| File system read      | Denied  |
| File system write     | Denied  |
| Environment variables | Denied  |
| Subprocess execution  | Denied  |
| FFI                   | Denied  |
| System information    | Denied  |

On top of the permissions:

- Scripts run as a strict-mode async function. `Deno`, `fetch`, `globalThis` and ten other globals are shadowed as `undefined`. This is defence in depth, and the Deno permissions are the main boundary.
- Scripts containing `import(`, `import` followed by whitespace, or `require(` are rejected.
- A script is limited to 65,536 bytes. A request body passed to it is cut at 1 MiB, and a reply body over 1 MiB fails the run.
- The process answers with one line of JSON, and the server refuses anything longer than 2.2 million characters before it parses it. The status, headers, body type and body size are all checked in the server.
- Reply headers are sanitised: invalid names and non-string values are dropped, and `set-cookie`, the two CORS `access-control-allow-*` headers and the headers that act on a whole origin (`alt-svc`, `clear-site-data`, `nel`, `report-to`, `service-worker-allowed`) are removed. So are the framing headers such as `content-length`, the sign-in headers such as `www-authenticate`, and `refresh`. More than 50 headers, or 16,384 characters of them, fail the run.

**Timeouts.** A 5-second timer inside the process stops scripts that await. A script that never yields cannot be stopped by that timer, so the server also kills the process after 10 seconds.

**Concurrency.** Each server instance runs at most 20 scripts at once. A webhook that arrives when every place is taken gets status 503 with `Retry-After: 3`, and is still logged. A script keeps its place until its process has ended. On one CPU an instance runs about 40 short scripts a second.

**Memory.** One script can use a 64 MiB heap. A script that goes over stops its own process, and the server keeps answering. Memory outside the heap, such as typed arrays, has no limit of its own. When it fills the container, the Linux kernel ends a script before the server.

**Failures.** If a script fails or times out, the caller receives status 500 with `{"error":"Script execution failed"}`. The endpoint's default reply is not used. It applies only when the endpoint has no script.

### HTTP Security Headers

Configured in `firebase.json` and applied by Firebase Hosting:

| Header                    | Value                                                          | Purpose                           |
|---------------------------|----------------------------------------------------------------|-----------------------------------|
| X-Content-Type-Options    | `nosniff`                                                      | Prevents MIME type sniffing       |
| X-Frame-Options           | `DENY`                                                         | Prevents clickjacking             |
| X-XSS-Protection          | `1; mode=block`                                                | Browser XSS filter                |
| Referrer-Policy           | `strict-origin-when-cross-origin`                              | Controls referrer information     |
| Permissions-Policy        | Disables geolocation, microphone, camera                       | Restricts browser APIs            |
| Content-Security-Policy   | Scripts from `'self'` and `https://apis.google.com` only       | Restricts what the page can load  |
| Strict-Transport-Security | `max-age=63072000; includeSubDomains; preload`                 | Forces HTTPS                      |

The Deno server adds its own security headers to every response, including `X-Content-Type-Options`, `X-Frame-Options`, `Strict-Transport-Security` and `Cache-Control: no-store`.

Every reply under `/w/` also carries `Content-Security-Policy: sandbox`, set after the script's own headers. A browser that opens a webhook address shows HTML without running its scripts or forms, and treats the page as a separate origin from the app. API clients ignore the header, so an endpoint can still return any content type.

### API Server Security

- **CORS** applies to `/api/*`. Allowed origins come from `ALLOWED_ORIGINS`. The default is `http://localhost:5173` and `http://localhost:3000`.
- **Token verification.** `/api/auth/me`, `/api/auth/seed`, `/api/endpoints/*` and `/api/reports/*` require a Firebase ID token. The server checks its RS256 signature against Google's certificates, then the expiry, issuer, audience and subject.
- **Webhook receiver** (`/w/*`) is intentionally public -- it must accept requests from any external system. It is limited to 100 requests a minute per endpoint, the owner's daily limit, and 1 MiB per body.
- **Body size.** Every request body, on `/api/*` and `/w/*`, is limited to 1 MiB. The server counts the bytes as they arrive and stops reading past the limit, so a request that does not declare its length cannot fill the memory.
- **Internal routes** (`/api/internal/*`) need an OIDC token from the scheduler's service account. The server checks the signature, issuer, audience (`INTERNAL_OIDC_AUDIENCE`) and email (`INTERNAL_SCHEDULER_EMAIL`). If either variable is empty, every token is rejected. When `K_SERVICE` is not set (local development), the routes accept every request.
- **Email link route** sends at most one link per address every 60 seconds.

---

## Known Limits

- **A new guest account starts with new limits.** Anonymous accounts are free to create, so the guest limits hold for one account, not for one person.
- **Scripts share the memory of the instance.** When many large scripts fill it, the Linux kernel ends scripts before the server. This was tested in a 512 MiB container, not on Cloud Run.
- **The script cap is shared.** All endpoints on an instance use the same 20 places, so one busy endpoint can take them from the others.
- **Rate limits are per server instance.** The webhook limit, the reporting spacing and the email-link limit are held in memory on each Cloud Run instance.
- **Counters are not maintained.** Nothing increments `totalExecutions`. The dashboard card for an endpoint shows `totalExecutions`.
- **End-to-end tests do not run in CI.** See the [Scripts Reference](#scripts-reference).

---

## Project Structure

```
hooklab/
  README.MD                        # This file
  package.json                     # Root scripts (emulators + test orchestration)
  deno.json                        # Deno tasks (dev, check, lint, fmt, server tests)
  firebase.json                    # Hosting headers and rewrites, emulators, Firestore config
  firestore.rules                  # Firestore security rules
  firestore.indexes.json           # Firestore composite indexes
  .firebaserc                      # Default Firebase project
  Dockerfile                       # Deno API server container for Cloud Run

  client/                          # React frontend
    package.json                   #   Frontend dependencies and scripts
    vite.config.ts                 #   Vite + Vitest configuration
    vitest.setup.ts                #   Test setup file
    playwright.config.ts           #   Playwright configuration (ui and integration projects)
    eslint.config.js               #   ESLint configuration
    .env.development               #   Dev environment (emulator mode)
    .env.production                #   Production Firebase config
    e2e/                           #   Playwright end-to-end tests
      integration/                 #     API and webhook flow tests against the Deno server
      fixtures/                    #     Emulator helpers and test fixtures
      helpers/                     #     API client for tests
      pages/                       #     Page objects
    src/
      App.tsx                      #   Router, auth provider, route guards
      main.tsx                     #   Entry point
      context/
        AuthContext.tsx            #   Firebase auth state, sign-in methods, guest upgrade
      hooks/                       #   Data hooks (endpoints, executions, reports, clipboard)
      lib/
        firebase-init.ts           #   Firebase SDK initialization + emulator wiring
        firestore.ts               #   Firestore CRUD and real-time listeners (endpoints, users, executions)
        api.ts                     #   Client for the Deno API (request-log deletion, seeding, reports)
        chat-store.ts              #   Reporting chat conversations in Firestore
        format.ts                  #   Formatting and cURL / fetch export helpers
        url.ts                     #   Webhook URL helper
      pages/
        landing/
          LandingPage.tsx          #   Marketing / call-to-action page
        auth/
          AuthPage.tsx             #   Sign-in page (Google, email and password, email link, guest)
        dashboard/
          DashboardPage.tsx        #   Endpoint listing with search and filters
          EndpointDetail.tsx       #   Request inspector (headers, body, query, response)
          ScriptEditor.tsx         #   JavaScript editor with API reference and test runner
          ReportsPage.tsx          #   Reporting chat
      components/
        dashboard/                 #   Create and delete endpoint dialogs
        endpoint/                  #   Inspector pieces (tabs, edit panel, export menu)
        layout/                    #   Dashboard layout
        script/                    #   Script reference panel
        ui/                        #   Reusable UI primitives (shadcn/ui style)
        webhook/                   #   Domain-specific components (cards, filters, header, footer)
      styles/                      #   Global styles and design tokens
      __tests__/                   #   Client tests, including the Firestore rules tests

  server/                          # Deno API server
    main.ts                        #   Server entry point (Hono app)
    config.ts                      #   Environment variables, limits and constants
    types.ts                       #   Shared types
    deno.json                      #   Deno configuration and imports
    routes/
      auth.ts                      #   Session lookup and guest demo-data seeding
      email-auth.ts                #   Passwordless email link
      endpoints.ts                 #   Endpoint CRUD + request log endpoints
      webhooks.ts                  #   Webhook receiver (catch-all handler)
      reports.ts                   #   Reporting chat
      internal.ts                  #   Scheduled cleanup and aggregation (OIDC-verified)
    middleware/
      auth.ts                      #   Firebase ID token verification
    services/
      firebase-admin.ts            #   Firestore REST client and access token
      bigquery.ts                  #   BigQuery queries and execution streaming
      gemini.ts                    #   Vertex AI calls and the reporting prompt
      report-quota.ts              #   Daily reporting quota
      script-runner.ts             #   Starts and stops script processes
      errors.ts                    #   Error classes
    templates/
      sign-in-email.ts             #   Email link message
    utils/                         #   JWT and certificate checks, validators, sanitizers, SQL assembler, quota, CSV
    workers/
      run-script.sh                #   Starts a script process with its limits
      script-process.ts            #   Runs one user script

  diagrams/                        # Mermaid sources and SVG renders
  specs/                           # Numbered design documents (001-024)

  .devcontainer/                   # Development container
    devcontainer.json              #   Container features, ports, VS Code extensions
    docker-compose.yml             #   Service definition (app + volumes)
    Dockerfile                     #   Dev container base image
    post-create.sh                 #   One-time setup (dependencies, shell config, aliases)

  .github/workflows/               # CI/CD workflows
    ci.yml                         #   Typecheck, unit and rules tests, builds
    cd.yml                         #   Build, staging, production, smoke test
```

---

## Scripts Reference

### Development

| Command                                                   | Description                                                       |
|-----------------------------------------------------------|-------------------------------------------------------------------|
| `npm start`                                               | Start the Firebase emulators and the Vite dev server               |
| `deno task dev:server`                                    | Start the Deno API server on port 3000 against the emulators       |
| `npm run serve`                                           | Start the Firebase emulators only (no Vite)                        |
| `npm run build`                                           | Production build to `client/dist/`                                 |
| `npm run install:all`                                     | Install root and client dependencies                               |
| `deno task check`                                         | Type-check the server                                              |
| `deno task lint`                                          | Lint the server                                                    |
| `deno task fmt`                                           | Check server formatting                                            |
| `devcontainer up`                                         | Start development container                                        |
| `devcontainer exec claude --dangerously-skip-permissions` | Run Claude Code in the container                                   |

### Testing

| Command                           | Description                                                                                                     |
|-----------------------------------|-----------------------------------------------------------------------------------------------------------------|
| `npm test`                        | Run the client Vitest suite (including the Firestore rules tests) and every server Deno test inside a Firestore emulator |
| `npm run test:rules`              | Run the Firestore security rules tests only, inside a Firestore emulator                                         |
| `npm run test:watch`              | Run client tests in watch mode inside a Firestore emulator                                                       |
| `npm run test:coverage`           | Generate a client coverage report inside a Firestore emulator                                                    |
| `deno task test:server`           | Run the server tests that need no emulator (all server tests except `routes/__tests__/seed-fix.test.ts`)         |
| `deno task test:server:emulator`  | Run `routes/__tests__/seed-fix.test.ts`, the one server test that needs a Firestore emulator on port 8080        |
| `cd client && npm test`           | Run the client unit tests directly; the rules tests in that run need a Firestore emulator                        |
| `cd client && npm run test:watch` | Run client tests in watch mode                                                                                   |
| `cd client && npm run test:e2e`   | Run the Playwright end-to-end tests (also `test:e2e:ui` and `test:e2e:headed`)                                   |

The end-to-end tests need the Auth (9099) and Firestore (8080) emulators and the Deno API server on port 3000 running first. Playwright starts the Vite dev server itself.

**Tests in CI.** `.github/workflows/ci.yml` runs `npm test` in a job named "Unit & Rules Tests" on every pull request to `main` or `master`. The build jobs wait for it, and CD runs CI before every deploy. The Playwright end-to-end job is still switched off in CI because it needs the Auth emulator, the API server and seeded data. No end-to-end test runs in CI.

### Client Scripts

Run from `client/`.

| Command                | Description                                  |
|------------------------|----------------------------------------------|
| `npm run dev`          | Start the Vite dev server                    |
| `npm run build`        | Type-check and build to `client/dist/`       |
| `npm run preview`      | Preview the production build                 |
| `npm run lint`         | Lint `src/` with ESLint                      |
| `npm run lint:fix`     | Lint and fix                                 |
| `npm run format`       | Format `src/` with Prettier                  |
| `npm run format:check` | Check formatting                             |

### Shell Aliases (DevContainer)

| Alias          | Command                                |
|----------------|----------------------------------------|
| `dev-client`   | Start Vite dev server                  |
| `dev-server`   | Start Deno API server                  |
| `fb-emulators` | Start Firebase emulators               |
| `install-all`  | Install root and client dependencies   |

---

## Firebase Setup

### Local Development (Emulators)

No Firebase project is needed for local development. The app uses the `demo-webhook` project ID with Firebase emulators.

1. Install dependencies, which includes the Firebase CLI:

   ```bash
   npm run install:all
   ```

2. Start the emulators:

   ```bash
   npm run serve
   ```

   The client is pre-configured to connect to emulators when `VITE_FIREBASE_USE_EMULATORS=true` (set in `client/.env.development`).

### Production Firebase Project

1. Create a Firebase project at [console.firebase.google.com](https://console.firebase.google.com).

2. Enable the following services:
   - **Authentication** -- enable the Google, Anonymous, Email/Password and Email link providers
   - **Cloud Firestore** -- create a database named `hooklab` (production mode)
   - **Hosting** -- create a site named `hooklab`

3. Update `.firebaserc` with your project ID:

   ```json
   {
     "projects": {
       "default": "your-project"
     }
   }
   ```

4. Copy and fill in production environment variables:

   ```bash
   cp client/.env.production client/.env.production.local
   ```

   Update the values from your Firebase project settings (Project Settings > General > Your apps > Web app).

5. Deploy Firestore rules and indexes:

   ```bash
   firebase deploy --only firestore --project your-project
   ```

The Deno API server runs on Cloud Run, not on Firebase. See [Deployment](#deployment).

---

## Deployment

### Docker (Cloud Run)

The Deno API server is packaged as a Docker container for Cloud Run:

```bash
# Build the container
docker build -t hooklab-api .

# Run locally
docker run -p 8080:8080 hooklab-api
```

The `Dockerfile` runs Deno as the non-root `deno` user with limited permissions:
- `--allow-net` -- serve HTTP requests and call Google APIs
- `--allow-env` -- read PORT and configuration
- `--allow-read=/app` -- load server source files only
- `--allow-run=/app/server/workers/run-script.sh` -- start the process that runs a user script, and no other program

### CI/CD (GitHub Actions)

- **CI** (`.github/workflows/ci.yml`) runs on pull requests to `main` or `master`: type-checks the client and server, runs `npm test`, builds the client, and builds the server image without pushing it.
- **CD** (`.github/workflows/cd.yml`) runs on a push to `main` or `master`, or by manual dispatch. It runs CI first, then builds and pushes the server image to Artifact Registry. It then deploys to staging (a Cloud Run revision tagged `staging` with no traffic, and a Firebase Hosting preview channel). On `main` or `master` it then promotes the image to Cloud Run, deploys Firestore rules and indexes and Firebase Hosting, and tags the release. A final smoke test fails the pipeline unless the site and `/api/health` return 200.
- CD signs in to Google Cloud with Workload Identity Federation, so no service account key is stored.

### Infrastructure

This repository holds no Terraform. The infrastructure is defined in the separate public repository [poly-glot/firebase-cloud](https://github.com/poly-glot/firebase-cloud), in `terraform/apps/hooklab.tf`.

### Scheduled jobs

The server exposes two internal routes, both verified with an OIDC token:

- `POST /api/internal/cleanup` deletes executions older than 30 days and the webhook counts of earlier days.
- `POST /api/internal/aggregate` reads up to 10,000 of today's executions and writes one `analytics/{YYYYMMDD}` document.

The schedule that calls them is not defined in this repository.

### Production Checklist

Before deploying to production, verify:

- [ ] Firebase Auth providers enabled (Google, Anonymous, Email/Password, Email link)
- [ ] Firestore rules deployed from `firestore.rules`
- [ ] Cloud Run service `hooklab-api` deployed with the correct environment variables
- [ ] `ALLOWED_ORIGINS` includes the production origin
- [ ] `INTERNAL_OIDC_AUDIENCE` and `INTERNAL_SCHEDULER_EMAIL` set, and the scheduler calling the internal routes
- [ ] `RESEND_API_KEY` set for the email link
- [ ] BigQuery dataset and table for the reporting chat exist (this repository holds no table definition)
- [ ] Firebase Hosting headers configured in `firebase.json`
- [ ] Custom domain DNS records in place
- [ ] `client/.env.production` populated with real Firebase config

---

## Environment Variables

### Client (`client/.env.development` and `client/.env.production`)

| Variable | Development default | Description |
|----------|---------------------|-------------|
| `VITE_FIREBASE_API_KEY` | `demo-key` | Firebase API key |
| `VITE_FIREBASE_AUTH_DOMAIN` | `localhost` | Firebase auth domain |
| `VITE_FIREBASE_PROJECT_ID` | `demo-webhook` | Firebase project ID |
| `VITE_FIREBASE_STORAGE_BUCKET` | -- | Firebase storage bucket (production file only) |
| `VITE_FIREBASE_MESSAGING_SENDER_ID` | -- | FCM sender ID (production file only) |
| `VITE_FIREBASE_APP_ID` | -- | Firebase app ID (production file only) |
| `VITE_FIREBASE_USE_EMULATORS` | `true` | Connect to local Firebase emulators |

### Server

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` (dev) / `8080` (Docker) | HTTP server port |
| `GCP_PROJECT` | `demo-webhook` | Project ID (`GCLOUD_PROJECT` and `FIREBASE_PROJECT_ID` also work) |
| `FIRESTORE_DB` | `hooklab` | Firestore database name |
| `FIRESTORE_EMULATOR_HOST` | -- | Use the Firestore emulator (also switches the reporting chat to its local fallback) |
| `FIREBASE_AUTH_EMULATOR_HOST` | -- | Accept unsigned emulator tokens |
| `ALLOWED_ORIGINS` | `http://localhost:5173,http://localhost:3000` | Comma-separated CORS origins |
| `K_SERVICE` | -- | Set by Cloud Run; turns on OIDC checks for internal routes |
| `INTERNAL_OIDC_AUDIENCE` | -- | Expected audience of scheduler tokens |
| `INTERNAL_SCHEDULER_EMAIL` | -- | Expected service-account email of scheduler tokens |
| `RESEND_API_KEY` | -- | Resend key for the email link |
| `FROM_EMAIL` | `noreply@junaid.guru` | Sender address for the email link |
| `APP_DOMAIN` | `hooklab.junaid.guru` | Domain used in the sign-in link |
| `BQ_DATASET` / `BQ_TABLE` | `hooklab` / `executions` | BigQuery table for the reporting chat |
| `GEMINI_MODEL` | `gemini-2.0-flash` | Vertex AI model |
| `VERTEX_AI_LOCATION` | `europe-west2` | Vertex AI region |
| `LOCAL_LLM_URL` | -- | Route model calls to a local OpenAI-compatible server (development only) |

---

## DevContainer

The project includes a development container for consistent environments.

### What is included

- **Deno** runtime
- **Node.js 22** + npm
- **Java 21** (for Firebase emulators)
- **Playwright** Chromium
- **Google Cloud CLI**
- **GitHub CLI**
- **Docker-outside-of-Docker** (for container tooling)
- **Claude Code** (AI assistant)

The Firebase CLI comes from the root dev dependencies, installed by the post-create script.

### VS Code Extensions (auto-installed)

| Extension | Purpose |
|-----------|---------|
| Deno | Deno language support for `server/` |
| Prettier | Code formatting |
| ESLint | JavaScript/TypeScript linting |
| Docker | Dockerfile support |
| VSFire | Firebase rules syntax highlighting |
| Tailwind CSS | Tailwind class support |
| Playwright | Run and debug Playwright tests |

### Getting Started with DevContainer

```bash
# Start the container
devcontainer up

# Open a shell
devcontainer exec bash

# Or run Claude Code directly
devcontainer exec claude --dangerously-skip-permissions
```

The container automatically:
1. Installs npm dependencies (root and client) in parallel
2. Configures shell aliases for common tasks
3. Sets up git with safe directory and useful aliases
4. Forwards the API, Vite and emulator ports

---

## Contributing

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/your-feature`
3. Make your changes and commit with conventional commit messages
4. Ensure all checks pass: `npm test`
5. Push to your fork and open a Pull Request

**Requirements:**

- All tests must pass
- Firestore security rules tests must pass
- TypeScript must compile without errors

---

## License

See [LICENSE](LICENSE).
