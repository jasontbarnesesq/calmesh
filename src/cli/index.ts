#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { Command } from "commander";
import { ConfigError, loadConfig } from "../config/load.js";
import { CalDavError, createICloudClient } from "../connectors/icloud.js";
import { MicrosoftPreviewError, PreviewError, previewRoute } from "./preview.js";
import { formatResult, syncRules } from "./sync.js";

const DEFAULT_CONFIG = "calmesh.config.yaml";

// Works from both src/cli (tsx) and dist/cli (built): package.json is two levels up.
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  version: string;
};

interface SyncFlags {
  dryRun?: boolean;
  live?: boolean;
  allowMassDelete?: boolean;
}

function notYet(what: string, phase: number): never {
  console.error(
    `${what} is not implemented yet (planned for Phase ${phase}, see docs/WORK_PLAN.md).`,
  );
  process.exit(2);
}

export function buildProgram(): Command {
  const program = new Command()
    .name("calmesh")
    .description("Sync calendars across Microsoft 365 and iCloud.")
    .version(pkg.version)
    .option("-c, --config <path>", "config file", DEFAULT_CONFIG);

  program
    .command("validate")
    .description("check the config file without contacting any calendar")
    .action(async () => {
      const { config: path } = program.opts<{ config: string }>();
      const cfg = await loadConfig(path);
      const enabled = cfg.rules.filter((r) => r.enabled).length;
      console.log(
        `Config OK: ${cfg.accounts.length} account(s), ${cfg.rules.length} rule(s) (${enabled} enabled), ` +
          `window -${cfg.window.daysBack}d/+${cfg.window.daysAhead}d, ` +
          (cfg.dryRun ? "dry-run ON" : "LIVE writes"),
      );
    });

  program
    .command("auth")
    .description("sign in to an account and store its credentials")
    .argument("<account-id>", "account id from the config")
    .action(() => notYet("auth", 3));

  program
    .command("list")
    .description(
      "list calendar ids for every configured account (local use; prints calendar names)",
    )
    .action(async () => {
      const { config: path } = program.opts<{ config: string }>();
      const cfg = await loadConfig(path);
      for (const account of cfg.accounts) {
        if (account.provider !== "icloud") {
          console.log(
            `${account.id} (m365): listing is not available yet; use "primary" or a Graph calendar id.`,
          );
          continue;
        }
        const calendars = await createICloudClient(account).listCalendars();
        console.log(`${account.id} (icloud): ${calendars.length} calendar(s)`);
        for (const c of calendars) console.log(`  ${c.id}  ${c.name}`);
      }
    });

  program
    .command("sync")
    .description("run enabled busy-only rules once, writing to iCloud; prints counts only")
    .argument("[rule-id]", "run only this rule")
    .option("--dry-run", "report changes without writing (overrides config)")
    .option("--live", "write changes (overrides config)")
    .option(
      "--allow-mass-delete",
      "remove blocks even if most of a rule's source events disappeared at once",
    )
    .action(async (ruleId: string | undefined, flags: SyncFlags) => {
      const { config: path } = program.opts<{ config: string }>();
      const cfg = await loadConfig(path);
      if (flags.dryRun && flags.live) throw new PreviewError("Use --dry-run or --live, not both.");
      const live = flags.live ?? (flags.dryRun ? false : !cfg.dryRun);
      const results = await syncRules(cfg, {
        live,
        allowMassDelete: flags.allowMassDelete ?? false,
        ...(ruleId ? { ruleId } : {}),
      });
      console.log(live ? "Sync (LIVE):" : "Sync (dry run, nothing written):");
      for (const result of results) console.log("  " + formatResult(result, live));
      if (results.some((result) => result.failed || result.held)) process.exitCode = 1;
    });

  program
    .command("preview")
    .description("dry-run one busy-only rule (Microsoft 365 and/or iCloud); prints counts only")
    .argument("<rule-id>", "rule id from the config")
    .action(async (ruleId: string) => {
      const { config: path } = program.opts<{ config: string }>();
      const counts = await previewRoute(await loadConfig(path), ruleId);
      console.log(
        `Preview: ${counts.create} create, ${counts.update} update, ${counts.delete} delete, ${counts.skipped} skipped (unsupported or unreadable)${counts.held ? "; " + counts.held : ""}.`,
      );
    });

  return program;
}

async function main(): Promise<void> {
  // Local credentials (git-ignored). Variables already set in the environment win.
  if (existsSync(".env")) process.loadEnvFile(".env");
  try {
    await buildProgram().parseAsync(process.argv);
  } catch (err) {
    if (
      err instanceof ConfigError ||
      err instanceof MicrosoftPreviewError ||
      err instanceof PreviewError ||
      err instanceof CalDavError
    ) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

await main();
