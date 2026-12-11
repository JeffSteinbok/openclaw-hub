/**
 * JMAP email search/read/inbox operations.
 *
 * Ported from fastmail_search.py.
 */

import { convert } from "html-to-text";
import { checkJmapResponse, jmap } from "./jmap-client.js";

// ── Formatting helpers ──────────────────────────────────────────────────────

interface EmailAddress {
  name?: string;
  email?: string;
}

function formatSender(fromList: EmailAddress[] | null | undefined): string {
  if (!fromList || fromList.length === 0) return "(unknown)";
  const s = fromList[0];
  const name = s.name ?? "";
  const email = s.email ?? "";
  return name ? `${name} <${email}>` : email;
}

function formatDate(isoStr: string | null | undefined): string {
  if (!isoStr) return "";
  try {
    const dt = new Date(isoStr);
    if (isNaN(dt.getTime())) return (isoStr ?? "").slice(0, 16);
    const now = new Date();
    const sameDay =
      dt.getUTCFullYear() === now.getUTCFullYear() &&
      dt.getUTCMonth() === now.getUTCMonth() &&
      dt.getUTCDate() === now.getUTCDate();
    if (sameDay) {
      return dt.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
    }
    if (dt.getUTCFullYear() === now.getUTCFullYear()) {
      return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) +
        " " + dt.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
    }
    return dt.toISOString().slice(0, 10);
  } catch {
    return (isoStr ?? "").slice(0, 16);
  }
}

interface EmailSummary {
  id: string;
  from: EmailAddress[];
  subject: string;
  receivedAt: string;
  keywords: Record<string, boolean>;
}

function formatEmailList(emails: EmailSummary[]): string {
  if (emails.length === 0) return "No emails found.";
  const lines: string[] = [];
  for (const e of emails) {
    const sender = formatSender(e.from);
    const date = formatDate(e.receivedAt);
    const subject = (e.subject ?? "(no subject)").slice(0, 80);
    const eid = e.id ?? "?";
    const read = e.keywords?.["$seen"] ? " " : "•";
    lines.push(`${read} ${date.padStart(12)}  ${sender.slice(0, 35).padEnd(35)}  ${subject}`);
    lines.push(`  ID: ${eid}`);
  }
  return lines.join("\n");
}

interface EmailBodyPart {
  partId?: string | null;
  blobId?: string | null;
  type?: string;
  name?: string | null;
  size?: number;
  disposition?: string | null;
  subParts?: EmailBodyPart[] | null;
}

interface EmailDetail {
  id: string;
  messageId: string[];
  references: string[];
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  receivedAt: string;
  textBody?: EmailBodyPart[];
  htmlBody?: EmailBodyPart[];
  bodyStructure?: EmailBodyPart;
  attachments?: EmailBodyPart[];
  bodyValues?: Record<string, { value?: string; isEncodingProblem?: boolean; isTruncated?: boolean }>;
  preview: string;
}

function textParts(part?: EmailBodyPart): EmailBodyPart[] {
  if (!part || part.disposition === "attachment") return [];
  if (part.type?.startsWith("text/")) return [part];
  return part.subParts?.flatMap(textParts) ?? [];
}

const INITIAL_BODY_BYTES = 50_000;
const RETRY_BODY_BYTES = 500_000;
const DISPLAY_BODY_CHARS = 50_000;

