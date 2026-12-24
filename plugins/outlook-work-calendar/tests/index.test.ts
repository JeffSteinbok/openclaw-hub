import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import http from "node:http";
import https from "node:https";
import { EventEmitter } from "node:events";

let lastRequest: { write: ReturnType<typeof vi.fn> } | undefined;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); lastRequest = undefined; });

/** The CalendarPageView window the plugin asked EWS for. */
function requestedWindow() {
  const body = JSON.parse(String(lastRequest?.write.mock.calls.at(-1)?.[0]));
  return body.Body.Paging as { StartDate: string; EndDate: string };
}

function mockHttp(body: string, statusCode = 200, headers = {}) {
  const res = new EventEmitter() as NodeJS.EventEmitter & { statusCode: number };
  res.statusCode = statusCode;
  Object.assign(res, { headers });
  const req = new EventEmitter() as NodeJS.EventEmitter & { destroy:()=>void; end:()=>void; write:ReturnType<typeof vi.fn> };
  req.destroy = vi.fn(); req.end = vi.fn(); req.write = vi.fn();
  lastRequest = req;
  [http, https].forEach(mod => vi.spyOn(mod, "request").mockImplementationOnce((_url, _opts, cb) => {
    if (cb) cb(res as Parameters<typeof cb>[0]);
    setTimeout(() => { res.emit("data", Buffer.from(body)); res.emit("end"); }, 0);
    return req as unknown as ReturnType<typeof http.request>;
  }));
}

interface ToolDef { name: string; execute: (id: string, params: Record<string,unknown>) => Promise<unknown> }
function makeApi() { const tools: Record<string,ToolDef> = {}; return { pluginConfig:{}, registerTool(t:unknown){tools[(t as ToolDef).name]=t as ToolDef;}, tools }; }
// The full result (content is a compact view for the model).
function resultText(r: unknown) { return (r as { details: unknown }).details as any; }
function modelText(r: unknown) { return (r as { content: Array<{ text: string }> }).content[0].text; }
async function loadPlugin() { const { createEntry } = await import("../src/index.js"); const entry = createEntry(); const api = makeApi(); entry.register(api); return { entry, api }; }

const WORK_EVENTS_RESPONSE = JSON.stringify({
  Body: { ResponseMessages: { Items: [{ RootFolder: { Items: [
    { Subject: "1:1 with Manager", Start: "2026-05-03T10:00:00", End: "2026-05-03T10:30:00", Location: { DisplayName: "Teams" }, FreeBusyType: "Busy", IsAllDayEvent: false, Sensitivity: "Normal" },
  ]}}]}}
});

describe("plugin entry", () => {
  it("has correct id and name", async () => { const { entry } = await loadPlugin(); expect(entry.id).toBe("outlook-work-calendar"); });
  it("registers outlook_work_calendar_fetch", async () => { const { api } = await loadPlugin(); expect(api.tools["outlook_work_calendar_fetch"]).toBeDefined(); });
});

