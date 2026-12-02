/**
 * JMAP HTTP client functions.
 */

import { JMAP_API, EMAIL_PROPS } from "./config.js";
import { log } from "./config.js";

// ── Types ────────────────────────────────────────────────────

export type JmapMethodCall = [string, Record<string, unknown>, string];

export interface JmapResponse {
  methodResponses: Array<[string, Record<string, unknown>, string]>;
  [key: string]: unknown;
}

export interface JmapEmail {
  id: string;
  from?: Array<{ name?: string; email?: string }>;
  subject?: string;
  receivedAt?: string;
  textBody?: Array<{ partId: string; type?: string }>;
  htmlBody?: Array<{ partId: string; type?: string }>;
  bodyValues?: Record<string, { value: string; isEncodingProblem?: boolean; isTruncated?: boolean }>;
  blobId?: string;
  mailboxIds?: Record<string, boolean>;
  _matched_mailbox?: string;
  _account_id?: string;
  [key: string]: unknown;
}

// ── JMAP API call ────────────────────────────────────────────

export async function jmap(
  token: string,
  calls: JmapMethodCall[],
): Promise<JmapResponse> {
  const body = JSON.stringify({
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
    methodCalls: calls,
  });

  const resp = await fetch(JMAP_API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body,
  });

  if (!resp.ok) {
    throw new Error(`JMAP API error: ${resp.status} ${resp.statusText}`);
  }

  return (await resp.json()) as JmapResponse;
}

// ── Session ──────────────────────────────────────────────────

export async function getJmapSession(
  token: string,
): Promise<Record<string, unknown>> {
  const resp = await fetch("https://api.fastmail.com/jmap/session", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) {
    throw new Error(`JMAP session error: ${resp.status} ${resp.statusText}`);
  }
  return (await resp.json()) as Record<string, unknown>;
}

// ── Fetch new emails ─────────────────────────────────────────

const GET_BATCH_SIZE = 50;
const QUERY_PAGE_SIZE = 100;

export interface NewEmailsResult {
  emails: JmapEmail[];
  newState: string;
}

function methodArgs(
  response: JmapResponse,
  label: string,
): Record<string, unknown> {
  const [name, args] = response.methodResponses[0];
  if (name === label) return args;
  throw new Error(`JMAP ${label} error: ${String(args["type"] ?? name)}`);
}

function emailState(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Missing JMAP Email state");
  return value;
}

async function resyncEmails(
  token: string,
  accountId: string,
  inboxIds: string[],
): Promise<{ ids: string[]; state: string }> {
  // Capture the Email state before listing. Changes during the scan will be
  // replayed from this checkpoint, even if the SSE push arrived earlier.
  const snapshot = await jmap(token, [["Email/get", { accountId, ids: [] }, "snapshot"]]);
  const state = emailState(methodArgs(snapshot, "Email/get")["state"]);
  // Configured mailbox IDs are shared across accounts. Query only IDs
  // present in this account.
  const mailboxes = await jmap(token, [
    ["Mailbox/get", { accountId, ids: inboxIds, properties: ["id"] }, "mailboxes"],
  ]);
  const monitored = methodArgs(mailboxes, "Mailbox/get")["list"] as Array<{ id: string }>;
  const ids = new Set<string>();
  for (const { id: inMailbox } of monitored) {
    let position = 0;
    let queryState: string | undefined;
    while (true) {
      const response = await jmap(token, [
        ["Email/query", { accountId, filter: { inMailbox }, position, limit: QUERY_PAGE_SIZE }, "query"],
      ]);
      const page = methodArgs(response, "Email/query");
      const currentState = emailState(page["queryState"]);
      if (queryState !== undefined && queryState !== currentState) {
        throw new Error("Mailbox changed during full JMAP resync");
      }
      queryState = currentState;
      const batch = page["ids"] as string[];
      if (batch.length === 0) break;
      batch.forEach((id) => ids.add(id));
      position += batch.length;
    }
  }
  return { ids: [...ids], state };
}

