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