describe("outlook_work_calendar_fetch", () => {
  beforeEach(() => {
    vi.stubEnv("OUTLOOK_WORK_CALENDAR_URL", "https://outlook.office365.com/owa/calendar/abc");
    vi.stubEnv("OUTLOOK_WORK_FOLDER_ID", "folder-123");
  });

  it("keeps upstream sensitivity and attendees visible to the owning agent", async () => {
    const fixture = JSON.parse(WORK_EVENTS_RESPONSE);
    const event = fixture.Body.ResponseMessages.Items[0].RootFolder.Items[0];
    event.Sensitivity = "Private";
    event.RequiredAttendees = [{ Mailbox: { Name: "Example", EmailAddress: "person@example.test" } }];
    mockHttp(JSON.stringify(fixture));
    const { api } = await loadPlugin();
    const result = await api.tools.outlook_work_calendar_fetch.execute("id", {});
    expect(resultText(result).events[0]).toMatchObject({
      sensitivity: "private", attendees: [{ name: "Example", email: "person@example.test" }],
    });
    expect(modelText(result)).toContain("privacy: private");
  });

  it("returns error when env vars missing", async () => {
    vi.stubEnv("OUTLOOK_WORK_CALENDAR_URL", undefined);
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["outlook_work_calendar_fetch"].execute("id", {}));
    expect(data).toHaveProperty("error");
  });

  it("fetches and returns work calendar events", async () => {
    mockHttp(WORK_EVENTS_RESPONSE);
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["outlook_work_calendar_fetch"].execute("id", { days: 7 })) as { count: number; events: Array<Record<string,unknown>> };
    expect(data.count).toBe(1);
    expect(data.events[0].subject).toContain("1:1");
    expect(data.events[0].location).toBe("Teams");
  });

  it("shows the model one line per event", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-01T15:00:00Z"));
    mockHttp(WORK_EVENTS_RESPONSE);
    const { api } = await loadPlugin();
    const text = modelText(await api.tools["outlook_work_calendar_fetch"].execute("id", { after: "2026-05-03", before: "2026-05-03" }));
    expect(text.split("\n")[1]).toBe("2026-05-03 10:00–10:30 1:1 with Manager @ Teams | privacy: normal");
  });

  it("queries an explicit date range with an inclusive end day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-01T15:00:00Z"));
    mockHttp(WORK_EVENTS_RESPONSE);
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["outlook_work_calendar_fetch"].execute("id", {
      after: "2026-05-01", before: "2026-05-03",
    })) as { start_date: string; end_date: string };
    const win = requestedWindow();
    expect(win.StartDate).toBe("2026-05-01T00:00:00.000");
    // EWS page view end is exclusive, so an inclusive 05-03 runs to 05-04.
    expect(win.EndDate).toBe("2026-05-04T00:00:00.000");
    expect(data.start_date).toBe("2026-05-01");
    expect(data.end_date).toBe("2026-05-03");
  });

  it("treats after === before as a single day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-01T15:00:00Z"));
    mockHttp(WORK_EVENTS_RESPONSE);
    const { api } = await loadPlugin();
    await api.tools["outlook_work_calendar_fetch"].execute("id", { after: "2026-05-03", before: "2026-05-03" });
    const win = requestedWindow();
    expect(win.StartDate).toBe("2026-05-03T00:00:00.000");
    expect(win.EndDate).toBe("2026-05-04T00:00:00.000");
  });

  it("rejects a future range beyond the published window without requesting EWS", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-25T15:00:00Z"));
    try {
      const request = vi.spyOn(https, "request");
      const { api } = await loadPlugin();
      const fetch = api.tools["outlook_work_calendar_fetch"];
      for (const args of [
        { after: "2027-02-01", before: "2027-02-07" },
        { start_date: "2027-02-01", end_date: "2027-02-07" },
        { days: 29 },
      ]) {
        const data = resultText(await fetch.execute("id", args));
        expect(data.error).toContain("through 2026-12-22");
      }
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [200, "", "empty response"],
    [200, "<html>", "invalid JSON response"],
    [503, "", "HTTP 503"],
    [200, '{"Body":{}}', "did not return calendar data"],
    [200, '{"Body":{"ResponseMessages":{"Items":[{"ResponseClass":"Error","ResponseCode":"ErrorAccessDenied"}]}}}', "ErrorAccessDenied"],
  ])("reports upstream failure for HTTP %i with body %j", async (status, body, message) => {
    mockHttp(body, status);
    const { api } = await loadPlugin();
    const result = resultText(await api.tools["outlook_work_calendar_fetch"].execute("id", {}));
    expect(result.error).toContain(message);
  });

  it.each([
    [{}, false], [{ Items: [], IncludesLastItemInRange: false }, false], [{ Items: [] }, true],
  ])("distinguishes missing or partial work feeds from empty ones (%j)", async (RootFolder, expected) => {
    mockHttp(JSON.stringify({ Body: { ResponseMessages: { Items: [{ ResponseClass: "Success", RootFolder }] } } }));
    const { api } = await loadPlugin();
    const result = resultText(await api.tools.outlook_work_calendar_fetch.execute("id", {
      availability: "America/Los_Angeles", days: 1,
    }));
    expect(!!result.complete).toBe(expected);
  });

  it("supports past date ranges, which the days window cannot reach", async () => {
    mockHttp(WORK_EVENTS_RESPONSE);
    const { api } = await loadPlugin();
    await api.tools["outlook_work_calendar_fetch"].execute("id", { after: "2020-01-01", before: "2020-01-31" });
    const win = requestedWindow();
    expect(win.StartDate).toBe("2020-01-01T00:00:00.000");
    expect(win.EndDate).toBe("2020-02-01T00:00:00.000");
  });
});

it.each([
  [206, {}],
  [200, { age: "120", "cache-control": "public, max-age=60" }],
  [200, { expires: "Wed, 01 Jan 2020 00:00:00 GMT" }],
  [200, { "content-range": "bytes 0-120/500" }],
])("refuses partial or stale work coverage (%i, %j)", async (status, headers) => {
  vi.stubEnv("OUTLOOK_WORK_CALENDAR_URL", "https://example.test");
  vi.stubEnv("OUTLOOK_WORK_FOLDER_ID", "folder");
  mockHttp(JSON.stringify({ Body: { ResponseMessages: { Items: [
    { ResponseClass: "Success", RootFolder: { Items: [] } },
  ] } } }), status, headers);
  const { api } = await loadPlugin();
  const result = resultText(await api.tools.outlook_work_calendar_fetch.execute("id", {
    availability: "America/Los_Angeles", days: 1,
  }));
  expect(result.error).toMatch(/coverage unavailable/);
  expect(result.complete).toBeUndefined();
});
