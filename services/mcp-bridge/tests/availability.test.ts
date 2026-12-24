import { expect, it, vi } from "vitest";
import { findFreeTime } from "../src/availability.js";

const now = new Date("2026-03-06T15:00Z");
const request = { start: "2026-03-07T21:00:00-08:00", end: "2026-03-09T10:00:00-07:00", minutes: 45 };
const feed = { complete: true, start_date: "2026-03-07", end_date: "2026-03-09",
  fetched_at: now.toISOString(), events: [], count: 0 };
const run = (invoke: () => Promise<unknown>, params = request) => findFreeTime(params,
  [{ tool: "one" }, { tool: "two" }], "agent", "America/Los_Angeles", now, invoke);

it("merges overlaps across sources and uses Pacific calendar days across DST", async () => {
  const busy = { is_all_day: false, is_cancelled: false, busy_type: "tentative" };
  const first = { ...busy, start: "2026-03-07T20:00", end: "2026-03-07T21:30" };
  const invoke = vi.fn().mockResolvedValueOnce({ ...feed, count: 2, events: [
    first, { ...busy, is_all_day: true, start: "2026-03-08", end: "2026-03-09" },
  ] }).mockResolvedValueOnce({ ...feed, count: 3, events: [
    { ...first, start: "2026-03-07T21:15", end: "2026-03-07T22:00" },
    { ...first, busy_type: "free", end: request.end }, { ...first, is_cancelled: true, end: request.end },
  ] });
  expect(await run(invoke)).toEqual({ minutes: 45, coverage: "complete", windows: [
    { start: "2026-03-07T22:00:00-08:00", end: "2026-03-08T00:00:00-08:00" },
    { start: "2026-03-09T00:00:00-07:00", end: request.end },
  ] });
});

it("requires every feed, valid boundaries, freshness, complete coverage and bounded inputs", async () => {
  for (const bad of [undefined, { error: "private" }, { ...feed, count: 1 }, { ...feed, events: undefined },
    { ...feed, fetched_at: "2026-03-01T12:00:00Z" }, { ...feed, complete: false }, { ...feed, end_date: "2026-03-08" }]) {
    await expect(run(vi.fn().mockResolvedValueOnce(feed).mockResolvedValueOnce(bad))).rejects.toThrow();
  }
  await expect(run(async () => feed, { ...request, minutes: 481 })).rejects.toThrow();
  await expect(run(async () => feed, { ...request, end: "2026-04-30T11:00Z" })).rejects.toThrow();
});

it("rejects the whole query even when an invalid interval was marked free or canceled", async () => {
  for (const attrs of [{ is_cancelled: true, busy_type: "busy" }, { is_cancelled: false, busy_type: "free" }]) {
    const event = { start: "2026-03-08T02:30:00", end: "2026-03-08T03:30:00", is_all_day: false, ...attrs };
    await expect(run(async () => ({ ...feed, count: 1, events: [event] }))).rejects.toThrow();
  }
});
