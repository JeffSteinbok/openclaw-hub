import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/index.js";
import { folderNames } from "../src/folders.js";

let home: string;
vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(), homedir: () => home,
}));

type Api = Parameters<typeof plugin.register>[0];
let id: string;
const senderId = "+15555550123";
const turn = { agentId: "alpha", sessionKey: "agent:alpha:chat:direct:owner", runId: "run" };
const requester = { channel: "chat", senderId, senderIsOwner: true };
const direct = { ...turn, messageChannel: "chat", requesterSenderId: senderId, senderIsOwner: true,
  fsPolicy: { workspaceOnly: true }, assertInvocationCurrent: () => {} };
const hook = { ...turn, requester, trigger: "user", toolCallId: "call" };
const args = { get id() { return id; }, path: "Note.txt", text: "\ufeff[C]Note\r\n" };

function setup(enabled = true) {
  const on = vi.fn<Api["on"]>();
  const registerTool = vi.fn<NonNullable<Api["registerTool"]>>();
  plugin.register({ on, registerTool, pluginConfig: { folderAccess: enabled,
    folderOwners: ["alpha", "bravo"].map(agent => ({ agent, senderId, channel: "chat", peer: "owner" })) },
    config: { agents: { entries: { alpha: { workspace: "~/agents/alpha" } } } } });
  const before = on.mock.calls[0][1];
  const factory = registerTool.mock.calls[0]?.[0];
  return { before, factory, registerTool };
}

