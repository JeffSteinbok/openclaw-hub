/** One-shot reminders persisted next to the bridge's paired-device data. */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function ownerKey(subject: string, client: string) {
  return createHash("sha256").update(JSON.stringify([subject, client])).digest("hex");
}

interface Reminder {
  owner?: string;
  channel?: string;
  id: string;
  at: number;
  retryAfter?: number;
  restoreFrom?: string;
  destination: string;
  routeKey: string;
  message: string;
}

type PreparedSend = (onSent: () => void) => Promise<void>;

interface ReminderQueueOptions {
  directory: string;
  prepare: (destination: string, routeKey: string, message: string, id: string) => Promise<PreparedSend | null>;
  log: (message: string) => void;
}

export class ReminderQueue {
  private readonly pending = new Map<string, Reminder>();
  // A reschedule keeps its opaque ID, so content-based deduplication is separate.
  private readonly uncertain = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly working = new Set<string>();
  private stopped = false;

  constructor(private readonly options: ReminderQueueOptions) {
    if (fs.mkdirSync(options.directory, { recursive: true, mode: 0o700 })) {
      this.syncDirectory(path.dirname(options.directory));
    }
    for (const file of fs.readdirSync(options.directory)) {
      if (file.endsWith(".sending")) {
        options.log("a reminder has unconfirmed delivery; automatic replay is disabled");
      }
      if (!/^[a-f0-9]{32}\.(json|sending)$/.test(file)) continue;
      try {
        const job = JSON.parse(fs.readFileSync(path.join(options.directory, file), "utf8")) as Reminder;
        if (file.split(".")[0] !== job.id || !Number.isFinite(job.at) ||
            typeof job.destination !== "string" || typeof job.routeKey !== "string" || typeof job.message !== "string") {
          throw new Error("invalid reminder");
        }
        if (file.endsWith(".sending")) this.uncertain.add(this.fingerprint(job));
        else this.pending.set(job.id, job);
      } catch {
        options.log("could not load a saved reminder");
      }
    }
    this.arm();
  }

  private fingerprint({ owner, channel, at, destination, routeKey, message }: Reminder) {
    return createHash("sha256").update(JSON.stringify({ owner, channel, at, destination, routeKey, message })).digest("hex");
  }

  private duplicate(job: Reminder) {
    const key = this.fingerprint(job);
    if (this.uncertain.has(key)) throw new Error("Delivery uncertain");
    return [...this.pending.values()].find(other => other.id !== job.id && this.fingerprint(other) === key);
  }

  schedule(at: number, destination: string, routeKey: string, message: string, owner?: string, channel?: string): string {
    const job = { id: randomUUID().replaceAll("-", ""), at, destination, routeKey, message, owner, channel };
    const duplicate = this.duplicate(job);
    if (duplicate) return duplicate.id;
    this.save(job);
    return job.id;
  }

  private editable(job: Reminder, owner: string) {
    return !!owner && job.owner === owner && (job.channel === "imessage" || job.channel === "discord")
      && !this.working.has(job.id) && !job.restoreFrom && !fs.existsSync(this.file(job.id, "sending"));
  }

  list(owner: string) {
    const jobs = [...this.pending.values()].filter(job => this.editable(job, owner)).sort((a, b) => a.at - b.at);
    return {
      truncated: jobs.length > 20,
      reminders: jobs.slice(0, 20).map(({ id, at, channel, message }) => ({
        id, at, channel, text: Array.from(message).slice(0, 120).join(""), truncated: Array.from(message).length > 120,
      })),
    };
  }

  // No await between the ownership/working check, disk transition and timer update.
  change(owner: string, id: string, at?: number) {
    const job = this.pending.get(id);
    if (!job || !this.editable(job, owner)) throw new Error("Reminder unavailable");
    if (at === undefined) {
      fs.renameSync(this.file(id, "json"), this.file(id, "cancelled"));
      this.pending.delete(id);
      this.arm();
      this.syncDirectory();
    } else {
      const updated = { ...job, at, retryAfter: undefined };
      if (!Number.isFinite(at) || at <= Date.now() || this.duplicate(updated)) throw new Error("Invalid change");
      this.save(updated);
    }
  }

