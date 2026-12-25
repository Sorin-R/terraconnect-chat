import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Sql } from "../src/db/index.js";
import { auth, registerOwner, setup } from "./helpers.js";

let app: FastifyInstance;
let sql: Sql;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let site: { id: string; siteKey: string };
const ORIGIN = "https://www.terraconnect.co.uk";

beforeAll(async () => {
  ({ app, sql } = await setup());
  owner = await registerOwner(app);
});
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("auth", () => {
  it("closes sign-up after the first account", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { email: "other@example.com", password: "another-long-password", name: "X", workspaceName: "Other" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("rejects a wrong password and accepts the right one", async () => {
    const bad = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "owner@example.com", password: "nope" } });
    expect(bad.statusCode).toBe(401);
    const good = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "OWNER@example.com", password: "correct-horse-battery" },
    });
    expect(good.statusCode).toBe(200);
    expect(good.json().accessToken).toBeTruthy();
  });

  it("returns the user and their workspaces", async () => {
    const res = await app.inject({ method: "GET", url: "/me", headers: auth(owner.accessToken) });
    expect(res.statusCode).toBe(200);
    expect(res.json().workspaces).toEqual([{ id: owner.workspaceId, name: "Terra Connect", role: "owner" }]);
  });

  it("rejects requests without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/me" });
    expect(res.statusCode).toBe(401);
  });

  it("rotates refresh tokens and revokes all sessions when an old one is reused", async () => {
    const login = (
      await app.inject({ method: "POST", url: "/auth/login", payload: { email: "owner@example.com", password: "correct-horse-battery" } })
    ).json();
    const first = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: login.refreshToken } });
    expect(first.statusCode).toBe(200);
    const fresh = first.json().refreshToken;

    // Two tabs refreshing at once, or an answer lost on a bad connection: a few seconds later is not theft.
    const again = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: login.refreshToken } });
    expect(again.statusCode).toBe(200);
    expect(again.json().refreshToken).not.toBe(fresh);

    await sql`update refresh_tokens set rotated_at = now() - interval '2 minutes' where rotated_at is not null`;
    const reuse = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: login.refreshToken } });
    expect(reuse.statusCode).toBe(401);
    const afterTheft = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: fresh } });
    expect(afterTheft.statusCode).toBe(401);
    const graceToken = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: again.json().refreshToken } });
    expect(graceToken.statusCode).toBe(401);
  });
});

