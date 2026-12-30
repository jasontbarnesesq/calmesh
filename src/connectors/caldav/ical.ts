import ICAL from "ical.js";
import type { CanonicalEvent, EventTime, SourceView } from "../../core/reconcile.js";
import { isIanaZone, wallTimeToUtc } from "./timezone.js";

/** iCalendar property CalMesh stamps on every copy it writes (loop prevention). */
export const COPY_MARKER_PROPERTY = "x-calmesh-source";

/** UID of a CalMesh copy. Recognizable by itself in case a server drops the marker property. */
export function copyUid(key: string): string {
  return `calmesh-${key}`;
}

/** True when every event in an .ics resource has this UID (and there is at least one). */
export function hasUid(ics: string, uid: string): boolean {
  try {
    const events = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
    return events.length > 0 && events.every((e) => e.getFirstPropertyValue("uid") === uid);
  } catch {
    return false;
  }
}

const COPY_UID = /^calmesh-[0-9a-f]{64}$/;

export interface ParseOptions {
  windowStart: Date;
  windowEnd: Date;
  /** Email addresses that identify the calendar owner, for reading their RSVP. */
  ownerEmails?: readonly string[];
  /** Safety cap on generated occurrences per series. */
  maxOccurrences?: number;
}

/** `skipped` counts VEVENTs or occurrences not safe to read (floating times, bad data). */
export type ParseResult = SourceView;

/** Best-effort UIDs from text that is not valid iCalendar. */
function rawUids(ics: string): string[] {
  const unfolded = ics.replace(/\r?\n[ \t]/g, "");
  return [...unfolded.matchAll(/^UID(?:;[^:\r\n]*)?:(.+?)\r?$/gim)].map((m) =>
    m[1]!.replace(/\\([\\;,])/g, "$1"),
  );
}

type Instant = { ms: number; zone: string };
const DAY = 86_400_000;

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function dateString(t: ICAL.Time): string {
  return `${pad(t.year, 4)}-${pad(t.month)}-${pad(t.day)}`;
}

function dateMs(t: ICAL.Time): number {
  return Date.UTC(t.year, t.month - 1, t.day);
}

function tzidOf(prop: ICAL.Property | null): string | undefined {
  const value = prop?.getParameter("tzid");
  return typeof value === "string" && value ? value : undefined;
}

/** Resolves a DATE-TIME to a UTC instant, or null for floating/unknown zones. */
function resolveInstant(t: ICAL.Time, tzid: string | undefined): Instant | null {
  const wall = {
    year: t.year,
    month: t.month,
    day: t.day,
    hour: t.hour,
    minute: t.minute,
    second: t.second,
  };
  if (t.zone?.tzid === "UTC") {
    return { ms: Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second), zone: "UTC" };
  }
  if (tzid && isIanaZone(tzid)) return { ms: wallTimeToUtc(wall, tzid), zone: tzid };
  if (t.zone && t.zone.tzid !== "floating") {
    // Non-IANA TZID (e.g. "Central Standard Time") defined by a VTIMEZONE in this file.
    const u = t.convertToZone(ICAL.Timezone.utcTimezone);
    return { ms: Date.UTC(u.year, u.month - 1, u.day, u.hour, u.minute, u.second), zone: "UTC" };
  }
  return null;
}

function eventTime(
  start: ICAL.Time,
  end: ICAL.Time,
  startTz: string | undefined,
  endTz: string | undefined,
): EventTime | null {
  if (start.isDate) {
    if (!end.isDate) return null;
    const endMs = dateMs(end) > dateMs(start) ? dateMs(end) : dateMs(start) + DAY;
    return {
      kind: "date",
      start: dateString(start),
      end: new Date(endMs).toISOString().slice(0, 10),
    };
  }
  if (end.isDate) return null;
  const s = resolveInstant(start, startTz);
  const e = resolveInstant(end, endTz ?? startTz);
  if (!s || !e || e.ms < s.ms) return null;
  return {
    kind: "instant",
    start: new Date(s.ms).toISOString(),
    end: new Date(e.ms).toISOString(),
    timeZone: s.zone,
  };
}

