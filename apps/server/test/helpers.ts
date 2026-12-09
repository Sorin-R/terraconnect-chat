import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createDb, type Sql } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import type { PushMessage } from "../src/services/push.js";

export const TEST_DB = process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5433/tc_test";

/** Push messages "sent" during tests, newest last. */
export const sentPushes: PushMessage[] = [];

export async function setup(env: Record<string, string> = {}): Promise<{ app: FastifyInstance; sql: Sql }> {
  const sql = createDb(TEST_DB);
  await sql.unsafe("drop schema public cascade; create schema public;");
  await sql.unsafe("drop type if exists member_role, conversation_status, sender_type cascade");
  await migrate(sql, () => {});
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: TEST_DB,
    JWT_SECRET: "test-secret-that-is-long-enough-1234567890",
    ENCRYPTION_KEY: "test-encryption-key-that-is-long-enough-123",
    CRAWL_ALLOW_PRIVATE: "true",
    ADMIN_ORIGINS: "http://admin.test",
    PUBLIC_URL: "https://chat.example.test",
    ...env,
  });
  const app = await buildApp(config, sql, {
    pushTransport: async (msgs) => {
      sentPushes.push(...msgs);
      return msgs.map((m) => (m.to.includes("Dead") ? { status: "error" as const, details: { error: "DeviceNotRegistered" } } : { status: "ok" as const }));
    },
  });
  return { app, sql };
}

export async function registerOwner(app: FastifyInstance, email = "owner@example.com") {
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "correct-horse-battery", name: "Owner", workspaceName: "Terra Connect" },
  });
  if (res.statusCode !== 201) throw new Error(`register failed: ${res.body}`);
  return res.json() as { userId: string; workspaceId: string; accessToken: string; refreshToken: string };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });
