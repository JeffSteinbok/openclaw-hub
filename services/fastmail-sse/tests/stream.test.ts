import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  loadState: vi.fn(),
  saveState: vi.fn(),
  fetchNewEmails: vi.fn(),
  markAsRead: vi.fn(),
  executeRules: vi.fn(),
}));

vi.mock("../src/state.js", () => ({ loadState: h.loadState, saveState: h.saveState }));
vi.mock("../src/jmap.js", async (original) => ({
  ...(await original<typeof import("../src/jmap.js")>()),
  fetchNewEmails: h.fetchNewEmails,
  markAsRead: h.markAsRead,
}));
vi.mock("../src/logger.js", () => ({ logPipelineEvent: vi.fn() }));
vi.mock("../src/dispatch.js", () => ({ dispatchResults: vi.fn() }));
vi.mock("../dist/state.js", () => ({ loadState: h.loadState, saveState: h.saveState }));
vi.mock("../dist/jmap.js", async (original) => ({
  ...(await original<typeof import("../src/jmap.js")>()),
  fetchNewEmails: h.fetchNewEmails,
  markAsRead: h.markAsRead,
}));
vi.mock("../dist/logger.js", () => ({ logPipelineEvent: vi.fn() }));
vi.mock("../dist/dispatch.js", () => ({ dispatchResults: vi.fn() }));
vi.mock("carapace-mail-runtime", async (original) => ({
  ...(await original<typeof import("carapace-mail-runtime")>()),
  executeRules: h.executeRules,
}));
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(os.tmpdir(), "fastmail-stream-"));
  return { ...os, homedir: () => home };
});

import { ActionRegistry } from "carapace-mail-runtime";
import { homedir } from "node:os";
import { rmSync } from "node:fs";

import { stream } from "../src/stream.js";
import { stream as trackedStream } from "../dist/stream.js";
import type { SseState } from "../src/state.js";

let checkpoint: SseState;

function config(markRead?: unknown) {
  return {
    accountIds: ["acct"],
    inboxIds: ["inbox"],
    pipelineRules: [],
    registry: {} as Parameters<typeof stream>[1]["registry"],
    runtimeConfig: { accounts: { acct: { mark_read: markRead } } },
    notifyChannel: "",
    notifyTarget: "",
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  checkpoint = { EmailStates: { acct: "old" } };
  h.loadState.mockImplementation(() => structuredClone(checkpoint));
  h.saveState.mockImplementation((state) => { checkpoint = structuredClone(state); });
  h.fetchNewEmails.mockResolvedValue({ emails: [{ id: "first" }], newState: "reconciled" });
  h.executeRules.mockResolvedValue([[], []]);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(": idle\n\n")));
});

afterEach(() => vi.unstubAllGlobals());
afterAll(() => rmSync(homedir(), { recursive: true, force: true }));

describe.each([["source", stream], ["tracked build", trackedStream]])("Fastmail reconciliation (%s)", (_name, runStream) => {
  it.each([[undefined, false], [false, false], ["true", false], [true, true]])(
    "marks mail read only when mark_read is boolean true (%s)",
    async (markRead, expected) => {
      await runStream("token", config(markRead));
      expect(h.markAsRead).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) expect(h.markAsRead).toHaveBeenCalledWith("token", "acct", ["first"]);
    },
  );

  it("retries a failed email on reconnect without repeating checkpointed deliveries", async () => {
    h.fetchNewEmails.mockResolvedValue({
      emails: [{ id: "first" }, { id: "second" }],
      newState: "reconciled",
    });
    h.executeRules.mockResolvedValueOnce([[], []]).mockRejectedValueOnce(new Error("temporary"));
    await expect(runStream("token", config())).rejects.toThrow("temporary");
    expect(checkpoint).toEqual({
      EmailStates: { acct: "old" },
      DeliveredEmailIds: { acct: ["first"] },
      FailedEmailAttempts: { acct: { second: 1 } },
    });

    await runStream("token", config());
    expect(h.fetchNewEmails).toHaveBeenNthCalledWith(2, "token", "acct", "old", ["inbox"]);
    expect(h.executeRules.mock.calls.map(([envelope]) => envelope.message_id))
      .toEqual(["first", "second", "second"]);
    expect(checkpoint).toEqual({
      EmailStates: { acct: "reconciled" },
      DeliveredEmailIds: { acct: ["first", "second"] },
    });
  });

  it.each(["handler", "attachments"])("retries real runtime %s failures and then continues past the cap", async (failure) => {
    const runtime = await vi.importActual<typeof import("carapace-mail-runtime")>("carapace-mail-runtime");
    h.executeRules.mockImplementation(runtime.executeRules);
    const registry = new ActionRegistry();
    const broken = vi.fn(() => { throw new Error("handler unavailable"); });
    const good = vi.fn(() => []);
    registry.register("broken", broken, failure === "attachments" ? { attachment_request: {} } : undefined);
    registry.register("good", good);

    const settings = {
      ...config(true),
      registry,
      pipelineRules: [
        { id: "bad", match: { subject_contains: "broken" }, actions: ["broken"] },
        { id: "good", match: { subject_contains: "healthy" }, actions: ["good"] },
      ],
    };
    h.fetchNewEmails.mockResolvedValue({
      emails: [{ id: "bad", subject: "broken", blobId: "bad-blob" }, { id: "good", subject: "healthy" }],
      newState: "reconciled",
    });

    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/jmap/session")) {
        return Response.json({ downloadUrl: "https://example.invalid/{blobId}" });
      }
      if (String(url) === "https://example.invalid/bad-blob") return new Response(null, { status: 503 });
      return new Response(": idle\n\n");
    }));

    const pattern = failure === "attachments" ? /Blob download failed: 503/ : /handler unavailable/;
    for (const attempt of [1, 2]) {
      await expect(runStream("token", settings)).rejects.toThrow(pattern);
      expect(checkpoint.EmailStates?.acct).toBe("old");
      expect(checkpoint.DeliveredEmailIds?.acct).toEqual([]);
      expect(checkpoint.FailedEmailAttempts?.acct?.bad).toBe(attempt);
      expect(h.markAsRead).not.toHaveBeenCalled();
    }

    await runStream("token", settings);
    expect(checkpoint.EmailStates?.acct).toBe("reconciled");
    expect(checkpoint.DeliveredEmailIds?.acct).toEqual(["good"]);
    expect(checkpoint.FailedEmailAttempts?.acct?.bad).toBe(3);
    expect(good).toHaveBeenCalledTimes(1);
    expect(h.markAsRead).toHaveBeenCalledOnce();
    expect(h.markAsRead).toHaveBeenCalledWith("token", "acct", ["good"]);
  });

});