function inWindow(time: EventTime, opts: ParseOptions): boolean {
  const start = Date.parse(time.kind === "date" ? time.start + "T00:00:00Z" : time.start);
  const end = Date.parse(time.kind === "date" ? time.end + "T00:00:00Z" : time.end);
  return start < opts.windowEnd.getTime() && end > opts.windowStart.getTime();
}

function occurrenceKey(t: ICAL.Time, tzid: string | undefined): string | null {
  if (t.isDate) return dateString(t);
  const i = resolveInstant(t, tzid);
  return i ? new Date(i.ms).toISOString() : null;
}

function text(c: ICAL.Component, name: string): string | undefined {
  const v = c.getFirstPropertyValue(name);
  return typeof v === "string" && v !== "" ? v : undefined;
}

function upper(c: ICAL.Component, name: string): string {
  return (text(c, name) ?? "").toUpperCase();
}

function mailto(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^mailto:(.+)$/i.exec(value.trim());
  return m ? m[1]!.toLowerCase() : undefined;
}

/** Copies the descriptive fields of a VEVENT (master or override) into a CanonicalEvent. */
function describe(
  c: ICAL.Component,
  base: Pick<CanonicalEvent, "id" | "time"> & { occurrence?: string },
  owners: ReadonlySet<string>,
): CanonicalEvent {
  const busyStatus = upper(c, "x-microsoft-cdo-busystatus");
  const status = upper(c, "status");
  const availability: CanonicalEvent["availability"] =
    busyStatus === "OOF"
      ? "out-of-office"
      : busyStatus === "FREE" || upper(c, "transp") === "TRANSPARENT"
        ? "free"
        : busyStatus === "TENTATIVE" || status === "TENTATIVE"
          ? "tentative"
          : "busy";
  const klass = upper(c, "class");

  const event: CanonicalEvent = {
    ...base,
    title: text(c, "summary") ?? "",
    availability,
    visibility: klass === "PRIVATE" || klass === "CONFIDENTIAL" ? "private" : "default",
  };
  if (status === "CANCELLED") event.status = "cancelled";
  else if (status === "TENTATIVE") event.status = "tentative";
  else if (status === "CONFIRMED") event.status = "confirmed";

  const description = text(c, "description");
  if (description !== undefined) event.description = description;
  const location = text(c, "location");
  if (location !== undefined) event.location = location;

  const attendees: string[] = [];
  for (const prop of c.getAllProperties("attendee")) {
    const email = mailto(prop.getFirstValue());
    if (!email) continue;
    attendees.push(email);
    if (owners.has(email)) {
      const partstat = String(prop.getParameter("partstat") ?? "").toUpperCase();
      event.response =
        partstat === "DECLINED"
          ? "declined"
          : partstat === "ACCEPTED"
            ? "accepted"
            : partstat === "TENTATIVE"
              ? "tentative"
              : "pending";
    }
  }
  if (attendees.length) event.attendees = attendees;

  const marker = text(c, COPY_MARKER_PROPERTY);
  if (marker !== undefined) event.copyMarker = marker;
  else if (COPY_UID.test(event.id)) event.copyMarker = event.id;
  return event;
}

/** Start/end of a VEVENT component, honouring DURATION and the all-day default. */
function ownTime(c: ICAL.Component): EventTime | null {
  const startProp = c.getFirstProperty("dtstart");
  if (!startProp) return null;
  const ev = new ICAL.Event(c);
  const startTz = tzidOf(startProp);
  return eventTime(
    ev.startDate,
    ev.endDate,
    startTz,
    tzidOf(c.getFirstProperty("dtend")) ?? startTz,
  );
}

/**
 * Parses one CalDAV calendar object (an .ics resource) into canonical events.
 * Recurring series are expanded into occurrences that overlap the window, with
 * overrides (RECURRENCE-ID) applied and EXDATEs removed.
 */
