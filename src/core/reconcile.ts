import { createHash } from "node:crypto";
import type { RuleConfig } from "../config/schema.js";

export type CalendarRef = RuleConfig["from"][number];

export type EventTime =
  | { kind: "date"; start: string; end: string }
  | { kind: "instant"; start: string; end: string; timeZone: string };

export interface EventCopy {
  time: EventTime;
  title: string;
  availability: "free" | "busy" | "tentative" | "out-of-office";
  visibility: "default" | "private" | "public";
  description?: string;
  location?: string;
  attendees?: readonly string[];
  recurrence?: {
    rule: string;
    excluded: readonly string[];
  };
}

export interface CanonicalEvent extends EventCopy {
  id: string;
  occurrence?: string;
  status?: "confirmed" | "tentative" | "cancelled";
  response?: "accepted" | "tentative" | "declined" | "pending";
  copyMarker?: string;
}

/** Where a copy came from, so it can be removed once its source event is gone. */
export interface CopyOrigin {
  /** Hash of the rule, source calendar and destination calendar. */
  route: string;
  /** Hash of the source event id; shared by every occurrence of a series. */
  source: string;
  /** Event time when last copied: UTC instants, or YYYY-MM-DD for all-day events. */
  start: string;
  end: string;
}

export interface CopyMapping {
  key: string;
  targetId: string;
  digest: string;
  origin: CopyOrigin;
}

/** What a connector read from a source calendar for the sync window. */
export interface SourceView {
  events: CanonicalEvent[];
  /** Entries that exist but could not be read. */
  skipped: number;
  /** Ids of those entries. Their copies must not be treated as orphaned. */
  unreadable: string[];
  /** False when an unreadable entry had no id, so absence of an event proves nothing. */
  complete: boolean;
}

export type CopyOperation =
  | { kind: "create"; key: string; event: EventCopy; digest: string; origin: CopyOrigin }
  | {
      kind: "update";
      key: string;
      targetId: string;
      event: EventCopy;
      digest: string;
      origin: CopyOrigin;
    }
  | { kind: "delete"; key: string; targetId: string };

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Derives the stable hashes for one directed route. */
function routeIds(rule: RuleConfig, source: CalendarRef, target: CalendarRef) {
  const route = [rule.id, source.account, source.calendar, target.account, target.calendar];
  return {
    route: hash(route),
    source: (id: string) => hash([...route, id]),
    key: (event: Pick<CanonicalEvent, "id" | "occurrence">) =>
      hash([
        rule.id,
        source.account,
        source.calendar,
        event.id,
        event.occurrence ?? null,
        target.account,
        target.calendar,
      ]),
  };
}

function projectEvent(rule: RuleConfig, event: CanonicalEvent): EventCopy {
  const projected: EventCopy = {
    time:
      event.time.kind === "date"
        ? { kind: "date", start: event.time.start, end: event.time.end }
        : {
            kind: "instant",
            start: new Date(event.time.start).toISOString(),
            end: new Date(event.time.end).toISOString(),
            timeZone: event.time.timeZone,
          },
    title: rule.privacy === "busy" ? rule.busyTitle : event.title,
    availability: event.availability,
    visibility: event.visibility,
  };
  if (event.recurrence) {
    projected.recurrence = {
      rule: event.recurrence.rule,
      excluded: [...new Set(event.recurrence.excluded)].sort(),
    };
  }
  if (rule.privacy === "full") {
    if (event.description !== undefined) projected.description = event.description;
    if (event.location !== undefined) projected.location = event.location;
    if (event.attendees !== undefined) projected.attendees = [...new Set(event.attendees)].sort();
  }
  return projected;
}

function shouldCopy(rule: RuleConfig, event: CanonicalEvent): boolean {
  const filters = rule.filters;
  const title = event.title.toLowerCase();
  return !(
    event.copyMarker !== undefined ||
    event.status === "cancelled" ||
    (filters.skipFree && event.availability === "free") ||
    (filters.skipPrivate && event.visibility === "private") ||
    (filters.skipDeclined && event.response === "declined") ||
    (filters.skipAllDay && event.time.kind === "date") ||
    filters.skipTitleContains.some((term) => title.includes(term.toLowerCase()))
  );
}

/**
 * Plans a single directed route from the events that were read. Missing source rows are
 * ignored here; see planCleanup.
 */
