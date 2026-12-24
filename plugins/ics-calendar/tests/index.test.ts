import { describe, it, expect, vi, afterEach } from "vitest";
import https from "node:https";
import http from "node:http";
import { EventEmitter } from "node:events";

afterEach(() => vi.restoreAllMocks());

function mockHttp(body: string, statusCode = 200, headers = {}) {
  const res = new EventEmitter() as NodeJS.EventEmitter & { statusCode: number };
  res.statusCode = statusCode;
  Object.assign(res, { headers });
  const req = new EventEmitter() as NodeJS.EventEmitter & { destroy: () => void };
  req.destroy = vi.fn();
  vi.spyOn(http, "get").mockImplementationOnce((_url, _opts, cb) => {
    if (cb) cb(res as Parameters<typeof cb>[0]);
    setTimeout(() => { res.emit("data", Buffer.from(body)); res.emit("end"); }, 0);
    return req as unknown as ReturnType<typeof http.get>;
  });
  vi.spyOn(https, "get").mockImplementationOnce((_url, _opts, cb) => {
    if (cb) cb(res as Parameters<typeof cb>[0]);
    setTimeout(() => { res.emit("data", Buffer.from(body)); res.emit("end"); }, 0);
    return req as unknown as ReturnType<typeof https.get>;
  });
}

