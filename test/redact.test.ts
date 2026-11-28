import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import { REDACTED, redact, scrubString } from "../src/core/redact.js";
import { createLogger } from "../src/core/logger.js";

describe("redact", () => {
  it("removes event content and credentials at any depth", () => {
    const out = redact({
      rule: "r1",
      count: 3,
      event: {
        id: "abc",
        subject: "Smith v. Jones settlement call",
        location: "Courtroom 4",
        attendees: [{ emailAddress: "a@b.com" }],
      },
      auth: { refresh_token: "0.AXYZ", clientSecret: "s3cret" },
    });
    expect(out.rule).toBe("r1");
    expect(out.count).toBe(3);
    expect(out.event.id).toBe("abc");
    expect(out.event.subject).toBe(REDACTED);
    expect(out.event.location).toBe(REDACTED);
    expect(out.event.attendees).toBe(REDACTED);
    expect(out.auth.refresh_token).toBe(REDACTED);
    expect(out.auth.clientSecret).toBe(REDACTED);
  });

  it("scrubs secrets and emails inside strings", () => {
    const s = scrubString(
      "GET /x?access_token=abc123&y=1 Authorization: Bearer eyJabc.def.ghi failed for me@example.com",
    );
    expect(s).not.toContain("abc123");
    expect(s).not.toContain("eyJabc");
    expect(s).not.toContain("me@example.com");
    expect(s).toContain("y=1");
  });

  it("handles cycles and errors", () => {
    const a: Record<string, unknown> = { id: 1 };
    a.self = a;
    expect(() => redact(a)).not.toThrow();
    const err = Object.assign(new Error("token rejected for me@example.com"), { token: "t" });
    const out = redact({ err }) as unknown as { err: Record<string, unknown> };
    expect(out.err.message).toBe("token rejected for [EMAIL]");
    expect(out.err.token).toBe(REDACTED);
  });
});

describe("logger", () => {
  it("never writes sensitive values", () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const log = createLogger({ level: "info", destination: sink });
    log.info(
      { event: { title: "Confidential client meeting" }, password: "hunter2" },
      "sync for me@example.com",
    );
    const out = lines.join("");
    expect(out).not.toContain("Confidential client meeting");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("me@example.com");
    expect(out).toContain(REDACTED);
  });
});
