import { describe, expect, it } from "vitest";
import { CalDavClient, CalDavError } from "../src/connectors/caldav/client.js";
import { createICloudClient, readICloudCalendar } from "../src/connectors/icloud.js";
import { configSchema } from "../src/config/schema.js";
import { multistatus, ok, ROOT, routes } from "./fixtures/icloud-server.js";

const client = (
  fetchImpl: typeof fetch,
  extra: Partial<ConstructorParameters<typeof CalDavClient>[0]> = {},
) =>
  new CalDavClient({
    serverUrl: ROOT,
    username: "me@icloud.com",
    password: "abcd-efgh-ijkl-mnop",
    fetch: fetchImpl,
    sleep: async () => {},
    ...extra,
  });

describe("CalDavClient", () => {
  it("discovers the partition host and lists only event calendars", async () => {
    const { fetchImpl, calls } = routes();
    const calendars = await client(fetchImpl).listCalendars();
    expect(calendars.map((c) => [c.id, c.name, c.ctag])).toEqual([
      ["home", "Home", "ctag-1"],
      ["ABC-WORK", "Work", undefined],
    ]);
    expect(calls.map((c) => [c.method, c.depth])).toEqual([
      ["PROPFIND", "0"],
      ["PROPFIND", "0"],
      ["PROPFIND", "1"],
    ]);
    // Basic auth with the app-specific password, to Apple hosts only.
    expect(new Set(calls.map((c) => c.auth))).toEqual(
      new Set(["Basic " + Buffer.from("me@icloud.com:abcd-efgh-ijkl-mnop").toString("base64")]),
    );
  });

  it('resolves "primary" through the scheduling inbox default calendar', async () => {
    const { fetchImpl } = routes();
    expect((await client(fetchImpl).findCalendar("primary")).id).toBe("home");
  });

  it("reports unknown calendars with a hint", async () => {
    const { fetchImpl } = routes();
    await expect(client(fetchImpl).findCalendar("nope")).rejects.toThrow(/calmesh list/);
  });

  it("queries events with a UTC time-range filter", async () => {
    const { fetchImpl, calls } = routes();
    const c = client(fetchImpl);
    const objects = await c.queryEvents(
      await c.findCalendar("home"),
      new Date("2026-12-01T00:00:00Z"),
      new Date("2027-01-01T00:00:00Z"),
    );
    expect(objects).toHaveLength(1);
    expect(objects[0]!.etag).toBe('"etag-1"');
    expect(objects[0]!.data).toContain("SUMMARY:Client & counsel call");
    const report = calls.find((x) => x.method === "REPORT")!;
    expect(report.depth).toBe("1");
    expect(report.body).toContain('start="20261201T000000Z" end="20270101T000000Z"');
  });

  it("reports entries the server did not return, but not deleted ones or the calendar itself", async () => {
    const path = "/1234567/calendars/home/";
    const failed = (name: string, status: string) =>
      `<response><href>${path}${name}</href><status>HTTP/1.1 ${status}</status></response>`;
    const query = async (body: string) => {
      const c = client(
        routes({
          [`REPORT https://p52-caldav.icloud.com${path}`]: () =>
            new Response(multistatus(body), { status: 207 }),
        }).fetchImpl,
      );
      const objects = await c.queryEvents(await c.findCalendar("home"), new Date(0), new Date(1));
      return objects.map((o) => o.data);
    };
    expect(await query(ok(path, "<getetag/>") + failed("gone.ics", "404 Not Found"))).toEqual([]);
    expect(await query("")).toEqual([]);
    expect(await query(failed("", "507 Insufficient Storage"))).toEqual([""]);
    expect(await query(failed("bad.ics", "500 Internal Server Error"))).toEqual([""]);
    expect(await query(ok(path + "no-data.ics", "<getetag>1</getetag>"))).toEqual([""]);
  });

  it("refuses to send credentials to a host named in a response", async () => {
    const { fetchImpl, calls } = routes({
      [`PROPFIND ${ROOT}`]: () =>
        new Response(
          multistatus(
            ok(
              "/",
              "<current-user-principal><href>https://evil.example/principal/</href></current-user-principal>",
            ),
          ),
          { status: 207 },
        ),
    });
    await expect(client(fetchImpl).listCalendars()).rejects.toThrow(/untrusted host/);
    expect(calls.every((c) => new URL(c.url).hostname.endsWith("icloud.com"))).toBe(true);
  });

  it("refuses redirects to other hosts and lookalike Apple hosts", async () => {
    for (const location of [
      "https://evil.example/",
      "https://p1-caldav.icloud.com.evil.example/",
    ]) {
      const { fetchImpl, calls } = routes({
        [`PROPFIND ${ROOT}`]: () => new Response("", { status: 301, headers: { location } }),
      });
      await expect(client(fetchImpl).discover()).rejects.toThrow(/untrusted host/);
      expect(calls).toHaveLength(1);
    }
  });

  it("explains rejected credentials without echoing them", async () => {
    const { fetchImpl } = routes({ [`PROPFIND ${ROOT}`]: () => new Response("", { status: 401 }) });
    const err = await client(fetchImpl)
      .discover()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalDavError);
    expect((err as Error).message).toMatch(/app-specific password/);
    expect((err as Error).message).not.toContain("abcd-efgh");
    expect((err as Error).message).not.toContain("me@icloud.com");
  });

  it("retries throttling and server errors, then succeeds", async () => {
    let n = 0;
    const principal = () =>
      new Response(
        multistatus(
          ok(
            "/",
            "<current-user-principal><href>/1234567/principal/</href></current-user-principal>",
          ),
        ),
        { status: 207 },
      );
    const { fetchImpl } = routes({
      [`PROPFIND ${ROOT}`]: () =>
        ++n < 3 ? new Response("", { status: n === 1 ? 503 : 429 }) : principal(),
    });
    await expect(client(fetchImpl).discover()).resolves.toBeInstanceOf(URL);
    expect(n).toBe(3);
  });

  it("requires HTTPS except for localhost test servers, and no credentials in the URL", () => {
    const { fetchImpl } = routes();
    expect(() => client(fetchImpl, { serverUrl: "http://caldav.example.com/" })).toThrow(/HTTPS/);
    expect(() => client(fetchImpl, { serverUrl: "https://u:p@caldav.example.com/" })).toThrow(
      /environment variables/,
    );
    expect(() => client(fetchImpl, { serverUrl: "http://localhost:5232/" })).not.toThrow();
  });
});