interface ToolDef { name: string; description: string; execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
function makeApi(config: Record<string, unknown> = {}) {
  const tools: Record<string, ToolDef> = {};
  return { pluginConfig: config, registerTool(t: unknown) { const td = t as ToolDef; tools[td.name] = td; }, tools };
}
// The full result (content is a compact view for the model).
function resultText(r: unknown) { return (r as { details: unknown }).details as any; }
function modelText(r: unknown) { return (r as { content: Array<{ text: string }> }).content[0].text; }

async function loadPlugin(config: Record<string, unknown> = {}) {
  const { createEntry } = await import("../src/index.js");
  const entry = createEntry();
  const api = makeApi(config);
  entry.register(api);
  return { entry, api };
}

// Use a date 2 days from now so it's always in a 30-day window but not 7-day default
const NEAR_DATE = new Date(Date.now() + 2*86400000);
const NEAR_DT = `${NEAR_DATE.getFullYear()}${String(NEAR_DATE.getMonth()+1).padStart(2,'0')}${String(NEAR_DATE.getDate()).padStart(2,'0')}T100000`;
// Use a date 60 days from now — outside any normal test window
const FAR_DATE = new Date(Date.now() + 60*86400000);
const FAR_DT = `${FAR_DATE.getFullYear()}${String(FAR_DATE.getMonth()+1).padStart(2,'0')}${String(FAR_DATE.getDate()).padStart(2,'0')}T120000`;

const ICS_BODY = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
DTSTART:${NEAR_DT}
DTEND:${NEAR_DT.replace('T100000','T110000')}
SUMMARY:Team Standup
LOCATION:Zoom
UID:abc123@example.com
END:VEVENT
BEGIN:VEVENT
DTSTART:${FAR_DT}
DTEND:${FAR_DT.replace('T120000','T130000')}
SUMMARY:Future Event
UID:def456@example.com
END:VEVENT
END:VCALENDAR`;

describe("plugin entry", () => {
  it("has correct id and name", async () => {
    const { entry } = await loadPlugin();
    expect(entry.id).toBe("ics-calendar");
    expect(entry.name).toBe("ICS Calendar");
  });

  it("registers ics_calendar_fetch", async () => {
    const { api } = await loadPlugin();
    expect(api.tools["ics_calendar_fetch"]).toBeDefined();
  });
});

describe("ics_calendar_fetch", () => {
  it.each([
    ["", "PUBLIC"], ["CLASS:X-UNKNOWN", "PRIVATE"], ["CLASS:CONFIDENTIAL", "CONFIDENTIAL"],
  ])("classifies %s as %s according to iCalendar rules", async (line, classification) => {
    mockHttp(ICS_BODY.replace("SUMMARY:Team Standup", "SUMMARY:Team Standup\n" + line));
    const { api } = await loadPlugin();
    const result = await api.tools.ics_calendar_fetch.execute("id", { url: "https://example.test/calendar" });
    expect(resultText(result).events[0].classification).toBe(classification);
  });

  it("retains CLASS and repeated attendees in the model view", async () => {
    mockHttp(ICS_BODY.replace("SUMMARY:Team Standup", [
      "SUMMARY:Team Standup", "CLASS:PRIVATE",
      'ATTENDEE;CN="Example: One":mailto:one@example.test',
      "ATTENDEE:mailto:two@example.test",
    ].join("\n")));
    const { api } = await loadPlugin();
    const result = await api.tools.ics_calendar_fetch.execute("id", { url: "https://example.test/calendar" });
    expect(resultText(result).events[0]).toMatchObject({
      classification: "PRIVATE", attendees: ["one@example.test", "two@example.test"],
    });
    expect(modelText(result)).toContain("privacy: private");
    expect(modelText(result)).toContain("attendees: one@example.test, two@example.test");
  });

  it("returns error when neither calendar_id nor url provided", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["ics_calendar_fetch"].execute("id", {}));
    expect(data).toHaveProperty("error");
  });

  it("fetches and parses events from a URL", async () => {
    const { api } = await loadPlugin();
    mockHttp(ICS_BODY);
    const data = resultText(await api.tools["ics_calendar_fetch"].execute("id", { url: "http://example.com/cal.ics", label: "Test", days: 30 }));
    expect(data.calendar).toBe("Test");
    expect(data.count).toBe(1); // only the near-future event
    expect(data.events[0].summary).toBe("Team Standup");
    expect(data.events[0].location).toBe("Zoom");
  });

  it("limits to after/before (inclusive, local days)", async () => {
    const { api } = await loadPlugin();
    const ics = `BEGIN:VCALENDAR
BEGIN:VEVENT
DTSTART:20261026T235900
SUMMARY:Late on the 26th
UID:a
END:VEVENT
BEGIN:VEVENT
DTSTART:20261027T090000
DTEND:20261027T100000
SUMMARY:On the 27th
UID:b
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20261028
SUMMARY:All day on the 28th
UID:c
END:VEVENT
END:VCALENDAR`;
    mockHttp(ics);
    const one = resultText(await api.tools["ics_calendar_fetch"].execute("id", { url: "http://example.com/c.ics", after: "2026-10-27", before: "2026-10-27" }));
    expect(one).toMatchObject({ start_date: "2026-10-27", end_date: "2026-10-28", days: 1, count: 1 });
    expect(one.events[0]).toMatchObject({ summary: "On the 27th", start: "2026-10-27 09:00", end: "2026-10-27 10:00" });
    mockHttp(ics);
    const two = resultText(await api.tools["ics_calendar_fetch"].execute("id", { url: "http://example.com/c.ics", after: "2026-10-27", before: "2026-10-28" }));
    expect(two.events.map((e: { start: string }) => e.start)).toEqual(["2026-10-27 09:00", "2026-10-28"]);
  });

  it("shows the model one line per event", async () => {
    const { api } = await loadPlugin();
    mockHttp(`BEGIN:VCALENDAR
BEGIN:VEVENT
DTSTART:20261027T090000
DTEND:20261027T100000
SUMMARY:Dentist
LOCATION:Main St
DESCRIPTION:Bring the forms
UID:x
END:VEVENT
END:VCALENDAR`);
    const r = await api.tools["ics_calendar_fetch"].execute("id", { url: "http://example.com/c.ics", label: "Family", after: "2026-10-27", before: "2026-10-27" });
    expect(modelText(r)).toBe("Family: 1 events, 2026-10-27 to 2026-10-28\n2026-10-27 09:00–10:00 Dentist @ Main St | privacy: public");
    expect(resultText(r).events[0].description).toBe("Bring the forms");
  });

  it("converts UTC times to local wall time", async () => {
    const { api } = await loadPlugin();
    mockHttp(`BEGIN:VCALENDAR
BEGIN:VEVENT
DTSTART:20261027T160000Z
SUMMARY:UTC
UID:u
END:VEVENT
END:VCALENDAR`);
    const data = resultText(await api.tools["ics_calendar_fetch"].execute("id", { url: "http://example.com/c.ics", after: "2026-10-26", before: "2026-10-28" }));
    const local = new Date("2026-10-27T16:00:00Z");
    const pad = (n: number) => String(n).padStart(2, "0");
    expect(data.events[0].start).toBe(`${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}`);
  });

  it("rejects bad dates", async () => {
    const { api } = await loadPlugin();
    expect(resultText(await api.tools["ics_calendar_fetch"].execute("id", { url: "http://example.com/c.ics", after: "tomorrow" })).error).toMatch(/YYYY-MM-DD/);
    expect(resultText(await api.tools["ics_calendar_fetch"].execute("id", { url: "http://example.com/c.ics", after: "2026-10-28", before: "2026-10-27" })).error).toMatch(/on or after/);
  });

  it("returns error when calendar_id not found in config", async () => {
    const { api } = await loadPlugin({ calendars: [] });
    const data = resultText(await api.tools["ics_calendar_fetch"].execute("id", { calendar_id: "personal" }));
    expect(data).toMatchObject({ error: expect.stringContaining("personal") });
  });

  it("resolves calendar_id from config", async () => {
    const { api } = await loadPlugin({ calendars: [{ id: "personal", label: "Personal", url: "http://example.com/personal.ics" }] });
    mockHttp(ICS_BODY);
    const data = resultText(await api.tools["ics_calendar_fetch"].execute("id", { calendar_id: "personal", days: 30 }));
    expect(data.calendar).toBe("Personal");
  });

  it("surfaces HTTP errors", async () => {
    const { api } = await loadPlugin();
    const res = new EventEmitter() as NodeJS.EventEmitter & { statusCode: number };
    res.statusCode = 404;
    const req = new EventEmitter() as NodeJS.EventEmitter & { destroy: () => void };
    req.destroy = vi.fn();
    vi.spyOn(http, "get").mockImplementationOnce((_url, _opts, cb) => {
      if (cb) cb(res as Parameters<typeof cb>[0]);
      setTimeout(() => { res.emit("data", Buffer.from("Not found")); res.emit("end"); }, 0);
      return req as unknown as ReturnType<typeof http.get>;
    });
    vi.spyOn(https, "get").mockImplementationOnce((_url, _opts, cb) => {
      if (cb) cb(res as Parameters<typeof cb>[0]);
      setTimeout(() => { res.emit("data", Buffer.from("Not found")); res.emit("end"); }, 0);
      return req as unknown as ReturnType<typeof https.get>;
    });
    const data = resultText(await api.tools["ics_calendar_fetch"].execute("id", { url: "http://example.com/cal.ics", days: 7 }));
    expect(data).toHaveProperty("error");
  });
});

it("includes overlaps and recurring occurrences, retaining only availability fields", async () => {
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:earlier", "DTSTART;VALUE=DATE:20260307",
    "DTEND;VALUE=DATE:20260309", "SUMMARY:Private title", "END:VEVENT",
    "BEGIN:VEVENT", "UID:series", "DTSTART:20260301T160000Z", "DTEND:20260301T170000Z",
    "RRULE:FREQ=DAILY;COUNT=10", "TRANSP:TRANSPARENT", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  mockHttp(ics);
  const { api } = await loadPlugin();
  const args = { url: "https://example.test/calendar", after: "2026-03-08", before: "2026-03-08",
    availability: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const result = resultText(await api.tools.ics_calendar_fetch.execute("id", args));
  expect(result).toMatchObject({ complete: true, count: 2, events: [
    { start: "2026-03-07", end: "2026-03-09", is_all_day: true, busy_type: "busy" },
    { start: "2026-03-08T16:00:00.000Z", busy_type: "free" },
  ] });
  expect(JSON.stringify(result)).not.toContain("Private title");
  mockHttp("<html>unavailable</html>");
  expect(resultText(await api.tools.ics_calendar_fetch.execute("id", args)).error).toBeTruthy();
});

it("counts recurrence overrides once and uses their moved times", async () => {
  const { busyIntervals } = await import("../src/handlers.js");
  const data = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:s", "DTSTART:20261215T120000Z",
    "DTEND:20261215T130000Z", "RRULE:FREQ=DAILY", "END:VEVENT",
    "BEGIN:VEVENT", "UID:s", "DTSTART:20261216T140000Z", "DTEND:20261216T150000Z",
    "RECURRENCE-ID:20261216T120000Z", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  expect(busyIntervals(data, new Date("2026-12-16"), new Date("2026-12-17")))
    .toMatchObject([{ start: "2026-12-16T14:00:00.000Z", end: "2026-12-16T15:00:00.000Z" }]);
});

it.each([
  [206, {}],
  [200, { age: "120", "cache-control": "public, max-age=60" }],
  [200, { age: "301" }],
  [200, { "content-range": "bytes 0-120/500" }],
])("refuses partial or stale ICS coverage (%i, %j)", async (status, headers) => {
  mockHttp("BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR", status, headers);
  const { api } = await loadPlugin();
  const result = resultText(await api.tools.ics_calendar_fetch.execute("id", {
    url: "https://example.test/calendar", availability: Intl.DateTimeFormat().resolvedOptions().timeZone,
    after: "2026-12-17", before: "2026-12-17",
  }));
  expect(result.error).toBeTruthy();
  expect(result.complete).toBeUndefined();
});

it.each([
  "RRULE:FREQ=DAILY;COUNT=0", "RRULE:FREQ=YEARLY;BYMONTHDAY=32",
  "RRULE:FREQ=INVALID", "RRULE:FREQ=WEEKLY;INTERVAL=0", "RRULE:FREQ=DAILY;COUNT=bad",
  "RRULE:FREQ=DAILY;UNKNOWN=X", "RRULE:FREQ=DAILY\nRRULE:FREQ=WEEKLY",
  "RRULE:FREQ=DAILY\nEND:VEVENT\nBEGIN:VEVENT\nUID:s\nRECURRENCE-ID;RANGE=THISANDFUTURE:20261216T120000Z\nDTSTART:20261216T140000Z\nDTEND:20261216T150000Z",
])("refuses unsupported or dropped recurrence data (%s)", async rule => {
  const { busyIntervals } = await import("../src/handlers.js");
  const data = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:s", "DTSTART:20261215T120000Z",
    "DTEND:20261215T130000Z", rule, "END:VEVENT", "END:VCALENDAR",
  ].join("\n");
  expect(() => busyIntervals(data, new Date("2026-12-17"), new Date("2026-12-18"))).toThrow();
});

it.each([
  "DTSTART:20261223T160000Z\nDTEND:20261223T170000Z\nRRULE:FREQ=DAILY;UNTIL=20261224T180000ZZ",
  "DTSTART;TZID=Custom-Eastern:20261223T090000\nDTEND;TZID=Custom-Eastern:20261223T100000",
])("marks the entire feed unavailable on an unresolvable event %s", async body => {
  mockHttp(["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:bad", body,
    "END:VEVENT", "END:VCALENDAR"].join("\r\n"));
  const { api } = await loadPlugin();
  const result = resultText(await api.tools.ics_calendar_fetch.execute("id", {
    url: "https://example.test/calendar", availability: Intl.DateTimeFormat().resolvedOptions().timeZone,
    after: "2026-12-24", before: "2026-12-24",
  }));
  expect(result).toEqual({ error: "Calendar coverage unavailable" });
});