function readBody(email: EmailDetail) {
  const candidates = [
    ...(email.textBody ?? []),
    ...(email.htmlBody ?? []),
    ...textParts(email.bodyStructure),
  ];
  const seen = new Set<string>();
  let needsRetry = false;
  let partial = "";
  let encodingProblem = "";
  for (const part of candidates) {
    if (!part.partId || part.disposition === "attachment" || seen.has(part.partId)) continue;
    seen.add(part.partId);
    // JMAP bodyValues are already MIME transfer- and charset-decoded Unicode.
    const body = email.bodyValues?.[part.partId];
    needsRetry ||= body?.isTruncated === true;
    if (!body?.value?.trim()) continue;
    const value = part.type === "text/html"
      ? convert(body.value, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }] })
      : body.value;
    if (!value.trim()) continue;
    if (body.isTruncated) partial ||= value;
    else if (body.isEncodingProblem) encodingProblem ||= value;
    else return { value, needsRetry: false, label: "" };
  }
  if (encodingProblem) return { value: encodingProblem, needsRetry, label: "[Partial body: encoding problem]" };
  if (partial) return { value: partial, needsRetry, label: "[Partial body: truncated by server]" };
  const preview = email.preview?.trim();
  if (preview) return { value: preview, needsRetry, label: "[Preview only]" };
  return { value: "(no text body)", needsRetry, label: needsRetry ? "[Partial body: truncated by server]" : "" };
}

function formatEmailDetail(email: EmailDetail, body: ReturnType<typeof readBody>): string {
  const sender = formatSender(email.from);
  const toList = email.to ?? [];
  const toStr = toList
    .map((t) => `${t.name ?? ""} <${t.email ?? ""}>`.trim())
    .join(", ");
  const ccList = email.cc ?? [];
  const ccStr = ccList
    .map((c) => `${c.name ?? ""} <${c.email ?? ""}>`.trim())
    .join(", ");
  const subject = email.subject ?? "(no subject)";

  const lines: string[] = [
    `Subject: ${subject}`,
    `From:    ${sender}`,
    `To:      ${toStr}`,
  ];
  if (ccStr) lines.push(`Cc:      ${ccStr}`);
  lines.push(`Date:    ${email.receivedAt ?? ""}`);
  if (email.messageId && email.messageId.length > 0) lines.push(`Message-ID: ${email.messageId[0]}`);
  if (email.references && email.references.length > 0) lines.push(`References: ${email.references.join(" ")}`);
  lines.push(`ID:      ${email.id ?? "?"}`);
  lines.push("-".repeat(60));

  if (body.label) lines.push(body.label);
  const displayed = body.value.slice(0, DISPLAY_BODY_CHARS).replace(/[\uD800-\uDBFF]$/u, "");
  lines.push(displayed);
  if (body.value.length > DISPLAY_BODY_CHARS) lines.push("[Partial body: display limit reached]");
  if (email.attachments?.length) {
    lines.push("", "Attachments:");
    for (const part of email.attachments) {
      lines.push(`- ${part.name ?? "(unnamed)"} | ${part.type ?? "application/octet-stream"} | ${part.size ?? 0} bytes | blobId: ${part.blobId ?? "(unavailable)"}`);
    }
  }

  return lines.join("\n");
}

// ── JMAP helper ─────────────────────────────────────────────────────────────

async function getInboxId(token: string, accountId: string): Promise<string> {
  const resp = await jmap(
    token,
    [
      [
        "Mailbox/get",
        {
          accountId,
          properties: ["name", "id", "role"],
        },
        "mbox",
      ],
    ],
    ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  );
  const list = (resp.methodResponses[0][1].list as Array<{ id: string; role?: string }>) ?? [];
  for (const mb of list) {
    if (mb.role === "inbox") return mb.id;
  }
  throw new Error("Could not find Inbox mailbox");
}

// ── Commands ────────────────────────────────────────────────────────────────

export interface InboxArgs {
  limit?: number;
  unread?: boolean;
}

export async function cmdInbox(
  token: string,
  accountId: string,
  args: InboxArgs,
): Promise<string> {
  const inboxId = await getInboxId(token, accountId);
  const filterObj: Record<string, unknown> = { inMailbox: inboxId };
  if (args.unread) {
    filterObj.notKeyword = "$seen";
  }

  const resp = await jmap(
    token,
    [
      [
        "Email/query",
        {
          accountId,
          filter: filterObj,
          sort: [{ property: "receivedAt", isAscending: false }],
          limit: args.limit ?? 10,
        },
        "q",
      ],
      [
        "Email/get",
        {
          accountId,
          "#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
          properties: ["id", "from", "subject", "receivedAt", "keywords"],
        },
        "g",
      ],
    ],
    ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  );

  const emails = (resp.methodResponses[1][1].list as EmailSummary[]) ?? [];
  const total = (resp.methodResponses[0][1] as Record<string, unknown>).total ?? "?";
  return `📬 Inbox (${total} total, showing ${emails.length})\n\n${formatEmailList(emails)}`;
}

