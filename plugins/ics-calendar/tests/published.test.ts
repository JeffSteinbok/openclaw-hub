import { describe, expect, it } from "vitest";
import { busyIntervals } from "../src/availability.js";

const alias = "tzone://Example/Calendar";
function zone(id = alias, standard = "-0800", daylight = "-0700") {
  return [
    "BEGIN:VTIMEZONE", "TZID:" + id,
    "BEGIN:STANDARD", "DTSTART:16010101T020000", "TZOFFSETFROM:" + daylight, "TZOFFSETTO:" + standard,
    "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11", "END:STANDARD",
    "BEGIN:DAYLIGHT", "DTSTART:16010101T020000", "TZOFFSETFROM:" + standard, "TZOFFSETTO:" + daylight,
    "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3", "END:DAYLIGHT", "END:VTIMEZONE",
  ].join("\n");
}
const extras = [
  "TRANSP:OPAQUE", "X-MICROSOFT-CDO-BUSYSTATUS:BUSY", "X-MICROSOFT-CDO-ALLDAYEVENT:FALSE",
  "X-MICROSOFT-CDO-INSTTYPE:0", "X-MICROSOFT-CDO-INTENDEDSTATUS:BUSY", "X-MICROSOFT-CDO-APPT-SEQUENCE:2",
  "X-MICROSOFT-CDO-IMPORTANCE:1", "X-MICROSOFT-DONOTFORWARDMEETING:FALSE", "X-MICROSOFT-DISALLOW-COUNTER:FALSE",
  "X-MICROSOFT-REQUESTEDATTENDANCEMODE:DEFAULT", "X-MICROSOFT-ISRESPONSEREQUESTED:FALSE",
].join("\n");
const ref = ';TZID="' + alias + '"';
const dates = "DTSTART;VALUE=DATE:20260308\nDTEND;VALUE=DATE:20260309";
function timed(day: string, param = ref) {
  return "DTSTART" + param + ":" + day + "T090000\nDTEND" + param + ":" + day + "T100000";
}
function event(times: string, properties = extras) {
  return ["BEGIN:VEVENT", "UID:example", times, properties, "END:VEVENT"].join("\n");
}
function parse(body: string, header = zone(), from = "2026-03-07", until = "2026-03-11") {
  const raw = ["BEGIN:VCALENDAR", "VERSION:2.0", header, body, "END:VCALENDAR"].join("\r\n");
  return busyIntervals(raw, new Date(from), new Date(until));
}
const recurring = extras.replace("INSTTYPE:0", "INSTTYPE:1") + "\nRRULE:FREQ=DAILY;COUNT=4";
const master = event(timed("20260307"), recurring);

