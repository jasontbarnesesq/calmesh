/**
 * Wall-clock → UTC conversion for IANA time zones using the platform's Intl data.
 *
 * ical.js only knows zones whose VTIMEZONE is registered; an unknown TZID silently
 * becomes "floating" and is then read in the machine's local zone. Converting with
 * Intl avoids that and keeps results identical on a laptop and in GitHub Actions.
 */

export interface WallTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** True when the runtime recognizes `name` as an IANA zone (e.g. "America/Chicago"). */
export function isIanaZone(name: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(name)) return false;
  try {
    formatter(name);
    return true;
  } catch {
    return false;
  }
}

/** Offset of `timeZone` from UTC at instant `utcMs`, in milliseconds. */
function offsetAt(utcMs: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(utcMs))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Converts a wall-clock time in `timeZone` to a UTC epoch (ms).
 * Times inside a DST gap move forward; ambiguous times resolve to the earlier instant,
 * matching RFC 5545 §3.3.5 guidance.
 */
export function wallTimeToUtc(t: WallTime, timeZone: string): number {
  const naive = Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  const day = 86_400_000;
  // Offsets either side of any nearby transition (zones never change twice in 2 days).
  const before = offsetAt(naive - day, timeZone);
  const after = offsetAt(naive + day, timeZone);
  const valid = [...new Set([before, after])]
    .map((offset) => naive - offset)
    .filter((utc) => naive - offsetAt(utc, timeZone) === utc);
  if (valid.length) return Math.min(...valid); // ambiguous → earlier instant
  return naive - before; // in a DST gap → read with the pre-transition offset
}
