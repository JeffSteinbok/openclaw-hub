// Exercise both distribution paths with an isolated HOME and no workspace imports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const temp = realpathSync(mkdtempSync(join(tmpdir(), "guard-install-")));
try {
  const archive = execFileSync("npm", ["pack", "--silent", "--pack-destination", temp], { encoding: "utf8" }).trim();
  execFileSync("tar", ["-xzf", join(temp, archive), "-C", temp]);
  execFileSync("python3", ["../../scripts/export_artifacts.py", "--plugin", "agent-fs-guard", "--output-dir", temp]);
  for (const dir of ["package", "plugins/agent-fs-guard"]) {
    const root = join(temp, dir);
    const home = join(root, "home");
    process.env.HOME = home;
    const folder = join(home, "documents");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const cli = (...args) => JSON.parse(execFileSync("/usr/bin/python3",
      ["-IB", join(root, "dist/folder-grants.py"), ...args], { cwd: home, encoding: "utf8" }));
    assert.deepEqual(cli("list"), []);
    cli("add-folder", folder, "--agent", "alpha");
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    const { default: plugin } = await import(pathToFileURL(join(root, manifest.entry)));
    assert.equal(plugin.id, manifest.id);
    let hook, factory;
    const owner = { agent: "alpha", channel: "chat", senderId: "user-42", peer: "owner" };
    plugin.register({
      pluginConfig: { folderAccess: true, folderOwners: [owner] },
      on(name, handler) { if (name === "before_tool_call") hook = handler; },
      registerTool(value) { factory = value; },
    });
    const turn = { agentId: owner.agent, sessionKey: "agent:alpha:chat:direct:owner", runId: "run" };
    const tools = factory.create({ ...turn, messageChannel: owner.channel, requesterSenderId: owner.senderId,
      senderIsOwner: true, fsPolicy: { workspaceOnly: true }, assertInvocationCurrent() {} });
    assert.deepEqual(tools.map(tool => tool.name), manifest.contracts.tools);
    const grants = async toolCallId => {
      assert.equal(hook({ toolName: "folder_grants", params: {} }, { ...turn, toolCallId, trigger: "user",
        requester: { channel: owner.channel, senderId: owner.senderId, senderIsOwner: true } }), undefined);
      return (await tools[0].execute(toolCallId, {})).details.grants;
    };
    assert.deepEqual(await grants("first"), [{ agent: owner.agent, path: folder, id: folder, mode: "read" }]);
    cli("remove", folder, "--agent", "alpha");
    assert.deepEqual(await grants("second"), []);
    console.log("Verified", dir);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
