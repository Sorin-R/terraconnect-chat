import { loadConfig } from "./config.js";
import { createDb } from "./db/index.js";
import { migrate } from "./db/migrate.js";
import { buildApp } from "./app.js";

const config = loadConfig();
const sql = createDb(config.DATABASE_URL);
await migrate(sql, (m) => console.log(m));
const app = await buildApp(config, sql);

if (config.REDIS_URL) {
  // Several server processes share Socket.IO rooms through Redis.
  const { createAdapter } = await import("@socket.io/redis-adapter");
  const { Redis } = await import("ioredis");
  const pub = new Redis(config.REDIS_URL);
  const sub = pub.duplicate();
  app.ctx.io!.adapter(createAdapter(pub, sub));
}

await app.listen({ port: config.PORT, host: config.HOST });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await app.close();
    await sql.end();
    process.exit(0);
  });
}
