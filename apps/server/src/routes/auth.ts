import { timingSafeEqual, createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { changePasswordSchema, loginSchema, registerSchema } from "@tc/shared";
import { z } from "zod";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_DAYS,
  hashPassword,
  randomToken,
  sha256,
  verifyPassword,
} from "../lib/auth.js";
import { agentAuth } from "../lib/access.js";
import { conflict, forbidden, unauthorized } from "../lib/errors.js";

// A real hash, so a login for an unknown email takes as long as one for a known email.
const DUMMY_HASH = "$2b$12$GiqVfqAst7Oij7XS2FbXXO1k6jO2GflCE0UM98CJ425joCijJBImu";

export async function authRoutes(app: FastifyInstance) {
  const { sql, tokens, config } = app.ctx;

  async function issueTokens(userId: string) {
    const refreshToken = randomToken();
    const expires = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 864e5);
    await sql`insert into refresh_tokens (user_id, token_hash, expires_at) values (${userId}, ${sha256(refreshToken)}, ${expires})`;
    return {
      accessToken: await tokens.signAgent(userId),
      accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
      refreshToken,
    };
  }

  const strict = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

  /** Lets the console show "Create the owner account" (and the setup-code box) on a fresh install. */
  app.get("/setup-status", async () => {
    const [{ count }] = await sql<{ count: number }[]>`select count(*)::int as count from users`;
    return { needsOwner: count === 0, needsSetupCode: count === 0 && !!config.SETUP_CODE, signupOpen: count === 0 || config.ALLOW_SIGNUP };
  });

  app.post("/auth/register", strict, async (req, reply) => {
    const body = registerSchema.parse(req.body);
    const [{ count }] = await sql<{ count: number }[]>`select count(*)::int as count from users`;
    if (count > 0 && !config.ALLOW_SIGNUP) throw forbidden("Sign-up is closed. Ask a workspace admin to add you.");
    if (count === 0 && config.SETUP_CODE && !sameSecret(body.setupCode ?? "", config.SETUP_CODE)) {
      throw forbidden("Wrong setup code. Use the code the installer showed (also in the .env file as SETUP_CODE).");
    }
    const existing = await sql`select 1 from users where email = ${body.email}`;
    if (existing.length) throw conflict("An account with this email already exists");
    const passwordHash = await hashPassword(body.password);
    const result = await sql.begin(async (tx) => {
      const [user] = await tx<{ id: string }[]>`
        insert into users (email, name, password_hash) values (${body.email}, ${body.name}, ${passwordHash}) returning id`;
      const [ws] = await tx<{ id: string }[]>`insert into workspaces (name) values (${body.workspaceName}) returning id`;
      await tx`insert into memberships (workspace_id, user_id, role) values (${ws!.id}, ${user!.id}, 'owner')`;
      await tx`insert into audit_log (workspace_id, user_id, action) values (${ws!.id}, ${user!.id}, 'workspace.created')`;
      return { userId: user!.id, workspaceId: ws!.id };
    });
    reply.code(201);
    return { ...result, ...(await issueTokens(result.userId)) };
  });

  app.post("/auth/login", strict, async (req) => {
    const body = loginSchema.parse(req.body);
    const rows = await sql<{ id: string; password_hash: string }[]>`select id, password_hash from users where email = ${body.email}`;
    const ok = await verifyPassword(body.password, rows[0]?.password_hash ?? DUMMY_HASH);
    if (!rows[0] || !ok) throw unauthorized("Wrong email or password");
    return { userId: rows[0].id, ...(await issueTokens(rows[0].id)) };
  });

  const refreshSchema = z.object({ refreshToken: z.string().min(10).max(200) });

  app.post("/auth/refresh", strict, async (req) => {
    const { refreshToken } = refreshSchema.parse(req.body);
    const hash = sha256(refreshToken);
    // Rotate: the old token is revoked as the new one is issued.
    const rows = await sql<{ id: string; user_id: string; expires_at: Date; revoked_at: Date | null }[]>`
      update refresh_tokens set revoked_at = now()
      where token_hash = ${hash} and revoked_at is null and expires_at > now()
      returning id, user_id, expires_at, revoked_at`;
    if (!rows[0]) {
      // A revoked token being reused suggests theft: revoke every session of that user.
      const reused = await sql<{ user_id: string }[]>`select user_id from refresh_tokens where token_hash = ${hash} and revoked_at is not null`;
      if (reused[0]) await sql`update refresh_tokens set revoked_at = now() where user_id = ${reused[0].user_id} and revoked_at is null`;
      throw unauthorized("Session expired, please sign in again");
    }
    return { userId: rows[0].user_id, ...(await issueTokens(rows[0].user_id)) };
  });

  app.post("/auth/logout", async (req) => {
    const { refreshToken } = refreshSchema.parse(req.body);
    await sql`update refresh_tokens set revoked_at = now() where token_hash = ${sha256(refreshToken)} and revoked_at is null`;
    return { ok: true };
  });

  app.post("/auth/logout-all", { preHandler: agentAuth(tokens) }, async (req) => {
    await sql`update refresh_tokens set revoked_at = now() where user_id = ${req.userId!} and revoked_at is null`;
    return { ok: true };
  });

  app.get("/me", { preHandler: agentAuth(tokens) }, async (req) => {
    const [user] = await sql<{ id: string; email: string; name: string }[]>`select id, email, name from users where id = ${req.userId!}`;
    if (!user) throw unauthorized();
    const workspaces = await sql<{ id: string; name: string; role: string }[]>`
      select w.id, w.name, m.role from memberships m join workspaces w on w.id = m.workspace_id
      where m.user_id = ${user.id} order by w.created_at`;
    return { user, workspaces };
  });

  /** Changes your own password and signs you out on every device. */
  app.post("/me/password", { preHandler: agentAuth(tokens) }, async (req, reply) => {
    const body = changePasswordSchema.parse(req.body);
    const [row] = await sql<{ password_hash: string }[]>`select password_hash from users where id = ${req.userId!}`;
    if (!row || !(await verifyPassword(body.currentPassword, row.password_hash))) throw forbidden("Your current password is wrong.");
    await sql.begin(async (tx) => {
      await tx`update users set password_hash = ${await hashPassword(body.newPassword)} where id = ${req.userId!}`;
      await tx`delete from refresh_tokens where user_id = ${req.userId!}`;
    });
    return reply.code(204).send();
  });
}

function sameSecret(a: string, b: string): boolean {
  const h = (x: string) => createHash("sha256").update(x).digest();
  return timingSafeEqual(h(a), h(b));
}
