import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileMappingStore } from "../src/state/mapping-store.js";
import { describe, expect, it } from "vitest";
import { configSchema } from "../src/config/schema.js";
import {
  planCleanup,
  planRoute,
  type CanonicalEvent,
  type CopyMapping,
  type CopyOperation,
  type SourceView,
} from "../src/core/reconcile.js";

const source = { account: "work", calendar: "primary" };
const target = { account: "personal", calendar: "primary" };
const rule = configSchema.parse({
  version: 1,
  accounts: [
    { id: "work", provider: "m365" },
    { id: "personal", provider: "icloud" },
  ],
  rules: [{ id: "mirror", from: [source], to: [target] }],
}).rules[0]!;
const event: CanonicalEvent = {
  id: "one",
  title: "Private appointment",
  time: {
    kind: "instant",
    start: "2026-11-30T09:00:00-06:00",
    end: "2026-11-30T10:00:00-06:00",
    timeZone: "America/Chicago",
  },
  visibility: "private",
  availability: "busy",
  description: "Details",
  location: "Office",
  attendees: ["example@example.com"],
};
const input = {
  source,
  target,
  rule,
  events: [event],
  cancelled: [],
  mappings: [],
  managedSourceIds: new Set<string>(),
};

/** The mapping saved after a planned create is confirmed. */
function saved(operation: CopyOperation | undefined, targetId = "copy"): CopyMapping {
  if (operation?.kind !== "create") throw new Error("Expected a create");
  const { key, digest, origin } = operation;
  return { key, digest, origin, targetId };
}

describe("reconciliation", () => {
  it.each(["busy", "title", "full"] as const)("projects %s privacy", (privacy) => {
    const [operation] = planRoute({ ...input, rule: { ...rule, privacy } });
    expect(operation?.kind).toBe("create");
    if (operation?.kind !== "create") throw new Error("Expected a create");
    expect(operation.event.title).toBe(privacy === "busy" ? "Busy" : event.title);
    expect(operation.event.description).toBe(privacy === "full" ? event.description : undefined);
    expect(operation.event.attendees).toEqual(privacy === "full" ? event.attendees : undefined);
    expect(operation.event.location).toBe(privacy === "full" ? event.location : undefined);
  });

  it("plans updates and explicit deletes, and retains copies for omitted source rows", () => {
    const [created] = planRoute(input);
    if (created?.kind !== "create") throw new Error("Expected a create");
    const mappings = [saved(created)];
    expect(planRoute({ ...input, mappings })).toEqual([]);
    expect(planRoute({ ...input, mappings, events: [] })).toEqual([]);
    expect(
      planRoute({ ...input, mappings, events: [{ ...event, title: "New private title" }] }),
    ).toEqual([]);
    expect(
      planRoute({ ...input, mappings, rule: { ...rule, busyTitle: "Blocked" } })[0],
    ).toMatchObject({ kind: "update", targetId: "copy" });
    expect(planRoute({ ...input, mappings, events: [], cancelled: [{ id: event.id }] })).toEqual([
      { kind: "delete", key: created.key, targetId: "copy" },
    ]);
  });

  it("keeps local all-day dates and recurrence exceptions", () => {
    const time = { kind: "date", start: "2026-11-01", end: "2026-11-02" } as const;
    const recurrence = { rule: "FREQ=WEEKLY", excluded: ["2026-11-15", "2026-11-08"] };
    const [master, override] = planRoute({
      ...input,
      events: [
        { ...event, time, recurrence },
        { ...event, time, occurrence: "2026-11-08" },
      ],
    });
    expect(master).toMatchObject({
      event: {
        time,
        recurrence: { rule: recurrence.rule, excluded: [...recurrence.excluded].reverse() },
      },
    });
    expect(master?.key).not.toBe(override?.key);
  });

  it("normalizes timestamps and keeps the recurrence timezone", () => {
    expect(planRoute(input)[0]).toMatchObject({
      event: { time: { start: "2026-11-30T15:00:00.000Z", timeZone: "America/Chicago" } },
    });
  });

  it("filters both marked and known managed copies", () => {
    expect(planRoute({ ...input, events: [{ ...event, copyMarker: "marker" }] })).toEqual([]);
    expect(planRoute({ ...input, managedSourceIds: new Set([event.id]) })).toEqual([]);
  });

  it("rejects duplicate event rows", () => {
    expect(() => planRoute({ ...input, events: [event, event] })).toThrow("Duplicate source event");
  });
});

