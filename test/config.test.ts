import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, parseConfig } from "../src/config/load.js";

const minimal = {
  version: 1,
  accounts: [
    { id: "work", provider: "m365" },
    { id: "home", provider: "google", email: "me@example.com" },
  ],
  rules: [{ id: "work-to-home", from: [{ account: "work" }], to: [{ account: "home" }] }],
};

describe("config", () => {
  it("applies safe defaults", () => {
    const cfg = parseConfig(minimal);
    expect(cfg.dryRun).toBe(true);
    expect(cfg.window).toEqual({ daysBack: 7, daysAhead: 180 });
    const rule = cfg.rules[0]!;
    expect(rule.privacy).toBe("busy");
    expect(rule.from[0]!.calendar).toBe("primary");
    expect(rule.filters.skipDeclined).toBe(true);
  });

  it("parses the example config", async () => {
    const path = fileURLToPath(new URL("../config/calmesh.config.example.yaml", import.meta.url));
    const cfg = await loadConfig(path);
    expect(cfg.accounts.map((a) => a.provider)).toEqual(["m365", "m365", "google", "icloud"]);
    expect(cfg.rules.length).toBeGreaterThan(0);
  });

  it("rejects rules that reference unknown accounts", () => {
    const bad = {
      ...minimal,
      rules: [{ id: "r", from: [{ account: "nope" }], to: [{ account: "home" }] }],
    };
    expect(() => parseConfig(bad)).toThrow(/unknown account "nope"/);
  });

  it("rejects a rule copying a calendar onto itself", () => {
    const bad = {
      ...minimal,
      rules: [{ id: "r", from: [{ account: "work" }], to: [{ account: "work" }] }],
    };
    expect(() => parseConfig(bad)).toThrow(/onto itself/);
  });

  it("rejects duplicate ids", () => {
    const bad = { ...minimal, accounts: [...minimal.accounts, { id: "work", provider: "m365" }] };
    expect(() => parseConfig(bad)).toThrow(/duplicate account id/);
  });

  it("requires a mailbox for app-only M365 auth", () => {
    const bad = {
      ...minimal,
      accounts: [{ id: "work", provider: "m365", auth: "app" }, minimal.accounts[1]],
    };
    expect(() => parseConfig(bad)).toThrow(/requires a mailbox/);
  });

  it("reports a missing file clearly", async () => {
    await expect(loadConfig("does-not-exist.yaml")).rejects.toBeInstanceOf(ConfigError);
  });
});
