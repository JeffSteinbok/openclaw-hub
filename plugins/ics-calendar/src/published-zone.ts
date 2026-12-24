import { Temporal } from "temporal-polyfill";

// Outlook's 1601 date anchors the transition clock, not a historical zone.
// Only these two complete offset profiles are supported. A TZID is an opaque
// lookup key and never selects a profile.
const profiles = [
  { zone: "America/Los_Angeles", standard: "-0800", daylight: "-0700" },
  { zone: "America/Denver", standard: "-0700", daylight: "-0600" },
];

export function publishedZone(lines: string[]) {
  const profile = profiles.find(({ standard, daylight }) => lines.join("\n") === [
    "BEGIN:STANDARD", "DTSTART:16010101T020000", "TZOFFSETFROM:" + daylight, "TZOFFSETTO:" + standard,
    "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11", "END:STANDARD",
    "BEGIN:DAYLIGHT", "DTSTART:16010101T020000", "TZOFFSETFROM:" + standard, "TZOFFSETTO:" + daylight,
    "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3", "END:DAYLIGHT",
  ].join("\n"));
  if (!profile) throw new Error("Unsupported published timezone");
  const { zone, standard, daylight } = profile;
  const checked = new Set<number>();

  // The IANA rules can differ historically or change in future. Check the
  // whole year, including the exact local clocks on both sides of each jump.
  function check(year: number) {
    if (checked.has(year)) return;
    const jan = Temporal.ZonedDateTime.from({ timeZone: zone, year, month: 1, day: 1 });
    const spring = jan.getTimeZoneTransition("next");
    const fall = spring?.getTimeZoneTransition("next");
    const next = fall?.getTimeZoneTransition("next");
    if (jan.offset.replace(":", "") !== standard ||
        !spring || spring.year !== year || spring.month !== 3 || spring.dayOfWeek !== 7 ||
        spring.day < 8 || spring.day > 14 || !spring.toPlainTime().equals("03:00") ||
        spring.offset.replace(":", "") !== daylight ||
        !fall || fall.year !== year || fall.month !== 11 || fall.dayOfWeek !== 7 ||
        fall.day > 7 || !fall.toPlainTime().equals("01:00") ||
        fall.offset.replace(":", "") !== standard || next?.year === year) {
      throw new Error("Published timezone differs from local rules");
    }
    checked.add(year);
  }
  return { zone, check };
}

export type PublishedZones = Map<string, ReturnType<typeof publishedZone>>;
