/**
 * Tests for JMAP search/read/inbox commands.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeJmapResponse(...methodResponses: [string, Record<string, unknown>, string][]) {
  return {
    ok: true,
    json: () => Promise.resolve({ methodResponses }),
  };
}

describe("cmdInbox()", () => {
  it("returns formatted inbox listing", async () => {
    // First call: Mailbox/get for inbox ID
    mockFetch.mockResolvedValueOnce(
      makeJmapResponse(["Mailbox/get", { list: [{ id: "inbox-id", role: "inbox", name: "Inbox" }] }, "mbox"]),
    );
    // Second call: Email/query + Email/get
    mockFetch.mockResolvedValueOnce(
      makeJmapResponse(
        ["Email/query", { ids: ["e1"], total: 42 }, "q"],
        [
          "Email/get",
          {
            list: [
              {
                id: "e1",
                from: [{ name: "Alice", email: "alice@example.com" }],
                subject: "Hello World",
                receivedAt: "2026-03-15T10:00:00Z",
                keywords: { $seen: true },
              },
            ],
          },
          "g",
        ],
      ),
    );

    const { cmdInbox } = await import("../src/search.js");
    const output = await cmdInbox("tok", "acct1", { limit: 10 });

    expect(output).toContain("📬 Inbox");
    expect(output).toContain("42 total");
    expect(output).toContain("Hello World");
    expect(output).toContain("Alice");
    expect(output).toContain("ID: e1");
  });

  it("supports unread filter", async () => {
    mockFetch.mockResolvedValueOnce(
      makeJmapResponse(["Mailbox/get", { list: [{ id: "inbox-id", role: "inbox", name: "Inbox" }] }, "mbox"]),
    );
    mockFetch.mockResolvedValueOnce(
      makeJmapResponse(
        ["Email/query", { ids: [], total: 0 }, "q"],
        ["Email/get", { list: [] }, "g"],
      ),
    );

    const { cmdInbox } = await import("../src/search.js");
    const output = await cmdInbox("tok", "acct1", { unread: true });
    expect(output).toContain("📬 Inbox");

    // Verify the filter included notKeyword
    const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    const filter = secondCallBody.methodCalls[0][1].filter;
    expect(filter.notKeyword).toBe("$seen");
  });
});

describe("cmdSearch()", () => {
  it("searches with keyword filter", async () => {
    mockFetch.mockResolvedValueOnce(
      makeJmapResponse(["Mailbox/get", { list: [{ id: "inbox-id", role: "inbox", name: "Inbox" }] }, "mbox"]),
    );
    mockFetch.mockResolvedValueOnce(
      makeJmapResponse(
        ["Email/query", { ids: ["s1"], total: 1 }, "q"],
        [
          "Email/get",
          {
            list: [
              {
                id: "s1",
                from: [{ email: "noreply@store.com" }],
                subject: "Your order has shipped",
                receivedAt: "2026-03-14T15:30:00Z",
                keywords: {},
              },
            ],
          },
          "g",
        ],
      ),
    );

    const { cmdSearch } = await import("../src/search.js");
    const output = await cmdSearch("tok", "acct1", { query: "order shipped" });

    expect(output).toContain("🔍 Search results");
    expect(output).toContain("Your order has shipped");
  });
});

describe("cmdRead()", () => {
  it("reads and formats a full email", async () => {
    mockFetch.mockResolvedValueOnce(
      makeJmapResponse([
        "Email/get",
        {
          list: [
            {
              id: "r1",
              from: [{ name: "Bob", email: "bob@example.com" }],
              to: [{ name: "Me", email: "me@example.com" }],
              cc: [],
              subject: "Important message",
              receivedAt: "2026-03-15T12:00:00Z",
              textBody: [{ partId: "1" }],
              bodyValues: { "1": { value: "This is the body text." } },
              preview: "This is the preview",
              keywords: { $seen: true },
            },
          ],
        },
        "g",
      ]),
    );

    const { cmdRead } = await import("../src/search.js");
    const output = await cmdRead("tok", "acct1", "r1");

    expect(output).toContain("Subject: Important message");
    expect(output).toContain("From:    Bob <bob@example.com>");
    expect(output).toContain("This is the body text.");
    expect(output).toContain("ID:      r1");
  });

  it("uses decoded HTML when the plain-text alternative is empty and lists attachments", async () => {
    mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
      textBody: [{ partId: "1", type: "text/plain" }],
      htmlBody: [{ partId: "2", type: "text/html", charset: "windows-1252" }],
      bodyValues: {
        "1": { value: "" },
        "2": { value: "<p>Café &amp; tea</p>" },
      },
      attachments: [{ name: "example.pdf", type: "application/pdf", size: 42, blobId: "file-blob" }],
      preview: "Preview only",
    }] }, "g"]));
    const { cmdRead } = await import("../src/search.js");
    const output = await cmdRead("tok", "acct1", "r1");
    expect(output).toContain("Café & tea");
    expect(output).not.toContain("Preview only");
    expect(output).toContain("example.pdf | application/pdf | 42 bytes | blobId: file-blob");
    const request = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(request.methodCalls[0][1].fetchAllBodyValues).toBe(true);
  });

  it("uses other inline text parts when the body lists are empty", async () => {
    mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
      textBody: [],
      htmlBody: [],
      bodyStructure: { type: "multipart/mixed", subParts: [
        { partId: "1", type: "text/plain", disposition: "attachment" },
        { partId: "2", type: "text/markdown" },
      ] },
      bodyValues: { "1": { value: "Attachment text" }, "2": { value: "Fallback body" } },
    }] }, "g"]));
    const { cmdRead } = await import("../src/search.js");
    const output = await cmdRead("tok", "acct1", "r1");
    expect(output).toContain("Fallback body");
    expect(output).not.toContain("Attachment text");
  });

  it("recovers a truncated HTML part referenced in both body lists", async () => {
    const html = { partId: "html", type: "text/html" };
    const padding = "x".repeat(60_000);
    mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
      textBody: [html],
      htmlBody: [html],
      bodyValues: { html: { value: "<p>Stub</p><!--" + padding.slice(0, 49_980), isTruncated: true } },
    }] }, "g"]));
    mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
      bodyValues: { html: {
        value: "<!--" + padding + "--><table><tr><td>Full &amp; decoded</td></tr></table><img src='cid:synthetic'>",
        isTruncated: false,
      } },
    }] }, "g"]));

    const { cmdRead } = await import("../src/search.js");
    const output = await cmdRead("tok", "acct1", "r1");
    expect(output).toContain("Full & decoded");
    expect(output).not.toMatch(/Partial body|Stub|cid:synthetic/);
    const budgets = mockFetch.mock.calls.map(([, request]) =>
      JSON.parse(request.body).methodCalls[0][1].maxBodyValueBytes);
    expect(budgets).toEqual([50_000, 500_000]);
  });

  it("prefers a complete, encoding-clean alternative without a refetch", async () => {
    mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
      textBody: [{ partId: "1" }, { partId: "2" }],
      htmlBody: [{ partId: "3", type: "text/html" }],
      bodyValues: {
        "1": { value: "Truncated snippet", isTruncated: true },
        "2": { value: "Encoding problem", isEncodingProblem: true },
        "3": { value: "<p>Complete alternative</p>" },
      },
    }] }, "g"]));
    const { cmdRead } = await import("../src/search.js");
    const output = await cmdRead("tok", "acct1", "r1");
    expect(output).toContain("Complete alternative");
    expect(output).not.toMatch(/Partial body|Truncated snippet|Encoding problem/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each(["still truncated", "request failed"])("labels partial output when the retry is %s", async (failure) => {
    mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
      textBody: [{ partId: "1" }],
      bodyValues: { "1": { value: "Readable snippet", isTruncated: true } },
    }] }, "g"]));
    if (failure === "request failed") {
      mockFetch.mockRejectedValueOnce(new Error("Retry failed"));
    } else {
      mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
        bodyValues: { "1": { value: "Readable snippet with more text", isTruncated: true } },
      }] }, "g"]));
    }
    const { cmdRead } = await import("../src/search.js");
    const output = await cmdRead("tok", "acct1", "r1");
    expect(output).toContain("[Partial body: truncated by server]\nReadable snippet");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("labels preview-only output when no body can be displayed", async () => {
    mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
      preview: "Synthetic preview",
    }] }, "g"]));
    const { cmdRead } = await import("../src/search.js");
    await expect(cmdRead("tok", "acct1", "r1")).resolves.toContain("[Preview only]\nSynthetic preview");
  });

  it("caps displayed text after conversion and labels the cut", async () => {
    mockFetch.mockResolvedValueOnce(makeJmapResponse(["Email/get", { list: [{
      htmlBody: [{ partId: "1", type: "text/html" }],
      bodyValues: { "1": { value: "<p>" + "a".repeat(49_999) + "😀Last word</p>" } },
    }] }, "g"]));
    const { cmdRead } = await import("../src/search.js");
    const output = await cmdRead("tok", "acct1", "r1");
    expect(output).toContain("\n" + "a".repeat(49_999) + "\n[Partial body: display limit reached]");
    expect(output).not.toContain("Last word");
  });

  it("throws on not found", async () => {
    mockFetch.mockResolvedValueOnce(
      makeJmapResponse([
        "Email/get",
        { list: [], notFound: ["missing-id"] },
        "g",
      ]),
    );

    const { cmdRead } = await import("../src/search.js");
    await expect(cmdRead("tok", "acct1", "missing-id")).rejects.toThrow("Email not found");
  });
});
