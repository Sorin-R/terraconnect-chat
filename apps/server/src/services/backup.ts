import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

export interface BackupInfo {
  name: string;
  size: number;
  createdAt: string;
  kind: "nightly" | "manual";
}

const NAME_RE = /^tc-chat-(nightly|manual)-(\d{8}-\d{6})\.dump$/;
/** What an unfinished backup is called while pg_dump writes it. */
const PART_RE = /^\.tc-chat-.*\.part$/;
const DAY_MS = 86_400_000;

/** Splits the password off a database URL. Command lines are visible to every process on the machine; the environment isn't. */
export function withoutPassword(databaseUrl: string): { url: string; password: string | undefined } {
  try {
    const url = new URL(databaseUrl);
    if (!url.password) return { url: databaseUrl, password: undefined };
    const password = decodeURIComponent(url.password);
    url.password = "";
    return { url: url.toString(), password };
  } catch {
    return { url: databaseUrl, password: undefined };
  }
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/** Full database backups with pg_dump (custom format, compressed). Restore with pg_restore, see INSTALL.md section 9. */
export class BackupService {
  private running: { kind: BackupInfo["kind"]; job: Promise<BackupInfo> } | null = null;

  constructor(
    private dir: string,
    private databaseUrl: string,
    private keepDays: number,
    private timeZone = "Europe/London",
  ) {}

  isValidName(name: string): boolean {
    return NAME_RE.test(name);
  }

  async list(): Promise<BackupInfo[]> {
    await mkdir(this.dir, { recursive: true });
    const out: BackupInfo[] = [];
    for (const name of await readdir(this.dir)) {
      const m = NAME_RE.exec(name);
      if (!m) continue;
      const st = await stat(join(this.dir, name)).catch(() => null);
      if (!st) continue; // deleted while we were looking
      out.push({ name, size: st.size, createdAt: st.mtime.toISOString(), kind: m[1] as BackupInfo["kind"] });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** One backup at a time: the same kind joins the running one, the other kind starts after it. */
  create(kind: BackupInfo["kind"]): Promise<BackupInfo> {
    if (this.running?.kind === kind) return this.running.job;
    const before = this.running?.job.then(
      () => undefined,
      () => undefined,
    );
    const job = (before ?? Promise.resolve()).then(() => this.dump(kind));
    const entry = { kind, job };
    this.running = entry;
    const clear = () => {
      if (this.running === entry) this.running = null;
    };
    job.then(clear, clear);
    return job;
  }

  private async dump(kind: BackupInfo["kind"]): Promise<BackupInfo> {
    await mkdir(this.dir, { recursive: true });
    await this.removeLeftovers();
    const name = `tc-chat-${kind}-${stamp()}.dump`;
    const tmp = join(this.dir, `.${name}.part`);
    try {
      await this.pgDump(tmp);
      await chmod(tmp, 0o600);
      await rename(tmp, join(this.dir, name));
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    const st = await stat(join(this.dir, name));
    if (kind === "nightly") await this.prune();
    return { name, size: st.size, createdAt: st.mtime.toISOString(), kind };
  }

  private pgDump(file: string): Promise<void> {
    const { url, password } = withoutPassword(this.databaseUrl);
    return new Promise((resolve, reject) => {
      const child = spawn("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", `--file=${file}`, `--dbname=${url}`], {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, ...(password === undefined ? {} : { PGPASSWORD: password }) },
      });
      let err = "";
      child.stderr.on("data", (d) => {
        if (err.length < 2000) err += String(d);
      });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`pg_dump failed (${code}): ${err.trim().slice(0, 300)}`))));
    });
  }

  /** A server that stopped in the middle of a backup leaves a partial file behind. */
  private async removeLeftovers(): Promise<void> {
    for (const name of await readdir(this.dir)) {
      if (!PART_RE.test(name)) continue;
      const st = await stat(join(this.dir, name)).catch(() => null);
      if (st && st.mtimeMs < Date.now() - DAY_MS) await rm(join(this.dir, name), { force: true });
    }
  }

  /** Removes nightly backups older than the retention period (always keeps the newest 3). */
  async prune(): Promise<string[]> {
    const nightly = (await this.list()).filter((b) => b.kind === "nightly");
    const cutoff = Date.now() - this.keepDays * DAY_MS;
    const old = nightly.slice(3).filter((b) => Date.parse(b.createdAt) < cutoff);
    for (const b of old) await rm(join(this.dir, b.name), { force: true });
    return old.map((b) => b.name);
  }

  async remove(name: string): Promise<void> {
    if (!this.isValidName(name)) throw new Error("Bad backup name");
    await rm(join(this.dir, name), { force: true });
  }

  stream(name: string) {
    if (!this.isValidName(name)) throw new Error("Bad backup name");
    return createReadStream(join(this.dir, name));
  }

  /** Due once per night: from 02:00 local time, if no nightly backup was made since the last 02:00. */
  async nightlyDue(now = new Date()): Promise<boolean> {
    const timeZone = this.timeZone;
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now));
    if (hour < 2) return false;
    // A "backup night" runs from 02:00 to 01:59 the next day: shift by two hours and compare local dates.
    const night = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(t - 2 * 3_600_000));
    const last = (await this.list()).find((b) => b.kind === "nightly");
    return !last || night(Date.parse(last.createdAt)) !== night(now.getTime());
  }
}
