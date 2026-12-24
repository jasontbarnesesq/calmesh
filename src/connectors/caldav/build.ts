import ICAL from "ical.js";
import type { EventCopy } from "../../core/reconcile.js";
import { CalDavError } from "./client.js";
import { copyUid, COPY_MARKER_PROPERTY } from "./ical.js";

/**
 * Builds the .ics resource for a CalMesh copy.
 *
 * Attendees are deliberately never written: a server that supports scheduling
 * (iCloud does) would email invitations to them.
 */
export function buildCopy(key: string, event: EventCopy, now: Date): string {
  if (event.recurrence) {
    // Connectors expand series into occurrences, so this should not happen.
    throw new CalDavError("Writing recurring series to iCloud is not supported.");
  }
  const calendar = new ICAL.Component("vcalendar");
  calendar.addPropertyWithValue("version", "2.0");
  calendar.addPropertyWithValue("prodid", "-//CalMesh//CalMesh//EN");
  const vevent = new ICAL.Component("vevent");
  calendar.addSubcomponent(vevent);

  vevent.addPropertyWithValue("uid", copyUid(key));
  vevent.addPropertyWithValue(COPY_MARKER_PROPERTY, key);
  vevent.addPropertyWithValue("dtstamp", ICAL.Time.fromJSDate(now, true));
  vevent.addPropertyWithValue("last-modified", ICAL.Time.fromJSDate(now, true));

  const { time } = event;
  const toTime = (value: string) =>
    time.kind === "date"
      ? ICAL.Time.fromDateString(value)
      : ICAL.Time.fromJSDate(new Date(value), true);
  vevent.addPropertyWithValue("dtstart", toTime(time.start));
  vevent.addPropertyWithValue("dtend", toTime(time.end));

  vevent.addPropertyWithValue("summary", event.title);
  if (event.description !== undefined)
    vevent.addPropertyWithValue("description", event.description);
  if (event.location !== undefined) vevent.addPropertyWithValue("location", event.location);

  vevent.addPropertyWithValue("transp", event.availability === "free" ? "TRANSPARENT" : "OPAQUE");
  vevent.addPropertyWithValue(
    "status",
    event.availability === "tentative" ? "TENTATIVE" : "CONFIRMED",
  );
  if (event.availability === "out-of-office")
    vevent.addPropertyWithValue("x-microsoft-cdo-busystatus", "OOF");
  if (event.visibility === "private") vevent.addPropertyWithValue("class", "PRIVATE");

  return calendar.toString() + "\r\n";
}
