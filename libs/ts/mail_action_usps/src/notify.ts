/**
 * Notification routing for USPS mail alerts.
 *
 * Routes notifications to different recipients based on the addressee.
 * Config lives at <mail workspace>/usps-mail/config.json.
 * Notifications are planned first, then optionally delivered via `openclaw message send`.
 */

import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

import { join } from "node:path";
import { deliverOnce } from "./delivery.js";
import { getConfigFile, openClawStateDir } from "./paths.js";

export interface RouteConfig {
  channel?: string;
  target?: string;
  /** Case-insensitive substrings of the addressee that select this route. */
  addressee_patterns?: string[];
  /** Append a household-wide routine/junk count to this route's notification. */
  summary?: boolean;
}

export type RoutingConfig = Record<string, RouteConfig>;

/**
 * Load plugin config (routing, etc.).
 */
export function loadConfig(
  workspaceAgent?: string,
): Record<string, unknown> {
  if (!workspaceAgent) {
    throw new Error("workspace_agent is required");
  }
  const configFile = getConfigFile(workspaceAgent);
  if (existsSync(configFile)) {
    return JSON.parse(readFileSync(configFile, "utf-8"));
  }
  return {};
}

/**
 * Determine routing key from addressee name.
 *
 * Routes are checked in config order and the first route with a matching
 * `addressee_patterns` entry wins, so list the route that should receive
 * joint mail first. Unmatched addressees fall back to `default`.
 */
export function classifyRecipient(
  addressee: string | null | undefined,
  routing: RoutingConfig = {},
): string {
  const low = (addressee ?? "").toLowerCase();

  for (const [key, route] of Object.entries(routing)) {
    if (key === "default") continue;
    for (const pat of route.addressee_patterns ?? []) {
      if (pat && low.includes(pat.toLowerCase())) {
        return key;
      }
    }
  }

  return "default";
}

/**
 * Send a notification via openclaw message send.
 */
export function sendMessage(
  message: string,
  channel: string,
  target: string,
): boolean {
  if (!target) {
    process.stderr.write(`[NOTIFY] no target\n`);
    return false;
  }

  try {
    execFileSync(
      "openclaw",
      ["message", "send", "--channel", channel, "--target", target, "--message", message],
      { timeout: 30000, stdio: ["pipe", "pipe", "pipe"] },
    );
    return true;
  } catch {
    process.stderr.write(
      `[NOTIFY] send failed\n`,
    );
    return false;
  }
}

export interface NotificationEntry {
  recipient: string;
  target: string;
  channel: string;
  message: string;
  items: Array<Record<string, unknown>>;
  sent?: boolean;
  skipped?: boolean;
}

function renderLines(dateStr: string, notifyItems: Array<Record<string, unknown>>) {
  const lines: string[] = [
    `📬 USPS Mail (${dateStr}) — ${notifyItems.length} important for you:`,
  ];
  for (const item of notifyItems) {
    const sender = String(item.sender || "Unknown").replace(/[\r\n]/g, " ").slice(0, 80);
    const kind = String(item.kind ?? "unknown");
    const label = kind === "card" && item.address_method === "handwritten"
      ? `Handwritten card from ${sender}`
      : `${sender} ${kind === "unknown" ? "mail" : kind}`;
    lines.push(item.kind ? label : `  🔴 [${String(item.importance).toUpperCase()}] ${sender}`);
  }
  return lines;
}

/**
 * Build per-recipient USPS notification payloads without sending them.
 */
