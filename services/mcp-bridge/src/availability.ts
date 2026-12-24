import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import type { InvokeCall } from "./config.js";
import type { DirectInvoke } from "./gateway.js";

export const availabilitySchema = z.strictObject({
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  minutes: z.number().int().min(5).max(480),
});

const coverage = z.strictObject({
  start_date: z.iso.date(), end_date: z.iso.date(), fetched_at: z.iso.datetime(),
  complete: z.literal(true), count: z.number().int().nonnegative(),
  events: z.array(z.strictObject({
    start: z.string(), end: z.string(), is_all_day: z.boolean(), busy_type: z.string(),
    is_cancelled: z.boolean(),
  })).max(5000),
});

export function localTime(ms: number, zone: string) {
  return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone).toString({ timeZoneName: "never" });
}

function instant(value: string, allDay: boolean, zone: string) {
  if (allDay && z.iso.date().safeParse(value).success) {
    return Temporal.PlainDate.from(value).toZonedDateTime(zone).epochMilliseconds;
  }
  const dt = z.iso.datetime({ offset: true }).safeParse(value).success
    ? Temporal.Instant.from(value).toZonedDateTimeISO(zone)
    : Temporal.PlainDateTime.from(z.iso.datetime({ local: true }).parse(value))
        .toZonedDateTime(zone, { disambiguation: "reject" });
  if (allDay && !dt.toPlainTime().equals("00:00")) throw new Error("Invalid all-day boundary");
  return dt.epochMilliseconds;
}

export async function findFreeTime(input: unknown, sources: InvokeCall[], agent: string, zone: string,
  now: Date, invoke: DirectInvoke) {
  const request = availabilitySchema.parse(input);
  const start = Date.parse(request.start);
  const end = Date.parse(request.end);
  const duration = request.minutes * 60_000;
  if (!(start > now.getTime() && end - start >= duration && end - start <= 7 * 86400_000) || !sources.length) {
    throw new Error("Invalid interval");
  }
  const after = localTime(start, zone).slice(0, 10);
  const before = localTime(end - 1, zone).slice(0, 10);
  const busy: [number, number][] = [];
  for (const source of sources) {
    // Require an explicit completeness signal. Old providers return listing data only.
    const result = coverage.parse(await invoke(agent, source.tool, { ...source.args, after, before, availability: zone }));
    const age = now.getTime() - Date.parse(result.fetched_at);
    if (result.start_date !== after || result.end_date !== before || result.count !== result.events.length ||
        Math.abs(age) > 300_000) throw new Error("Incomplete feed");
    for (const event of result.events) {
      const from = instant(event.start, event.is_all_day, zone);
      const to = instant(event.end, event.is_all_day, zone);
      if (from >= to) throw new Error("Invalid event");
      if (event.is_cancelled || event.busy_type.toLowerCase() === "free") continue;
      if (from < end && to > start) busy.push([from, to]);
    }
  }

  let cursor = start;
  const windows = [];
  busy.sort(([a], [b]) => a - b);
  busy.push([end, end]);
  for (const [from, to] of busy) {
    if (from - cursor >= duration) {
      windows.push({ start: localTime(cursor, zone), end: localTime(from, zone) });
      if (windows.length === 3) break;
    }
    cursor = Math.max(cursor, to);
  }
  return { minutes: request.minutes, coverage: "complete", windows };
}
