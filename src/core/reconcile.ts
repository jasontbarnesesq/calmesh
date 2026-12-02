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

export interface CopyMapping {
  key: string;
  targetId: string;
  digest: string;
}

export type CopyOperation =
  | { kind: "create"; key: string; event: EventCopy; digest: string }
  | { kind: "update"; key: string; targetId: string; event: EventCopy; digest: string }
  | { kind: "delete"; key: string; targetId: string };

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

/** Plans a single directed route. Missing source rows are never treated as cancellations. */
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
  const keyFor = (event: Pick<CanonicalEvent, "id" | "occurrence">) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          rule.id,
          source.account,
          source.calendar,
          event.id,
          event.occurrence ?? null,
          target.account,
          target.calendar,
        ]),
      )
      .digest("hex");
  const operations: CopyOperation[] = [];
  const seen = new Set<string>();
  for (const event of [
    ...cancelled.map((entry) => ({ ...entry, status: "cancelled" as const })),
    ...events,
  ]) {
    const key = keyFor(event);
    if (seen.has(key)) throw new Error("Duplicate source event in route input");
    seen.add(key);
    const mapping = mappingByKey.get(key);
    if (!("time" in event) || managedSourceIds.has(event.id) || !shouldCopy(rule, event)) {
      if (mapping) operations.push({ kind: "delete", key, targetId: mapping.targetId });
      continue;
    }
    const copy = projectEvent(rule, event);
    const digest = createHash("sha256").update(JSON.stringify(copy)).digest("hex");
    if (!mapping) operations.push({ kind: "create", key, event: copy, digest });
    else if (mapping.digest !== digest) {
      operations.push({ kind: "update", key, targetId: mapping.targetId, event: copy, digest });
    }
  }
  return operations;
}
