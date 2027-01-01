# 022 - Quota and Rate Limiting

## Feature Name
User Quota Management

## Description
Limits on what one account can use, set by whether it is a guest or a registered account. The server enforces every limit. Clients cannot write any value that a limit depends on.

## User Stories
- As a platform operator, I want to limit guest user resources, so that the free tier is not abused.
- As a registered user, I want higher quotas than guests, so that I can use the platform for real work.
- As a user, I want clear feedback when I hit a quota limit, so that I know to upgrade or wait.

## Components Involved
- `server/config.ts` -- `MAX_ENDPOINTS`, `WEBHOOKS_PER_DAY`, `REPORT_QUOTAS`
- `server/routes/endpoints.ts` -- Endpoint limit
- `server/services/webhook-quota.ts` -- Daily webhook limit
- `server/services/report-quota.ts` -- Daily reporting limits (see [024](024-bigquery-gemini-reporting.md))
- `firestore.rules` -- Keeps clients away from the values the limits depend on

## Quota Tiers

| Resource | Guest (Anonymous) | Registered |
|----------|-------------------|------------|
| Endpoints | 10 | 50 |
| Webhooks per UTC day, all endpoints together | 100 | 10,000 |
| Webhooks per minute, for each endpoint | 100 | 100 |

## Enforcement Points

### Endpoint Limit
`POST /api/endpoints` counts the endpoints the user owns and refuses a new one at the limit with 429. The endpoint is written in the same commit as the user document, on the condition that the user document has not changed since before the count. When another request got there first, the commit fails and the server counts again, so requests that arrive together cannot pass the limit. After 10 lost attempts the reply is 503. Deleting an endpoint takes the same path, on the condition that the endpoint still exists and belongs to the user, so repeated deletes count once. Demo data takes the same path and fills only the places that are left. The tier comes from the verified token. `endpointCount` and `quotas` on the user document are not used, because clients could write them before the rules closed those fields.

### Daily Webhook Limit
`/w/:endpointId` reads `webhook_quotas/{userId}_{date}` and refuses the request with 429 at the limit. The server adds one through an atomic increment before the script runs and reads the new total from the reply. When the total is past the limit, it takes the one back and refuses the request, so webhooks that arrive together cannot pass the limit. The document is named after the UTC day, so a new day starts at zero without a reset job. The daily cleanup deletes the documents of earlier days.

A webhook has no token, so the tier comes from `isAnonymous` on the owner's user document. The rules stop a guest from setting it to `false`. When the field is missing, the guest limit applies.

### Daily Reporting Limits
Questions and scanned bytes are reserved the same way. A question is not given back when the model fails, because the call has been paid for. Bytes are reserved from the dry-run estimate, then corrected to what the query scanned, or given back when it fails. One request uses one day from start to end, so a correction made after midnight goes to the day that holds the reservation.

### Per-Minute Limit
Each server instance counts in memory, so the real limit grows with the number of instances.

## Business Rules
- Upgrading from guest to registered raises the limits as soon as the user document says so
- A refused webhook is not logged and does not count
- A webhook waits for its count to be written before its script runs

## Known Gaps
- The per-minute limit, the spacing between reporting questions and the email-link limit need a store shared by all instances
- A new guest account starts with new limits. Firebase App Check, or a limit by IP address in front of the service, is needed to hold one person to them

## Dependencies
- [001 - Authentication](001-authentication.md) -- User type determination

## Current Status
**Implemented** -- On the Deno server.
