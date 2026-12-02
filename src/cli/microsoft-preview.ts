import type { CalmeshConfig } from "../config/schema.js";
import { planRoute } from "../core/reconcile.js";
import { FileMappingStore } from "../state/mapping-store.js";
import {
  getAccessToken,
  MicrosoftPreviewError,
  readCalendarView,
} from "../connectors/microsoft.js";

export async function previewMicrosoftRoute(config: CalmeshConfig, ruleId: string) {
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
    throw new MicrosoftPreviewError(
      "Choose an enabled busy-only rule with one source and one destination.",
    );
  }
  const sourceAccount = config.accounts.find((account) => account.id === source.account);
  const targetAccount = config.accounts.find((account) => account.id === target.account);
  if (sourceAccount?.provider !== "m365" || targetAccount?.provider !== "m365") {
    throw new MicrosoftPreviewError("Microsoft preview requires two Microsoft 365 calendars.");
  }

  const now = Date.now();
  const day = 86_400_000;
  const start = new Date(now - day * config.window.daysBack).toISOString();
  const end = new Date(now + day * config.window.daysAhead).toISOString();
  const { mappings } = await new FileMappingStore().load();
  const [sourceToken, targetToken] = await Promise.all([
    getAccessToken(sourceAccount),
    getAccessToken(targetAccount),
  ]);
  const [sourceView] = await Promise.all([
    readCalendarView({
      account: sourceAccount,
      calendar: source.calendar,
      token: sourceToken,
      start,
      end,
      readTitles: rule.filters.skipTitleContains.length > 0,
    }),
    readCalendarView({
      account: targetAccount,
      calendar: target.calendar,
      token: targetToken,
      start,
      end,
      readTitles: false,
      probe: true,
    }),
  ]);
  const operations = planRoute({
    rule,
    source,
    target,
    events: sourceView.events,
    cancelled: [],
    mappings,
    managedSourceIds: new Set(),
  });
  const counts = { create: 0, update: 0, delete: 0, skipped: sourceView.allDayOrUnknown };
  for (const operation of operations) counts[operation.kind]++;
  return counts;
}
