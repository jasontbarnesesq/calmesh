import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileMappingStore } from "../src/state/mapping-store.js";
import { describe, expect, it } from "vitest";
import { configSchema } from "../src/config/schema.js";
import { planRoute, type CanonicalEvent } from "../src/core/reconcile.js";

const source = { account: "work", calendar: "primary" };
const target = { account: "personal", calendar: "primary" };
const rule = configSchema.parse({
  version: 1,
  accounts: [
    { id: "work", provider: "m365" },
    { id: "personal", provider: "google", email: "example@example.com" },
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
    const mappings = [{ key: created.key, digest: created.digest, targetId: "copy" }];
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
      const mappings = [{ key: created.key, digest: created.digest, targetId: "copy" }];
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
      mappings: operations.map((operation, index) => {
        if (operation.kind !== "create") throw new Error("Expected a create");
        return { key: operation.key, digest: operation.digest, targetId: "copy-" + index };
      }),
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
