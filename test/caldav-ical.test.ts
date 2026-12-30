import { describe, expect, it } from "vitest";
import { parseCalendarObject } from "../src/connectors/caldav/ical.js";

const window = {
  windowStart: new Date("2026-12-01T00:00:00Z"),
  windowEnd: new Date("2027-01-01T00:00:00Z"),
};

/** Wraps VEVENT/VTIMEZONE lines in a VCALENDAR with CRLF endings, like iCloud sends. */
function ics(...lines: string[]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Apple Inc.//iCloud//EN",
    ...lines,
    "END:VCALENDAR",
  ].join("\r\n");
}

const vevent = (...lines: string[]) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];

describe("parseCalendarObject", () => {
  it("reads a timed event with an IANA TZID independent of the machine's zone", () => {
    const { events, skipped } = parseCalendarObject(
      ics(
        ...vevent(
          "UID:one",
          "DTSTART;TZID=Europe/Paris:20261210T090000",
          "DTEND;TZID=Europe/Paris:20261210T103000",
          "SUMMARY:Dentist",
          "LOCATION:Rue X",
          "DESCRIPTION:Bring forms",
        ),
      ),
      window,
    );
    expect(skipped).toBe(0);
    expect(events).toEqual([
      {
        id: "one",
        title: "Dentist",
        location: "Rue X",
        description: "Bring forms",
        availability: "busy",
        visibility: "default",
        time: {
          kind: "instant",
          start: "2026-12-10T08:00:00.000Z",
          end: "2026-12-10T09:30:00.000Z",
          timeZone: "Europe/Paris",
        },
      },
    ]);
  });

  it("uses an embedded VTIMEZONE for non-IANA zone names", () => {
    const { events } = parseCalendarObject(
      ics(
        "BEGIN:VTIMEZONE",
        "TZID:Central Standard Time",
        "BEGIN:STANDARD",
        "DTSTART:16010101T020000",
        "TZOFFSETFROM:-0500",
        "TZOFFSETTO:-0600",
        "RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11",
        "END:STANDARD",
        "BEGIN:DAYLIGHT",
        "DTSTART:16010101T020000",
        "TZOFFSETFROM:-0600",
        "TZOFFSETTO:-0500",
        "RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3",
        "END:DAYLIGHT",
        "END:VTIMEZONE",
        ...vevent(
          "UID:win",
          "DTSTART;TZID=Central Standard Time:20261204T090000",
          "DTEND;TZID=Central Standard Time:20261204T100000",
        ),
      ),
      window,
    );
    expect(events[0]!.time).toEqual({
      kind: "instant",
      start: "2026-12-04T15:00:00.000Z",
      end: "2026-12-04T16:00:00.000Z",
      timeZone: "UTC",
    });
  });

  it("reads all-day events, defaulting a missing DTEND to one day", () => {
    const { events } = parseCalendarObject(
      ics(
        ...vevent("UID:a", "DTSTART;VALUE=DATE:20261224"),
        ...vevent("UID:b", "DTSTART;VALUE=DATE:20261228", "DTEND;VALUE=DATE:20261231"),
      ),
      window,
    );
    expect(events.map((e) => e.time)).toEqual([
      { kind: "date", start: "2026-12-24", end: "2026-12-25" },
      { kind: "date", start: "2026-12-28", end: "2026-12-31" },
    ]);
  });

  it("expands a weekly series with EXDATE, a moved occurrence and a cancelled one", () => {
    const { events, skipped } = parseCalendarObject(
      ics(
        ...vevent(
          "UID:weekly",
          "DTSTART;TZID=America/Chicago:20261201T090000",
          "DTEND;TZID=America/Chicago:20261201T100000",
          "RRULE:FREQ=WEEKLY;COUNT=5",
          "EXDATE;TZID=America/Chicago:20261208T090000",
          "SUMMARY:Standup",
        ),
        ...vevent(
          "UID:weekly",
          "RECURRENCE-ID;TZID=America/Chicago:20261215T090000",
          "DTSTART;TZID=America/Chicago:20261215T140000",
          "DTEND;TZID=America/Chicago:20261215T150000",
          "SUMMARY:Standup (moved)",
        ),
        ...vevent(
          "UID:weekly",
          "RECURRENCE-ID;TZID=America/Chicago:20261222T090000",
          "DTSTART;TZID=America/Chicago:20261222T090000",
          "DTEND;TZID=America/Chicago:20261222T100000",
          "STATUS:CANCELLED",
        ),
      ),
      window,
    );
    expect(skipped).toBe(0);
    expect(events.map((e) => [e.occurrence, e.time.start, e.title, e.status ?? "-"])).toEqual([
      ["2026-12-01T15:00:00.000Z", "2026-12-01T15:00:00.000Z", "Standup", "-"],
      ["2026-12-15T15:00:00.000Z", "2026-12-15T20:00:00.000Z", "Standup (moved)", "-"],
      ["2026-12-22T15:00:00.000Z", "2026-12-22T15:00:00.000Z", "", "cancelled"],
      ["2026-12-29T15:00:00.000Z", "2026-12-29T15:00:00.000Z", "Standup", "-"],
    ]);
    expect(new Set(events.map((e) => e.id))).toEqual(new Set(["weekly"]));
  });

  it("keeps DST-correct local times across a series", () => {
    const { events } = parseCalendarObject(
      ics(
        ...vevent(
          "UID:dst",
          "DTSTART;TZID=America/Chicago:20261026T090000",
          "DTEND;TZID=America/Chicago:20261026T093000",
          "RRULE:FREQ=WEEKLY",
        ),
      ),
      {
        windowStart: new Date("2026-10-26T00:00:00Z"),
        windowEnd: new Date("2026-11-10T00:00:00Z"),
      },
    );
    expect(events.map((e) => e.time.start)).toEqual([
      "2026-10-26T14:00:00.000Z", // CDT
      "2026-11-02T15:00:00.000Z", // CST
      "2026-11-09T15:00:00.000Z",
    ]);
  });

  it("only emits occurrences inside the window, including overrides moved into it", () => {
    const { events } = parseCalendarObject(
      ics(
        ...vevent(
          "UID:monthly",
          "DTSTART:20260115T170000Z",
          "DTEND:20260115T180000Z",
          "RRULE:FREQ=MONTHLY",
        ),
        // The February 2027 occurrence was pulled forward into December.
        ...vevent(
          "UID:monthly",
          "RECURRENCE-ID:20270215T170000Z",
          "DTSTART:20261230T170000Z",
          "DTEND:20261230T180000Z",
        ),
      ),
      window,
    );
    expect(events.map((e) => [e.occurrence, e.time.start])).toEqual([
      ["2026-12-15T17:00:00.000Z", "2026-12-15T17:00:00.000Z"],
      ["2027-02-15T17:00:00.000Z", "2026-12-30T17:00:00.000Z"],
    ]);
  });

  it("maps availability, privacy, copy markers and the owner's RSVP", () => {
    const base = ["DTSTART:20261210T150000Z", "DTEND:20261210T160000Z"];
    const { events } = parseCalendarObject(
      ics(
        ...vevent("UID:free", ...base, "TRANSP:TRANSPARENT"),
        ...vevent("UID:oof", ...base, "X-MICROSOFT-CDO-BUSYSTATUS:OOF"),
        ...vevent("UID:tent", ...base, "STATUS:TENTATIVE"),
        ...vevent("UID:priv", ...base, "CLASS:CONFIDENTIAL"),
        ...vevent("UID:copy", ...base, "X-CALMESH-SOURCE:abc123"),
        ...vevent(
          "UID:invite",
          ...base,
          "ORGANIZER:mailto:boss@example.com",
          "ATTENDEE;PARTSTAT=ACCEPTED:mailto:boss@example.com",
          "ATTENDEE;PARTSTAT=DECLINED:mailto:Me@Example.com",
        ),
      ),
      { ...window, ownerEmails: ["me@example.com"] },
    );
    const byId = Object.fromEntries(events.map((e) => [e.id, e]));
    expect(byId.free!.availability).toBe("free");
    expect(byId.oof!.availability).toBe("out-of-office");
    expect(byId.tent!.availability).toBe("tentative");
    expect(byId.tent!.status).toBe("tentative");
    expect(byId.priv!.visibility).toBe("private");
    expect(byId.copy!.copyMarker).toBe("abc123");
    expect(byId.invite!.response).toBe("declined");
    expect(byId.invite!.attendees).toEqual(["boss@example.com", "me@example.com"]);
  });

  it("skips floating times, missing UIDs and unparseable data instead of guessing", () => {
    expect(
      parseCalendarObject(
        ics(
          ...vevent("UID:floating", "DTSTART:20261210T090000", "DTEND:20261210T100000"),
          ...vevent("DTSTART:20261210T150000Z", "DTEND:20261210T160000Z"),
        ),
        window,
      ),
    ).toEqual({ events: [], skipped: 2, unreadable: ["floating"], complete: false });
    for (const data of ["not a calendar", ""]) {
      expect(parseCalendarObject(data, window)).toEqual({
        events: [],
        skipped: 1,
        unreadable: [],
        complete: false,
      });
    }
  });

  it("still identifies an event whose data is malformed", () => {
    const broken = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:long-\r\n name\\,1\r\nbroken line\r\n";
    expect(parseCalendarObject(broken, window)).toEqual({
      events: [],
      skipped: 1,
      unreadable: ["long-name,1"],
      complete: true,
    });
  });

  it("caps runaway series", () => {
    const { skipped } = parseCalendarObject(
      ics(
        ...vevent(
          "UID:minutely",
          "DTSTART:20000101T000000Z",
          "DTEND:20000101T000100Z",
          "RRULE:FREQ=MINUTELY",
        ),
      ),
      { ...window, maxOccurrences: 1000 },
    );
    expect(skipped).toBe(1);
  });
});
