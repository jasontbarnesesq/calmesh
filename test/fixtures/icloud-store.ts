import { multistatus, ok, routes } from "./icloud-server.js";

const HOST = "https://p52-caldav.icloud.com";
export const WORK = "/1234567/calendars/ABC-WORK/";

/** The fake iCloud server plus a writable Work calendar that enforces ETag preconditions. */
export function writableServer() {
  const objects = new Map<string, { data: string; etag: string }>();
  const writes: { method: string; name: string; status: number; condition: string }[] = [];
  /** Source events served from the Home calendar. */
  const source = { events: [] as string[] };
  /** Lets a test replace the answer to a write, before or after it takes effect. */
  const hooks: { before?: (method: string, name: string) => Response | undefined } & {
    after?: (method: string, name: string) => Response | undefined;
  } = {};
  let version = 0;

  const report = (path: string, entries: { name: string; data: string; etag: string }[]) =>
    new Response(
      multistatus(
        entries
          .map((e) =>
            ok(
              path + e.name,
              `<getetag>${e.etag}</getetag><C:calendar-data><![CDATA[${e.data}]]></C:calendar-data>`,
            ),
          )
          .join(""),
      ),
      { status: 207 },
    );
  const discovery = routes({
    [`REPORT ${HOST}/1234567/calendars/home/`]: () =>
      report(
        "/1234567/calendars/home/",
        source.events.map((data, i) => ({ name: `s${i}.ics`, data, etag: `"s${i}"` })),
      ),
    [`REPORT ${HOST}${WORK}`]: () =>
      report(
        WORK,
        [...objects].map(([name, o]) => ({ name, ...o })),
      ),
  });

  const handle = (method: string, name: string, headers: Headers, body: string): Response => {
    const current = objects.get(name);
    if (method === "GET") {
      return current
        ? new Response(current.data, { headers: { etag: current.etag } })
        : new Response("", { status: 404 });
    }
    const match = headers.get("if-match");
    if (method === "DELETE" && !current) return new Response("", { status: 404 });
    if (headers.get("if-none-match") === "*" && current) return new Response("", { status: 412 });
    if (match && (!current || (match !== "*" && match !== current.etag)))
      return new Response("", { status: 412 });
    if (method === "DELETE") {
      objects.delete(name);
      return new Response(null, { status: 204 });
    }
    objects.set(name, { data: body, etag: `"v${++version}"` });
    return new Response(null, { status: current ? 204 : 201 });
  };

  const fetchImpl = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (!["GET", "PUT", "DELETE"].includes(method)) return discovery.fetchImpl(input, init);
    if (url.origin !== HOST || !url.pathname.startsWith(WORK))
      throw new Error("Unexpected write location");
    const name = decodeURIComponent(url.pathname.slice(WORK.length));
    const headers = new Headers(init?.headers);
    let response = hooks.before?.(method, name);
    if (!response) {
      const actual = handle(method, name, headers, String(init?.body ?? ""));
      response = hooks.after?.(method, name) ?? actual;
    }
    if (method !== "GET") {
      const condition = headers.has("if-match")
        ? "If-Match"
        : headers.has("if-none-match")
          ? "If-None-Match"
          : "none";
      writes.push({ method, name, status: response.status, condition });
    }
    return response;
  }) as typeof fetch;

  return { fetchImpl, objects, writes, source, hooks };
}