describe("route filters", () => {
  const cases: {
    name: string;
    change: Partial<CanonicalEvent>;
    filters?: Partial<typeof rule.filters>;
    copies: boolean;
  }[] = [
    { name: "free skipped", change: { availability: "free" }, copies: false },
    {
      name: "free included",
      change: { availability: "free" },
      filters: { skipFree: false },
      copies: true,
    },
    {
      name: "private skipped",
      change: { visibility: "private" },
      filters: { skipPrivate: true },
      copies: false,
    },
    { name: "private included", change: { visibility: "private" }, copies: true },
    { name: "declined skipped", change: { response: "declined" }, copies: false },
    {
      name: "declined included",
      change: { response: "declined" },
      filters: { skipDeclined: false },
      copies: true,
    },
    {
      name: "all-day skipped",
      change: { time: { kind: "date", start: "2026-11-01", end: "2026-11-02" } },
      filters: { skipAllDay: true },
      copies: false,
    },
    {
      name: "all-day included",
      change: { time: { kind: "date", start: "2026-11-01", end: "2026-11-02" } },
      copies: true,
    },
    {
      name: "title matched",
      change: { title: "CLIENT call" },
      filters: { skipTitleContains: ["client"] },
      copies: false,
    },
    {
      name: "title unmatched",
      change: { title: "Planning" },
      filters: { skipTitleContains: ["client"] },
      copies: true,
    },
    { name: "cancellation", change: { status: "cancelled" }, copies: false },
    { name: "marked copy", change: { copyMarker: "copy" }, copies: false },
  ];

  for (const { name, change, filters, copies } of cases) {
    it(name + " with no prior copy", () => {
      const changedRule = { ...rule, filters: { ...rule.filters, ...filters } };
      const operations = planRoute({
        ...input,
        rule: changedRule,
        events: [{ ...event, ...change }],
      });
      expect(operations.map(({ kind }) => kind)).toEqual(copies ? ["create"] : []);
    });

    it(name + " with a prior copy", () => {
      const baseline = { ...event, visibility: "default" as const };
      const [created] = planRoute({ ...input, events: [baseline] });
      if (created?.kind !== "create") throw new Error("Expected a create");
      const changedRule = { ...rule, filters: { ...rule.filters, ...filters } };
      const mappings = [saved(created)];
      const events = [{ ...baseline, ...change }];
      const operations = planRoute({ ...input, rule: changedRule, mappings, events });
      if (copies) {
        const changedProjection = change.availability || change.visibility || change.time;
        expect(operations.map(({ kind }) => kind)).toEqual(changedProjection ? ["update"] : []);
      } else {
        expect(operations).toEqual([{ kind: "delete", key: created.key, targetId: "copy" }]);
      }
    });
  }
});