export function buildNotificationPlan(
  dateStr: string,
  items: Array<Record<string, unknown>>,
  options?: {
    config?: Record<string, unknown>;
    recipients?: ReadonlyMap<Record<string, unknown>, string>;
    workspaceAgent?: string;
    /** Fallback notification channel when routing config has no default. */
    defaultChannel?: string;
    /** Fallback notification target when routing config has no default. */
    defaultTarget?: string;
  },
): NotificationEntry[] {
  const opts = options ?? {};
  if (!opts.config && !opts.workspaceAgent) {
    throw new Error(
      "workspace_agent is required when config is not provided",
    );
  }
  const config = opts.config ?? loadConfig(opts.workspaceAgent);
  let routing = config.routing as RoutingConfig | undefined;
  const defaultChannel = "discord";

  if (!routing || Object.keys(routing).length === 0) {
    routing = {
      default: {
        channel: opts.defaultChannel ?? defaultChannel,
        target: opts.defaultTarget ?? "",
      },
    };
  }

  // Bucket items by recipient
  const buckets = new Map<string, { key: string; items: Record<string, unknown>[]; summary: boolean }>();
  for (const item of items) {
    const recipient = opts.recipients?.get(item);
    const target = recipient && Object.hasOwn(routing, recipient) ? routing[recipient]?.target : undefined;
    const key = recipient && typeof target === "string" && target.trim()
      ? recipient
      : classifyRecipient(item.addressee as string, routing);
    const dest = routing[key] ?? routing.default;
    if (!dest) continue;
    const id = JSON.stringify([dest.channel ?? defaultChannel, dest.target ?? ""]);
    const bucket = buckets.get(id) ?? { key, items: [], summary: false };
    bucket.items.push(item);
    bucket.summary ||= !!dest.summary;
    buckets.set(id, bucket);
  }

  const results: NotificationEntry[] = [];
  const otherItems = items.filter((it) =>
    ["low", "junk", "ad", "medium"].includes(it.importance as string),
  );

  for (const { key, items: keyItems, summary } of buckets.values()) {
    const dest = routing[key] ?? routing.default;
    if (!dest) continue;

    const notifyItems = keyItems.filter((it) =>
      ["urgent", "high"].includes(it.importance as string),
    );
    if (notifyItems.length === 0) continue;

    const lines = renderLines(dateStr, notifyItems);

    // Household routine/junk summary for routes that opt in
    if (summary && !notifyItems.some(item => item.kind) && otherItems.length > 0) {
      const junk = otherItems.filter((it) =>
        ["junk", "ad"].includes(it.importance as string),
      ).length;
      const rest = otherItems.length - junk;
      const parts: string[] = [];
      if (rest) parts.push(`${rest} routine`);
      if (junk) parts.push(`${junk} junk`);
      if (parts.length > 0) {
        lines.push(`  Also: ${parts.join(", ")}`);
      }
    }

    const msg = lines.join("\n");
    const channel = dest.channel ?? defaultChannel;
    const target = dest.target ?? "";
    results.push({
      recipient: key,
      target,
      channel,
      message: msg,
      items: notifyItems,
    });
  }

  return results;
}

/**
 * Route important items to the right recipients and send notifications.
 */
export function routeAndNotify(
  dateStr: string,
  items: Array<Record<string, unknown>>,
  options?: { trackDelivery?: boolean; dryRun?: boolean; workspaceAgent?: string; defaultChannel?: string; defaultTarget?: string; recipients?: ReadonlyMap<Record<string, unknown>, string> },
): NotificationEntry[] {
  const opts = options ?? {};
  if (!opts.workspaceAgent) {
    throw new Error("workspace_agent is required");
  }
  const plan = buildNotificationPlan(dateStr, items, {
    workspaceAgent: opts.workspaceAgent,
    defaultChannel: opts.defaultChannel,
    defaultTarget: opts.defaultTarget,
    recipients: opts.recipients,
  });
  const results: NotificationEntry[] = [];
  for (const entry of plan) {
    let sent = false;
    if (opts.dryRun) {
      process.stderr.write(
        "[NOTIFY] dry run\n",
      );
    } else if (opts.trackDelivery) {
      const file = join(openClawStateDir(), "state", "usps-delivery.sqlite");
      try {
        const delivery = deliverOnce(file, entry.channel, entry.target, entry.items, pending =>
          sendMessage(renderLines(dateStr, pending).join("\n"), entry.channel, entry.target));
        const skipped = entry.items.filter(item => !delivery.pending.includes(item));
        if (skipped.length) results.push({ ...entry, items: skipped, skipped: true, message: "" });
        if (delivery.pending.length) results.push({
          ...entry, items: delivery.pending, sent: delivery.sent,
          message: renderLines(dateStr, delivery.pending).join("\n"),
        });
      } catch {
        // Fail closed if tracking is unavailable. The action surfaces a retry warning.
        results.push({ ...entry, sent: false });
      }
      continue;
    } else {
      sent = sendMessage(entry.message, entry.channel, entry.target);
    }
    results.push({ ...entry, sent });
  }
  return results;
}
