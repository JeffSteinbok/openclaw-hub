import { RRuleTemporal } from "rrule-temporal";
import { Temporal } from "temporal-polyfill";
import { publishedZone, type PublishedZones } from "./published-zone.js";

// Availability accepts only timing data we can interpret exactly. Never skip
// an invalid event, fall back to host time for a TZID, or repair a broken rule.
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Incomplete calendar coverage");
}

const zones = new Set(["UTC", ...Intl.supportedValuesOf("timeZone")]);
const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
const day = 86_400_000;

function stamp(value: string, params = "", definitions?: PublishedZones) {
  const date = params === ";VALUE=DATE";
  const utc = value.endsWith("Z");
  const match = /^;TZID=(?:"([^"]+)"|([^":;,]+))$/.exec(params);
  const tzid = match?.[1] ?? match?.[2];
  const embedded = tzid ? definitions?.get(tzid) : undefined;
  requireValid(date || !params || params === ";VALUE=DATE-TIME" || (tzid && !utc && (embedded || zones.has(tzid))));
  requireValid(date ? /^\d{8}$/.test(value) : /^\d{8}T(?:[01]\d|2[0-3])[0-5]\d[0-5]\dZ?$/.test(value));
  const wall = Temporal.PlainDateTime.from(value.replace(/Z$/, "") + (date ? "T000000" : ""));
  const zone = utc ? "UTC" : embedded?.zone ?? tzid ?? host;
  embedded?.check(wall.year);
  const time = wall.toZonedDateTime(zone, { disambiguation: "reject" });
  const kind = date ? "date" : utc ? "utc" : tzid ? "named" : "floating";
  return { kind, zone, tzid, embedded, time, ms: time.epochMilliseconds };
}
type Stamp = ReturnType<typeof stamp>;

const weekdays = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

function recurrence(value: string, start: Stamp) {
  const fields = new Map<string, string>();
  for (const part of value.split(";")) {
    const match = /^(FREQ|INTERVAL|COUNT|UNTIL|WKST|BYDAY)=([A-Z0-9,]+)$/.exec(part);
    requireValid(match && !fields.has(match[1]));
    fields.set(match[1], match[2]);
  }
  const freq = fields.get("FREQ");
  requireValid(freq === "DAILY" || freq === "WEEKLY" || freq === "MONTHLY" || freq === "YEARLY");
  const byDay = fields.get("BYDAY")?.split(",");
  const wkst = fields.get("WKST");
  if (wkst) requireValid(freq === "WEEKLY" && weekdays.includes(wkst));
  if (byDay) {
    requireValid(freq === "WEEKLY" && byDay.every(d => weekdays.includes(d)) &&
      new Set(byDay).size === byDay.length && byDay.includes(weekdays[start.time.dayOfWeek - 1]));
  }
  function positive(key: string) {
    const raw = fields.get(key);
    if (!raw) return undefined;
    requireValid(/^[1-9]\d{0,9}$/.test(raw) && Number(raw) <= 2147483647);
    return Number(raw);
  }
  const count = positive("COUNT");
  const rawUntil = fields.get("UNTIL");
  let until = Infinity;
  if (rawUntil) {
    const date = start.kind === "date";
    const bound = stamp(rawUntil, date ? ";VALUE=DATE" : "");
    requireValid(!count && bound.ms >= start.ms &&
      bound.kind === (start.kind === "named" ? "utc" : start.kind));
    until = bound.ms;
  }
  // Expand wall-clock readings without timezone normalization. Resolve each
  // reading separately so a gap or fold cannot silently shift an occurrence.
  const dtstart = start.time.toPlainDateTime().toZonedDateTime("UTC");
  const rule = new RRuleTemporal({
    temporal: Temporal, strict: true, freq, dtstart, byDay, wkst, count,
    interval: positive("INTERVAL"), maxIterations: 10000,
  });
  return { rule, dtstart, until };
}

type Event = {
  uid: string;
  start: Stamp;
  end: Stamp;
  original?: Stamp;
  exclusions: Stamp[];
  rule?: ReturnType<typeof recurrence>;
  free: boolean;
  cancelled: boolean;
};

