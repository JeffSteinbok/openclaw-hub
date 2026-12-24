/**
 * ICS Calendar — core handlers.
 *
 * Pure logic with no knowledge of how it's invoked (plugin vs CLI).
 * Config is passed in; handlers never read env vars or plugin APIs directly.
 */

import { freshCalendarResponse } from "../../calendar-response.js";
import { RRuleTemporal } from "rrule-temporal";
import ical from "node-ical";
import https from "node:https";
import http from "node:http";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CalendarConfig {
  id: string;
  label: string;
  url: string;
}

export interface IcsCalendarConfig {
  calendars: CalendarConfig[];
}

export interface CalendarEvent {
  summary: string;
  start: string;
  end: string;
  location?: string;
  organizer?: string;
  description?: string;
  classification: string;
  attendees?: string[];
  uid: string;
}

export interface CalendarFetchResult {
  calendar: string;
  days: number;
  start_date: string;
  end_date: string;
  count: number;
  events: CalendarEvent[];
}

export interface CalendarError {
  error: string;
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

export function httpGet(url: string, ms = 30_000, availability = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? https : http;
    const req = mod.get(url, { timeout: ms }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c));
      res.on("end", () => {
        if (availability && !freshCalendarResponse(res)) return reject(new Error("Calendar coverage unavailable"));
        if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) resolve(data);
        else reject(new Error(`HTTP ${res.statusCode}`));
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
  });
}

// ---------------------------------------------------------------------------
// ICS parsing helpers
// ---------------------------------------------------------------------------

/**
 * DTSTART/DTEND value → Date. `...Z` is UTC; other date-times (floating or
 * TZID, which isn't resolved) are taken as the host's local time; a bare date
 * is local midnight.
 */
function parseDt(s: string): Date | null {
  s = s.trim();
  if (s.includes(":")) s = s.split(":").pop()!;
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/.exec(s);
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00", sec = "00", utc] = m;
  return new Date(`${y}-${mo}-${d}T${h}:${mi}:${sec}${utc ? "Z" : ""}`);
}

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function unescape(s: string): string {
  return s.replace(/\\n/g, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

type ParsedEvent = { fields: Record<string, string>; attendees: string[] };

function parseEvents(ics: string, startDt: Date, endDt: Date): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  let current: ParsedEvent | undefined;
  // Unfold before parsing so each repeated ATTENDEE retains its own value.
  for (const raw of ics.replace(/\r?\n[ \t]/gu, "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (line === "BEGIN:VEVENT") {
      current = { fields: {}, attendees: [] };
    } else if (line === "END:VEVENT") {
      const start = current?.fields.DTSTART;
      if (current && start) {
        const date = parseDt(start);
        if (date && date >= startDt && date < endDt) events.push(current);
      }
      current = undefined;
    } else if (current && line.includes(":")) {
      const property = /^((?:"[^"]*"|[^":])+):(.*)$/u.exec(line);
      if (!property) continue;
      const key = property[1].split(";")[0].toUpperCase();
      const value = property[2];
      if (key === "ATTENDEE") current.attendees.push(value.replace(/^mailto:/iu, ""));
      else if (key !== "CLASS" || current.fields.CLASS?.trim().toUpperCase() !== "PRIVATE") {
        current.fields[key] = value;
      }
    }
  }
  return events;
}

function accessClassification(value: string | undefined): string {
  // RFC 5545 §3.8.1.3 treats omitted CLASS as PUBLIC and unknown values as PRIVATE.
  const classification = value?.trim().toUpperCase() ?? "PUBLIC";
  return ["PUBLIC", "PRIVATE", "CONFIDENTIAL"].includes(classification) ? classification : "PRIVATE";
}

function fmtDt(s: string): string {
  const dt = parseDt(s);
  if (!dt) return s;
  // Local wall time, like the inputs (UTC times are converted).
  return s.includes("T") ? `${localDate(dt)} ${pad(dt.getHours())}:${pad(dt.getMinutes())}` : localDate(dt);
}

export function resolveUrl(url: string): string {
  return url.replace(/\$\{([^}]+)\}/g, (_, name) => process.env[name] ?? "");
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