it("replans against saved copies after a restart and cancels a single occurrence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calmesh-route-"));
  try {
    const path = join(directory, "mappings.json");
    const store = new FileMappingStore(path);
    const occurrence = "2026-12-07T15:00:00Z";
    const events = [{ ...event, occurrence }, event];
    const operations = planRoute({ ...input, events });
    await store.save({
      ...(await store.load()),
      mappings: operations.map((operation, index) => saved(operation, "copy-" + index)),
    });

    const { mappings } = await new FileMappingStore(path).load();
    expect(planRoute({ ...input, events, mappings })).toEqual([]);
    expect(
      planRoute({
        ...input,
        events: [event],
        mappings,
        cancelled: [{ id: event.id, occurrence }],
      }),
    ).toMatchObject([{ kind: "delete", targetId: "copy-0" }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("cleanup of copies whose source event is gone", () => {
  const window = { start: "2026-12-01T00:00:00Z", end: "2027-03-01T00:00:00Z" };
  const at = (id: string, start: string, end: string, occurrence?: string): CanonicalEvent => ({
    ...event,
    id,
    time: { kind: "instant", start, end, timeZone: "UTC" },
    ...(occurrence ? { occurrence } : {}),
  });
  const timed = (id: string, day = "2026-12-10") => at(id, day + "T15:00:00Z", day + "T16:00:00Z");
  const allDay = (id: string, start: string, end: string): CanonicalEvent => ({
    ...event,
    id,
    time: { kind: "date", start, end },
  });
  const copies = (events: CanonicalEvent[]) =>
    planRoute({ ...input, events }).map((operation, i) => saved(operation, "copy-" + i));
  const view = (events: CanonicalEvent[], extra: Partial<SourceView> = {}): SourceView => ({
    events,
    skipped: 0,
    unreadable: [],
    complete: true,
    ...extra,
  });
  const plan = (
    before: CanonicalEvent[],
    after: SourceView,
    extra: Partial<Parameters<typeof planCleanup>[0]> = {},
  ) =>
    planCleanup({ rule, source, target, view: after, mappings: copies(before), window, ...extra });
  const removed = (result: ReturnType<typeof planCleanup>) =>
    result.operations.map((o) => (o.kind === "delete" ? o.targetId : o.kind));
  const many = (n: number) => Array.from({ length: n }, (_, i) => timed("e" + i));

  it("removes only the missing event's copy", () => {
    expect(removed(plan([timed("a"), timed("b")], view([timed("a")])))).toEqual(["copy-1"]);
    expect(plan([timed("a")], view([timed("a")]))).toEqual({ operations: [] });
  });

  it("removes one deleted occurrence and keeps the rest of the series", () => {
    const first = at("s", "2026-12-07T15:00:00Z", "2026-12-07T16:00:00Z", "2026-12-07T15:00:00Z");
    const second = at("s", "2026-12-14T15:00:00Z", "2026-12-14T16:00:00Z", "2026-12-14T15:00:00Z");
    expect(removed(plan([first, second], view([first])))).toEqual(["copy-1"]);
  });

  it("keeps copies outside the window, where the read proves nothing", () => {
    const events = [
      timed("past", "2026-11-20"),
      timed("future", "2027-04-01"),
      at("ends-at-start", "2026-11-30T23:00:00Z", window.start),
      at("starts-at-end", window.end, "2027-03-01T01:00:00Z"),
    ];
    // Overlaps the window by minutes, so the read must have included it.
    const overlapping = at("overlap", "2026-11-30T23:00:00Z", "2026-12-01T00:30:00Z");
    expect(removed(plan([...events, overlapping], view([])))).toEqual(["copy-4"]);
    expect(removed(plan([allDay("day", "2026-12-24", "2026-12-26")], view([])))).toEqual([
      "copy-0",
    ]);
  });

  it("keeps all-day copies at the window edges, where time zones make the read ambiguous", () => {
    const events = [
      allDay("starting", "2026-12-01", "2026-12-02"),
      allDay("ending", "2027-03-01", "2027-03-02"),
      allDay("inside", "2026-12-02", "2026-12-03"),
    ];
    const midday = { start: "2026-12-01T18:00:00Z", end: "2027-03-01T06:00:00Z" };
    expect(removed(plan(events, view([]), { window: midday }))).toEqual(["copy-2"]);
  });

  it("keeps copies of events that exist but could not be read", () => {
    const result = plan([timed("a"), timed("b")], view([], { unreadable: ["a"], skipped: 1 }));
    expect(removed(result)).toEqual(["copy-1"]);
  });

  it("holds removals when an unidentified event could not be read", () => {
    expect(plan([timed("a")], view([], { complete: false, skipped: 1 }))).toEqual({
      operations: [],
      held: { count: 1, reason: "incomplete" },
    });
    expect(plan([timed("a")], view([timed("a")], { complete: false }))).toEqual({
      operations: [],
    });
  });

  it("holds a sudden mass disappearance unless allowed", () => {
    expect(plan(many(6), view([]))).toEqual({
      operations: [],
      held: { count: 6, reason: "mass" },
    });
    expect(removed(plan(many(6), view([]), { allowMassDelete: true }))).toHaveLength(6);
    expect(removed(plan(many(5), view([])))).toHaveLength(5);
    // Six of twelve is not more than half.
    expect(removed(plan(many(12), view(many(12).slice(6))))).toHaveLength(6);
  });

  it("does not hold a retimed or deleted long series", () => {
    const series = (hour: string) =>
      Array.from({ length: 20 }, (_, i) => {
        const day = "2026-12-" + String(i + 5).padStart(2, "0");
        const start = `${day}T${hour}:00:00Z`;
        return at("series", start, `${day}T${hour}:30:00Z`, start);
      });
    expect(removed(plan(series("15"), view(series("16"))))).toHaveLength(20);
    expect(removed(plan(series("15"), view([])))).toHaveLength(20);
  });

  it("never touches another route's copies or a disabled rule's", () => {
    const other = { account: "work", calendar: "second" };
    const twoSources = { ...rule, from: [source, other] };
    expect(plan([timed("a")], view([]), { rule: twoSources, source: other }).operations).toEqual(
      [],
    );
    expect(plan([timed("a")], view([]), { rule: { ...rule, enabled: false } }).operations).toEqual(
      [],
    );
  });
});
