import { XMLParser } from "fast-xml-parser";

/**
 * Minimal CalDAV client (RFC 4791 / RFC 6638) for iCloud and standard servers.
 *
 * Security rules:
 *  - HTTPS only (plain HTTP allowed for localhost test servers).
 *  - Credentials are sent only to the configured host or, for iCloud, to Apple's
 *    partition hosts (pNN-caldav.icloud.com). Any other host in a response is refused.
 *  - Redirects are followed manually under the same rule.
 *  - Error messages never include URLs, usernames or response bodies.
 */

export class CalDavError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "CalDavError";
  }
}

export interface CalDavCalendar {
  /** Last path segment of the collection URL; use this as `calendar:` in the config. */
  id: string;
  url: string;
  name: string;
  components: string[];
  ctag?: string;
  syncToken?: string;
}

export interface CalendarObject {
  href: string;
  etag?: string;
  data: string;
}

export interface CalDavClientOptions {
  serverUrl: string;
  username: string;
  password: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  retries?: number;
}

const NS =
  'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"';
const MAX_BODY = 25 * 1024 * 1024;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => ["response", "propstat", "href", "comp"].includes(name),
});

type XmlNode = Record<string, unknown>;

function isLocalHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

function textOf(node: unknown): string | undefined {
  if (typeof node === "string") return node;
  if (node && typeof node === "object" && "#text" in node) {
    const t = (node as XmlNode)["#text"];
    return typeof t === "string" ? t : undefined;
  }
  return undefined;
}

function firstHref(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const hrefs = (node as XmlNode).href;
  return Array.isArray(hrefs) ? textOf(hrefs[0]) : undefined;
}

interface DavResponse {
  href: string;
  prop: XmlNode;
  /** Error status for the whole resource, e.g. 507 when results were truncated. */
  error?: number;
}

/** Returns each <response> with the properties from its 2xx propstat. */
function parseMultistatus(xml: string): DavResponse[] {
  let doc: XmlNode;
  try {
    doc = parser.parse(xml) as XmlNode;
  } catch {
    throw new CalDavError("The calendar server returned malformed XML.");
  }
  // An empty <multistatus/> (a calendar with no events) parses to "".
  const multistatus = doc.multistatus as XmlNode | undefined;
  if (multistatus === undefined)
    throw new CalDavError("The calendar server returned an unexpected response.");
  const out: DavResponse[] = [];
  for (const r of (multistatus.response as XmlNode[] | undefined) ?? []) {
    const href = Array.isArray(r.href) ? textOf(r.href[0]) : undefined;
    if (!href) continue;
    const prop: XmlNode = {};
    for (const ps of (r.propstat as XmlNode[] | undefined) ?? []) {
      const status = textOf(ps.status) ?? "";
      if (!/\s2\d\d\s/.test(status + " ")) continue;
      Object.assign(prop, ps.prop as XmlNode);
    }
    const status = Number(/\s(\d{3})(?:\s|$)/.exec(textOf(r.status) ?? "")?.[1] ?? 200);
    out.push({ href, prop, ...(status >= 300 ? { error: status } : {}) });
  }
  return out;
}