export interface SearchArgs {
  query?: string;
  sender?: string;
  to?: string;
  subject?: string;
  since?: string;
  before?: string;
  limit?: number;
}

export async function cmdSearch(
  token: string,
  accountId: string,
  args: SearchArgs,
): Promise<string> {
  const filterParts: Record<string, unknown>[] = [];

  if (args.query) filterParts.push({ text: args.query });
  if (args.sender) filterParts.push({ from: args.sender });
  if (args.to) filterParts.push({ to: args.to });
  if (args.subject) filterParts.push({ subject: args.subject });
  if (args.since) filterParts.push({ after: args.since + "T00:00:00Z" });
  if (args.before) filterParts.push({ before: args.before + "T00:00:00Z" });

  const inboxId = await getInboxId(token, accountId);
  filterParts.push({ inMailbox: inboxId });

  const filterObj =
    filterParts.length === 1
      ? filterParts[0]
      : { operator: "AND", conditions: filterParts };

  const resp = await jmap(
    token,
    [
      [
        "Email/query",
        {
          accountId,
          filter: filterObj,
          sort: [{ property: "receivedAt", isAscending: false }],
          limit: args.limit ?? 20,
        },
        "q",
      ],
      [
        "Email/get",
        {
          accountId,
          "#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
          properties: ["id", "from", "subject", "receivedAt", "keywords"],
        },
        "g",
      ],
    ],
    ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  );

  const emails = (resp.methodResponses[1][1].list as EmailSummary[]) ?? [];
  const total = (resp.methodResponses[0][1] as Record<string, unknown>).total ?? "?";
  return `🔍 Search results (${total} matches, showing ${emails.length})\n\n${formatEmailList(emails)}`;
}

export async function cmdRead(
  token: string,
  accountId: string,
  emailId: string,
): Promise<string> {
  const resp = await jmap(
    token,
    [
      [
        "Email/get",
        {
          accountId,
          ids: [emailId],
          properties: [
            "id", "messageId", "references", "from", "to", "cc", "subject", "receivedAt",
            "textBody", "htmlBody", "bodyStructure", "bodyValues", "preview", "attachments",
          ],
          fetchAllBodyValues: true,
          maxBodyValueBytes: INITIAL_BODY_BYTES,
        },
        "g",
      ],
    ],
    ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  );

  checkJmapResponse(resp);
  const emails = (resp.methodResponses[0][1].list as EmailDetail[]) ?? [];
  if (emails.length === 0) {
    const notFound = (resp.methodResponses[0][1] as Record<string, unknown>).notFound as string[] | undefined;
    if (notFound && notFound.length > 0) {
      throw new Error(`Email not found: ${emailId}`);
    }
    throw new Error("No email returned");
  }

  const email = emails[0];
  let body = readBody(email);
  if (body.needsRetry) {
    try {
      const retry = await jmap(
        token,
        [[
          "Email/get",
          {
            accountId,
            ids: [emailId],
            properties: ["bodyValues"],
            fetchAllBodyValues: true,
            maxBodyValueBytes: RETRY_BODY_BYTES,
          },
          "g",
        ]],
        ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
      );
      checkJmapResponse(retry);
      const [refetched] = (retry.methodResponses[0][1].list as Pick<EmailDetail, "bodyValues">[]) ?? [];
      if (refetched?.bodyValues) {
        body = readBody({ ...email, bodyValues: { ...email.bodyValues, ...refetched.bodyValues } });
      }
    } catch {
      // The original response still provides metadata and any readable partial body.
    }
  }
  return formatEmailDetail(email, body);
}