const metadata = /^(SUMMARY|DESCRIPTION|LOCATION|ORGANIZER|ATTENDEE|CLASS|URL|CATEGORIES|COMMENT|PRIORITY|CONTACT|RELATED-TO|RESOURCES|GEO)$/;
// The delimiter is the first colon outside a quoted parameter value.
const property = /^([A-Z-]+)((?:;[A-Z-]+=(?:"[^"]*"|[^;:"]+))*):(.*)$/;
const outlook = new Map([
  ["X-MICROSOFT-CDO-APPT-SEQUENCE", /^\d{1,10}$/],
  ["X-MICROSOFT-CDO-BUSYSTATUS", /^(BUSY|TENTATIVE|FREE)$/],
  ["X-MICROSOFT-CDO-INTENDEDSTATUS", /^BUSY$/],
  ["X-MICROSOFT-CDO-ALLDAYEVENT", /^(TRUE|FALSE)$/],
  ["X-MICROSOFT-CDO-IMPORTANCE", /^1$/],
  ["X-MICROSOFT-CDO-INSTTYPE", /^[013]$/],
  ["X-MICROSOFT-DONOTFORWARDMEETING", /^FALSE$/],
  ["X-MICROSOFT-DISALLOW-COUNTER", /^FALSE$/],
  ["X-MICROSOFT-REQUESTEDATTENDANCEMODE", /^DEFAULT$/],
  ["X-MICROSOFT-ISRESPONSEREQUESTED", /^FALSE$/],
]);

function parseEvent(lines: string[], definitions: PublishedZones): Event {
  const fields = new Map<string, Stamp>();
  const vendor = new Map<string, string>();
  const exclusions: Stamp[] = [];
  let uid = "", rule = "", status = "", transparency = "";
  let sequence = false;
  for (const line of lines) {
    const match = property.exec(line);
    requireValid(match);
    const [, name, params, value] = match;
    if (metadata.test(name)) {
      requireValid(!/;(TZID|RANGE)=/i.test(params));
      continue;
    }
    requireValid(value);
    const allowed = outlook.get(name);
    if (allowed) {
      requireValid(!params && !vendor.has(name) && allowed.test(value));
      vendor.set(name, value);
    } else if (name === "EXDATE") {
      for (const v of value.split(",")) exclusions.push(stamp(v, params, definitions));
    } else if (["DTSTART", "DTEND", "RECURRENCE-ID", "DTSTAMP", "CREATED", "LAST-MODIFIED"].includes(name)) {
      requireValid(!fields.has(name));
      const parsed = stamp(value, params, definitions);
      if (["DTSTAMP", "CREATED", "LAST-MODIFIED"].includes(name)) requireValid(parsed.kind === "utc");
      fields.set(name, parsed);
    } else {
      requireValid(!params);
      switch (name) {
        case "UID": requireValid(!uid && value.trim()); uid = value; break;
        case "RRULE": requireValid(!rule); rule = value; break;
        case "STATUS": requireValid(!status && /^(TENTATIVE|CONFIRMED|CANCELLED)$/.test(value)); status = value; break;
        case "TRANSP": requireValid(!transparency && /^(OPAQUE|TRANSPARENT)$/.test(value)); transparency = value; break;
        case "SEQUENCE":
          requireValid(!sequence && /^\d{1,10}$/.test(value) && Number(value) <= 2147483647);
          sequence = true;
          break;
        default: throw new Error("Unsupported calendar property");
      }
    }
  }
  const start = fields.get("DTSTART"), end = fields.get("DTEND"), original = fields.get("RECURRENCE-ID");
  requireValid(uid && start && end && start.kind === end.kind && start.tzid === end.tzid && start.ms < end.ms);
  requireValid(!rule || !original);
  requireValid(!exclusions.length || rule);
  const busy = vendor.get("X-MICROSOFT-CDO-BUSYSTATUS");
  const allDay = vendor.get("X-MICROSOFT-CDO-ALLDAYEVENT");
  const instance = vendor.get("X-MICROSOFT-CDO-INSTTYPE");
  if (busy) requireValid(transparency === (busy === "FREE" ? "TRANSPARENT" : "OPAQUE"));
  if (allDay) requireValid((allDay === "TRUE") === (start.kind === "date"));
  if (instance) requireValid(instance === (original ? "3" : rule ? "1" : "0"));
  return { uid, start, end, original, exclusions, rule: rule ? recurrence(rule, start) : undefined,
    free: transparency === "TRANSPARENT", cancelled: status === "CANCELLED" };
}