/** iCalendar UTC basic format for time-range filters, e.g. 20261201T000000Z. */
function caldavTime(d: Date): string {
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

export class CalDavClient {
  private readonly server: URL;
  private readonly auth: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private principal?: URL;
  private home?: URL;
  private inbox?: URL;
  private calendars: Promise<CalDavCalendar[]> | undefined;
  private discovering: Promise<URL> | undefined;

  constructor(opts: CalDavClientOptions) {
    let server: URL;
    try {
      server = new URL(opts.serverUrl);
    } catch {
      throw new CalDavError("The CalDAV server URL is not valid.");
    }
    if (
      server.protocol !== "https:" &&
      !(server.protocol === "http:" && isLocalHost(server.hostname))
    ) {
      throw new CalDavError("The CalDAV server must use HTTPS.");
    }
    if (server.username || server.password) {
      throw new CalDavError("Put CalDAV credentials in environment variables, not the URL.");
    }
    if (!opts.username || !opts.password) throw new CalDavError("CalDAV credentials are missing.");
    this.server = server;
    this.auth =
      "Basic " + Buffer.from(`${opts.username}:${opts.password}`, "utf8").toString("base64");
    this.fetchImpl = opts.fetch ?? ((...args) => fetch(...args));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.retries = opts.retries ?? 2;
  }

  /** Hosts allowed to receive credentials. */
  private trusted(url: URL): boolean {
    if (url.username || url.password) return false;
    if (url.protocol !== this.server.protocol) return false;
    if (url.host === this.server.host) return true;
    const icloud = /(^|\.)icloud\.com$/i.test(this.server.hostname);
    return (
      icloud &&
      url.protocol === "https:" &&
      /^p\d+-caldav\.icloud\.com$/i.test(url.hostname) &&
      (url.port === "" || url.port === "443")
    );
  }

  private resolve(href: string, base: URL): URL {
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      throw new CalDavError("The calendar server returned an invalid link.");
    }
    if (!this.trusted(url)) {
      throw new CalDavError("The calendar server pointed to an untrusted host; request refused.");
    }
    url.hash = "";
    return url;
  }

  private async request(
    method: string,
    url: URL,
    opts: {
      depth?: "0" | "1";
      body?: string;
      contentType?: string;
      headers?: Record<string, string>;
      /** Error statuses the caller handles itself instead of getting an exception. */
      accept?: readonly number[];
    } = {},
  ): Promise<{ status: number; text: string; url: URL; etag?: string }> {
    let target = url;
    for (let redirects = 0; ;) {
      if (!this.trusted(target)) {
        throw new CalDavError("Refusing to send credentials to an untrusted host.");
      }
      const headers: Record<string, string> = { ...opts.headers, Authorization: this.auth };
      if (opts.depth) headers.Depth = opts.depth;
      if (opts.body) headers["Content-Type"] = opts.contentType ?? "application/xml; charset=utf-8";

      let response: Response | undefined;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await this.fetchImpl(target, {
            method,
            headers,
            body: opts.body ?? null,
            redirect: "manual",
            signal: AbortSignal.timeout(this.timeoutMs),
          });
        } catch {
          response = undefined;
        }
        const retryable = !response || response.status === 429 || response.status >= 500;
        if (!retryable || attempt >= this.retries) break;
        await this.sleep(1000 * 2 ** attempt);
      }
      if (!response) {
        throw new CalDavError("Could not reach the calendar server. Check connectivity and retry.");
      }

      const { status } = response;
      if (status >= 300 && status < 400 && response.headers.has("location")) {
        if (++redirects > 3)
          throw new CalDavError("The calendar server redirected too many times.");
        target = this.resolve(response.headers.get("location")!, target);
        continue;
      }
      if (opts.accept?.includes(status)) return { status, text: "", url: target };
      if (status === 403 && (method === "PUT" || method === "DELETE")) {
        throw new CalDavError(
          "The calendar server refused the change. The calendar may be read-only.",
          status,
        );
      }
      if (status === 401 || status === 403) {
        throw new CalDavError(
          "The calendar server rejected the credentials. For iCloud, use an app-specific password (appleid.apple.com).",
          status,
        );
      }
      if (status === 404) throw new CalDavError("Calendar resource not found on the server.", 404);
      if (status < 200 || status >= 300) {
        throw new CalDavError(`The calendar server returned HTTP ${status}.`, status);
      }
      const length = Number(response.headers.get("content-length") ?? "0");
      if (length > MAX_BODY) throw new CalDavError("The calendar server response is too large.");
      const text = await response.text();
      if (text.length > MAX_BODY)
        throw new CalDavError("The calendar server response is too large.");
      const etag = response.headers.get("etag");
      return { status, text, url: target, ...(etag ? { etag } : {}) };
    }
  }

  private objectUrl(calendar: CalDavCalendar, name: string): URL {
    const base = calendar.url.endsWith("/") ? calendar.url : calendar.url + "/";
    return this.resolve(encodeURIComponent(name), new URL(base));
  }

  /** Reads one event resource, or undefined when it does not exist. */
  async getObject(
    calendar: CalDavCalendar,
    name: string,
  ): Promise<{ data: string; etag?: string } | undefined> {
    const res = await this.request("GET", this.objectUrl(calendar, name), { accept: [404, 410] });
    if (res.status === 404 || res.status === 410) return undefined;
    return { data: res.text, ...(res.etag ? { etag: res.etag } : {}) };
  }

  /**
   * Writes one event resource, conditionally: only if absent, or only if it still has `etag`
   * ("*" = any existing version). Returns false when the condition no longer holds.
   */
  async putObject(
    calendar: CalDavCalendar,
    name: string,
    data: string,
    condition: { ifAbsent: true } | { etag: string },
  ): Promise<boolean> {
    const res = await this.request("PUT", this.objectUrl(calendar, name), {
      body: data,
      contentType: "text/calendar; charset=utf-8",
      headers: "etag" in condition ? { "If-Match": condition.etag } : { "If-None-Match": "*" },
      accept: [412],
    });
    return res.status !== 412;
  }

  /** Deletes one event resource if it still has `etag`. Returns false when it changed. */
  async deleteObject(calendar: CalDavCalendar, name: string, etag: string): Promise<boolean> {
    const res = await this.request("DELETE", this.objectUrl(calendar, name), {
      headers: { "If-Match": etag },
      accept: [404, 410, 412],
    });
    return res.status !== 412;
  }

  private async propfind(
    url: URL,
    depth: "0" | "1",
    props: string,
  ): Promise<{ responses: DavResponse[]; base: URL }> {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind ${NS}><d:prop>${props}</d:prop></d:propfind>`;
    const res = await this.request("PROPFIND", url, { depth, body });
    return { responses: parseMultistatus(res.text), base: res.url };
  }

  /** Finds the principal, calendar home and scheduling inbox (cached, shared by concurrent callers). */
  discover(): Promise<URL> {
    this.discovering ??= this.runDiscovery().catch((err: unknown) => {
      this.discovering = undefined;
      throw err;
    });
    return this.discovering;
  }

  private async runDiscovery(): Promise<URL> {
    const root = await this.propfind(this.server, "0", "<d:current-user-principal/>");
    const principalHref = root.responses
      .map((r) => firstHref(r.prop["current-user-principal"]))
      .find(Boolean);
    if (!principalHref)
      throw new CalDavError("The calendar server did not report a user principal.");
    this.principal = this.resolve(principalHref, root.base);

    const p = await this.propfind(
      this.principal,
      "0",
      "<c:calendar-home-set/><c:schedule-inbox-URL/>",
    );
    const homeHref = p.responses.map((r) => firstHref(r.prop["calendar-home-set"])).find(Boolean);
    if (!homeHref) throw new CalDavError("The calendar server did not report a calendar home.");
    this.home = this.resolve(homeHref, p.base);
    const inboxHref = p.responses.map((r) => firstHref(r.prop["schedule-inbox-URL"])).find(Boolean);
    if (inboxHref) this.inbox = this.resolve(inboxHref, p.base);
    return this.home;
  }

  /** Lists calendar collections that can hold events (cached). */
  listCalendars(): Promise<CalDavCalendar[]> {
    this.calendars ??= this.fetchCalendars().catch((err: unknown) => {
      this.calendars = undefined;
      throw err;
    });
    return this.calendars;
  }

  private async fetchCalendars(): Promise<CalDavCalendar[]> {
    const home = await this.discover();
    const { responses, base } = await this.propfind(
      home,
      "1",
      "<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/><cs:getctag/><d:sync-token/>",
    );
    const calendars: CalDavCalendar[] = [];
    for (const r of responses) {
      const type = r.prop.resourcetype;
      if (!type || typeof type !== "object" || !("calendar" in type)) continue;
      const set = r.prop["supported-calendar-component-set"] as XmlNode | undefined;
      const comps = ((set?.comp as XmlNode[] | undefined) ?? [])
        .map((c) => String(c["@_name"] ?? "").toUpperCase())
        .filter(Boolean);
      // Servers that omit the set support all components.
      if (comps.length && !comps.includes("VEVENT")) continue;
      const url = this.resolve(r.href, base);
      const segments = url.pathname.split("/").filter(Boolean);
      const id = decodeURIComponent(segments.at(-1) ?? "");
      if (!id) continue;
      const cal: CalDavCalendar = {
        id,
        url: url.href,
        name: textOf(r.prop.displayname) ?? id,
        components: comps.length ? comps : ["VEVENT"],
      };
      const ctag = textOf(r.prop.getctag);
      if (ctag) cal.ctag = ctag;
      const syncToken = textOf(r.prop["sync-token"]);
      if (syncToken) cal.syncToken = syncToken;
      calendars.push(cal);
    }

    return calendars;
  }

  /** Resolves a config calendar id; "primary" means the server's default calendar (RFC 6638). */
  async findCalendar(id: string): Promise<CalDavCalendar> {
    const calendars = await this.listCalendars();
    if (id === "primary") {
      const defaultUrl = this.inbox ? await this.defaultCalendarUrl(this.inbox) : undefined;
      const match = defaultUrl && calendars.find((c) => c.url === defaultUrl);
      if (!match) {
        throw new CalDavError(
          'The server did not report a default calendar. Set "calendar:" to an id from `calmesh list`.',
        );
      }
      return match;
    }
    const match = calendars.find((c) => c.id === id);
    if (!match) {
      throw new CalDavError(
        `Calendar "${id}" was not found. Run \`calmesh list\` to see calendar ids.`,
      );
    }
    return match;
  }

  private async defaultCalendarUrl(inbox: URL): Promise<string | undefined> {
    try {
      const { responses, base } = await this.propfind(
        inbox,
        "0",
        "<c:schedule-default-calendar-URL/>",
      );
      const href = responses
        .map((r) => firstHref(r.prop["schedule-default-calendar-URL"]))
        .find(Boolean);
      return href ? this.resolve(href, base).href : undefined;
    } catch (err) {
      if (err instanceof CalDavError && err.status === 404) return undefined;
      throw err;
    }
  }

  /**
   * Fetches every event resource overlapping [start, end). An entry the server listed but
   * did not return (or a truncated result) comes back with empty data, so callers can tell
   * "unreadable" from "deleted".
   */
  async queryEvents(calendar: CalDavCalendar, start: Date, end: Date): Promise<CalendarObject[]> {
    const url = this.resolve(calendar.url, this.server);
    const body =
      `<?xml version="1.0" encoding="utf-8"?><c:calendar-query ${NS}>` +
      `<d:prop><d:getetag/><c:calendar-data/></d:prop>` +
      `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">` +
      `<c:time-range start="${caldavTime(start)}" end="${caldavTime(end)}"/>` +
      `</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const res = await this.request("REPORT", url, { depth: "1", body });
    const objects: CalendarObject[] = [];
    for (const r of parseMultistatus(res.text)) {
      const href = this.resolve(r.href, res.url).href;
      const data = textOf(r.prop["calendar-data"]) ?? "";
      if (!data) {
        // Deleted while the server was answering, or the calendar listing itself.
        if (r.error === 404 || (!r.error && href === url.href)) continue;
      }
      const obj: CalendarObject = { href, data };
      const etag = textOf(r.prop.getetag);
      if (etag) obj.etag = etag;
      objects.push(obj);
    }
    return objects;
  }
}
