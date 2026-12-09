import { readFile } from "node:fs/promises";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import multipart from "@fastify/multipart";
import { ZodError } from "zod";
import type { Config } from "./config.js";
import type { Sql } from "./db/index.js";
import "./context.js";
import { TokenService } from "./lib/auth.js";
import { SecretBox } from "./lib/crypto.js";
import { expoTransport, PushService, type PushTransport } from "./services/push.js";
import { deviceRoutes } from "./routes/devices.js";
import { HttpError } from "./lib/errors.js";
import { attachRealtime } from "./realtime/index.js";
import { aiRoutes } from "./routes/ai.js";
import { authRoutes } from "./routes/auth.js";
import { conversationRoutes } from "./routes/conversations.js";
import { siteRoutes } from "./routes/sites.js";
import { widgetRoutes } from "./routes/widget.js";
import { workspaceRoutes } from "./routes/workspaces.js";

export async function buildApp(config: Config, sql: Sql, opts: { pushTransport?: PushTransport } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: config.NODE_ENV === "test" ? false : { level: config.NODE_ENV === "production" ? "info" : "debug" },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });
  app.decorate("ctx", {
    config,
    sql,
    tokens: new TokenService(config.JWT_SECRET),
    box: new SecretBox(config.ENCRYPTION_KEY),
    push: new PushService(sql, opts.pushTransport ?? expoTransport(config.EXPO_ACCESS_TOKEN), app.log),
  });

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } });
  await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" });
  await app.register(multipart, { limits: { fileSize: 15 * 1024 * 1024, files: 20 } });

  const adminOrigins = config.ADMIN_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  // CORS for the agent API only; widget routes set their own per-site CORS headers.
  await app.register(cors, {
    origin: (origin, cb) => cb(null, !origin || adminOrigins.includes(origin)),
    credentials: false,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    hook: "preHandler",
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: "validation_error", message: "Invalid input", issues: err.issues });
    }
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.code, message: err.message });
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
    return { ok: true };
  });

  await app.register(async (scope) => {
    await scope.register(authRoutes);
    await scope.register(workspaceRoutes);
    await scope.register(siteRoutes);
    await scope.register(conversationRoutes);
    await scope.register(aiRoutes);
    await scope.register(deviceRoutes);
  });
  await app.register(widgetRoutes);

  app.ctx.io = attachRealtime(app);
  // Re-alert phones when a chat waits for a person for more than 2 minutes.
  const realert = config.NODE_ENV === "test" ? null : setInterval(() => void app.ctx.push.realertStale().catch((e) => app.log.warn(e)), 30_000);
  realert?.unref();
  app.addHook("onClose", async () => {
    if (realert) clearInterval(realert);
    app.ctx.io?.close();
  });
  return app;
}
