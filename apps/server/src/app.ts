import { readFile } from "node:fs/promises";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import multipart from "@fastify/multipart";
import { ZodError } from "zod";
import { runInsightsSweep } from "./ai/insights.js";
import { resumeIndexing } from "./ai/kb.js";
import type { Config } from "./config.js";
import type { Sql } from "./db/index.js";
import "./context.js";
import { TokenService } from "./lib/auth.js";
import { every, inBackground } from "./lib/background.js";
import { SecretBox } from "./lib/crypto.js";
import { HttpError } from "./lib/errors.js";
import { attachRealtime } from "./realtime/index.js";
import { aiRoutes } from "./routes/ai.js";
import { analyticsRoutes } from "./routes/analytics.js";
import { authRoutes } from "./routes/auth.js";
import { backupRoutes } from "./routes/backups.js";
import { conversationRoutes } from "./routes/conversations.js";
import { deviceRoutes } from "./routes/devices.js";
import { formRoutes } from "./routes/forms.js";
import { siteRoutes } from "./routes/sites.js";
import { widgetRoutes } from "./routes/widget.js";
import { workspaceRoutes } from "./routes/workspaces.js";
import { BackupService } from "./services/backup.js";
import { closeIdleConversations } from "./services/chat.js";
import { deliverQueued } from "./services/forms.js";
import { expoTransport, PushService, type PushTransport } from "./services/push.js";

export async function buildApp(config: Config, sql: Sql, opts: { pushTransport?: PushTransport } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: config.NODE_ENV === "test" ? false : { level: config.NODE_ENV === "production" ? "info" : "debug" },
    // Believe X-Forwarded-For only from the reverse proxy next to us (a private address), so
    // visitors can't fake their IP to get around the rate limits.
    trustProxy: "loopback,linklocal,uniquelocal",
    bodyLimit: 2 * 1024 * 1024,
  });
  app.decorate("ctx", {
    config,
    sql,
    tokens: new TokenService(config.JWT_SECRET),
    box: new SecretBox(config.ENCRYPTION_KEY),
    push: new PushService(sql, opts.pushTransport ?? expoTransport(config.EXPO_ACCESS_TOKEN), app.log),
    backups: new BackupService(config.BACKUP_DIR, config.DATABASE_URL, config.BACKUP_KEEP_DAYS, config.TIMEZONE),
  });

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } });
  await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" });
  await app.register(multipart, { limits: { fileSize: 15 * 1024 * 1024, files: 20 } });

  const adminOrigins = config.ADMIN_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  // CORS for the agent API only; widget routes set their own per-site CORS headers.
  await app.register(cors, {
    origin: (origin, cb) => cb(null, !origin || adminOrigins.includes(origin)),
    credentials: false,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    hook: "preHandler",
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: "validation_error", message: "Invalid input", issues: err.issues });
    }
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    // Text the database can't store, such as a NUL character: the sender's mistake, not ours.
    const pgCode = (err as { code?: unknown }).code;
    if (pgCode === "22021" || pgCode === "22P05") return reply.code(400).send({ error: "validation_error", message: "The text contains characters that can't be saved" });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: "error", message: (err as Error).message });
    req.log.error(err);
    return reply.code(500).send({ error: "server_error", message: "Something went wrong" });
  });

  // The embeddable widget script. Cached for 5 minutes so updates reach websites quickly.
  let widgetJs: Buffer | null = null;
  app.get("/widget.js", async (_req, reply) => {
    if (!config.WIDGET_FILE) return reply.code(404).send("// widget not built");
    widgetJs ??= await readFile(config.WIDGET_FILE);
    reply
      .header("content-type", "application/javascript; charset=utf-8")
      .header("cache-control", "public, max-age=300")
      .header("access-control-allow-origin", "*")
      .send(widgetJs);
  });

  app.get("/health", async () => {
    await sql`select 1`;
    return { ok: true, service: "terraconnect-chat" };
  });

  await app.register(async (scope) => {
    await scope.register(authRoutes);
    await scope.register(workspaceRoutes);
    await scope.register(siteRoutes);
    await scope.register(conversationRoutes);
    await scope.register(aiRoutes);
    await scope.register(deviceRoutes);
    await scope.register(backupRoutes);
    await scope.register(analyticsRoutes);
    await scope.register(formRoutes);
  });
  await app.register(widgetRoutes);

  app.ctx.io = attachRealtime(app);
  const stopJobs = config.NODE_ENV === "test" ? [] : startJobs(app);
  app.addHook("onClose", async () => {
    for (const stop of stopJobs) stop();
    await app.ctx.io?.close();
  });
  return app;
}

/** The recurring work of a running server. Each entry returned stops one job. */
function startJobs(app: FastifyInstance): (() => void)[] {
  const { sql, push, backups } = app.ctx;
  // Knowledge that was being indexed when the server stopped would otherwise say "indexing" for ever.
  inBackground(app.log, "resuming knowledge indexing", () => resumeIndexing(app));
  return [
    // Re-alert phones when a chat waits for a person for more than 2 minutes.
    every(30_000, app.log, "re-alert", () => push.realertStale()),
    // Nightly database backup after 02:00 local time (checked every 10 minutes).
    every(10 * 60_000, app.log, "nightly backup", async () => {
      if (!(await backups.nightlyDue())) return;
      const b = await backups.create("nightly");
      app.log.info({ backup: b.name, size: b.size }, "nightly backup done");
    }),
    // Chat insights for Analytics: summarise finished chats in small batches.
    every(2 * 60_000, app.log, "insights sweep", () => runInsightsSweep(app)),
    // End chats that have gone quiet (site setting, default 5 minutes).
    every(30_000, app.log, "idle close", () => closeIdleConversations(app.ctx.io, sql, app.log)),
    // Retry form requests that didn't go out yet (service down, or key added later).
    every(2 * 60_000, app.log, "form retry", () => deliverQueued(app)),
  ];
}
