import type { Server as IOServer } from "socket.io";
import type { Config } from "./config.js";
import type { Sql } from "./db/index.js";
import type { TokenService } from "./lib/auth.js";
import type { SecretBox } from "./lib/crypto.js";
import type { BackupService } from "./services/backup.js";
import type { PushService } from "./services/push.js";

export interface AppContext {
  config: Config;
  sql: Sql;
  tokens: TokenService;
  box: SecretBox;
  push: PushService;
  backups: BackupService;
  /** Set once Socket.IO is attached; routes use it to push events. */
  io?: IOServer;
}

declare module "fastify" {
  interface FastifyInstance {
    ctx: AppContext;
  }
  interface FastifyRequest {
    userId?: string;
  }
}
