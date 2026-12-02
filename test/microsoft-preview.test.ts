import { afterEach, expect, it, vi } from "vitest";
import { configSchema } from "../src/config/schema.js";
import { previewMicrosoftRoute } from "../src/cli/microsoft-preview.js";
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
  expect(await previewMicrosoftRoute(config, "sample")).toEqual({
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
