import { vi } from "vitest";

/**
 * A fake iCloud CalDAV server. Responses mirror iCloud's shape: the principal is on
 * caldav.icloud.com but the calendar home lives on a partition host (p52-caldav).
 */
export const ROOT = "https://caldav.icloud.com/";
const PART = "https://p52-caldav.icloud.com:443";
const HOME = `${PART}/1234567/calendars/`;

export const multistatus = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/">${body}</multistatus>`;
export const ok = (href: string, props: string) =>
  `<response><href>${href}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;

const EVENT = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:evt-1",
  "DTSTART;TZID=America/Chicago:20261210T090000",
  "DTEND;TZID=America/Chicago:20261210T100000",
  "SUMMARY:Client &amp; counsel call",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

export function routes(overrides: Record<string, () => Response> = {}) {
  const table: Record<string, () => Response> = {
    [`PROPFIND ${ROOT}`]: () =>
      new Response(
        multistatus(
          ok(
            "/",
            "<current-user-principal><href>/1234567/principal/</href></current-user-principal>",
          ),
        ),
        { status: 207 },
      ),
    [`PROPFIND https://caldav.icloud.com/1234567/principal/`]: () =>
      new Response(
        multistatus(
          ok(
            "/1234567/principal/",
            `<C:calendar-home-set><href>${HOME}</href></C:calendar-home-set>` +
              `<C:schedule-inbox-URL><href>${PART}/1234567/calendars/inbox/</href></C:schedule-inbox-URL>`,
          ),
        ),
        { status: 207 },
      ),
    [`PROPFIND https://p52-caldav.icloud.com/1234567/calendars/`]: () =>
      new Response(
        multistatus(
          ok("/1234567/calendars/", "<resourcetype><collection/></resourcetype>") +
            ok(
              "/1234567/calendars/home/",
              "<resourcetype><collection/><C:calendar/></resourcetype><displayname>Home</displayname>" +
                '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>' +
                "<CS:getctag>ctag-1</CS:getctag>",
            ) +
            ok(
              "/1234567/calendars/ABC-WORK/",
              "<resourcetype><collection/><C:calendar/></resourcetype><displayname>Work</displayname>" +
                '<C:supported-calendar-component-set><C:comp name="VEVENT"/><C:comp name="VTODO"/></C:supported-calendar-component-set>',
            ) +
            ok(
              "/1234567/calendars/tasks/",
              "<resourcetype><collection/><C:calendar/></resourcetype><displayname>Reminders</displayname>" +
                '<C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>',
            ) +
            ok(
              "/1234567/calendars/inbox/",
              "<resourcetype><collection/><C:schedule-inbox/></resourcetype>",
            ),
        ),
        { status: 207 },
      ),
    [`PROPFIND https://p52-caldav.icloud.com/1234567/calendars/inbox/`]: () =>
      new Response(
        multistatus(
          ok(
            "/1234567/calendars/inbox/",
            `<C:schedule-default-calendar-URL><href>/1234567/calendars/home/</href></C:schedule-default-calendar-URL>`,
          ),
        ),
        { status: 207 },
      ),
    [`REPORT https://p52-caldav.icloud.com/1234567/calendars/home/`]: () =>
      new Response(
        multistatus(
          ok(
            "/1234567/calendars/home/evt-1.ics",
            `<getetag>"etag-1"</getetag><C:calendar-data>${EVENT}</C:calendar-data>`,
          ),
        ),
        { status: 207 },
      ),
    ...overrides,
  };
  const calls: {
    method: string;
    url: string;
    auth: string | null;
    depth: string | null;
    body: string;
  }[] = [];
  const fetchImpl = vi.fn(async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? "GET",
      url: url.href,
      auth: headers.get("authorization"),
      depth: headers.get("depth"),
      body: String(init?.body ?? ""),
    });
    const handler = table[`${init?.method} ${url.href}`];
    return handler ? handler() : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}
