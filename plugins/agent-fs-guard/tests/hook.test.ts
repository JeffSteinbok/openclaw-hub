import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin from "../src/index.js";

let home: string;
let workspace: string;
vi.mock("node:os", async original => ({
  ...await original<typeof import("node:os")>(), homedir: () => home,
}));

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "guard-")));
  workspace = join(home, "workspace");
  mkdirSync(workspace);
  mkdirSync(join(home, "extra"));
  writeFileSync(join(workspace, "note"), "hello");
  writeFileSync(join(home, "extra/note"), "world");
  symlinkSync(join(home, "extra"), join(workspace, "jump"));
  symlinkSync(join(home, "absent"), join(workspace, "dangling"));
  linkSync(join(home, "extra/note"), join(workspace, "shared"));
  writeFileSync(join(home, "extra/public"), "example");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

type Api = Parameters<typeof plugin.register>[0];
function setup(pluginConfig?: Api["pluginConfig"], root = workspace) {
  const on = vi.fn<Api["on"]>();
  plugin.register({ on, pluginConfig, config: { agents: { entries: { alpha: { workspace: root } } } } });
  expect(on).toHaveBeenCalledExactlyOnceWith("before_tool_call", expect.any(Function));
  return on.mock.calls[0][1];
}
const ctx = { agentId: "alpha" };
const extra = { agents: ["alpha"], roots: ["~/extra"] };

it("pins conflicting aliases and preserves other parameters", () => {
  const before = setup();
  const path = join(workspace, "note");
  for (const input of ["note", "@note", pathToFileURL(path).href, "~/workspace/note"]) {
    expect(before({ toolName: "read", params: { path: input, file_path: "~/extra/public", offset: 2 } }, ctx))
      .toEqual({ params: { path, file_path: path, offset: 2 } });
  }
  expect(before({ toolName: "write", params: { file_path: "new/page" } }, ctx))
    .toEqual({ params: { path: join(workspace, "new/page"), file_path: join(workspace, "new/page") } });
  expect(before({ toolName: "edit", params: { path } }, ctx)).toEqual({ params: { path } });
});

it("requires explicit agents and read roots and audits admission", () => {
  const event = { toolName: "read", params: { path: "~/extra/public" } };
  for (const config of [undefined, { roots: extra.roots }, { agents: ["bravo"], roots: extra.roots }]) {
    expect(setup(config)(event, ctx)).toMatchObject({ block: true });
  }
  const path = join(home, "extra/public");
  for (const roots of [[path], extra.roots]) {
    expect(setup({ ...extra, roots })(event, ctx)).toEqual({ params: { path } });
  }
  const lines = readFileSync(join(home, ".openclaw/logs/agent-fs-guard.jsonl"), "utf8").trim().split("\n");
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ path, agent: "alpha", decision: "outside" });
});

it.each([".env.local", "SeCrEtS", "credentials", "auth-profiles.json", "models.json", "cache.db",
  "state.sqlite-wal", ".ssh", "openclaw.json.bak", "service-env", "oauth-token.json", ".agent-fs-guard"])(
  "protects %s in requested and resolved paths even under explicit roots", name => {
    const path = join(home, "extra", name);
    writeFileSync(path, "protected");
    symlinkSync(path, join(workspace, "link"));
    symlinkSync(join(workspace, "note"), join(workspace, name));
    for (const input of [path, "link", name]) {
      expect(setup(extra)({ toolName: "read", params: { path: input } }, ctx)).toMatchObject({ block: true });
    }
  },
);

it.each(["read", "write", "edit", "apply_patch"])("fails closed on uncertain %s calls", toolName => {
  const event = { toolName, params: { path: "note" } };
  for (const invalid of [{}, { agentId: "bravo" }, { ...ctx, sessionKey: "agent:bravo:chat" }]) {
    expect(setup()(event, invalid)).toMatchObject({ block: true });
  }
  for (const path of ["shared", "dangling/new", "jump/public", "../extra/public", "bad\0path", ""]) {
    expect(setup()({ toolName, params: { path } }, ctx)).toMatchObject({ block: true });
  }
  expect(setup({}, "relative")(event, ctx)).toMatchObject({ block: true });
});

it("blocks patches, outside mutations, missing reads and evaluation errors", () => {
  const before = setup(extra);
  for (const [toolName, path] of [["apply_patch", "note"], ["write", "jump/new"], ["edit", "jump/public"], ["read", "missing"]]) {
    expect(before({ toolName, params: { path } }, ctx)).toMatchObject({ block: true });
  }
  expect(before({ toolName: "other", params: {} }, {})).toBeUndefined();
  rmSync(join(home, ".openclaw"), { recursive: true });
  writeFileSync(join(home, ".openclaw"), "unavailable");
  expect(before({ toolName: "read", params: { path: "jump/public" } }, ctx)).toMatchObject({ block: true });
});

it("never collapses a missing write ancestor onto an unchecked symlink", () => {
  const before = setup();
  for (const path of ["missing/../jump/new", "missing/nested/../../jump/new"]) {
    expect(before({ toolName: "write", params: { path } }, ctx)).toMatchObject({ block: true });
  }
});
