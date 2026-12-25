import { beforeEach, describe, expect, it, vi } from "vitest";

const stored = new Map<string, string>();
let storageBroken = false;
const store = async <T>(work: () => T) => {
  if (storageBroken) throw new Error("keychain is locked");
  return work();
};
vi.mock("expo-secure-store", () => ({
  getItemAsync: (k: string) => store(() => stored.get(k) ?? null),
  setItemAsync: (k: string, v: string) => store(() => void stored.set(k, v)),
  deleteItemAsync: (k: string) => store(() => void stored.delete(k)),
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: { apiUrl: "" } } } }));

const token = (n: number, expiresInS = 900) => `x.${btoa(JSON.stringify({ n, exp: Math.floor(Date.now() / 1000) + expiresInS }))}.y`;
const session = (n: number) => ({ userId: "u1", accessToken: token(n), refreshToken: `refresh-${n}` });

type Answer = { status?: number; data?: unknown };
let answers: ((path: string) => Answer | Promise<Answer>)[];
let calls: { url: string; auth?: string }[];

async function load() {
  vi.resetModules();
  return import("../src/lib/api");
}

async function signedIn() {
  stored.set("tc_server", "https://chat.example.com");
  stored.set("tc_session", JSON.stringify(session(1)));
  const lib = await load();
  await lib.loadSession();
  return lib;
}

beforeEach(() => {
  stored.clear();
  storageBroken = false;
  answers = [];
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, auth: (init.headers as Record<string, string> | undefined)?.authorization });
    const next = answers.shift();
    if (!next) throw new TypeError("Network request failed");
    const { status = 200, data = {} } = await next(new URL(url).pathname);
    return { ok: status < 400, status, headers: new Headers({ "content-type": "application/json" }), json: async () => data };
  });
});

describe("server address", () => {
  it("accepts what people type and always uses HTTPS on the internet", async () => {
    const { normaliseServer } = await load();
    expect(normaliseServer(" Chat.Example.com/app/ ")).toBe("https://chat.example.com");
    expect(normaliseServer("http://chat.example.com")).toBe("https://chat.example.com");
    expect(normaliseServer("https://chat.example.com:8443/app")).toBe("https://chat.example.com:8443");
    expect(normaliseServer("http://192.168.1.20:4000")).toBe("http://192.168.1.20:4000");
    expect(normaliseServer("http://localhost:4000")).toBe("http://localhost:4000");
    expect(normaliseServer("")).toBe("");
    expect(normaliseServer("https://")).toBe("");
  });

  it("refuses another website before sending the password there", async () => {
    const { login } = await load();
    answers = [() => ({ data: { hello: "world" } })];
    await expect(login("shop.example.com", "a@b.c", "secret")).rejects.toThrow("isn't a Terraconnect Chat server");
    expect(calls.map((c) => c.url)).toEqual(["https://shop.example.com/health"]);
  });
});

describe("session", () => {
  it("starts signed out when the stored sign-in is damaged, instead of crashing", async () => {
    stored.set("tc_server", "https://chat.example.com");
    for (const bad of ["{oops", "null", JSON.stringify({ userId: "u1" })]) {
      stored.set("tc_session", bad);
      expect(await (await load()).loadSession()).toBeNull();
    }
  });

  it("signs in also when the phone's secure storage fails", async () => {
    storageBroken = true;
    const { login, getSession } = await load();
    answers = [() => ({ data: { service: "terraconnect-chat" } }), () => ({ data: session(1) })];
    await login("chat.example.com", "a@b.c", "secret");
    expect(getSession()?.refreshToken).toBe("refresh-1");
  });

  it("renews an expired token once for several requests", async () => {
    const { api, getSession } = await signedIn();
    answers = [() => ({ status: 401 }), () => ({ status: 401 }), () => ({ data: session(2) }), () => ({ data: "a" }), () => ({ data: "b" })];
    expect((await Promise.all([api("/a"), api("/b")])).sort()).toEqual(["a", "b"]);
    expect(calls.filter((c) => c.url.endsWith("/auth/refresh"))).toHaveLength(1);
    expect(getSession()?.refreshToken).toBe("refresh-2");
    expect(JSON.parse(stored.get("tc_session")!).refreshToken).toBe("refresh-2");
  });

  it("stays signed in while the server restarts, and signs out when it refuses the token", async () => {
    const { api, getSession } = await signedIn();
    answers = [() => ({ status: 401 }), () => ({ status: 502 })];
    await expect(api("/a")).rejects.toThrow();
    expect(getSession()).not.toBeNull();
    answers = [() => ({ status: 401 }), () => ({ status: 401 })];
    await expect(api("/a")).rejects.toThrow();
    expect(getSession()).toBeNull();
    expect(stored.has("tc_session")).toBe(false);
  });

  it("does not sign back in when a renewal ends after signing out", async () => {
    const { api, getSession, logout } = await signedIn();
    let finish!: (a: Answer) => void;
    answers = [() => ({ status: 401 }), () => new Promise<Answer>((resolve) => (finish = resolve)), () => ({ data: { ok: true } })];
    const request = api("/a").catch((e: Error) => e);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await logout();
    finish({ data: session(2) });
    expect(await request).toBeInstanceOf(Error);
    expect(getSession()).toBeNull();
    expect(stored.has("tc_session")).toBe(false);
  });

  it("gives the live connection a token that is still valid", async () => {
    stored.set("tc_server", "https://chat.example.com");
    stored.set("tc_session", JSON.stringify({ ...session(1), accessToken: token(1, 10) }));
    const { loadSession, freshAccessToken, getSession } = await load();
    await loadSession();
    const renewed = session(2);
    answers = [() => ({ data: renewed })];
    expect(await freshAccessToken()).toBe(renewed.accessToken);
    expect(await freshAccessToken()).toBe(getSession()?.accessToken);
    expect(calls).toHaveLength(1);
  });
});
