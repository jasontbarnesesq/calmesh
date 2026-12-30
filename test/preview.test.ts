import { afterEach, expect, it, vi } from "vitest";
import { configSchema } from "../src/config/schema.js";
import { previewRoute } from "../src/cli/preview.js";
import { readCalendarView } from "../src/connectors/microsoft.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const account = {
  provider: "m365",
  id: "source",
  tenant: "source.example",
  auth: "delegated",
} as const;
const row = {
  id: "example",
  isAllDay: false,
  isCancelled: false,
  showAs: "busy",
  sensitivity: "private",
  responseStatus: { response: "accepted" },
  start: { dateTime: "2026-12-04T10:00:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2026-12-04T11:00:00.0000000", timeZone: "UTC" },
};
const start = "2026-12-01T00:00:00Z";
const end = "2026-12-15T00:00:00Z";

it("previews across accounts with GET requests and keeps subjects out of requests and output", async () => {
  const config = configSchema.parse({
    version: 1,
    accounts: [account, { ...account, id: "target", tenant: "target.example" }],
    rules: [{ id: "sample", from: [{ account: "source" }], to: [{ account: "target" }] }],
  });
  vi.stubEnv("CALMESH_M365_SOURCE_ACCESS_TOKEN", "source-test-token");
  vi.stubEnv("CALMESH_M365_TARGET_ACCESS_TOKEN", "target-test-token");
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.searchParams.get("$select")).not.toContain("subject");
    expect(init.method ?? "GET").toBe("GET");
    const token = new Headers(init.headers).get("Authorization");
    return Response.json({
      value:
        token === "Bearer source-test-token"
          ? [row, { ...row, id: "all-day", isAllDay: true }]
          : [],
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  expect(await previewRoute(config, "sample")).toEqual({
    create: 1,
    update: 0,
    delete: 0,
    skipped: 1,
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(
    fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("Authorization")),
  ).toContain("Bearer target-test-token");
});

it("identifies Microsoft events it can't read, so their blocks are kept", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ value: [row, { ...row, id: "all-day", isAllDay: true }] }),
  );
  const view = await readCalendarView({
    account,
    calendar: "primary",
    start,
    end,
    token: "test",
    readTitles: false,
  });
  expect(view).toMatchObject({ skipped: 1, unreadable: ["all-day"], complete: true });
  expect(view.events.map((e) => e.id)).toEqual(["example"]);
});

it("never forwards a bearer token to a different pagination origin", async () => {
  const request = vi.fn(async () =>
    Response.json({ value: [], "@odata.nextLink": "https://example.com/page" }),
  );
  vi.stubGlobal("fetch", request);
  await expect(
    readCalendarView({
      account,
      calendar: "primary",
      start,
      end,
      token: "test",
      readTitles: false,
    }),
  ).rejects.toThrow("invalid calendar page link");
  expect(request).toHaveBeenCalledTimes(1);
});

it("previews an iCloud source into a Microsoft 365 destination without leaking titles", async () => {
  const { routes } = await import("./fixtures/icloud-server.js");
  const config = configSchema.parse({
    version: 1,
    window: { daysBack: 0, daysAhead: 730 },
    accounts: [
      { id: "icloud", provider: "icloud" },
      { ...account, id: "target" },
    ],
    rules: [{ id: "home-to-work", from: [{ account: "icloud" }], to: [{ account: "target" }] }],
  });
  const env = {
    ICLOUD_USERNAME: "me@icloud.com",
    ICLOUD_APP_PASSWORD: "abcd-efgh-ijkl-mnop",
    CALMESH_M365_TARGET_ACCESS_TOKEN: "target-test-token",
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const icloud = routes();
  const graph = vi.fn(async () => Response.json({ value: [] }));
  vi.stubGlobal("fetch", (input: URL | string | Request, init?: RequestInit) =>
    new URL(String(input)).hostname === "graph.microsoft.com"
      ? graph()
      : icloud.fetchImpl(input, init),
  );
  vi.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z"), toFake: ["Date"] });
  try {
    const counts = await previewRoute(config, "home-to-work");
    expect(counts).toEqual({ create: 1, update: 0, delete: 0, skipped: 0 });
  } finally {
    vi.useRealTimers();
  }
  expect(graph).toHaveBeenCalledTimes(1);
  // Discovery ran once even though source read and destination probe share the client.
  expect(icloud.calls.filter((c) => c.method === "PROPFIND" && c.depth === "1")).toHaveLength(1);
});