function writeRegistry(grants: object[]) {
  writeFileSync(join(home, ".agent-fs-guard", "folders.json"),
    JSON.stringify(grants), { mode: 0o600 });
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "guard-folder-")));
  mkdirSync(join(home, ".agent-fs-guard"), { mode: 0o700 });
  const root = join(home, "Notes");
  mkdirSync(root, { mode: 0o700 });
  id = root;
  writeRegistry([{ agent: "alpha", path: root, mode: "write" }]);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("owner-scoped named folders", () => {
  it("keeps tools opt-in and blocks attempts outside a verified message", () => {
    const off = setup(false);
    expect(off.registerTool).not.toHaveBeenCalled();
    expect(off.before({ toolName: "folder_create", params: args }, hook)).toMatchObject({ block: true });
    const { factory, before, registerTool } = setup();
    expect(registerTool.mock.calls[0][1]).toEqual({ names: folderNames, optional: true, workspaceAccess: false });
    expect(factory.contextVersion).toBe(2);
    expect(factory.create(direct)?.map((t) => t.name)).toEqual(folderNames);
    for (const invalid of [
      { agentId: "root" }, { runId: "" }, { sessionKey: "agent:alpha:chat:group:owner" },
      { requesterSenderId: undefined }, { requesterSenderId: "owner" }, { senderIsOwner: false },
      { senderIsOwner: undefined }, { messageChannel: "discord" }, { fsPolicy: { workspaceOnly: false } },
      { backgroundRun: {} }, { memoryFlush: {} }, { oneShotCliRun: true }, { inputProvenance: { kind: "inter_session" } },
      { inputProvenance: { kind: "internal_system" } }, { inputProvenance: { kind: "external_user", sourceTool: "exec" } },
    ]) expect(factory.create({ ...direct, ...invalid })).toBeUndefined();
    for (const invalid of [{ requester: undefined }, { requester: { ...requester, senderIsOwner: false } },
      { requester: { ...requester, senderId: "other" } }, { trigger: "cron" }, { trigger: undefined },
      { agentId: undefined }, { toolCallId: "" }]) {
      expect(before({ toolName: "folder_create", params: { ...args, ...hook } },
        { ...hook, ...invalid })).toMatchObject({ block: true });
    }
  });

  it("binds the hook to the same tool, run and single call, then rechecks authority before create", async () => {
    const { before, factory } = setup();
    const assertInvocationCurrent = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw Error(); });
    const create = factory.create({ ...direct, assertInvocationCurrent })!.find((t) => t.name === "folder_create")!;
    const event = { toolName: create.name, params: args };
    expect((await create.execute("call", args)).details).toHaveProperty("error");
    before(event, { ...hook, runId: "another" });
    before({ ...event, toolName: "folder_read" }, hook);
    expect((await create.execute("call", args)).details).toHaveProperty("error");
    before(event, hook);
    expect((await create.execute("call", args)).details).toHaveProperty("error");
    expect(assertInvocationCurrent).toHaveBeenCalledTimes(2);
    expect((await create.execute("call", args)).details).toHaveProperty("error");
    expect(assertInvocationCurrent).toHaveBeenCalledTimes(2);
    expect(existsSync(join(home, "Notes", args.path))).toBe(false);
  });

  it("refuses an overlapping Unicode registry through the owner tool before authorizing creation", async () => {
    const parent = join(home, "Caf\u00e9");
    const child = join(home, "Cafe\u0301", "Charts");
    mkdirSync(join(parent, "Charts"), { recursive: true, mode: 0o700 });
    mkdirSync(child, { recursive: true, mode: 0o700 });
    id = parent;
    writeRegistry([
      { agent: "alpha", path: parent, mode: "write" },
      { agent: "alpha", path: child, mode: "read" },
    ]);
    const { before, factory } = setup();
    const create = factory.create(direct)!.find((tool) => tool.name === "folder_create")!;
    const params = { ...args, path: "Charts/synthetic.txt" };
    expect(before({ toolName: create.name, params }, hook)).toBeUndefined();
    expect((await create.execute("call", params)).details).toHaveProperty("error");
    expect(existsSync(join(parent, params.path))).toBe(false);
  });

  it("binds each admission and grant to its trusted agent", async () => {
    const { before, factory } = setup();
    const bravo = { agentId: "bravo", sessionKey: "agent:bravo:chat:direct:owner" };
    const tool = factory.create({ ...direct, ...bravo })!.find(t => t.name === "folder_grants")!;
    const event = { toolName: tool.name, params: {} };
    before(event, hook);
    expect((await tool.execute("call", {})).details).toHaveProperty("error");
    before(event, { ...hook, ...bravo });
    expect((await tool.execute("call", {})).details).toEqual({ grants: [] });
    writeRegistry([{ agent: "*", path: id, mode: "read" }, { agent: "bravo", path: id, mode: "write" }]);
    before(event, { ...hook, ...bravo });
    expect((await tool.execute("call", {})).details).toMatchObject({ grants: [{ id, agent: "bravo", mode: "write" }] });
    before(event, hook);
    const alpha = factory.create(direct)!.find(t => t.name === "folder_grants")!;
    expect((await alpha.execute("call", {})).details).toMatchObject({ grants: [{ id, agent: "*", mode: "read" }] });
  });

  it("keeps the verified owner inside the grant and saves with a private backup", async () => {
    const { before, factory } = setup();
    const tools = factory.create({ ...direct, inputProvenance: { kind: "external_user", sourceChannel: "chat" } })!;
    let sequence = 0;
    async function call(toolName: string, params: Record<string, string>) {
      const toolCallId = `call-${++sequence}`;
      expect(before({ toolName, params }, { ...hook, toolCallId })).toBeUndefined();
      return (await tools.find((t) => t.name === toolName)!.execute(toolCallId, params)).details;
    }
    const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
    const edit = { ...args, text: args.text.replace("[C]", "[D]") };
    expect(await call("folder_grants", {})).toMatchObject({ grants: [{ id, agent: "alpha" }] });
    expect(await call("folder_create", { ...args, agentId: "alpha" })).toHaveProperty("error");
    expect(await call("folder_create", { ...args, path: "../outside.txt" })).toHaveProperty("error");
    expect(existsSync(join(home, "outside.txt"))).toBe(false);
    expect(await call("folder_create", args)).toMatchObject({ created: true });
    expect(await call("folder_read", { id, path: args.path })).toEqual({ text: args.text, sha256: sha256(args.text) });
    expect(await call("folder_list", { id, path: "" })).toEqual({ entries: [args.path] });
    const saved = await call("folder_edit", edit) as { backup: string };
    expect(saved).toMatchObject({ changed: true, sha256: sha256(edit.text) });
    expect(readFileSync(join(home, ".agent-fs-guard", saved.backup))).toEqual(Buffer.from(args.text));
    expect(readFileSync(join(home, "Notes", args.path))).toEqual(Buffer.from(edit.text));
    expect(await call("folder_edit", { ...edit, path: "../outside.txt" })).toHaveProperty("error");
    expect(readFileSync(join(home, ".openclaw/logs/agent-fs-guard.jsonl"), "utf8")).not.toContain(args.path);
    mkdirSync(join(home, "agents/alpha"), { recursive: true });
    for (const toolName of ["read", "write", "edit"]) {
      expect(before({ toolName, params: { path: join(home, "Notes", args.path) } }, hook)).toMatchObject({ block: true });
    }
    writeRegistry([]);
    expect(await call("folder_read", { id, path: args.path })).toHaveProperty("error");
    expect(await call("folder_list", { id, path: "" })).toHaveProperty("error");
    expect(await call("folder_edit", edit)).toHaveProperty("error");
    expect(await call("folder_create", { ...args, path: "new.txt" })).toHaveProperty("error");
    expect(existsSync(join(home, "Notes", "new.txt"))).toBe(false);
    expect(await call("folder_grants", {})).toEqual({ grants: [] });
  }, 15_000);
});