  private save(job: Reminder) {
    const { id } = job;
    const temp = this.file(randomUUID(), "tmp");
    try {
      fs.writeFileSync(temp, JSON.stringify(job), { mode: 0o600, flag: "wx", flush: true });
      const saved = this.file(id, "json");
      fs.renameSync(temp, saved);
      this.pending.set(id, job);
      this.arm();
      this.syncDirectory();
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private file(id: string, extension: string): string {
    return path.join(this.options.directory, `${id}.${extension}`);
  }

  private syncDirectory(directory = this.options.directory): void {
    const fd = fs.openSync(directory, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (this.working.size >= 4 || this.stopped) return;
    const readyAt = (job: Reminder) => Math.max(job.at, job.retryAfter ?? 0);
    const next = [...this.pending.values()].reduce<Reminder | undefined>(
      (earliest, job) => !this.working.has(job.id) && (!earliest || readyAt(job) < readyAt(earliest)) ? job : earliest,
      undefined,
    );
    if (!next) return;
    this.timer = setTimeout(() => void this.deliver(next), Math.min(60_000, Math.max(0, readyAt(next) - Date.now())));
    this.timer.unref();
  }

  private async deliver(job: Reminder): Promise<void> {
    if (Math.max(job.at, job.retryAfter ?? 0) > Date.now()) {
      this.arm();
      return;
    }
    this.working.add(job.id);
    this.arm();
    try {
      await this.attempt(job);
    } finally {
      this.working.delete(job.id);
      this.arm();
    }
  }

  private restorePending(job: Reminder, from: string): void {
    job.retryAfter = Date.now() + 5000;
    this.pending.set(job.id, job);
    try {
      fs.renameSync(from, this.file(job.id, "json"));
      delete job.restoreFrom;
    } catch {
      job.restoreFrom = from;
      this.options.log(`could not restore reminder claim id=${job.id}; retrying`);
      return;
    }
    try {
      this.syncDirectory();
    } catch {
      this.options.log(`could not sync restored reminder id=${job.id}`);
    }
    this.options.log(`reminder send did not start id=${job.id}; retrying`);
  }

  private async attempt(job: Reminder): Promise<void> {
    if (job.restoreFrom) {
      this.restorePending(job, job.restoreFrom);
      return;
    }
    let send: PreparedSend | null;
    try {
      send = await this.options.prepare(job.destination, job.routeKey, job.message, `mcp-reminder:${job.id}`);
    } catch {
      job.retryAfter = Date.now() + 5000;
      this.options.log(`could not prepare reminder delivery id=${job.id}; retrying`);
      return;
    }

    const sending = this.file(job.id, send ? "sending" : "cancelled");
    try {
      // Claim before sending. After a crash or timeout, delivery is ambiguous.
      fs.renameSync(this.file(job.id, "json"), sending);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.pending.delete(job.id);
      } else {
        job.retryAfter = Date.now() + 5000;
        this.options.log(`could not claim reminder id=${job.id}; retrying`);
      }
      return;
    }
    try {
      this.syncDirectory();
    } catch {
      this.restorePending(job, sending);
      return;
    }
    this.pending.delete(job.id);
    if (!send) {
      this.options.log(`reminder cancelled because the destination changed id=${job.id}`);
      return;
    }
    const key = this.fingerprint(job);
    this.uncertain.add(key);
    let sent = false;
    try {
      await send(() => { sent = true; });
    } catch {
      if (!sent) {
        this.uncertain.delete(key);
        this.restorePending(job, sending);
      }
      else this.options.log(`reminder delivery unconfirmed id=${job.id}`);
      return;
    }
    try {
      fs.unlinkSync(sending);
      this.uncertain.delete(key);
      this.syncDirectory();
      this.options.log(`delivered reminder id=${job.id}`);
    } catch {
      this.options.log(`reminder delivered but could not clean up its record id=${job.id}`);
    }
  }
}
