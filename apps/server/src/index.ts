import { loadConfig } from "./config.js";
import { createDb } from "./db/index.js";
import { migrate } from "./db/migrate.js";
import { buildApp } from "./app.js";

const config = loadConfig();
const sql = createDb(config.DATABASE_URL);
await migrate(sql, (m) => console.log(m));
const app = await buildApp(config, sql);

// A forgotten promise must not take the chat down for everybody.
process.on("unhandledRejection", (err) => app.log.error({ err }, "unhandled rejection"));

const closers: (() => Promise<unknown>)[] = [];
if (config.REDIS_URL) {
  // Several server processes share Socket.IO rooms through Redis.
  const { createAdapter } = await import("@socket.io/redis-adapter");
  const { Redis } = await import("ioredis");
  const pub = new Redis(config.REDIS_URL);
  const sub = pub.duplicate();
  // ioredis reconnects by itself; without a listener every lost connection is an uncaught error.
  for (const client of [pub, sub]) client.on("error", (err) => app.log.warn({ err }, "redis connection"));
  app.ctx.io!.adapter(createAdapter(pub, sub));
  closers.push(async () => {
    pub.disconnect();
    sub.disconnect();
  });
}

await app.listen({ port: config.PORT, host: config.HOST });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, "shutting down");
  // Don't let an open connection hold up a restart.
  setTimeout(() => process.exit(1), 10_000).unref();
  try {
    await app.close();
    for (const close of closers) await close();
    await sql.end({ timeout: 5 });
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, "shutdown failed");
    process.exit(1);
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void shutdown(signal));
