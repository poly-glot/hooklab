/**
 * HTTP response sanitization utilities.
 *
 * Pure functions with no external dependencies.
 */

const SAFE_HEADER_NAME_PATTERN = /^[a-zA-Z0-9\-]+$/;

const BLOCKED_HEADERS = [
  "access-control-allow-credentials",
  "access-control-allow-origin",
  "alt-svc",
  "authentication-info",
  "clear-site-data",
  "connection",
  "content-length",
  "content-security-policy-report-only",
  "keep-alive",
  "nel",
  "proxy-authenticate",
  "proxy-authentication-info",
  "proxy-authorization",
  "proxy-connection",
  "refresh",
  "report-to",
  "service-worker-allowed",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "www-authenticate",
] as const;

const SENDABLE_HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

const MAX_HEADER_COUNT = 50;
const MAX_HEADER_NAME_LENGTH = 100;
const MAX_HEADER_VALUE_LENGTH = 8_192;
const MAX_HEADERS_LENGTH = 16_384;

const STATUS_CODE_MIN = 200;
const STATUS_CODE_MAX = 599;

export function exceedsHeaderLimits(headers: unknown): boolean {
  if (typeof headers !== "object" || headers === null) return false;

  const names = Object.keys(headers);
  if (names.length > MAX_HEADER_COUNT) return true;
  if (names.some((name) => name.length > MAX_HEADER_NAME_LENGTH)) return true;

  const values = Object.values(headers).map((value) =>
    typeof value === "string" ? value : ""
  );
  if (values.some((value) => value.length > MAX_HEADER_VALUE_LENGTH)) {
    return true;
  }

  return names.join("").length + values.join("").length > MAX_HEADERS_LENGTH;
}

/**
 * Validates and sanitizes HTTP response headers.
 *
 * Filters out unsafe header names, blocked headers, and non-string values.
 * Strips CRLF characters to prevent header injection attacks.
 *
 * @param headers - Raw headers object from user script
 * @returns Sanitized headers object with safe headers only
 */
export function sanitizeHeaders(
  headers: unknown,
): Record<string, string> {
  const defaultHeaders: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (
    typeof headers !== "object" || headers === null || Array.isArray(headers)
  ) {
    return defaultHeaders;
  }

  const entries = Object.entries(headers)
    .filter(([k, v]) => typeof k === "string" && typeof v === "string")
    .filter(([k]) => SAFE_HEADER_NAME_PATTERN.test(k))
    .filter(([k]) => !BLOCKED_HEADERS.includes(k.toLowerCase() as typeof BLOCKED_HEADERS[number]))
    .map(([k, v]) => [String(k), String(v).replace(/[\r\n]/g, "")])
    .filter(([, v]) => SENDABLE_HEADER_VALUE.test(v));

  return entries.length === 0 ? defaultHeaders : Object.fromEntries(entries);
}

/**
 * Validates and clamps HTTP status code to valid range.
 *
 * @param status - Status code to validate
 * @returns Clamped status code (200-599), or 200 if invalid
 */
export function sanitizeStatusCode(status: unknown): number {
  if (typeof status !== "number" || !Number.isInteger(status)) {
    return 200;
  }
  return Math.min(Math.max(status, STATUS_CODE_MIN), STATUS_CODE_MAX);
}

/**
 * Checks if a header name is blocked for security reasons.
 *
 * @param headerName - Header name to check (case-insensitive)
 * @returns true if header is blocked, false otherwise
 */
export function isHeaderBlocked(headerName: string): boolean {
  return BLOCKED_HEADERS.includes(headerName.toLowerCase() as typeof BLOCKED_HEADERS[number]);
}

/**
 * Checks if a header name contains only safe characters.
 *
 * @param headerName - Header name to check
 * @returns true if header name is safe, false otherwise
 */
export function isHeaderNameSafe(headerName: string): boolean {
  return SAFE_HEADER_NAME_PATTERN.test(headerName);
}
