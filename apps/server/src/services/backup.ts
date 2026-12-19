import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

export interface BackupInfo {
  name: string;
  size: number;
  createdAt: string;
  kind: "nightly" | "manual";
}

const NAME_RE = /^tc-chat-(nightly|manual)-(\d{8}-\d{6})\.dump$/;

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/** Full database backups with pg_dump (custom format, compressed). Restore with pg_restore, see INSTALL.md section 9. */
export class BackupService {
  private running: Promise<BackupInfo> | null = null;

  constructor(
    private dir: string,
    private databaseUrl: string,
    private keepDays: number,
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
      const st = await stat(join(this.dir, name));
      out.push({ name, size: st.size, createdAt: st.mtime.toISOString(), kind: m[1] as BackupInfo["kind"] });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** One backup at a time; a second request waits for the running one. */
  create(kind: BackupInfo["kind"]): Promise<BackupInfo> {
    this.running ??= this.dump(kind).finally(() => (this.running = null));
    return this.running;
  }

  private async dump(kind: BackupInfo["kind"]): Promise<BackupInfo> {
    await mkdir(this.dir, { recursive: true });
    const name = `tc-chat-${kind}-${stamp()}.dump`;
    const tmp = join(this.dir, `.${name}.part`);
    await new Promise<void>((resolve, reject) => {
      const child = spawn("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", `--file=${tmp}`, `--dbname=${this.databaseUrl}`], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let err = "";
      child.stderr.on("data", (d) => (err += String(d)));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`pg_dump failed (${code}): ${err.trim().slice(0, 300)}`))));
    }).catch(async (e) => {
      await rm(tmp, { force: true });
      throw e;
    });
    await rename(tmp, join(this.dir, name));
    const st = await stat(join(this.dir, name));
    if (kind === "nightly") await this.prune();
    return { name, size: st.size, createdAt: st.mtime.toISOString(), kind };
  }

  /** Removes nightly backups older than the retention period (always keeps the newest 3). */
  async prune(): Promise<string[]> {
    const nightly = (await this.list()).filter((b) => b.kind === "nightly");
    const cutoff = Date.now() - this.keepDays * 86_400_000;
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

  /** True when no nightly backup was made in the last 20 hours and it is past 02:00 local time (TIMEZONE, default Europe/London). */
  /** Due once per night: from 02:00 local time, if no nightly backup was made since the last 02:00. */
  async nightlyDue(now = new Date()): Promise<boolean> {
    const tz = process.env.TIMEZONE || "Europe/London";
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hour12: false }).format(now));
    if (hour < 2) return false;
    // A "backup night" runs from 02:00 to 01:59 the next day: shift by two hours and compare local dates.
    const night = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(t - 2 * 3_600_000));
    const last = (await this.list()).find((b) => b.kind === "nightly");
    return !last || night(Date.parse(last.createdAt)) !== night(now.getTime());
  }
}