describe("readICloudCalendar", () => {
  const config = configSchema.parse({
    version: 1,
    accounts: [{ id: "icloud", provider: "icloud" }],
  });
  const account = config.accounts[0] as Extract<
    (typeof config.accounts)[number],
    { provider: "icloud" }
  >;

  it("needs the username and app-specific password in the environment", () => {
    expect(() => createICloudClient(account, { env: {} })).toThrow(
      /ICLOUD_USERNAME and ICLOUD_APP_PASSWORD/,
    );
  });

  it("reads canonical events from the configured calendar", async () => {
    const { fetchImpl } = routes();
    const env = { ICLOUD_USERNAME: "me@icloud.com", ICLOUD_APP_PASSWORD: "abcd-efgh-ijkl-mnop" };
    const c = createICloudClient(account, { env, fetch: fetchImpl, sleep: async () => {} });
    const result = await readICloudCalendar({
      account,
      calendar: "primary",
      client: c,
      env,
      start: new Date("2026-12-01T00:00:00Z"),
      end: new Date("2027-01-01T00:00:00Z"),
    });
    expect(result.skipped).toBe(0);
    expect(result.events).toEqual([
      expect.objectContaining({
        id: "evt-1",
        title: "Client & counsel call",
        time: {
          kind: "instant",
          start: "2026-12-10T15:00:00.000Z",
          end: "2026-12-10T16:00:00.000Z",
          timeZone: "America/Chicago",
        },
      }),
    ]);
  });
});
