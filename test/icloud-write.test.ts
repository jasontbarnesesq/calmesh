import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configSchema } from "../src/config/schema.js";
import { applyOperations, type CopyWriter } from "../src/core/apply.js";
import type { CopyOperation, EventCopy } from "../src/core/reconcile.js";
import { buildCopy } from "../src/connectors/caldav/build.js";
import { CalDavClient } from "../src/connectors/caldav/client.js";
import { parseCalendarObject } from "../src/connectors/caldav/ical.js";
import { ICloudCopyWriter } from "../src/connectors/icloud.js";
import { FileMappingStore } from "../src/state/mapping-store.js";
import { formatResult, syncRules } from "../src/cli/sync.js";
import { writableServer } from "./fixtures/icloud-store.js";

const KEY = "a".repeat(64);
const NAME = `calmesh-${KEY}.ics`;
const TARGET = `ABC-WORK/${NAME}`;
const now = new Date("2026-12-01T00:00:00Z");
const copy: EventCopy = {
  title: "Busy",
  availability: "busy",
  visibility: "default",
  time: {
    kind: "instant",
    start: "2026-12-10T15:00:00.000Z",
    end: "2026-12-10T16:00:00.000Z",
    timeZone: "America/Chicago",
  },
};
const later: EventCopy = {
  ...copy,
  time: {
    kind: "instant",
    start: "2026-12-10T17:00:00.000Z",
    end: "2026-12-10T18:00:00.000Z",
    timeZone: "America/Chicago",
  },
};
const window = { windowStart: now, windowEnd: new Date("2027-01-01T00:00:00Z") };
const foreign = (key: string) => buildCopy(key, copy, now).replace(/^UID:.*$/m, "UID:someone-else");

