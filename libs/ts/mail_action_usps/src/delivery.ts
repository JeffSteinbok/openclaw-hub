import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// Serialize one destination batch across webhook processes. The write lock
// covers the bounded send. A failed send or closed transaction releases the
// claims for retry. Only successful delivery hashes survive a restart.
export function deliverOnce<T extends { guid?: unknown }>(
  file: string, channel: string, target: string, items: T[],
  send: (pending: T[]) => boolean,
) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Resolve lazily because the managed plugin bundler strips node: prefixes.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")!;
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA busy_timeout = 35000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS delivered (id TEXT PRIMARY KEY);
    `);
    const claim = db.prepare("INSERT OR IGNORE INTO delivered (id) VALUES (?)");
    const pending = items.filter(({ guid }) => {
      if (typeof guid !== "string" || !guid) throw new Error("Missing USPS piece ID");
      const id = createHash("sha256").update(JSON.stringify([guid, channel, target])).digest("hex");
      return claim.run(id).changes === 1;
    });
    const sent = pending.length > 0 && send(pending);
    db.exec(sent || !pending.length ? "COMMIT" : "ROLLBACK");
    return { pending, sent };
  } finally {
    db.close();
  }
}
