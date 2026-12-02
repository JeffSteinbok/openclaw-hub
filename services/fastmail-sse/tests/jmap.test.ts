import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchNewEmails } from "../src/jmap.js";

function stubJmap(handler: (method: string, args: Record<string, unknown>) => [string, Record<string, unknown>]) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
    const [[method, args]] = JSON.parse(init.body).methodCalls;
    calls.push([method, args]);
    const [name, result] = handler(method, args);
    return new Response(JSON.stringify({ methodResponses: [[name, result, "x"]] }));
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchNewEmails", () => {
  it("follows hasMoreChanges, fetches every created id and returns the server state", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `e${i}`);
    const calls = stubJmap((method, args) => {
      if (method === "Email/changes") {
        return args["sinceState"] === "s1"
          ? ["Email/changes", { created: ids.slice(0, 30), newState: "s2", hasMoreChanges: true }]
          : ["Email/changes", { created: ids.slice(30), newState: "s3", hasMoreChanges: false }];
      }
      const list = (args["ids"] as string[]).map((id) => ({ id, mailboxIds: { inbox: true } }));
      return ["Email/get", { list }];
    });

    const result = await fetchNewEmails("t", "acct", "s1", ["inbox"]);

    expect(result.newState).toBe("s3");
    expect(result.emails.map((e) => e.id)).toEqual(ids);
    expect(calls.filter(([m]) => m === "Email/get")).toHaveLength(2);
  });

  it.each(["cannotCalculateChanges", "invalidArguments"])(
    "resyncs on %s and drains changes since the mailbox snapshot",
    async (error) => {
      const calls = stubJmap((method, args) => {
        if (method === "Email/changes") {
          if (args["sinceState"] === "old") {
            return [method, { created: ["partial"], newState: "expired", hasMoreChanges: true }];
          }
          return args["sinceState"] === "expired"
            ? ["error", { type: error }]
            : [method, { created: ["arrived"], newState: "current", hasMoreChanges: false }];
        }
        if (method === "Mailbox/get") {
          expect(args["ids"]).toEqual(["inbox", "other-account-inbox"]);
          return [method, { list: [{ id: "inbox" }] }];
        }
        if (method === "Email/query") {
          expect(args["filter"]).toEqual({ inMailbox: "inbox" });
          return [method, { queryState: "stable", ids: args["position"] === 0 ? ["from-inbox"] : [] }];
        }
        const ids = args["ids"] as string[];
        return [method, { state: "snapshot", list: ids.map((id) => ({ id, mailboxIds: { inbox: true } })) }];
      });

      const result = await fetchNewEmails("t", "acct", "old", ["inbox", "other-account-inbox"]);
      expect(result.newState).toBe("current");
      expect(result.emails.map((email) => email.id)).toEqual(["partial", "from-inbox", "arrived"]);
      expect(calls.filter(([method]) => method === "Email/query").map(([, args]) => args["position"]))
        .toEqual([0, 1]);
    },
  );

  it("recovers a message moved into a mailbox that was already scanned", async () => {
    let firstMailboxScanned = false;
    const calls = stubJmap((method, args) => {
      if (method === "Email/changes") {
        if (args["sinceState"] === "expired") return ["error", { type: "cannotCalculateChanges" }];
        expect(firstMailboxScanned).toBe(true);
        return [method, { newState: "current", created: [], updated: ["moved"], hasMoreChanges: false }];
      }
      if (method === "Mailbox/get") return [method, { list: [{ id: "first" }, { id: "second" }] }];
      if (method === "Email/query") {
        if ((args["filter"] as { inMailbox: string }).inMailbox === "first") firstMailboxScanned = true;
        // The move happens after the first query and before the second.
        return [method, { queryState: "stable", ids: [] }];
      }
      const list = (args["ids"] as string[]).map((id) => ({ id, mailboxIds: { first: true } }));
      return [method, { state: "snapshot", list }];
    });

    const result = await fetchNewEmails("t", "acct", "expired", ["first", "second"]);
    expect(calls.filter(([method]) => method === "Email/query")).toHaveLength(2);
    expect(result.emails.map((email) => email.id)).toEqual(["moved"]);
    expect(result.newState).toBe("current");
  });

  it("drains more than twenty change pages without waiting for another push", async () => {
    stubJmap((method, args) => {
      if (method === "Email/changes") {
        const page = Number(args["sinceState"]);
        return [method, { created: [`e${page}`], newState: String(page + 1), hasMoreChanges: page < 21 }];
      }
      return [method, { list: (args["ids"] as string[]).map((id) => ({ id, mailboxIds: { inbox: true } })) }];
    });

    const result = await fetchNewEmails("t", "acct", "0", ["inbox"]);
    expect(result.newState).toBe("22");
    expect(result.emails).toHaveLength(22);
    expect(result.emails.at(-1)?.id).toBe("e21");
  });

  it("throws on other JMAP method errors instead of reporting no mail", async () => {
    stubJmap(() => ["error", { type: "serverFail" }]);
    await expect(fetchNewEmails("t", "acct", "s1", ["inbox"])).rejects.toThrow(/serverFail/);
  });
});
