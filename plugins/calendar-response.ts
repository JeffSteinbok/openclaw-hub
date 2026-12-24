import type { IncomingMessage } from "node:http";

/** Availability cannot use a partial body or turn an old cached feed into a fresh one. */
export function freshCalendarResponse(res: IncomingMessage, now = Date.now()) {
  const headers = res.headers ?? {};
  if (res.statusCode !== 200 || res.complete === false || headers["content-range"] !== undefined ||
      /\b11[01]\b/.test(headers.warning ?? "")) return false;

  const age = Number(headers.age ?? 0);
  const date = headers.date === undefined ? now : Date.parse(headers.date);
  const seconds = Math.max(age, Math.floor((now - date) / 1000));
  if (!Number.isSafeInteger(age) || age < 0 || !Number.isFinite(seconds) || seconds > 300 || date > now + 300_000) {
    return false;
  }
  for (const directive of (headers["cache-control"] ?? "").split(",")) {
    if (!/^\s*(s-maxage|max-age)\b/i.test(directive)) continue;
    const max = directive.match(/=\s*"?(\d+)"?\s*$/);
    if (!max || seconds > Number(max[1])) return false;
  }
  return headers.expires === undefined || Date.parse(headers.expires) >= now;
}
