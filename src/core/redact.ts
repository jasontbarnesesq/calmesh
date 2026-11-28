/**
 * Redaction for anything that may be logged.
 *
 * GitHub Actions logs on a public repo are PUBLIC, so event content
 * (titles, descriptions, locations, attendees), emails and credentials
 * must never reach them. Log IDs as hashes and counts instead.
 */

export const REDACTED = "[REDACTED]";

/** Keys whose values are always removed (matched case-insensitively, ignoring _ and -). */
const SENSITIVE_KEYS = new Set(
  [
    // event content
    "title",
    "subject",
    "summary",
    "description",
    "body",
    "bodyPreview",
    "location",
    "locations",
    "attendees",
    "organizer",
    "notes",
    "ics",
    "icalendar",
    // people
    "email",
    "emailAddress",
    "name",
    "displayName",
    "username",
    "mailbox",
    // credentials
    "password",
    "passwd",
    "secret",
    "clientSecret",
    "token",
    "accessToken",
    "refreshToken",
    "idToken",
    "syncToken",
    "authorization",
    "cookie",
    "apiKey",
    "key",
  ].map(normalizeKey),
);

function normalizeKey(k: string): string {
  return k.replace(/[_-]/g, "").toLowerCase();
}

const STRING_SCRUBBERS: [RegExp, string][] = [
  // Bearer / Basic auth headers
  [/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, `$1 ${REDACTED}`],
  // JWT-shaped tokens
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, REDACTED],
  // Email addresses
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[EMAIL]"],
  // Secrets in query strings (?access_token=..., &code=...)
  [/([?&](?:access_token|refresh_token|code|client_secret|password)=)[^&\s]+/gi, `$1${REDACTED}`],
];

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(normalizeKey(key));
}

export function scrubString(value: string): string {
  return STRING_SCRUBBERS.reduce((s, [re, rep]) => s.replace(re, rep), value);
}

/** Deep-copy `value` with sensitive keys removed and strings scrubbed. Handles cycles. */
export function redact<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (typeof value === "string") return scrubString(value) as T;
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value) as T;

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      type: value.name,
      message: scrubString(value.message),
    };
    seen.set(value, out);
    if (value.stack) out.stack = scrubString(value.stack);
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) ? REDACTED : redact(v, seen);
    }
    return out as T;
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const v of value) out.push(redact(v, seen));
    return out as T;
  }

  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[k] = isSensitiveKey(k) ? REDACTED : redact(v, seen);
  }
  return out as T;
}