// node-ical can silently reduce an invalid rule to a single occurrence. Check
// the original rule before parsing, then require the same number of series.
function checkRules(calendar: string) {
  if (/^RECURRENCE-ID.*;RANGE\s*=/mi.test(calendar)) throw new Error("Unsupported recurrence range");
  const rules = calendar.match(/^RRULE.*$/gmi) ?? [];
  for (const rule of rules) {
    const parts = rule.slice(6).split(";");
    const keys = parts.map(part => part.split("=")[0]);
    if (!rule.startsWith("RRULE:") || !keys.includes("FREQ") || new Set(keys).size !== keys.length ||
        parts.some(part => !/^(FREQ|INTERVAL|COUNT|UNTIL|WKST|BYDAY|BYMONTH|BYMONTHDAY|BYSETPOS)=[A-Z0-9,+-]+$/.test(part)) ||
        !parts.some(part => /^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)$/.test(part))) {
      throw new Error("Unsupported recurrence rule");
    }
    // Some parsers silently discard out-of-range selectors or empty list items.
    for (const part of parts) {
      const [key, value] = part.split("=");
      const max = { BYMONTH: 12, BYMONTHDAY: 31, BYSETPOS: 366 }[key];
      if (value.split(",").some(v => !v) ||
          (["COUNT", "INTERVAL"].includes(key) && (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value)))) ||
          (max && value.split(",").some(v => !/^[+-]?\d+$/.test(v) || Number(v) === 0 ||
            Math.abs(Number(v)) > max || (key === "BYMONTH" && Number(v) < 1)))) {
        throw new Error("Invalid recurrence selector");
      }
    }
    // Validate grammar independently of Windows TZIDs handled by node-ical.
    const start = /UNTIL=\d{8}(;|$)/.test(rule) ? "DTSTART;VALUE=DATE:19700101" : "DTSTART:19700101T000000Z";
    try {
      new RRuleTemporal({ strict: true, rruleString: start + "\n" + rule });
    } catch {
      throw new Error("Invalid recurrence rule");
    }
  }
  return rules.length;
}

// Listing is intentionally lightweight. Availability must also account for
// earlier starts, recurrence exceptions, transparency and calendar-day ends.
export function busyIntervals(raw: string, from: Date, until: Date) {
  const ics = raw.trim().replace(/\r?\n[ \t]/g, "");
  const calendar = ics.replace(/^BEGIN:VTIMEZONE\r?$[\s\S]*?^END:VTIMEZONE\r?$/gmi, "");
  const count = ics.match(/^BEGIN:VEVENT\r?$/gmi)?.length ?? 0;
  if (!/^BEGIN:VCALENDAR\r?\n/i.test(ics) || !/\nEND:VCALENDAR$/i.test(ics) ||
      !/^VERSION:2\.0\r?$/mi.test(ics) || /^(RDATE|EXRULE|FREEBUSY)[:;]/mi.test(calendar) ||
      count !== (ics.match(/^END:VEVENT\r?$/gmi)?.length ?? 0) ||
      count > 5000 || until.getTime() - from.getTime() > 9 * 86400_000) {
    throw new Error("Calendar coverage unavailable");
  }
  let remainingRules = checkRules(calendar);
  const events = [];
  let seen = 0;
  for (const item of Object.values(ical.sync.parseICS(ics))) {
    if (item?.type !== "VEVENT") continue;
    if (item.rrule) remainingRules--;
    if (item.recurrenceid || (item.recurrences && !item.rrule)) throw new Error("Incomplete series");
    // An override can be indexed by both day and instant.
    const entries = new Set([item, ...Object.values(item.recurrences ?? {})]);
    seen += entries.size;
    const overlappingOverrides = [];
    for (const event of entries) {
      if (!event.uid || !(event.start instanceof Date && event.end instanceof Date && event.start < event.end)) {
        throw new Error("Invalid calendar interval");
      }
      if (event !== item && event.start < until && event.end > from) overlappingOverrides.push(event);
    }
    const instances = ical.expandRecurringEvent(item, {
      from, to: new Date(until.getTime() - 1), expandOngoing: true,
    });
    const expanded = new Set(instances.map(instance => instance.event as object));
    if (overlappingOverrides.some(event => !expanded.has(event))) throw new Error("Dropped calendar override");
    for (const { start, end, isFullDay, event } of instances) {
      if (events.length >= 5000) throw new Error("Too many calendar events");
      events.push({
        start: isFullDay ? localDate(start) : start.toISOString(),
        end: isFullDay ? localDate(end) : end.toISOString(),
        is_all_day: isFullDay, is_cancelled: event.status === "CANCELLED",
        busy_type: event.transparency === "TRANSPARENT" ? "free" : "busy",
      });
    }
  }
  if (seen !== count || remainingRules !== 0) throw new Error("Incomplete calendar");
  return events;
}

