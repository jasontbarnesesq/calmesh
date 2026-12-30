import type { AccountConfig, CalmeshConfig, RuleConfig } from "../config/schema.js";
import {
  planCleanup,
  planRoute,
  type CalendarRef,
  type CopyMapping,
  type CopyOperation,
  type SourceView,
} from "../core/reconcile.js";
import { FileMappingStore } from "../state/mapping-store.js";
import {
  getAccessToken,
  MicrosoftPreviewError,
  readCalendarView,
} from "../connectors/microsoft.js";
import { createICloudClient, readICloudCalendar } from "../connectors/icloud.js";
import type { CalDavClient } from "../connectors/caldav/client.js";

export class PreviewError extends Error {}
export { MicrosoftPreviewError };

export interface PreviewOptions {
  /** Injected for tests; defaults to global fetch. */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

interface Window {
  start: string;
  end: string;
}

/** One CalDAV client per iCloud account, so discovery runs once per preview. */
export class ICloudClients {
  private readonly clients = new Map<string, CalDavClient>();
  constructor(private readonly options: PreviewOptions) {}

  get(account: Extract<AccountConfig, { provider: "icloud" }>): CalDavClient {
    let client = this.clients.get(account.id);
    if (!client) {
      client = createICloudClient(account, {
        ...(this.options.env ? { env: this.options.env } : {}),
        ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      });
      this.clients.set(account.id, client);
    }
    return client;
  }
}

/** Start and end of the configured sync window, relative to now. */
export function configWindow(config: CalmeshConfig): Window {
  const now = Date.now();
  const day = 86_400_000;
  return {
    start: new Date(now - day * config.window.daysBack).toISOString(),
    end: new Date(now + day * config.window.daysAhead).toISOString(),
  };
}

export async function readSource(
  account: AccountConfig,
  ref: CalendarRef,
  rule: RuleConfig,
  window: Window,
  icloud: ICloudClients,
  options: PreviewOptions,
): Promise<SourceView> {
  if (account.provider === "m365") {
    return readCalendarView({
      account,
      calendar: ref.calendar,
      token: await getAccessToken(account),
      start: window.start,
      end: window.end,
      readTitles: rule.filters.skipTitleContains.length > 0,
    });
  }
  return readICloudCalendar({
    account,
    calendar: ref.calendar,
    client: icloud.get(account),
    start: new Date(window.start),
    end: new Date(window.end),
    ...(options.env ? { env: options.env } : {}),
  });
}

/** Plans every change for one route, including removal of blocks whose source is gone. */
export function planView(input: {
  rule: RuleConfig;
  source: CalendarRef;
  target: CalendarRef;
  view: SourceView;
  mappings: readonly CopyMapping[];
  window: Window;
  allowMassDelete?: boolean;
}): { operations: CopyOperation[]; held?: string } {
  const planned = planRoute({
    ...input,
    events: input.view.events,
    cancelled: [],
    managedSourceIds: new Set(),
  });
  const { operations, held } = planCleanup(input);
  return {
    operations: [...planned, ...operations],
    ...(held
      ? {
          held:
            `${held.count} removal(s) HELD: ` +
            (held.reason === "incomplete"
              ? "part of the source calendar could not be read"
              : "most source events disappeared at once. If you deleted them, run sync with --allow-mass-delete"),
        }
      : {}),
  };
}

/** Confirms the destination calendar exists and is readable, without reading its events. */
async function probeTarget(
  account: AccountConfig,
  ref: CalendarRef,
  window: Window,
  icloud: ICloudClients,
): Promise<void> {
  if (account.provider === "m365") {
    await readCalendarView({
      account,
      calendar: ref.calendar,
      token: await getAccessToken(account),
      start: window.start,
      end: window.end,
      readTitles: false,
      probe: true,
    });
    return;
  }
  await icloud.get(account).findCalendar(ref.calendar);
}

/**
 * Dry-run preview of one busy-only rule between Microsoft 365 and/or iCloud calendars.
 * Reads only; prints counts, never event details.
 */
export async function previewRoute(
  config: CalmeshConfig,
  ruleId: string,
  options: PreviewOptions = {},
) {
  const rule = config.rules.find((candidate) => candidate.id === ruleId);
  const source = rule?.from[0];
  const target = rule?.to[0];
  if (
    !rule?.enabled ||
    rule.privacy !== "busy" ||
    !source ||
    !target ||
    rule.from.length !== 1 ||
    rule.to.length !== 1
  ) {
    throw new PreviewError("Choose an enabled busy-only rule with one source and one destination.");
  }
  const sourceAccount = config.accounts.find((account) => account.id === source.account);
  const targetAccount = config.accounts.find((account) => account.id === target.account);
  if (!sourceAccount || !targetAccount) throw new PreviewError("Rule references unknown accounts.");

  const window = configWindow(config);
  const { mappings } = await new FileMappingStore().load();
  const icloud = new ICloudClients(options);
  const [sourceView] = await Promise.all([
    readSource(sourceAccount, source, rule, window, icloud, options),
    probeTarget(targetAccount, target, window, icloud),
  ]);
  const { operations, held } = planView({
    rule,
    source,
    target,
    view: sourceView,
    mappings,
    window,
  });
  const counts = {
    create: 0,
    update: 0,
    delete: 0,
    skipped: sourceView.skipped,
    ...(held ? { held } : {}),
  };
  for (const operation of operations) counts[operation.kind]++;
  return counts;
}
