import type { AccountConfig } from "../config/schema.js";
import type { CopyWriter } from "../core/apply.js";
import type { CanonicalEvent, EventCopy, SourceView } from "../core/reconcile.js";
import { buildCopy } from "./caldav/build.js";
import { CalDavClient, CalDavError, type CalDavCalendar } from "./caldav/client.js";
import { copyUid, hasUid, parseCalendarObject } from "./caldav/ical.js";

export { CalDavError };
type ICloudAccount = Extract<AccountConfig, { provider: "icloud" }>;

/** Builds a CalDAV client from the account's environment-variable credentials. */
export function createICloudClient(
  account: ICloudAccount,
  options: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): CalDavClient {
  const env = options.env ?? process.env;
  const username = env[account.usernameEnv];
  const password = env[account.passwordEnv];
  if (!username || !password) {
    throw new CalDavError(
      `Set ${account.usernameEnv} and ${account.passwordEnv} (an Apple app-specific password) for account "${account.id}".`,
    );
  }
  return new CalDavClient({
    serverUrl: account.serverUrl,
    username,
    password,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
}

/** Owner addresses used to read the account holder's RSVP on invitations. */
function ownerEmails(account: ICloudAccount, env: NodeJS.ProcessEnv): string[] {
  const username = env[account.usernameEnv] ?? "";
  return [...account.ownerEmails, ...(username.includes("@") ? [username] : [])];
}

export async function listICloudCalendars(client: CalDavClient): Promise<CalDavCalendar[]> {
  return client.listCalendars();
}

/** Reads one iCloud calendar for the window, expanding recurring events into occurrences. */
export async function readICloudCalendar(input: {
  account: ICloudAccount;
  calendar: string;
  client: CalDavClient;
  start: Date;
  end: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<SourceView> {
  const calendar = await input.client.findCalendar(input.calendar);
  const objects = await input.client.queryEvents(calendar, input.start, input.end);
  const owners = ownerEmails(input.account, input.env ?? process.env);
  const events: CanonicalEvent[] = [];
  const seen = new Set<string>();
  const unreadable: string[] = [];
  let skipped = 0;
  let complete = true;
  for (const object of objects) {
    const parsed = parseCalendarObject(object.data, {
      windowStart: input.start,
      windowEnd: input.end,
      ownerEmails: owners,
    });
    skipped += parsed.skipped;
    unreadable.push(...parsed.unreadable);
    complete &&= parsed.complete;
    for (const event of parsed.events) {
      // The same UID in two resources is invalid CalDAV; keep the first and count the rest.
      const key = JSON.stringify([event.id, event.occurrence ?? null]);
      if (seen.has(key)) {
        skipped++;
        continue;
      }
      seen.add(key);
      events.push(event);
    }
  }
  return { events, skipped, unreadable, complete };
}

const MAX_CONFLICT_RETRIES = 3;

/**
 * Writes CalMesh copies into one iCloud calendar.
 *
 * Resource names derive from the mapping key, so repeating a create (after a crash or an
 * ambiguous network failure) finds the earlier copy instead of duplicating it. Existing
 * resources are changed only after confirming CalMesh created them, and only if unchanged
 * since that check.
 */
export class ICloudCopyWriter implements CopyWriter {
  constructor(
    private readonly client: CalDavClient,
    private readonly calendar: CalDavCalendar,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(key: string, event: EventCopy): Promise<{ targetId: string }> {
    const name = resourceName(key);
    const data = buildCopy(key, event, this.now());
    if (!(await this.client.putObject(this.calendar, name, data, { ifAbsent: true })))
      await this.replace(this.calendar, key, data);
    return { targetId: `${encodeURIComponent(this.calendar.id)}/${name}` };
  }

  async update(key: string, targetId: string, event: EventCopy): Promise<{ targetId: string }> {
    const calendar = await this.locate(key, targetId);
    if (!calendar) return this.create(key, event);
    await this.replace(calendar, key, buildCopy(key, event, this.now()));
    return { targetId };
  }

  async delete(key: string, targetId: string): Promise<void> {
    const calendar = await this.locate(key, targetId);
    if (!calendar) return;
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      const current = await this.readOwn(calendar, key);
      if (!current) return;
      if (await this.client.deleteObject(calendar, resourceName(key), current.etag)) return;
    }
    throw new CalDavError("An event kept changing while CalMesh tried to delete it.", 412);
  }

  private async replace(calendar: CalDavCalendar, key: string, data: string): Promise<void> {
    const name = resourceName(key);
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      const current = await this.readOwn(calendar, key);
      const condition = current ? { etag: current.etag } : { ifAbsent: true as const };
      if (await this.client.putObject(calendar, name, data, condition)) return;
    }
    throw new CalDavError("An event kept changing while CalMesh tried to update it.", 412);
  }

  private async readOwn(
    calendar: CalDavCalendar,
    key: string,
  ): Promise<{ etag: string } | undefined> {
    const current = await this.client.getObject(calendar, resourceName(key));
    if (!current) return undefined;
    if (!hasUid(current.data, copyUid(key)))
      throw new CalDavError("Refusing to change an event CalMesh did not create.");
    return { etag: current.etag ?? "*" };
  }

  /**
   * Finds the calendar a copy was written to. It can differ from the current destination
   * when "primary" now points elsewhere. Undefined when that calendar no longer exists.
   */
  private async locate(key: string, targetId: string): Promise<CalDavCalendar | undefined> {
    const [calendarId, name, ...rest] = targetId.split("/");
    if (!calendarId || name !== resourceName(key) || rest.length)
      throw new CalDavError("A saved mapping does not match its iCloud event.");
    const id = decodeURIComponent(calendarId);
    return (await this.client.listCalendars()).find((c) => c.id === id);
  }
}

function resourceName(key: string): string {
  return `${copyUid(key)}.ics`;
}