export function planRoute(input: {
  rule: RuleConfig;
  source: CalendarRef;
  target: CalendarRef;
  events: readonly CanonicalEvent[];
  cancelled: readonly Pick<CanonicalEvent, "id" | "occurrence">[];
  mappings: readonly CopyMapping[];
  managedSourceIds: ReadonlySet<string>;
}): CopyOperation[] {
  const { rule, source, target, events, cancelled, mappings, managedSourceIds } = input;
  if (!rule.enabled) return [];
  const includes = (refs: CalendarRef[], ref: CalendarRef) =>
    refs.some((entry) => entry.account === ref.account && entry.calendar === ref.calendar);
  if (!includes(rule.from, source) || !includes(rule.to, target)) {
    throw new Error("Calendar route does not belong to the sync rule");
  }
  const mappingByKey = new Map(mappings.map((mapping) => [mapping.key, mapping]));
  const ids = routeIds(rule, source, target);
  const operations: CopyOperation[] = [];
  const seen = new Set<string>();
  for (const event of [
    ...cancelled.map((entry) => ({ ...entry, status: "cancelled" as const })),
    ...events,
  ]) {
    const key = ids.key(event);
    if (seen.has(key)) throw new Error("Duplicate source event in route input");
    seen.add(key);
    const mapping = mappingByKey.get(key);
    if (!("time" in event) || managedSourceIds.has(event.id) || !shouldCopy(rule, event)) {
      if (mapping) operations.push({ kind: "delete", key, targetId: mapping.targetId });
      continue;
    }
    const copy = projectEvent(rule, event);
    const digest = hash(copy);
    const origin = {
      route: ids.route,
      source: ids.source(event.id),
      start: copy.time.start,
      end: copy.time.end,
    };
    if (!mapping) operations.push({ kind: "create", key, event: copy, digest, origin });
    else if (mapping.digest !== digest) {
      const { targetId } = mapping;
      operations.push({ kind: "update", key, targetId, event: copy, digest, origin });
    }
  }
  return operations;
}

/** Removals planned from missing events are held for review above this many source events... */
const MASS_DELETE_MIN = 5;
/** ...when they are also more than this share of the route's source events in the window. */
const MASS_DELETE_SHARE = 0.5;
/** All-day events have no time zone, so servers may disagree by up to this much at the edges. */
const ALL_DAY_MARGIN = 14 * 3_600_000;

/** True when a source read for this window must have returned an event at this time. */
function expectedInWindow(origin: CopyOrigin, window: { start: string; end: string }): boolean {
  const margin = origin.start.length === 10 ? ALL_DAY_MARGIN : 0;
  return (
    Date.parse(origin.end) - margin > Date.parse(window.start) &&
    Date.parse(origin.start) + margin < Date.parse(window.end)
  );
}

/**
 * Plans removal of copies whose source event was deleted, or moved out of the window.
 *
 * Only copies whose last known time is inside the window are considered: older ones drop out
 * of the read as time passes and stay as history. Nothing is removed on a guess: removals are
 * held when the read was incomplete, or when so many events vanished at once that the source
 * calendar was more likely misread or swapped than emptied.
 */
export function planCleanup(input: {
  rule: RuleConfig;
  source: CalendarRef;
  target: CalendarRef;
  view: SourceView;
  mappings: readonly CopyMapping[];
  window: { start: string; end: string };
  allowMassDelete?: boolean;
}): { operations: CopyOperation[]; held?: { count: number; reason: "incomplete" | "mass" } } {
  const { rule, source, target, view, mappings, window } = input;
  if (!rule.enabled) return { operations: [] };
  const ids = routeIds(rule, source, target);
  const seenKeys = new Set(view.events.map(ids.key));
  const seenSources = new Set(view.events.map((event) => ids.source(event.id)));
  const unreadable = new Set(view.unreadable.map(ids.source));

  const expected = mappings.filter(
    ({ origin }) => origin.route === ids.route && expectedInWindow(origin, window),
  );
  const missing = expected.filter(
    ({ key, origin }) => !seenKeys.has(key) && !unreadable.has(origin.source),
  );
  if (!missing.length) return { operations: [] };
  if (!view.complete) {
    return { operations: [], held: { count: missing.length, reason: "incomplete" } };
  }
  // Count source events, not occurrences, and only those with no trace left in the read:
  // retiming or deleting one long series is ordinary.
  const tracked = new Set(expected.map(({ origin }) => origin.source));
  const gone = new Set(
    missing.map(({ origin }) => origin.source).filter((id) => !seenSources.has(id)),
  );
  if (
    !input.allowMassDelete &&
    gone.size > MASS_DELETE_MIN &&
    gone.size > tracked.size * MASS_DELETE_SHARE
  ) {
    return { operations: [], held: { count: missing.length, reason: "mass" } };
  }
  return {
    operations: missing.map(({ key, targetId }) => ({ kind: "delete", key, targetId })),
  };
}
