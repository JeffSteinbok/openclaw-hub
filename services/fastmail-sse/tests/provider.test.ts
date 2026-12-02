/**
 * Tests for FastmailProviderClient.
 */

import { describe, it, expect, vi } from "vitest";
import { FastmailProviderClient } from "../src/provider.js";
import type { MailEnvelope } from "carapace-mail-runtime";

vi.mock("../src/jmap.js", () => ({
  jmap: vi.fn(),
  getJmapSession: vi.fn(),
}));

describe("FastmailProviderClient", () => {
  const logger = vi.fn();

  it("should return envelope unchanged if body already present", async () => {
    const envelope: MailEnvelope = {
      message_id: "m1",
      provider: "fastmail",
      account_id: "acct1",
      mailbox_id: "inbox",
      sender_name: "Test",
      sender_email: "test@example.com",
      subject: "Test",
      body_text: "existing text",
      body_html: "<p>existing</p>",
      raw: {},
    };

    const client = new FastmailProviderClient("token123", logger);
    const result = await client.fetchBody(envelope);
    expect(result.body_text).toBe("existing text");
    expect(result.body_html).toBe("<p>existing</p>");
  });

  it("should fetch body via JMAP when not present", async () => {
    const { jmap } = await import("../src/jmap.js");
    const mockJmap = jmap as ReturnType<typeof vi.fn>;
    mockJmap.mockResolvedValue({
      methodResponses: [
        [
          "Email/get",
          {
            list: [
              {
                id: "m1",
                textBody: [{ partId: "1" }],
                htmlBody: [{ partId: "2" }],
                bodyValues: {
                  "1": { value: "fetched text" },
                  "2": { value: "<p>fetched</p>" },
                },
                blobId: "blob1",
              },
            ],
          },
          "get",
        ],
      ],
    });

    const envelope: MailEnvelope = {
      message_id: "m1",
      provider: "fastmail",
      account_id: "acct1",
      mailbox_id: "inbox",
      sender_name: "Test",
      sender_email: "test@example.com",
      subject: "Test",
      body_text: null,
      body_html: null,
      raw: {},
    };

    const client = new FastmailProviderClient("token123", logger);
    const result = await client.fetchBody(envelope);
    expect(result.body_text).toBe("fetched text");
    expect(result.body_html).toBe("<p>fetched</p>");
  });

  it("should throw when message not found during body fetch", async () => {
    const { jmap } = await import("../src/jmap.js");
    const mockJmap = jmap as ReturnType<typeof vi.fn>;
    mockJmap.mockResolvedValue({
      methodResponses: [["Email/get", { list: [] }, "get"]],
    });

    const envelope: MailEnvelope = {
      message_id: "m-not-found",
      provider: "fastmail",
      account_id: "acct1",
      mailbox_id: "inbox",
      sender_name: "Test",
      sender_email: "test@example.com",
      subject: "Test",
      body_text: null,
      body_html: null,
      raw: {},
    };

    const client = new FastmailProviderClient("token123", logger);
    await expect(client.fetchBody(envelope)).rejects.toThrow(
      "Fastmail message not found: m-not-found",
    );
  });
});

describe("attachmentFilename", () => {
  it("strips sender-supplied paths and de-duplicates names", async () => {
    const { attachmentFilename } = await import("../src/provider.js");
    const used = new Set<string>();
    const att = (filename?: string, contentType = "image/jpeg") =>
      ({ filename, contentType }) as never;
    expect(attachmentFilename(att("../../etc/evil.jpg"), null, used)).toBe("evil.jpg");
    expect(attachmentFilename(att("..\\..\\evil.jpg"), null, used)).toBe("1-evil.jpg");
    expect(attachmentFilename(att(".."), null, used)).toBeNull();
    expect(attachmentFilename(att(undefined), "scan-1@usps", used)).toBe("scan-1@usps.jpg");
    expect(attachmentFilename(att(undefined, "application/pdf"), "x", used)).toBe("x.bin");
  });
});

it("preserves the CID of a nameless scan through MIME download and USPS image selection", async () => {
  const { getJmapSession } = await import("../src/jmap.js");
  const { parseDigestHtml } = await import("../../../libs/ts/mail_action_usps/src/parse-digest.js");
  const { listScanImages } = await import("../../../libs/ts/mail_action_usps/src/analyze.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  vi.mocked(getJmapSession).mockResolvedValue({ downloadUrl: "https://example.invalid/{blobId}" });
  const mime = [
    "MIME-Version: 1.0",
    'Content-Type: multipart/related; boundary="digest"',
    "",
    "--digest",
    "Content-Type: text/html",
    "",
    '<p>You have 1 mailpiece</p><img src="cid:scan@local">',
    "--digest",
    "Content-Type: image/png",
    "Content-ID: <scan@local>",
    "Content-Disposition: inline",
    "Content-Transfer-Encoding: base64",
    "",
    "iVBORw0KGgo=",
    "--digest--",
    "",
  ].join("\r\n");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(mime)));
  const dir = mkdtempSync(join(tmpdir(), "fastmail-usps-"));
  try {
    const client = new FastmailProviderClient("token", vi.fn());
    const envelope = { account_id: "acct", raw: { blobId: "blob" } } as MailEnvelope;
    expect(await client.downloadAttachments(envelope, dir, { include_body_html: true }))
      .toEqual(["body.html", "scan@local.png"]);
    const digest = parseDigestHtml(join(dir, "body.html"));
    expect(digest.image_cids).toContain("scan@local");
    expect(listScanImages(dir, digest.image_cids)).toEqual(["scan@local.png"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  }
});