export async function fetchNewEmails(
  token: string,
  accountId: string,
  oldState: string,
  inboxIds: string[],
): Promise<NewEmailsResult> {
  const candidates = new Set<string>();
  let sinceState = oldState;
  let resynced = false;
  while (true) {
    const result = await jmap(token, [
      ["Email/changes", { accountId, sinceState }, "changes"],
    ]);
    const [name, args] = result.methodResponses[0];
    if (name === "error" && ["cannotCalculateChanges", "invalidArguments"].includes(String(args["type"])) && !resynced) {
      log(`warn: cannot use Email state for ${accountId.slice(0, 8)}; resyncing monitored mailboxes`);
      const snapshot = await resyncEmails(token, accountId, inboxIds);
      snapshot.ids.forEach((id) => candidates.add(id));
      sinceState = snapshot.state;
      resynced = true;
      continue;
    }
    const changes = methodArgs(result, "Email/changes");
    ((changes["created"] as string[]) ?? []).forEach((id) => candidates.add(id));
    // A message can move between monitored mailboxes while the snapshot is
    // scanning them. Recheck updated IDs against their current membership.
    if (resynced) ((changes["updated"] as string[]) ?? []).forEach((id) => candidates.add(id));
    const nextState = emailState(changes["newState"]);
    if (changes["hasMoreChanges"] && nextState === sinceState) {
      throw new Error("JMAP changes cursor did not advance");
    }
    sinceState = nextState;
    if (!changes["hasMoreChanges"]) break;
  }

  const ids = [...candidates];
  const emails: JmapEmail[] = [];
  for (let i = 0; i < ids.length; i += GET_BATCH_SIZE) {
    const getResult = await jmap(token, [
      [
        "Email/get",
        {
          accountId,
          ids: ids.slice(i, i + GET_BATCH_SIZE),
          properties: [...EMAIL_PROPS, "mailboxIds"],
          bodyProperties: ["partId", "type"],
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
          maxBodyValueBytes: 50000,
        },
        "get",
      ],
    ]);
    const got = methodArgs(getResult, "Email/get");
    emails.push(...((got["list"] as JmapEmail[]) ?? []));
  }

  const monitored = new Set(inboxIds);
  const filtered: JmapEmail[] = [];

  for (const e of emails) {
    const emailMailboxes = new Set(
      Object.keys(e.mailboxIds ?? {}),
    );
    const intersection = [...monitored].filter((id) => emailMailboxes.has(id));
    if (intersection.length > 0) {
      e._matched_mailbox = intersection[0];
      e._account_id = accountId;
      filtered.push(e);
    }
  }

  return { emails: filtered, newState: sinceState };
}

// ── Mark as read ─────────────────────────────────────────────

export async function markAsRead(
  token: string,
  accountId: string,
  emailIds: string[],
): Promise<void> {
  if (emailIds.length === 0) return;
  const updates: Record<string, Record<string, boolean>> = {};
  for (const eid of emailIds) {
    updates[eid] = { "keywords/$seen": true };
  }
  try {
    const response = await jmap(token, [
      ["Email/set", { accountId, update: updates }, "mark"],
    ]);
    const result = methodArgs(response, "Email/set");
    const updated = Object.keys((result["updated"] as object | null) ?? {}).length;
    log(`marked ${updated} of ${emailIds.length} email(s) as read`);
  } catch (e) {
    log(`warn: failed to mark as read: ${e}`);
  }
}

// ── Mailbox names ────────────────────────────────────────────

export async function getMailboxNames(
  token: string,
  accountId: string,
  inboxIds: string[],
): Promise<Record<string, string>> {
  try {
    const result = await jmap(token, [
      [
        "Mailbox/get",
        {
          accountId,
          ids: inboxIds,
          properties: ["name", "id"],
        },
        "mbox",
      ],
    ]);
    const mailboxes = (result.methodResponses[0][1]["list"] as Array<{
      id: string;
      name?: string;
    }>) ?? [];
    const names: Record<string, string> = {};
    for (const mb of mailboxes) {
      names[mb.id] = mb.name ?? mb.id;
    }
    return names;
  } catch (e) {
    log(`warn: failed to fetch mailbox names for ${accountId.slice(0, 8)}: ${e}`);
    return {};
  }
}
