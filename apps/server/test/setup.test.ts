import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Sql } from "../src/db/index.js";
import { setup } from "./helpers.js";

let app: FastifyInstance;
let sql: Sql;
const owner = { email: "first@example.com", password: "correct-horse-battery", name: "First", workspaceName: "Acme" };

beforeAll(async () => {
  ({ app, sql } = await setup({ SETUP_CODE: "abcd-1234-efgh", ALLOW_SIGNUP: "false" }));
});
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("first-run setup code", () => {
  it("reports a fresh install that needs the code", async () => {
    expect((await app.inject({ method: "GET", url: "/setup-status" })).json()).toEqual({ needsOwner: true, needsSetupCode: true, signupOpen: true });
  });

  it("refuses the owner account without the right code, then accepts it", async () => {
    expect((await app.inject({ method: "POST", url: "/auth/register", payload: owner })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/auth/register", payload: { ...owner, setupCode: "wrong-code" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/auth/register", payload: { ...owner, setupCode: "abcd-1234-efgh" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: "/setup-status" })).json()).toEqual({ needsOwner: false, needsSetupCode: false, signupOpen: false });
    const again = await app.inject({ method: "POST", url: "/auth/register", payload: { ...owner, email: "x@example.com", setupCode: "abcd-1234-efgh" } });
    expect(again.statusCode).toBe(403);
  });
});

describe("change password", () => {
  it("needs the current password, then signs out everywhere", async () => {
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: owner.email, password: owner.password } });
    const { accessToken, refreshToken } = login.json() as { accessToken: string; refreshToken: string };
    const auth = { authorization: `Bearer ${accessToken}` };
    const wrong = await app.inject({ method: "POST", url: "/me/password", headers: auth, payload: { currentPassword: "nope", newPassword: "another-long-password" } });
    expect(wrong.statusCode).toBe(403);
    const ok = await app.inject({ method: "POST", url: "/me/password", headers: auth, payload: { currentPassword: owner.password, newPassword: "another-long-password" } });
    expect(ok.statusCode).toBe(204);
    expect((await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/auth/login", payload: { email: owner.email, password: owner.password } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/auth/login", payload: { email: owner.email, password: "another-long-password" } })).statusCode).toBe(200);
  });
});