it("consumes rewritten, expired and replayed calls and withholds results after revocation", async () => {
  const { before, factory } = setup();
  const assertInvocationCurrent = vi.fn();
  const tool = factory.create({ ...direct, assertInvocationCurrent })!.find(t => t.name === "folder_grants")!;
  const admit = () => before({ toolName: tool.name, params: {} }, hook);
  const execute = async (args = {}) => (await tool.execute("call", args)).details;
  admit();
  expect(await execute({ id })).toHaveProperty("error");
  expect(await execute()).toHaveProperty("error");
  admit();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_000);
  try {
    expect(await execute()).toHaveProperty("error");
  } finally {
    clock.mockRestore();
  }
  expect(assertInvocationCurrent).not.toHaveBeenCalled();
  admit();
  assertInvocationCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw Error(); });
  expect(await execute()).toHaveProperty("error");
  expect(assertInvocationCurrent).toHaveBeenCalledTimes(2);
  admit();
  expect(await execute()).toHaveProperty("grants");
  expect(await execute()).toHaveProperty("error");
});

it("rejects a later rewrite of otherwise valid create arguments", async () => {
  const { before, factory } = setup();
  const tool = factory.create(direct)!.find(t => t.name === "folder_create")!;
  before({ toolName: tool.name, params: args }, hook);
  expect((await tool.execute("call", { ...args, path: "other" })).details).toHaveProperty("error");
  expect(existsSync(join(id, "other"))).toBe(false);
});

it("discards both staged files if host authority expires before edit commit", async () => {
  const { before, factory } = setup();
  writeFileSync(join(id, args.path), "original", { mode: 0o600 });
  const state = join(home, ".agent-fs-guard");
  const staged = (dir: string) => readdirSync(dir).filter(name => name.startsWith(".guard-"));
  const observed: number[] = [];
  const assertInvocationCurrent = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => {
    observed.push(staged(state).length, staged(id).length);
    throw Error("expired");
  });
  const tool = factory.create({ ...direct, assertInvocationCurrent })!.find(t => t.name === "folder_edit")!;
  before({ toolName: tool.name, params: args }, hook);
  expect((await tool.execute("call", args)).details).toHaveProperty("error");
  expect(observed).toEqual([1, 1]);
  expect(readdirSync(state)).toEqual(["folders.json"]);
  expect(readdirSync(id)).toEqual([args.path]);
  expect(readFileSync(join(id, args.path), "utf8")).toBe("original");
});
