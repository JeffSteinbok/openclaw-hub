import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { deliverOnce } from "../src/delivery.js";

it("claims a batch across processes and filters previously delivered pieces on replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "usps-ledger-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "ledger.sqlite");
  const moduleUrl = new URL("../src/delivery.ts", import.meta.url).href;
  const run = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { deliverOnce } from ${JSON.stringify(moduleUrl)};
    deliverOnce(process.argv[1], "channel", "target", [{ guid: "piece" }], () => {
      console.log("sent");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      return true;
    });
  `, file]);
  const results = await Promise.all([run(), run()]);
  expect(results.map(r => r.stdout.trim()).sort()).toEqual(["", "sent"]);
  const items = [{ guid: "piece" }, { guid: "next" }];
  expect(deliverOnce(file, "channel", "target", items, () => true).pending).toEqual([items[1]]);
  expect(deliverOnce(file, "channel", "other", items, () => true).pending).toEqual(items);
  expect(deliverOnce(file, "other", "target", items, () => true).pending).toEqual(items);
});

it.each(["sequential", "concurrent"])("deduplicates %s direct and renamed forwarded scans per destination", async mode => {
  const root = mkdtempSync(join(tmpdir(), "usps-forwarded-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const mail = join(root, "mail");
  mkdirSync(join(mail, "usps-mail"), { recursive: true });
  writeFileSync(join(mail, "usps-mail/config.json"), JSON.stringify({
    routing: { default: { target: "first" }, other: { target: "second", addressee_patterns: ["Other"] } },
  }));
  writeFileSync(join(root, "openclaw.json"), JSON.stringify({ agents: { entries: { mail: { workspace: mail } } } }));
  writeFileSync(join(root, "openclaw"), '#!/bin/sh\necho "$6" >> "$OPENCLAW_STATE_DIR/sends"\n/bin/sleep 0.1\n', { mode: 0o700 });
  const jpeg = Buffer.from("ffd8ffc0000808013c02d001", "hex");
  function folder(name: string, files: string[], cids: string[]) {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, "body.html"), cids.map(cid => `<img src="cid:${cid}">`).join(""));
    files.forEach((file, i) => writeFileSync(join(path, file), Buffer.concat([jpeg, Buffer.from([i])])));
    return path;
  }
  const direct = folder("direct", ["1025359682-062.jpg", "1025359682-063.jpg"], ["original1", "original2"]);
  const forwarded = folder("forwarded", ["image001.jpg", "scan.bin"], ["image001.jpg@forward", "scan"]);
  const moduleUrl = new URL("../src/analyze.ts", import.meta.url).href;
  const run = (path: string) => promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { processDigest } from ${JSON.stringify(moduleUrl)};
    const facts = {
      sender: "Example", addressee: "Unknown", address_method: "printed", kind: "notice",
      postage: "unknown", official: "jury-action", financial: "none", deadline: "appearance",
      formal_legal: false, holiday: false, issuer: false, window: false, do_not_forward: false,
      important_enclosed: false, visible_card: false,
    };
    const result = await processDigest({
      folder: process.argv[1], date: "2024-01-13", workspaceAgent: "mail", modelFirst: true,
      analysis: [facts, { ...facts, addressee: "Other" }],
      persistAnalysis: false, writeMemory: false, updateWorkflowState: false,
    });
    if (result.images_analyzed !== 2 || result.delivery_failures) throw Error("Incomplete replay");
  `, path], { env: { ...process.env, PATH: root, OPENCLAW_STATE_DIR: root, OPENCLAW_CONFIG_PATH: join(root, "openclaw.json") } });
  if (mode === "concurrent") await Promise.all([run(direct), run(forwarded)]);
  else {
    await run(direct);
    await run(forwarded);
  }
  expect(readFileSync(join(root, "sends"), "utf8").trim().split("\n").sort()).toEqual(["first", "second"]);
});
