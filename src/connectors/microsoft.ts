import { z } from "zod";
import type { AccountConfig } from "../config/schema.js";
import type { CanonicalEvent, SourceView } from "../core/reconcile.js";

type MicrosoftAccount = Extract<AccountConfig, { provider: "m365" }>;
const graphOrigin = "https://graph.microsoft.com";

export class MicrosoftPreviewError extends Error {}

async function readJson(url: URL, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new MicrosoftPreviewError("Could not reach Microsoft. Check connectivity and retry.");
  }
  if (!response.ok) {
    throw new MicrosoftPreviewError(
      `Microsoft returned HTTP ${response.status}. Check credentials, permissions, or throttling.`,
    );
  }
  try {
    return await response.json();
  } catch {
    throw new MicrosoftPreviewError("Microsoft returned an invalid response.");
  }
}

const tokenBody = z.object({ access_token: z.string().min(1) });

export async function getAccessToken(account: MicrosoftAccount): Promise<string> {
  const prefix = "CALMESH_M365_" + account.id.toUpperCase().replaceAll("-", "_");
  if (account.auth === "delegated") {
    const token = process.env[prefix + "_ACCESS_TOKEN"];
    if (!token) throw new MicrosoftPreviewError(`Set ${prefix}_ACCESS_TOKEN for this preview.`);
    return token;
  }
  const clientId = process.env[prefix + "_CLIENT_ID"];
  const clientSecret = process.env[prefix + "_CLIENT_SECRET"];
  if (!clientId || !clientSecret) {
    throw new MicrosoftPreviewError(`Set ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET.`);
  }
  if (
    !/^[a-z0-9.-]+$/i.test(account.tenant) ||
    !/[a-z0-9]/i.test(account.tenant) ||
    ["common", "organizations", "consumers"].includes(account.tenant.toLowerCase())
  ) {
    throw new MicrosoftPreviewError("App credentials require a specific Entra tenant.");
  }
  const url = new URL(`https://login.microsoftonline.com/${account.tenant}/oauth2/v2.0/token`);
  const result = tokenBody.safeParse(
    await readJson(url, {
      method: "POST",
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
        scope: graphOrigin + "/.default",
      }),
    }),
  );
  if (!result.success)
    throw new MicrosoftPreviewError("Microsoft returned an invalid token response.");
  return result.data.access_token;
}

const eventTime = z.object({
  dateTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?$/),
  timeZone: z.literal("UTC"),
});
const graphEvent = z.object({
  id: z.string().min(1),
  isAllDay: z.boolean(),
  isCancelled: z.boolean(),
  showAs: z.enum(["free", "tentative", "busy", "oof", "workingElsewhere", "unknown"]),
  sensitivity: z.enum(["normal", "personal", "private", "confidential"]),
  responseStatus: z.object({ response: z.string() }),
  subject: z.string().nullable().optional(),
  start: eventTime,
  end: eventTime,
});
const eventPage = z.object({
  value: z.array(graphEvent),
  "@odata.nextLink": z.string().optional(),
});

export async function readCalendarView(input: {
  account: MicrosoftAccount;
  calendar: string;
  token: string;
  start: string;
  end: string;
  readTitles: boolean;
  probe?: boolean;
}): Promise<SourceView> {
  const user =
    input.account.auth === "app" ? "/users/" + encodeURIComponent(input.account.mailbox!) : "/me";
  const calendar =
    input.calendar === "primary" ? "/calendar" : "/calendars/" + encodeURIComponent(input.calendar);
  const path = `/v1.0${user}${calendar}/calendarView`;
  const url = new URL(path, graphOrigin);
  url.searchParams.set("startDateTime", input.start);
  url.searchParams.set("endDateTime", input.end);
  url.searchParams.set("$top", input.probe ? "1" : "100");
  const fields = "id,isAllDay,isCancelled,showAs,sensitivity,responseStatus,start,end";
  url.searchParams.set("$select", input.readTitles ? fields + ",subject" : fields);
  const headers = {
    Authorization: "Bearer " + input.token,
    Prefer: 'outlook.timezone="UTC", IdType="ImmutableId"',
  };
  if (url.pathname !== path) throw new MicrosoftPreviewError("Invalid calendar path.");
  if (input.probe) {
    await readJson(url, { headers });
    return { events: [], skipped: 0, unreadable: [], complete: true };
  }

  const events: CanonicalEvent[] = [];
  const unreadable: string[] = [];
  const visited = new Set<string>();
  let next: URL | undefined = url;
  while (next) {
    if (
      next.origin !== graphOrigin ||
      next.pathname !== path ||
      next.username ||
      next.password ||
      visited.has(next.href) ||
      visited.size >= 1000
    ) {
      throw new MicrosoftPreviewError("Microsoft returned an invalid calendar page link.");
    }
    visited.add(next.href);
    const page = eventPage.safeParse(await readJson(next, { headers }));
    if (!page.success)
      throw new MicrosoftPreviewError("Microsoft returned unsupported calendar data.");

    for (const row of page.data.value) {
      if (row.isCancelled) {
        events.push({
          id: row.id,
          status: "cancelled",
          title: "",
          visibility: "private",
          availability: "free",
          time: { kind: "instant", start: input.start, end: input.end, timeZone: "UTC" },
        });
        continue;
      }
      if (row.isAllDay || row.showAs === "unknown") {
        unreadable.push(row.id);
        continue;
      }
      const start = row.start.dateTime + "Z";
      const end = row.end.dateTime + "Z";
      if (!Number.isFinite(Date.parse(start)) || !(Date.parse(end) > Date.parse(start))) {
        throw new MicrosoftPreviewError("Microsoft returned invalid event times.");
      }
      events.push({
        id: row.id,
        title: row.subject ?? "",
        availability:
          row.showAs === "oof"
            ? "out-of-office"
            : row.showAs === "workingElsewhere"
              ? "free"
              : row.showAs,
        visibility: row.sensitivity === "normal" ? "default" : "private",
        response: row.responseStatus.response === "declined" ? "declined" : "pending",
        time: { kind: "instant", start, end, timeZone: "UTC" },
      });
    }

    const link = page.data["@odata.nextLink"];
    try {
      next = link ? new URL(link) : undefined;
    } catch {
      throw new MicrosoftPreviewError("Microsoft returned an invalid calendar page link.");
    }
  }
  // Every page was read (any failure above throws), so a missing event really is absent.
  return { events, skipped: unreadable.length, unreadable, complete: true };
}