describe("sites", () => {
  it("creates a site with a key and embed code", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/workspaces/${owner.workspaceId}/sites`,
      headers: auth(owner.accessToken),
      payload: { name: "Terraconnect", allowedDomains: ["terraconnect.co.uk"], settings: { greeting: "Hello!" } },
    });
    expect(res.statusCode).toBe(201);
    site = res.json();
    expect(site.siteKey).toMatch(/^tc_/);
    const detail = (await app.inject({ method: "GET", url: `/sites/${site.id}`, headers: auth(owner.accessToken) })).json();
    expect(detail.embedCode).toBe(`<script src="https://chat.example.test/widget.js" data-site="${site.siteKey}" async></script>`);
  });

  it("rejects invalid domains", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/workspaces/${owner.workspaceId}/sites`,
      headers: auth(owner.accessToken),
      payload: { name: "Bad", allowedDomains: ["https://not a domain"] },
    });
    expect(res.statusCode).toBe(400);
  });

  it("hides other workspaces' sites", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/workspaces/00000000-0000-4000-8000-000000000000/sites`,
      headers: auth(owner.accessToken),
    });
    expect(res.statusCode).toBe(404);
  });

  it("rotating the key invalidates the old one", async () => {
    const res = await app.inject({ method: "POST", url: `/sites/${site.id}/rotate-key`, headers: auth(owner.accessToken) });
    const oldKey = site.siteKey;
    site = res.json();
    expect(site.siteKey).not.toBe(oldKey);
    const old = await app.inject({ method: "GET", url: `/widget/${oldKey}/config`, headers: { origin: ORIGIN } });
    expect(old.statusCode).toBe(404);
  });
});

describe("team roles", () => {
  let agentToken: string;
  it("an admin adds an agent, who cannot create sites", async () => {
    const add = await app.inject({
      method: "POST",
      url: `/workspaces/${owner.workspaceId}/members`,
      headers: auth(owner.accessToken),
      payload: { email: "agent@example.com", name: "Agent", password: "agent-password-123", role: "agent" },
    });
    expect(add.statusCode).toBe(201);
    agentToken = (
      await app.inject({ method: "POST", url: "/auth/login", payload: { email: "agent@example.com", password: "agent-password-123" } })
    ).json().accessToken;
    const res = await app.inject({
      method: "POST",
      url: `/workspaces/${owner.workspaceId}/sites`,
      headers: auth(agentToken),
      payload: { name: "Nope" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("the last owner cannot be demoted", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/workspaces/${owner.workspaceId}/members/${owner.userId}`,
      headers: auth(owner.accessToken),
      payload: { role: "admin" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("widget and conversations", () => {
  let visitorToken: string;
  let conversationId: string;

  it("refuses websites that are not on the allowed list", async () => {
    const res = await app.inject({ method: "GET", url: `/widget/${site.siteKey}/config`, headers: { origin: "https://evil.com" } });
    expect(res.statusCode).toBe(403);
  });

  it("serves config with CORS for an allowed website", async () => {
    const res = await app.inject({ method: "GET", url: `/widget/${site.siteKey}/config`, headers: { origin: ORIGIN } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(res.json().settings.greeting).toBe("Hello!");
  });

  it("answers the CORS preflight for an allowed website", async () => {
    const res = await app.inject({
      method: "OPTIONS",
      url: `/widget/${site.siteKey}/messages`,
      headers: { origin: ORIGIN, "access-control-request-method": "POST" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
  });

  it("starts a visitor session and sends a message into the human queue", async () => {
    const session = await app.inject({
      method: "POST",
      url: `/widget/${site.siteKey}/session`,
      headers: { origin: ORIGIN },
      payload: { pageUrl: "https://www.terraconnect.co.uk/services" },
    });
    expect(session.statusCode).toBe(200);
    visitorToken = session.json().visitorToken;
    const send = await app.inject({
      method: "POST",
      url: `/widget/${site.siteKey}/messages`,
      headers: { origin: ORIGIN, ...auth(visitorToken) },
      payload: { body: "Do you offer managed IT support?", clientId: "c1" },
    });
    expect(send.statusCode).toBe(200);
    conversationId = send.json().conversationId;
    // Same clientId again (a retry) does not create a duplicate.
    await app.inject({
      method: "POST",
      url: `/widget/${site.siteKey}/messages`,
      headers: { origin: ORIGIN, ...auth(visitorToken) },
      payload: { body: "Do you offer managed IT support?", clientId: "c1" },
    });
    const [{ count }] = await sql<[{ count: number }]>`select count(*)::int as count from messages`;
    expect(count).toBe(1);
  });

  it("resumes the same conversation with the visitor token", async () => {
    const session = await app.inject({
      method: "POST",
      url: `/widget/${site.siteKey}/session`,
      headers: { origin: ORIGIN },
      payload: { visitorToken },
    });
    expect(session.json().conversationId).toBe(conversationId);
    expect(session.json().messages).toHaveLength(1);
  });

  it("lists the chat for agents as waiting for a human", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/workspaces/${owner.workspaceId}/conversations?status=waiting_human`,
      headers: auth(owner.accessToken),
    });
    const list = res.json();
    expect(list).toHaveLength(1);
    expect(list[0].lastMessagePreview).toBe("Do you offer managed IT support?");
    expect(list[0].siteName).toBe("Terraconnect");
  });

  it("an agent reply takes the chat and assigns it", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/conversations/${conversationId}/messages`,
      headers: auth(owner.accessToken),
      payload: { body: "Yes, we do. What size is your team?" },
    });
    expect(res.statusCode).toBe(201);
    const [conv] = await sql`select status, assignee_id from conversations where id = ${conversationId}`;
    expect(conv).toMatchObject({ status: "human", assignee_id: owner.userId });
    const msgs = (await app.inject({ method: "GET", url: `/conversations/${conversationId}/messages`, headers: auth(owner.accessToken) })).json();
    expect(msgs.map((m: { senderType: string }) => m.senderType)).toEqual(["visitor", "agent"]);
  });

  it("closes a conversation", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/conversations/${conversationId}`,
      headers: auth(owner.accessToken),
      payload: { status: "closed" },
    });
    expect(res.json().status).toBe("closed");
  });

  it("a visitor token from another site is refused", async () => {
    const other = (
      await app.inject({
        method: "POST",
        url: `/workspaces/${owner.workspaceId}/sites`,
        headers: auth(owner.accessToken),
        payload: { name: "Client", allowedDomains: ["client.com"] },
      })
    ).json();
    const res = await app.inject({
      method: "POST",
      url: `/widget/${other.siteKey}/messages`,
      headers: { origin: "https://client.com", ...auth(visitorToken) },
      payload: { body: "hi" },
    });
    expect(res.statusCode).toBe(401);
  });
});
