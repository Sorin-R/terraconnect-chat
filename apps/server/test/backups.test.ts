import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Sql } from "../src/db/index.js";
import { BackupService } from "../src/services/backup.js";
import { auth, registerOwner, setup, TEST_DB } from "./helpers.js";

let app: FastifyInstance;
let sql: Sql;
let owner: Awaited<ReturnType<typeof registerOwner>>;
const dir = mkdtempSync(join(tmpdir(), "tc-backups-"));

beforeAll(async () => {
  ({ app, sql } = await setup({ BACKUP_DIR: dir }));
  owner = await registerOwner(app);
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("backups", () => {
  it("only the platform owner can use backups", async () => {
    const add = await app.inject({
      method: "POST",
      url: `/workspaces/${owner.workspaceId}/members`,
      headers: auth(owner.accessToken),
      payload: { email: "admin2@example.com", name: "Admin", password: "correct-horse-battery", role: "admin" },
    });
    expect(add.statusCode).toBeLessThan(300);
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin2@example.com", password: "correct-horse-battery" } });
    const res = await app.inject({ method: "GET", url: "/backups", headers: auth(login.json().accessToken) });
    expect(res.statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/backups" })).statusCode).toBe(401);
  });

  it("creates, lists, downloads and deletes a real pg_dump backup", async () => {
    const created = await app.inject({ method: "POST", url: "/backups", headers: auth(owner.accessToken) });
    expect(created.statusCode).toBe(200);
    const b = created.json() as { name: string; size: number; kind: string };
    expect(b.name).toMatch(/^tc-chat-manual-\d{8}-\d{6}\.dump$/);
    expect(b.size).toBeGreaterThan(1000);

    const list = (await app.inject({ method: "GET", url: "/backups", headers: auth(owner.accessToken) })).json();
    expect(list.backups.map((x: { name: string }) => x.name)).toContain(b.name);

    const dl = await app.inject({ method: "GET", url: `/backups/${b.name}`, headers: auth(owner.accessToken) });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-disposition"]).toContain(b.name);
    expect(dl.rawPayload.subarray(0, 5).toString()).toBe("PGDMP"); // pg_dump custom format

    expect((await app.inject({ method: "GET", url: "/backups/..%2F..%2Fetc%2Fpasswd", headers: auth(owner.accessToken) })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/backups/${b.name}`, headers: auth(owner.accessToken) })).statusCode).toBe(200);
    expect(readdirSync(dir)).not.toContain(b.name);
  });

  it("prunes old nightly backups but keeps manual ones and the newest three", async () => {
    const d = mkdtempSync(join(tmpdir(), "tc-prune-"));
    const svc = new BackupService(d, TEST_DB, 14);
    const day = 86_400_000;
    const mk = (name: string, ageDays: number) => {
      writeFileSync(join(d, name), "x");
      const t = new Date(Date.now() - ageDays * day);
      utimesSync(join(d, name), t, t);
    };
    mk("tc-chat-nightly-20261101-020000.dump", 40);
    mk("tc-chat-nightly-20261102-020000.dump", 39);
    mk("tc-chat-nightly-20261103-020000.dump", 38);
    mk("tc-chat-nightly-20261104-020000.dump", 37);
    mk("tc-chat-nightly-20261205-020000.dump", 4);
    mk("tc-chat-manual-20261001-120000.dump", 70);
    const removed = await svc.prune();
    expect(removed.sort()).toEqual(["tc-chat-nightly-20261101-020000.dump", "tc-chat-nightly-20261102-020000.dump"]);
    expect(readdirSync(d)).toContain("tc-chat-manual-20261001-120000.dump");
  });

  it("a manual backup asked for during the nightly one is still made, and only the owner of the server can read them", async () => {
    const d = mkdtempSync(join(tmpdir(), "tc-both-"));
    writeFileSync(join(d, ".tc-chat-nightly-20200101-020000.dump.part"), "cut off");
    utimesSync(join(d, ".tc-chat-nightly-20200101-020000.dump.part"), new Date("2020-01-01"), new Date("2020-01-01"));
    const svc = new BackupService(d, TEST_DB, 14);
    const [nightly, manual, again] = await Promise.all([svc.create("nightly"), svc.create("manual"), svc.create("manual")]);
    expect([nightly.kind, manual.kind]).toEqual(["nightly", "manual"]);
    expect(again.name).toBe(manual.name);
    expect(readdirSync(d).sort()).toEqual([manual.name, nightly.name].sort());
    expect(statSync(join(d, manual.name)).mode & 0o077).toBe(0);
  });

  it("knows when the nightly backup is due", async () => {
    const svc = new BackupService(mkdtempSync(join(tmpdir(), "tc-due-")), TEST_DB, 14);
    expect(await svc.nightlyDue(new Date("2026-12-10T01:30:00Z"))).toBe(false); // 01:30 London
    expect(await svc.nightlyDue(new Date("2026-12-10T02:30:00Z"))).toBe(true);
  });

  it("runs at 02:00 even when the last nightly backup was made late the evening before", async () => {
    const d = mkdtempSync(join(tmpdir(), "tc-due2-"));
    const svc = new BackupService(d, TEST_DB, 14);
    const f = join(d, "tc-chat-nightly-20261209-201100.dump");
    writeFileSync(f, "x");
    const t = new Date("2026-12-09T20:11:00Z");
    utimesSync(f, t, t);
    expect(await svc.nightlyDue(new Date("2026-12-09T23:00:00Z"))).toBe(false); // same backup night
    expect(await svc.nightlyDue(new Date("2026-12-10T02:05:00Z"))).toBe(true); // next night, 6 hours later
    const g = join(d, "tc-chat-nightly-20261210-020500.dump");
    writeFileSync(g, "x");
    const t2 = new Date("2026-12-10T02:05:00Z");
    utimesSync(g, t2, t2);
    expect(await svc.nightlyDue(new Date("2026-12-10T15:00:00Z"))).toBe(false);
  });
});
