import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  loadState: vi.fn(),
  saveState: vi.fn(),
  fetchNewEmails: vi.fn(),
  markAsRead: vi.fn(),
  executeRules: vi.fn(),
}));

vi.mock("../src/state.js", () => ({ loadState: h.loadState, saveState: h.saveState }));
vi.mock("../src/jmap.js", () => ({ fetchNewEmails: h.fetchNewEmails, markAsRead: h.markAsRead }));
vi.mock("../src/logger.js", () => ({ logPipelineEvent: vi.fn() }));
vi.mock("../src/dispatch.js", () => ({ dispatchResults: vi.fn() }));
vi.mock("../dist/state.js", () => ({ loadState: h.loadState, saveState: h.saveState }));
vi.mock("../dist/jmap.js", () => ({ fetchNewEmails: h.fetchNewEmails, markAsRead: h.markAsRead }));
vi.mock("../dist/logger.js", () => ({ logPipelineEvent: vi.fn() }));
vi.mock("../dist/dispatch.js", () => ({ dispatchResults: vi.fn() }));
vi.mock("carapace-mail-runtime", () => ({ executeRules: h.executeRules }));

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
});
