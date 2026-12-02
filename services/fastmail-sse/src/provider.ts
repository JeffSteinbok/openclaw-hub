/**
 * FastmailProviderClient — implements MailProviderClient for Fastmail JMAP.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { simpleParser, type ParsedMail, type Attachment } from "mailparser";
import type {
  AttachmentMeta,
  MailEnvelope,
  MailProviderClient,
} from "carapace-mail-runtime";
import { jmap, getJmapSession } from "./jmap.js";
import { getEmailBodyText, getEmailBodyHtml } from "./email.js";

// ── Helpers ──────────────────────────────────────────────────

function contentTypeAllowed(
  contentType: string,
  allowedTypes: string[],
): boolean {
  for (const allowed of allowedTypes) {
    if (allowed.endsWith("/*")) {
      if (contentType.startsWith(allowed.slice(0, -1))) return true;
    } else if (contentType === allowed) {
      return true;
    }
  }
  return false;
}

// ── Provider client ──────────────────────────────────────────

export class FastmailProviderClient implements MailProviderClient {
  private token: string;
  private logger: (msg: string) => void;
  private downloadUrlTemplate: string | null = null;

  constructor(token: string, logger: (msg: string) => void) {
    this.token = token;
    this.logger = logger;
  }

  async fetchBody(envelope: MailEnvelope): Promise<MailEnvelope> {
    if (envelope.body_text != null && envelope.body_html != null) {
      return envelope;
    }

    const result = await jmap(this.token, [
      [
        "Email/get",
        {
          accountId: envelope.account_id,
          ids: [envelope.message_id],
          properties: [
            "id",
            "textBody",
            "htmlBody",
            "bodyValues",
            "blobId",
          ],
          bodyProperties: ["partId", "type"],
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
          maxBodyValueBytes: 50000,
        },
        "get",
      ],
    ]);

    const emails =
      (result.methodResponses[0][1]["list"] as Record<string, unknown>[]) ?? [];
    if (emails.length === 0) {
      throw new Error(
        `Fastmail message not found: ${envelope.message_id}`,
      );
    }

    const raw = { ...(envelope.raw ?? {}), ...emails[0] };
    return {
      ...envelope,
      body_text: getEmailBodyText(raw),
      body_html: getEmailBodyHtml(raw),
      raw,
    };
  }

  async listAttachments(
    envelope: MailEnvelope,
  ): Promise<AttachmentMeta[]> {
    const parsed = await this.loadMimeMessage(envelope);
    const attachments: AttachmentMeta[] = [];

    const usedNames = new Set<string>();
    for (const att of parsed.attachments ?? []) {
      const contentId = att.contentId?.replace(/^<|>$/g, "") || null;
      const filename = attachmentFilename(att, contentId, usedNames);
      if (!filename) continue;

      attachments.push({
        name: filename,
        content_type: att.contentType,
        is_inline:
          att.contentDisposition === "inline" || !!contentId,
        content_id: contentId,
      });
    }

    return attachments;
  }

  async downloadAttachments(
    envelope: MailEnvelope,
    outputDir: string,
    options?: {
      content_types?: string[] | null;
      inline_only?: boolean | null;
      include_body_html?: boolean;
    },
  ): Promise<string[]> {
    mkdirSync(outputDir, { recursive: true });
    const parsed = await this.loadMimeMessage(envelope);
    const saved: string[] = [];
    const contentTypes = options?.content_types ?? null;
    const inlineOnly = options?.inline_only ?? null;
    const includeBodyHtml = options?.include_body_html ?? false;

    // Extract and save HTML body if requested
    if (includeBodyHtml) {
      const htmlBody = this.extractHtmlBody(parsed);
      if (htmlBody) {
        writeFileSync(join(outputDir, "body.html"), htmlBody, "utf-8");
        saved.push("body.html");
      }
    }

    const usedNames = new Set<string>(saved);
    for (const att of parsed.attachments ?? []) {
      const contentId = att.contentId?.replace(/^<|>$/g, "") || null;
      const filename = attachmentFilename(att, contentId, usedNames);
      if (!filename) continue;

      const isInline =
        att.contentDisposition === "inline" || !!contentId;
      if (inlineOnly === true && !isInline) continue;
      if (inlineOnly === false && isInline) continue;
      if (
        contentTypes &&
        !contentTypeAllowed(att.contentType, contentTypes)
      )
        continue;

      if (!att.content || att.content.length === 0) continue;

      writeFileSync(join(outputDir, filename), att.content);
      saved.push(filename);
    }

    return saved;
  }

  // ── Private helpers ──────────────────────────────────────────

  private async loadMimeMessage(
    envelope: MailEnvelope,
  ): Promise<ParsedMail> {
    const rawBytes = await this.downloadMessageBlob(envelope);
    return simpleParser(rawBytes, { skipImageLinks: true });
  }

  private async downloadMessageBlob(
    envelope: MailEnvelope,
  ): Promise<Buffer> {
    let blobId = (envelope.raw as Record<string, unknown>)?.["blobId"] as
      | string
      | undefined;

    if (!blobId) {
      const result = await jmap(this.token, [
        [
          "Email/get",
          {
            accountId: envelope.account_id,
            ids: [envelope.message_id],
            properties: ["blobId"],
          },
          "blob",
        ],
      ]);
      const emails =
        (result.methodResponses[0][1]["list"] as Record<string, unknown>[]) ??
        [];
      if (emails.length === 0) {
        throw new Error(
          `Fastmail message not found: ${envelope.message_id}`,
        );
      }
      blobId = emails[0]["blobId"] as string | undefined;
    }

    if (!blobId) {
      throw new Error(
        `Fastmail message has no blobId: ${envelope.message_id}`,
      );
    }

    const template = await this.getDownloadUrlTemplate();
    const url = template
      .replace("{accountId}", encodeURIComponent(envelope.account_id))
      .replace("{blobId}", encodeURIComponent(blobId))
      .replace("{name}", encodeURIComponent("message.eml"))
      .replace("{type}", encodeURIComponent("message/rfc822"));

    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!resp.ok) {
      throw new Error(`Blob download failed: ${resp.status}`);
    }
    const arrayBuf = await resp.arrayBuffer();
    return Buffer.from(arrayBuf);
  }

  private async getDownloadUrlTemplate(): Promise<string> {
    if (this.downloadUrlTemplate === null) {
      const session = await getJmapSession(this.token);
      const template = session["downloadUrl"] as string | undefined;
      if (!template) {
        throw new Error("Fastmail JMAP session missing downloadUrl");
      }
      this.downloadUrlTemplate = template;
    }
    return this.downloadUrlTemplate;
  }

  private extractHtmlBody(parsed: ParsedMail): string {
    return (typeof parsed.html === "string" ? parsed.html : "") || "";
  }
}

/**
 * A safe, unique filename for an attachment. Names come from the sender, so
 * any path is stripped; nameless inline parts are named after their cid with
 * an extension from their content type.
 */
export function attachmentFilename(
  att: Attachment,
  contentId: string | null,
  usedNames: Set<string>,
): string | null {
  const raw = att.filename || (contentId ? `${contentId}${inferExtension(att.contentType)}` : "");
  const name = basename(raw.replace(/\\/g, "/"));
  if (!name || name === "." || name === "..") return null;
  let unique = name;
  for (let n = 1; usedNames.has(unique); n++) unique = `${n}-${name}`;
  usedNames.add(unique);
  return unique;
}

function inferExtension(contentType: string | undefined): string {
  const subtype = (contentType ?? "").toLowerCase().split(";", 1)[0].split("/")[1] ?? "";
  if (subtype === "jpeg") return ".jpg";
  if (["png", "gif", "webp"].includes(subtype)) return `.${subtype}`;
  return ".bin";
}