function series(raw: string) {
  requireValid(raw.length <= 8 * 1024 * 1024);
  const lines = raw.replace(/\r?\n[ \t]/g, "").replace(/\r?\n$/, "").split(/\r?\n/);
  requireValid(lines.shift() === "BEGIN:VCALENDAR" && lines.pop() === "END:VCALENDAR");
  const groups = new Map<string, Event[]>();
  const definitions: PublishedZones = new Map();
  const headers = new Set<string>();
  let zoneBody: string[] | undefined;
  let body: string[] | undefined;
  let version = false, count = 0;
  for (const line of lines) {
    requireValid(!/[\x00-\x08\x0A-\x1F\x7F\uFFFD]/.test(line));
    if (line === "BEGIN:VTIMEZONE") {
      requireValid(!body && !zoneBody && count === 0);
      zoneBody = [];
    } else if (line === "END:VTIMEZONE") {
      requireValid(zoneBody);
      const id = /^TZID:([A-Za-z0-9_+./: -]+)$/.exec(zoneBody[0])?.[1];
      requireValid(id && id.trim() === id && !zones.has(id) && !definitions.has(id));
      definitions.set(id, publishedZone(zoneBody.slice(1)));
      zoneBody = undefined;
    } else if (zoneBody) {
      requireValid(zoneBody.length < 13);
      zoneBody.push(line);
    } else if (line === "BEGIN:VEVENT") {
      requireValid(!body && ++count <= 5000);
      body = [];
    } else if (line === "END:VEVENT") {
      requireValid(body);
      const event = parseEvent(body, definitions);
      const group = groups.get(event.uid) ?? [];
      group.push(event);
      groups.set(event.uid, group);
      body = undefined;
    } else if (body) {
      body.push(line);
    } else if (line === "VERSION:2.0") {
      requireValid(!version);
      version = true;
    } else if (/^(X-WR-CALDESC:.+|X-PUBLISHED-TTL:PT[1-9]\d*[HMS])$/.test(line)) {
      const key = line.slice(0, line.indexOf(":"));
      requireValid(!headers.has(key));
      headers.add(key);
    } else {
      requireValid(/^(PRODID:.+|CALSCALE:GREGORIAN|METHOD:PUBLISH|X-WR-CALNAME:.+)$/.test(line));
    }
  }
  requireValid(version && !body && !zoneBody);
  return groups.values();
}

export function busyIntervals(raw: string, from: Date, until: Date) {
  requireValid(from < until && +until - +from <= 9 * day);
  const events = [];
  let budget = 50000;
  for (const group of series(raw)) {
    const masters = group.filter(event => !event.original);
    requireValid(masters.length === 1);
    const [master] = masters;
    const { start, rule } = master;
    const changes = new Map<number, Event | null>();
    let through = +until;
    function change(key: Stamp, event: Event | null) {
      requireValid(rule && key.kind === start.kind && key.tzid === start.tzid && !changes.has(key.ms));
      changes.set(key.ms, event);
      through = Math.max(through, key.ms);
    }
    for (const key of master.exclusions) change(key, null);
    for (const event of group) if (event.original) change(event.original, event);

    // Include earlier overlapping instances and overrides moved into this window.
    const last = Math.min(through, rule?.until ?? Infinity);
    // Bound expansion before allocating any dates, even for a distant override.
    if (rule) requireValid(last - start.ms <= 10000 * day);
    const readings = rule && last >= start.ms
      ? rule.rule.between(rule.dtstart, new Date(last + 2 * day), true)
      : [start.time];
    budget -= readings.length;
    requireValid(readings.length > 0 && budget >= 0);
    for (const reading of readings) {
      const time = reading.toPlainDateTime().toZonedDateTime(start.zone, { disambiguation: "reject" });
      start.embedded?.check(time.year);
      const ms = time.epochMilliseconds;
      if (ms > last) continue;
      const event = changes.has(ms) ? changes.get(ms) : master;
      changes.delete(ms);
      if (!event) continue;
      const allDay = event.start.kind === "date";
      const begin = event === master ? time : event.start.time;
      const end = allDay
        ? begin.toPlainDateTime().add(event.start.time.toPlainDate().until(event.end.time.toPlainDate()))
            .toZonedDateTime(event.start.zone, { disambiguation: "reject" })
        : begin.add({ milliseconds: event.end.ms - event.start.ms });
      event.start.embedded?.check(end.year);
      if (begin.epochMilliseconds >= +until || end.epochMilliseconds <= +from) continue;
      requireValid(events.length < 5000);
      events.push({
        start: allDay ? begin.toPlainDate().toString() : begin.toInstant().toString({ fractionalSecondDigits: 3 }),
        end: allDay ? end.toPlainDate().toString() : end.toInstant().toString({ fractionalSecondDigits: 3 }),
        is_all_day: allDay, is_cancelled: event.cancelled, busy_type: event.free ? "free" : "busy",
      });
    }
    requireValid(!changes.size);
  }
  return events;
}