let dir: string;
let store: FileMappingStore;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "calmesh-"));
  store = new FileMappingStore(join(dir, "mappings.json"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

describe("buildCopy", () => {
  it("round-trips through the parser and is recognized as a copy", () => {
    const tricky: EventCopy = {
      ...copy,
      title: "Busy; a, b \\ c\nline two " + "é".repeat(80),
      availability: "out-of-office",
      visibility: "private",
      location: "Room 1, Floor 2",
    };
    const ics = buildCopy(KEY, tricky, now);
    for (const line of ics.split("\r\n"))
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
    expect(parseCalendarObject(ics, window).events).toEqual([
      expect.objectContaining({
        ...tricky,
        time: { ...tricky.time, timeZone: "UTC" },
        copyMarker: KEY,
      }),
    ]);
  });

  it("writes all-day events as dates, and free/tentative availability", () => {
    const time = { kind: "date", start: "2026-12-24", end: "2026-12-26" } as const;
    const ics = buildCopy(KEY, { ...copy, time, availability: "free" }, now);
    expect(ics).toContain("DTSTART;VALUE=DATE:20261224");
    expect(parseCalendarObject(ics, window).events[0]).toMatchObject({
      time,
      availability: "free",
    });
    const tentative = buildCopy(KEY, { ...copy, availability: "tentative" }, now);
    expect(parseCalendarObject(tentative, window).events[0]!.availability).toBe("tentative");
  });

  it("never writes attendees, so the server cannot send invitations", () => {
    const ics = buildCopy(KEY, { ...copy, attendees: ["client@example.com"] }, now);
    expect(ics).not.toMatch(/ATTENDEE|ORGANIZER|client@example\.com/);
  });

  it("is still recognized as a copy if the server drops the marker property", () => {
    const ics = buildCopy(KEY, copy, now).replace(/X-CALMESH-SOURCE:[\s\S]*?\r\n(?! )/, "");
    expect(ics).not.toContain("X-CALMESH-SOURCE");
    expect(parseCalendarObject(ics, window).events[0]!.copyMarker).toBe(`calmesh-${KEY}`);
  });
});

describe("ICloudCopyWriter", () => {
  async function setup() {
    const server = writableServer();
    const client = new CalDavClient({
      serverUrl: "https://caldav.icloud.com/",
      username: "me@icloud.com",
      password: "abcd-efgh-ijkl-mnop",
      fetch: server.fetchImpl,
      sleep: async () => {},
    });
    const writer = new ICloudCopyWriter(client, await client.findCalendar("ABC-WORK"), () => now);
    return { server, writer };
  }

  it("creates, updates and deletes with conditional requests", async () => {
    const { server, writer } = await setup();
    expect(await writer.create(KEY, copy)).toEqual({ targetId: TARGET });
    await writer.update(KEY, TARGET, later);
    expect(server.objects.get(NAME)!.data).toContain("DTSTART:20261210T170000Z");
    await writer.delete(KEY, TARGET);
    expect(server.objects.size).toBe(0);
    expect(server.writes.map((w) => [w.method, w.condition, w.status])).toEqual([
      ["PUT", "If-None-Match", 201],
      ["PUT", "If-Match", 204],
      ["DELETE", "If-Match", 204],
    ]);
  });

  it("does not duplicate when a create succeeded but its response was lost", async () => {
    const { server, writer } = await setup();
    let lost = false;
    server.hooks.after = (method) => {
      if (method !== "PUT" || lost) return undefined;
      lost = true;
      return new Response("", { status: 503 });
    };
    await writer.create(KEY, copy);
    expect(server.objects.size).toBe(1);
  });

  it("recreates a copy the user deleted, and treats an already-deleted copy as done", async () => {
    const { server, writer } = await setup();
    await writer.update(KEY, TARGET, later);
    expect(server.objects.has(NAME)).toBe(true);
    server.objects.clear();
    await expect(writer.delete(KEY, TARGET)).resolves.toBeUndefined();
  });

  it("refuses to overwrite or delete an event it did not create", async () => {
    const { server, writer } = await setup();
    const data = foreign(KEY);
    server.objects.set(NAME, { data, etag: '"x"' });
    await expect(writer.create(KEY, later)).rejects.toThrow(/did not create/);
    await expect(writer.update(KEY, TARGET, later)).rejects.toThrow(/did not create/);
    await expect(writer.delete(KEY, TARGET)).rejects.toThrow(/did not create/);
    expect(server.objects.get(NAME)!.data).toBe(data);
  });

  it("re-reads and retries when the event changes mid-update, then gives up", async () => {
    const { server, writer } = await setup();
    await writer.create(KEY, copy);
    let edits = 1;
    server.hooks.before = (method, name) => {
      if (method === "PUT" && edits-- > 0) server.objects.get(name)!.etag = `"edit${edits}"`;
      return undefined;
    };
    await writer.update(KEY, TARGET, later);
    expect(server.objects.get(NAME)!.data).toContain("DTSTART:20261210T170000Z");
    edits = 99;
    await expect(writer.update(KEY, TARGET, copy)).rejects.toThrow(/kept changing/);
  });

  it("rejects a saved mapping that points at some other event", async () => {
    const { writer } = await setup();
    for (const bad of ["ABC-WORK/other.ics", "../x", `ABC-WORK/${NAME}/x`])
      await expect(writer.delete(KEY, bad)).rejects.toThrow(/does not match/);
  });

  it("explains a read-only calendar instead of blaming the password", async () => {
    const { server, writer } = await setup();
    server.hooks.before = () => new Response("", { status: 403 });
    await expect(writer.create(KEY, copy)).rejects.toThrow(/read-only/);
  });
});

describe("applyOperations", () => {
  const key = (n: number) => n.toString(16).padStart(64, "0");
  const creates = (n: number): CopyOperation[] =>
    Array.from({ length: n }, (_, i) => ({
      kind: "create",
      key: key(i),
      event: copy,
      digest: key(i),
      origin: {
        route: key(0),
        source: key(i),
        start: "2026-12-10T15:00:00.000Z",
        end: "2026-12-10T16:00:00.000Z",
      },
    }));
  const writer = (create: (key: string) => void): CopyWriter => ({
    create: async (k) => (create(k), { targetId: k }),
    update: async (_, targetId) => ({ targetId }),
    delete: async () => {},
  });

  it("records only confirmed writes and carries on past a single failure", async () => {
    const result = await applyOperations({
      operations: creates(4),
      store,
      writer: writer((k) => {
        if (k === key(1)) throw new Error("no");
      }),
    });
    expect(result).toMatchObject({ create: 3, failed: 1, notAttempted: 0 });
    expect((await store.load()).mappings.map((m) => m.key)).toEqual([key(0), key(2), key(3)]);
  });

  it("stops at once on a fatal error, and after repeated failures", async () => {
    const failing = writer(() => {
      throw new Error("no");
    });
    const input = { operations: creates(20), store, writer: failing };
    expect(await applyOperations({ ...input, isFatal: () => true })).toMatchObject({
      failed: 1,
      notAttempted: 19,
    });
    expect(await applyOperations(input)).toMatchObject({ failed: 5, notAttempted: 15 });
  });

  it("saves progress during long runs", async () => {
    let seen = 0;
    await applyOperations({
      operations: creates(30),
      store,
      writer: {
        ...writer(() => {}),
        create: async (k) => {
          if (k === key(29)) seen = (await store.load()).mappings.length;
          return { targetId: k };
        },
      },
    });
    expect(seen).toBe(25);
    expect((await store.load()).mappings).toHaveLength(30);
  });
});

describe("syncRules", () => {
  const env = { ICLOUD_USERNAME: "me@icloud.com", ICLOUD_APP_PASSWORD: "abcd-efgh-ijkl-mnop" };
  const home = { account: "icloud", calendar: "primary" };
  const work = { account: "icloud", calendar: "ABC-WORK" };
  const config = (rules: unknown[]) =>
    configSchema.parse({
      version: 1,
      accounts: [
        { id: "icloud", provider: "icloud" },
        { id: "firm", provider: "m365" },
      ],
      rules,
    });
  const mirror = config([{ id: "mirror", from: [home], to: [work] }]);
  const sourceEvent = (uid: string, hour: number, ...extra: string[]) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTART:20261210T${hour}0000Z`,
      `DTEND:20261210T${hour}3000Z`,
      "SUMMARY:Secret client meeting",
      "LOCATION:Courthouse",
      ...extra,
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

  function setup() {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const server = writableServer();
    const run = (live: boolean, cfg = mirror) =>
      syncRules(cfg, { live, env, store, fetch: server.fetchImpl });
    return { server, run };
  }

  it("writes nothing in a dry run", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("one", 15)];
    const [result] = await run(false);
    expect(result).toMatchObject({ create: 1, failed: 0 });
    expect(formatResult(result!, false)).toContain("would create 1");
    expect(server.writes).toEqual([]);
    expect((await store.load()).revision).toBeNull();
  });

  it("creates busy blocks without details, then settles, updates and removes them", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("one", 15), sourceEvent("two", 18)];
    expect((await run(true))[0]).toMatchObject({ create: 2, update: 0, delete: 0, failed: 0 });
    const written = [...server.objects.values()].map((o) => o.data).join("");
    expect(written).toContain("SUMMARY:Busy");
    expect(written).not.toMatch(/Secret|Courthouse/);

    const before = server.writes.length;
    expect((await run(true))[0]).toMatchObject({ create: 0, update: 0, delete: 0 });
    expect(server.writes).toHaveLength(before);

    server.source.events = [sourceEvent("one", 16), sourceEvent("two", 18, "STATUS:CANCELLED")];
    expect((await run(true))[0]).toMatchObject({ create: 0, update: 1, delete: 1, failed: 0 });
    expect(server.objects.size).toBe(1);
    expect([...server.objects.values()][0]!.data).toContain("DTSTART:20261210T160000Z");
  });

  it("removes the block of an event deleted at the source, and reports it first in a dry run", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("one", 15), sourceEvent("two", 18)];
    await run(true);
    server.source.events = [sourceEvent("two", 18)];
    expect((await run(false))[0]).toMatchObject({ create: 0, update: 0, delete: 1 });
    expect(server.objects.size).toBe(2);
    expect((await run(true))[0]).toMatchObject({ delete: 1, failed: 0 });
    expect([...server.objects.values()].map((o) => o.data).join()).toContain(
      "DTSTART:20261210T180000Z",
    );
    expect(server.objects.size).toBe(1);
    expect((await store.load()).mappings).toHaveLength(1);
    expect((await run(true))[0]).toMatchObject({ create: 0, update: 0, delete: 0 });
  });

  it("removes one deleted occurrence of a recurring event", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("daily", 15, "RRULE:FREQ=DAILY;COUNT=3")];
    expect((await run(true))[0]).toMatchObject({ create: 3 });
    server.source.events = [
      sourceEvent("daily", 15, "RRULE:FREQ=DAILY;COUNT=3", "EXDATE:20261211T150000Z"),
    ];
    expect((await run(true))[0]).toMatchObject({ create: 0, update: 0, delete: 1 });
    expect(server.objects.size).toBe(2);
  });

  it("keeps blocks as history once their events age out of the window", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("one", 15)];
    await run(true);
    vi.setSystemTime(new Date("2027-01-15T00:00:00Z"));
    expect((await run(true))[0]).toMatchObject({ delete: 0, failed: 0 });
    expect(server.objects.size).toBe(1);
  });

  it("removes nothing when the source can't be fully read", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("one", 15)];
    await run(true);
    server.source.events = [""];
    const [result] = await run(true);
    expect(result).toMatchObject({ delete: 0, unreadable: 1 });
    expect(formatResult(result!, true)).toContain("1 removal(s) HELD: part of the source");
    expect(server.objects.size).toBe(1);
  });

  it("holds removal when the whole source empties at once, until allowed", async () => {
    const { server, run } = setup();
    server.source.events = [10, 11, 12, 13, 14, 15].map((h) => sourceEvent("e" + h, h));
    await run(true);
    server.source.events = [];
    const [held] = await run(true);
    expect(held).toMatchObject({ delete: 0, failed: 0 });
    expect(formatResult(held!, true)).toContain("--allow-mass-delete");
    expect(server.objects.size).toBe(6);
    const [allowed] = await syncRules(mirror, {
      live: true,
      allowMassDelete: true,
      env,
      store,
      fetch: server.fetchImpl,
    });
    expect(allowed).toMatchObject({ delete: 6, failed: 0 });
    expect(server.objects.size).toBe(0);
  });

  it("does not duplicate blocks when the mapping file is lost", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("one", 15)];
    await run(true);
    store = new FileMappingStore(join(dir, "fresh.json"));
    const again = await syncRules(mirror, { live: true, env, store, fetch: server.fetchImpl });
    expect(again[0]).toMatchObject({ create: 1, failed: 0 });
    expect(server.objects.size).toBe(1);
  });

  it("never copies its own blocks back", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("one", 15)];
    await run(true);
    const [back] = await run(false, config([{ id: "back", from: [work], to: [home] }]));
    expect(back).toMatchObject({ create: 0, failed: 0 });
  });

  it("explains routes it cannot run, including the same calendar under two names", async () => {
    const { server, run } = setup();
    const results = await run(
      true,
      config([
        { id: "to-m365", from: [home], to: [{ account: "firm" }] },
        { id: "titles", from: [home], to: [work], privacy: "title" },
        { id: "self", from: [home], to: [{ account: "icloud", calendar: "home" }] },
      ]),
    );
    expect(results.map((r) => r.skippedReason)).toEqual([
      expect.stringContaining("Microsoft 365"),
      expect.stringContaining("busy-only"),
      expect.stringContaining("same calendar"),
    ]);
    expect(server.writes).toEqual([]);
  });

  it("stops on rejected credentials and reports without leaking details", async () => {
    const { server, run } = setup();
    server.source.events = [sourceEvent("one", 15), sourceEvent("two", 18)];
    server.hooks.before = () => new Response("", { status: 401 });
    const [result] = await run(true);
    expect(result).toMatchObject({ create: 0, failed: 1, notAttempted: 1 });
    const line = formatResult(result!, true);
    expect(line).toMatch(/1 FAILED, 1 not attempted.*app-specific password/);
    expect(line).not.toMatch(/Secret|me@icloud|abcd-efgh/);
  });
});
