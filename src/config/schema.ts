import { z } from "zod";

/**
 * Config schema for calmesh.config.yaml.
 *
 * The config holds NO secrets. Accounts name the environment variables that
 * hold their credentials, which come from GitHub Actions secrets or a local .env.
 */

const id = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and dashes (e.g. work-m365)");

const envVarName = z.string().regex(/^[A-Z][A-Z0-9_]*$/, "must be an environment variable name");

const m365Account = z.object({
  id,
  provider: z.literal("m365"),
  /** Tenant ID or domain (e.g. contoso.onmicrosoft.com); "common" for delegated multi-tenant sign-in. */
  tenant: z.string().min(1).default("common"),
  /** delegated = user sign-in with refresh token; app = client credentials (tenants you administer). */
  auth: z.enum(["delegated", "app"]).default("delegated"),
  /** Mailbox to act on; required for app-only auth. */
  mailbox: z.email().optional(),
});

const googleAccount = z.object({
  id,
  provider: z.literal("google"),
  /** Google account email, used for display and matching only. */
  email: z.email(),
});

const icloudAccount = z.object({
  id,
  provider: z.literal("icloud"),
  serverUrl: z.url().default("https://caldav.icloud.com"),
  usernameEnv: envVarName.default("ICLOUD_USERNAME"),
  /** Env var holding an Apple app-specific password, never the Apple ID password. */
  passwordEnv: envVarName.default("ICLOUD_APP_PASSWORD"),
});

export const accountSchema = z.discriminatedUnion("provider", [
  m365Account,
  googleAccount,
  icloudAccount,
]);

const calendarRef = z.object({
  account: id,
  /** Calendar ID, or "primary" for the account's default calendar. */
  calendar: z.string().min(1).default("primary"),
});

export const privacyModes = ["busy", "title", "full"] as const;

const ruleSchema = z.object({
  id,
  enabled: z.boolean().default(true),
  from: z.array(calendarRef).min(1),
  to: z.array(calendarRef).min(1),
  /**
   * busy  = "Busy" placeholder with time only (default, safest across tenants)
   * title = title and time, no description, location or attendees
   * full  = full copy (only between calendars you trust equally)
   */
  privacy: z.enum(privacyModes).default("busy"),
  /** Title used for busy-mode copies. */
  busyTitle: z.string().min(1).default("Busy"),
  filters: z
    .object({
      skipFree: z.boolean().default(true),
      skipPrivate: z.boolean().default(false),
      skipDeclined: z.boolean().default(true),
      skipAllDay: z.boolean().default(false),
      /** Skip events whose title contains any of these (case-insensitive). */
      skipTitleContains: z.array(z.string().min(1)).default([]),
    })
    .prefault({}),
});

export const configSchema = z
  .object({
    version: z.literal(1),
    window: z
      .object({
        daysBack: z.number().int().min(0).max(90).default(7),
        daysAhead: z.number().int().min(1).max(730).default(180),
      })
      .prefault({}),
    dryRun: z.boolean().default(true),
    accounts: z.array(accountSchema).min(1),
    rules: z.array(ruleSchema).default([]),
  })
  .superRefine((cfg, ctx) => {
    const accountIds = new Set<string>();
    cfg.accounts.forEach((a, i) => {
      if (accountIds.has(a.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["accounts", i, "id"],
          message: `duplicate account id "${a.id}"`,
        });
      }
      accountIds.add(a.id);
      if (a.provider === "m365" && a.auth === "app" && !a.mailbox) {
        ctx.addIssue({
          code: "custom",
          path: ["accounts", i, "mailbox"],
          message: "app-only auth requires a mailbox",
        });
      }
    });

    const ruleIds = new Set<string>();
    cfg.rules.forEach((r, i) => {
      if (ruleIds.has(r.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["rules", i, "id"],
          message: `duplicate rule id "${r.id}"`,
        });
      }
      ruleIds.add(r.id);

      for (const side of ["from", "to"] as const) {
        r[side].forEach((ref, j) => {
          if (!accountIds.has(ref.account)) {
            ctx.addIssue({
              code: "custom",
              path: ["rules", i, side, j, "account"],
              message: `unknown account "${ref.account}"`,
            });
          }
        });
      }

      const key = (c: { account: string; calendar: string }) => `${c.account}/${c.calendar}`;
      const sources = new Set(r.from.map(key));
      r.to.forEach((t, j) => {
        if (sources.has(key(t))) {
          ctx.addIssue({
            code: "custom",
            path: ["rules", i, "to", j],
            message: `rule copies calendar "${key(t)}" onto itself`,
          });
        }
      });
    });
  });

export type CalmeshConfig = z.infer<typeof configSchema>;
export type AccountConfig = z.infer<typeof accountSchema>;
export type RuleConfig = CalmeshConfig["rules"][number];
export type PrivacyMode = (typeof privacyModes)[number];