export async function fetchCalendarEvents(
  params: { availability?: string; calendar_id?: string; url?: string; label?: string; days?: number; after?: string; before?: string },
  config: IcsCalendarConfig,
): Promise<CalendarFetchResult | CalendarError | {
  complete: true; fetched_at: string; start_date: string; end_date: string;
  count: number; events: ReturnType<typeof busyIntervals>;
}> {
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  for (const key of ["after", "before"] as const) {
    if (params[key] !== undefined && !isoDate.test(params[key]!)) return { error: `${key} must be a date (YYYY-MM-DD)` };
  }
  // Local midnight of the first day; the end is exclusive.
  const startDt = params.after ? new Date(`${params.after}T00:00:00`) : new Date();
  startDt.setHours(0, 0, 0, 0);
  let days = Number(params.days ?? 7);
  if (params.before) {
    const last = new Date(`${params.before}T00:00:00`);
    if (last < startDt) return { error: "before must be on or after after" };
    days = Math.round((last.getTime() - startDt.getTime()) / 86400000) + 1;
  }
  const endDt = new Date(startDt);
  endDt.setDate(endDt.getDate() + days);

  let icsUrl: string | undefined;
  let label: string = "Calendar";

  if (params.url) {
    icsUrl = resolveUrl(String(params.url));
    label = String(params.label ?? params.url);
  } else if (params.calendar_id) {
    const cals = config.calendars;
    const cal = cals.find((c) => c.id === params.calendar_id);
    if (!cal) return { error: `Calendar '${params.calendar_id}' not found. Available: ${cals.map((c) => c.id).join(", ")}` };
    icsUrl = resolveUrl(cal.url);
    label = cal.label;
  } else {
    return { error: "calendar_id or url is required" };
  }

  if (!icsUrl) return { error: "Calendar URL is empty or env var not set" };

  const ics = await httpGet(icsUrl, 30_000, params.availability !== undefined);
  if (params.availability !== undefined) {
    if (!params.after || !params.before || params.availability !== Intl.DateTimeFormat().resolvedOptions().timeZone ||
        localDate(startDt) !== params.after) return { error: "Calendar coverage unavailable" };
    const events = busyIntervals(ics, startDt, endDt);
    return { complete: true, fetched_at: new Date().toISOString(), start_date: params.after, end_date: params.before,
      count: events.length, events };
  }
  const events = parseEvents(ics, startDt, endDt);
  const formatted: CalendarEvent[] = events.map(({ fields: e, attendees }) => ({
    summary: unescape(e["SUMMARY"] ?? "No subject"),
    start: fmtDt(e["DTSTART"] ?? ""),
    end: fmtDt(e["DTEND"] ?? ""),
    location: unescape(e["LOCATION"] ?? "") || undefined,
    organizer: (e["ORGANIZER"] ?? "").replace("mailto:", "") || undefined,
    description: unescape(e["DESCRIPTION"] ?? "").split("\n")[0].trim() || undefined,
    uid: e["UID"] ?? "",
    classification: accessClassification(e["CLASS"]),
    ...(attendees.length ? { attendees } : {}),
  }));

  return {
    calendar: label,
    days,
    start_date: localDate(startDt),
    end_date: localDate(endDt),
    count: formatted.length,
    events: formatted,
  };
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** "2026-10-27T08:30:00-07:00" → "2026-10-27 08:30" in local time; other formats unchanged. */
function localWhen(value: string): string {
  if (!/[T ]\d{2}:\d{2}/.test(value) || !/(Z|[+-]\d{2}:?\d{2})$/.test(value)) return value.replace("T", " ").slice(0, 16);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** What the model reads: one line per event. The full result stays in `details`. */
export function calendarView(result: unknown): unknown {
  const r = result as { calendar?: string; start_date?: string; end_date?: string; count?: number; events?: Array<Record<string, unknown>> };
  if (!Array.isArray(r?.events)) return result;
  const head = `${r.calendar ? `${r.calendar}: ` : ""}${r.count ?? r.events.length} events, ${r.start_date} to ${r.end_date}`;
  const lines = r.events.map((e) => {
    const start = localWhen(String(e.start ?? ""));
    const end = localWhen(String(e.end ?? ""));
    const span = end && end !== start ? `${start}–${end.startsWith(start.slice(0, 10)) ? end.slice(11) : end}` : start;
    const title = String(e.summary ?? e.subject ?? "(no title)");
    const where = e.location ? ` @ ${String(e.location)}` : "";
    const busy = e.busy_type && String(e.busy_type).toLowerCase() !== "busy" ? ` (${String(e.busy_type)})` : "";
    const privacy = String(e.classification || "unknown").toLowerCase();
    const attendees = Array.isArray(e.attendees)
      ? e.attendees.map((person) => typeof person === "string" ? person : person.name || person.email).filter(Boolean)
      : [];
    const people = attendees.length ? ` | attendees: ${attendees.join(", ")}` : "";
    return `${span} ${title}${where}${busy} | privacy: ${privacy}${people}`;
  });
  return [head, ...lines].join("\n");
}