export function parseCalendarObject(ics: string, opts: ParseOptions): ParseResult {
  const owners = new Set((opts.ownerEmails ?? []).map((e) => e.toLowerCase()));
  const maxOccurrences = opts.maxOccurrences ?? 20_000;
  const result: ParseResult = { events: [], skipped: 0, unreadable: [], complete: true };
  const skip = (uid: string | undefined) => {
    result.skipped++;
    if (uid === undefined) result.complete = false;
    else result.unreadable.push(uid);
  };

  let root: ICAL.Component;
  try {
    root = new ICAL.Component(ICAL.parse(ics));
    // Empty or concatenated input parses without an error but isn't one calendar.
    if (root.name !== "vcalendar") throw new Error("Not a calendar");
  } catch {
    const uids = rawUids(ics);
    skip(uids[0]);
    result.unreadable.push(...uids.slice(1));
    return result;
  }

  // Register only non-IANA zones (IANA names are converted with Intl, see timezone.ts).
  const registered: string[] = [];
  for (const tz of root.getAllSubcomponents("vtimezone")) {
    const tzid = text(tz, "tzid");
    if (tzid && !isIanaZone(tzid) && !ICAL.TimezoneService.has(tzid)) {
      ICAL.TimezoneService.register(tz);
      registered.push(tzid);
    }
  }

  try {
    const byUid = new Map<string, ICAL.Component[]>();
    for (const vevent of root.getAllSubcomponents("vevent")) {
      const uid = text(vevent, "uid");
      if (!uid) {
        skip(undefined);
        continue;
      }
      byUid.set(uid, [...(byUid.get(uid) ?? []), vevent]);
    }

    for (const [uid, components] of byUid) {
      const masters = components.filter((c) => !c.hasProperty("recurrence-id"));
      const overrides = components.filter((c) => c.hasProperty("recurrence-id"));
      const master = masters[0];
      for (let extra = 1; extra < masters.length; extra++) skip(uid);

      if (!master || (!master.hasProperty("rrule") && !master.hasProperty("rdate"))) {
        // Single event, or an invitation to individual occurrences only.
        for (const c of master ? [master] : overrides) {
          const time = ownTime(c);
          if (!time) {
            skip(uid);
            continue;
          }
          if (!inWindow(time, opts)) continue;
          const base: Pick<CanonicalEvent, "id" | "time"> & { occurrence?: string } = {
            id: uid,
            time,
          };
          if (!master) {
            const rid = c.getFirstProperty("recurrence-id")!;
            const key = occurrenceKey(rid.getFirstValue() as ICAL.Time, tzidOf(rid));
            if (!key) {
              skip(uid);
              continue;
            }
            base.occurrence = key;
          }
          result.events.push(describe(c, base, owners));
        }
        continue;
      }

      const series = new ICAL.Event(master, { exceptions: overrides });
      const startTz = tzidOf(master.getFirstProperty("dtstart"));
      const endTz = tzidOf(master.getFirstProperty("dtend")) ?? startTz;
      const emitted = new Set<string>();
      const stopAfter = opts.windowEnd.getTime() + DAY;
      const iterator = series.iterator();
      let count = 0;
      for (let next = iterator.next(); next; next = iterator.next()) {
        if (++count > maxOccurrences) {
          skip(uid);
          break;
        }
        const key = occurrenceKey(next, startTz);
        if (!key) {
          skip(uid);
          break;
        }
        if (Date.parse(next.isDate ? key + "T00:00:00Z" : key) >= stopAfter) break;

        const details = series.getOccurrenceDetails(next);
        const isOverride = details.item !== series;
        const itemStart = isOverride
          ? tzidOf(details.item.component.getFirstProperty("dtstart"))
          : startTz;
        const itemEnd = isOverride
          ? (tzidOf(details.item.component.getFirstProperty("dtend")) ?? itemStart)
          : endTz;
        const time = eventTime(details.startDate, details.endDate, itemStart, itemEnd);
        emitted.add(key);
        if (!time) {
          skip(uid);
          continue;
        }
        if (!inWindow(time, opts)) continue;
        result.events.push(
          describe(details.item.component, { id: uid, occurrence: key, time }, owners),
        );
      }

      // Overrides moved into the window from an occurrence the loop never reached.
      for (const c of overrides) {
        const rid = c.getFirstProperty("recurrence-id")!;
        const key = occurrenceKey(rid.getFirstValue() as ICAL.Time, tzidOf(rid));
        if (key && emitted.has(key)) continue;
        const time = ownTime(c);
        if (!key || !time) {
          skip(uid);
          continue;
        }
        if (!inWindow(time, opts)) continue;
        result.events.push(describe(c, { id: uid, occurrence: key, time }, owners));
      }
    }
  } finally {
    for (const tzid of registered) ICAL.TimezoneService.remove(tzid);
  }
  return result;
}
