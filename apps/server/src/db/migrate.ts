import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createDb, type Sql } from "./index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// Migrations are plain SQL files; they live in src/db/migrations and are copied next to dist by the build.
const candidates = [path.join(here, "migrations"), path.join(here, "../../src/db/migrations")];

async function findDir(): Promise<string> {
  for (const dir of candidates) {
    try {
      await readdir(dir);
      return dir;
    } catch {
      /* try next */
    }
  }
  throw new Error("migrations directory not found");
}

/** Any fixed number: servers that start at the same time queue on this lock instead of migrating twice. */
const MIGRATION_LOCK = 7_240_115;

export async function migrate(sql: Sql, log: (m: string) => void = console.log): Promise<string[]> {
  const dir = await findDir();
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const ran: string[] = [];
  const conn = await sql.reserve();
  try {
    await conn`select pg_advisory_lock(${MIGRATION_LOCK})`;
    await conn`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
    const applied = new Set((await conn<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
    for (const file of files) {
      if (applied.has(file)) continue;
      const text = await readFile(path.join(dir, file), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
        await tx`insert into schema_migrations (name) values (${file})`;
      });
      log(`applied ${file}`);
      ran.push(file);
    }
  } finally {
    await conn`select pg_advisory_unlock(${MIGRATION_LOCK})`.catch(() => {});
    conn.release();
  }
  return ran;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const sql = createDb(url);
  try {
    const ran = await migrate(sql);
    console.log(ran.length ? `done (${ran.length} applied)` : "up to date");
  } catch (err) {
    console.error("Migration failed:", err);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