describe("published time zones", () => {
  it("uses the transitions, not the name, and applies quoted exclusions and moves across DST", () => {
    const moved = event(timed("20260310").replace("090000", "110000").replace("100000", "120000"),
      extras.replace("INSTTYPE:0", "INSTTYPE:3") + "\nRECURRENCE-ID" + ref + ":20260309T090000");
    const series = event(timed("20260307"), recurring + "\nEXDATE" + ref + ":20260308T090000,20260310T090000");
    const body = series + "\n" + moved;
    expect(parse(body).map(x => x.start)).toEqual(["2026-03-07T17:00:00.000Z", "2026-03-10T18:00:00.000Z"]);
    expect(parse(body, zone(alias, "-0700", "-0600")).map(x => x.start))
      .toEqual(["2026-03-07T16:00:00.000Z", "2026-03-10T17:00:00.000Z"]);
  });

  it("supports two definitions, unquoted spaces, and the November clock change", () => {
    const second = event(timed("20261101", ";TZID=Other Clock")).replace("UID:example", "UID:second");
    const body = event(timed("20261031"), recurring) + "\n" + second;
    const slots = parse(body, zone() + "\n" + zone("Other Clock", "-0700", "-0600"), "2026-10-31", "2026-11-02");
    expect(slots.map(x => x.start)).toEqual(["2026-10-31T16:00:00.000Z", "2026-11-01T17:00:00.000Z", "2026-11-01T16:00:00.000Z"]);
  });

  it.each([
    zone().replace("1SU", "2SU"), zone().replace("BYMONTH=3", "BYMONTH=4"),
    zone().replace("INTERVAL=1", "INTERVAL=2"), zone().replace("T020000", "T010000"),
    zone().replace("FROM:-0800", "FROM:-0900"), zone().replace("TO:-0700", "TO:-0800"),
    zone().replace("END:STANDARD", "RDATE:20260308T010000\nEND:STANDARD"),
    zone().replace("DAYLIGHT", "STANDARD"), zone() + "\n" + zone(), zone("UTC"),
    zone(alias, "-0500", "-0400"), zone().replace("END:VTIMEZONE", "END:OTHER"),
  ])("rejects incomplete, shadowing or altered definitions %#", header => {
    expect(() => parse(master, header)).toThrow();
  });

  it.each([ref.slice(0, -1), ";TZID=" + alias, ref + ";RANGE=THISANDFUTURE", ref + ref, ';TZID="Missing:Zone"'])
    ("rejects malformed, extended and unknown references %s", param => {
      expect(() => parse(event(timed("20260307", param)))).toThrow();
    });

  it("checks quoted metadata parameters after a colon", () => {
    const organizer = '\nORGANIZER;CN="Unit: A; B"';
    expect(parse(event(dates, organizer.slice(1) + ":urn:example"))).toHaveLength(1);
    expect(() => parse(master.replace("END:VEVENT", organizer + ";RANGE=THISANDFUTURE:urn:example\nEND:VEVENT"))).toThrow();
  });

  it("checks the rules on the master, exception keys and moved dates outside the window", () => {
    // In 2006 the observed March/November rules disagree with both candidate zones.
    expect(() => parse(event(timed("20060712")))).toThrow(/differs/);
    expect(() => parse(event(timed("20260307"), recurring + "\nEXDATE" + ref + ":20060712T090000"))).toThrow(/differs/);
    const moved = event(timed("20060712"), "RECURRENCE-ID" + ref + ":20260308T090000");
    expect(() => parse(master + "\n" + moved)).toThrow(/differs/);
  });

  it("rejects gaps or folds in generated times and exclusions", () => {
    expect(() => parse(master.replace("090000", "023000"))).toThrow();
    expect(() => parse(event(timed("20260307"), recurring + "\nEXDATE" + ref + ":20261101T013000"))).toThrow();
  });
});

describe("published metadata", () => {
  it("accepts display description and cache duration only at calendar level", () => {
    const headers = "X-WR-CALDESC:Synthetic\nX-PUBLISHED-TTL:PT15M";
    expect(parse(event(dates, "TRANSP:OPAQUE"), headers)).toHaveLength(1);
    for (const extra of ["X-WR-TIMEZONE:UTC", "X-OTHER:1", "X-PUBLISHED-TTL:PT15M"]) {
      expect(() => parse(event(dates, "TRANSP:OPAQUE"), headers + "\n" + extra)).toThrow();
    }
    expect(() => parse(event(dates, headers))).toThrow();
  });

  it("preserves explicit free days and blocks tentative commitments", () => {
    expect(parse(event(dates, extras.replace("ALLDAYEVENT:FALSE", "ALLDAYEVENT:TRUE")
      .replace("BUSYSTATUS:BUSY", "BUSYSTATUS:FREE").replace("OPAQUE", "TRANSPARENT"))))
      .toMatchObject([{ busy_type: "free", is_all_day: true }]);
    expect(parse(master.replace("BUSYSTATUS:BUSY", "BUSYSTATUS:TENTATIVE"))[0].busy_type).toBe("busy");
  });

  it.each([
    ["OPAQUE", "TRANSPARENT"], ["BUSYSTATUS:BUSY", "BUSYSTATUS:FREE"], ["BUSYSTATUS:BUSY", "BUSYSTATUS:UNKNOWN"],
    ["ALLDAYEVENT:FALSE", "ALLDAYEVENT:TRUE"], ["INSTTYPE:1", "INSTTYPE:0"], ["INSTTYPE:1", "INSTTYPE:3"],
    ["INSTTYPE:1", "INSTTYPE:2"], ["IMPORTANCE:1", "IMPORTANCE:1\nX-MICROSOFT-CDO-IMPORTANCE:1"],
    ["IMPORTANCE:1", "NEWFIELD:1"], ["IMPORTANCE:1", "IMPORTANCE;RANGE=X:1"],
  ])("rejects inconsistent or unrecognized vendor data %s → %s", (a, b) => {
    expect(() => parse(master.replace(a, b))).toThrow();
  });
});
