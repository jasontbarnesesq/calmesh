import { describe, expect, it } from "vitest";
import { isIanaZone, wallTimeToUtc } from "../src/connectors/caldav/timezone.js";

const at = (year: number, month: number, day: number, hour: number, minute = 0) => ({
  year,
  month,
  day,
  hour,
  minute,
  second: 0,
});
const iso = (ms: number) => new Date(ms).toISOString();

describe("wallTimeToUtc", () => {
  it("converts standard and daylight times", () => {
    expect(iso(wallTimeToUtc(at(2026, 12, 4, 9), "America/Chicago"))).toBe(
      "2026-12-04T15:00:00.000Z",
    );
    expect(iso(wallTimeToUtc(at(2026, 7, 1, 9), "America/Chicago"))).toBe(
      "2026-07-01T14:00:00.000Z",
    );
    expect(iso(wallTimeToUtc(at(2026, 7, 1, 9), "Asia/Kolkata"))).toBe("2026-07-01T03:30:00.000Z");
  });

  it("moves a time in a spring-forward gap past the gap", () => {
    // 02:30 does not exist in Chicago on 2026-03-08; read with the CST offset -> 03:30 CDT.
    expect(iso(wallTimeToUtc(at(2026, 3, 8, 2, 30), "America/Chicago"))).toBe(
      "2026-03-08T08:30:00.000Z",
    );
  });

  it("picks the earlier instant for an ambiguous fall-back time", () => {
    expect(iso(wallTimeToUtc(at(2026, 11, 1, 1, 30), "America/Chicago"))).toBe(
      "2026-11-01T06:30:00.000Z",
    );
    expect(iso(wallTimeToUtc(at(2026, 10, 25, 2, 30), "Europe/Paris"))).toBe(
      "2026-10-25T00:30:00.000Z",
    );
  });

  it("recognizes IANA zone names only", () => {
    expect(isIanaZone("America/New_York")).toBe(true);
    expect(isIanaZone("UTC")).toBe(true);
    expect(isIanaZone("Central Standard Time")).toBe(false);
    expect(isIanaZone("Not/AZone")).toBe(false);
  });
});
