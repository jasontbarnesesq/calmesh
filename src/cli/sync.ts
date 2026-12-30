import type { AccountConfig, CalmeshConfig, RuleConfig } from "../config/schema.js";
import { applyOperations } from "../core/apply.js";
import type { CalendarRef } from "../core/reconcile.js";
import { CalDavError, ICloudCopyWriter } from "../connectors/icloud.js";
import { MicrosoftPreviewError } from "../connectors/microsoft.js";
import { FileMappingStore, type MappingStore } from "../state/mapping-store.js";
import {
  configWindow,
  ICloudClients,
  planView,
  PreviewError,
  readSource,
  type PreviewOptions,
} from "./preview.js";

export interface SyncOptions extends PreviewOptions {
  live: boolean;
  /** Run only this rule. */
  ruleId?: string;
  /** Remove blocks even when most of a route's source events disappeared at once. */
  allowMassDelete?: boolean;
  store?: MappingStore;
}

export interface RouteResult {
  rule: string;
  from: string;
  to: string;
  /** Why the route was not run. */
  skippedReason?: string;
  create: number;
  update: number;
  delete: number;
  unreadable: number;
  failed: number;
  notAttempted: number;
  /** Removals not made because the source read didn't prove the events were deleted. */
  held?: string;
  /** Safe to print: connector messages never contain event details or credentials. */
  error?: string;
}

/** Runs each enabled rule once. Routes are independent: one failing doesn't stop the rest. */
export async function syncRules(
  config: CalmeshConfig,
  options: SyncOptions,
): Promise<RouteResult[]> {
  const rules = config.rules.filter(
    (rule) => rule.enabled && (options.ruleId === undefined || rule.id === options.ruleId),
  );
  if (!rules.length) {
    throw new PreviewError(
      options.ruleId === undefined
        ? "The config has no enabled rules."
        : `No enabled rule is named "${options.ruleId}".`,
    );
  }
  const context = {
    accounts: new Map(config.accounts.map((account) => [account.id, account])),
    icloud: new ICloudClients(options),
    store: options.store ?? new FileMappingStore(),
    window: configWindow(config),
    options,
  };
  const results: RouteResult[] = [];
  for (const rule of rules)
    for (const source of rule.from)
      for (const target of rule.to) results.push(await syncRoute(rule, source, target, context));
  return results;
}

async function syncRoute(
  rule: RuleConfig,
  source: CalendarRef,
  target: CalendarRef,
  context: {
    accounts: ReadonlyMap<string, AccountConfig>;
    icloud: ICloudClients;
    store: MappingStore;
    window: { start: string; end: string };
    options: SyncOptions;
  },
): Promise<RouteResult> {
  const { accounts, icloud, store, window, options } = context;
  const result: RouteResult = {
    rule: rule.id,
    from: source.account,
    to: target.account,
    create: 0,
    update: 0,
    delete: 0,
    unreadable: 0,
    failed: 0,
    notAttempted: 0,
  };
  const sourceAccount = accounts.get(source.account)!;
  const targetAccount = accounts.get(target.account)!;
  if (targetAccount.provider !== "icloud")
    return { ...result, skippedReason: "writing to Microsoft 365 is not available yet" };
  if (rule.privacy !== "busy")
    return { ...result, skippedReason: "only busy-only rules can be synced so far" };

  try {
    const client = icloud.get(targetAccount);
    const calendar = await client.findCalendar(target.calendar);
    if (sourceAccount.provider === "icloud") {
      // Config validation can't see that "primary" and an explicit id are the same calendar.
      const from = await icloud.get(sourceAccount).findCalendar(source.calendar);
      if (from.url === calendar.url)
        return { ...result, skippedReason: "source and destination are the same calendar" };
    }
    const view = await readSource(sourceAccount, source, rule, window, icloud, options);
    result.unreadable = view.skipped;
    const { mappings } = await store.load();
    const { operations, held } = planView({
      rule,
      source,
      target,
      view,
      mappings,
      window,
      allowMassDelete: options.allowMassDelete ?? false,
    });
    if (held) result.held = held;
    if (!options.live) {
      for (const operation of operations) result[operation.kind]++;
      return result;
    }
    const { error, ...counts } = await applyOperations({
      operations,
      store,
      writer: new ICloudCopyWriter(client, calendar),
      isFatal: (e) => !(e instanceof CalDavError) || e.status === 401,
    });
    Object.assign(result, counts);
    if (error !== undefined) result.error = describeError(error);
    return result;
  } catch (error) {
    return { ...result, failed: result.failed + 1, error: describeError(error) };
  }
}

/** Connector errors carry safe messages; anything else is a bug and must surface. */
function describeError(error: unknown): string {
  if (error instanceof CalDavError || error instanceof MicrosoftPreviewError) return error.message;
  throw error;
}

export function formatResult(r: RouteResult, live: boolean): string {
  const route = `${r.rule} (${r.from} -> ${r.to})`;
  if (r.skippedReason) return `${route}: not run, ${r.skippedReason}.`;
  const verb = live ? "" : "would ";
  let line =
    `${route}: ${verb}create ${r.create}, update ${r.update}, delete ${r.delete}; ` +
    `${r.unreadable} source event(s) skipped`;
  if (r.failed) line += `; ${r.failed} FAILED`;
  if (r.notAttempted) line += `, ${r.notAttempted} not attempted`;
  if (r.held) line += `; ${r.held}`;
  return line + "." + (r.error ? ` ${r.error}` : "");
}
