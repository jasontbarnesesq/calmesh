import type { AccountConfig } from "../config/schema.js";
import type { CanonicalEvent } from "../core/reconcile.js";
import { CalDavClient, CalDavError, type CalDavCalendar } from "./caldav/client.js";
import { parseCalendarObject } from "./caldav/ical.js";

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
}): Promise<{ events: CanonicalEvent[]; skipped: number }> {
  const calendar = await input.client.findCalendar(input.calendar);
  const objects = await input.client.queryEvents(calendar, input.start, input.end);
  const owners = ownerEmails(input.account, input.env ?? process.env);
  const events: CanonicalEvent[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const object of objects) {
    const parsed = parseCalendarObject(object.data, {
      windowStart: input.start,
      windowEnd: input.end,
      ownerEmails: owners,
    });
    skipped += parsed.skipped;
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
  return { events, skipped };
}
