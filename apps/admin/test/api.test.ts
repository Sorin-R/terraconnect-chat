import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "tc_session";
const session = (n: number) => ({ userId: "u1", accessToken: `access-${n}`, refreshToken: `refresh-${n}` });
let answers: ((path: string, init: RequestInit) => Partial<Response> & { data?: unknown })[];
let calls: { path: string; token: string | undefined; body: string }[];

/** A fresh copy of the module, as after loading the page. */
async function load() {
  vi.resetModules();
  return import("../src/api");
}

beforeEach(() => {
  localStorage.clear();
  calls = [];
  answers = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, token: (init.headers as Record<string, string>)?.authorization, body: String(init.body ?? "") });
    const next = answers.shift();
    if (!next) throw new TypeError("Failed to fetch");
    const { data, ...res } = next(path, init);
    const status = res.status ?? 200;
    return { ok: status < 400, status, headers: new Headers({ "content-type": "application/json" }), json: async () => data ?? {}, ...res };
  });
});

describe("session", () => {
  it("counts damaged storage as signed out instead of breaking the page", async () => {
    localStorage.setItem(KEY, "{oops");
    expect((await load()).getSession()).toBeNull();
    localStorage.setItem(KEY, JSON.stringify({ userId: "u1" }));
    expect((await load()).getSession()).toBeNull();
    localStorage.setItem(KEY, JSON.stringify(session(1)));
    expect((await load()).getSession()).toEqual(session(1));
  });

  it("renews an expired token once for several requests, then repeats them", async () => {
    localStorage.setItem(KEY, JSON.stringify(session(1)));
    const { api, getSession } = await load();
    answers = [
      () => ({ status: 401 }),
      () => ({ status: 401 }),
      () => ({ data: { ...session(2), accessTokenExpiresIn: 900 } }),
      () => ({ data: "a" }),
      () => ({ data: "b" }),
    ];
    expect((await Promise.all([api("/a"), api("/b")])).sort()).toEqual(["a", "b"]);
    expect(calls.filter((c) => c.path === "/auth/refresh")).toHaveLength(1);
    expect(calls.at(-1)!.token).toBe("Bearer access-2");
    expect(getSession()).toEqual(session(2));
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(session(2));
  });

  it("signs out when the server says the sign-in is over, not when it is down", async () => {
    localStorage.setItem(KEY, JSON.stringify(session(1)));
    const { api, getSession } = await load();
    answers = [() => ({ status: 401 }), () => ({ status: 502 })];
    await expect(api("/a")).rejects.toThrow("isn't available");
    answers = [() => ({ status: 401 })];
    await expect(api("/a")).rejects.toThrow("Can't reach the server");
    expect(getSession()).not.toBeNull();
    answers = [() => ({ status: 401 }), () => ({ status: 401 })];
    await expect(api("/a")).rejects.toThrow();
    expect(getSession()).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("uses the token another tab already renewed", async () => {
    localStorage.setItem(KEY, JSON.stringify(session(1)));
    const { api } = await load();
    localStorage.setItem(KEY, JSON.stringify(session(5)));
    answers = [() => ({ status: 401 }), () => ({ data: "ok" })];
    expect(await api("/a")).toBe("ok");
    expect(calls.map((c) => c.token)).toEqual(["Bearer access-1", "Bearer access-5"]);
  });

  it("follows signing out in another tab", async () => {
    localStorage.setItem(KEY, JSON.stringify(session(1)));
    const { getSession, onSessionChange } = await load();
    const changed = vi.fn();
    onSessionChange(changed);
    localStorage.removeItem(KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    expect(changed).toHaveBeenCalled();
    expect(getSession()).toBeNull();
  });

  it("gives the live connection a token, or nothing, but never an error", async () => {
    localStorage.setItem(KEY, JSON.stringify(session(1)));
    const { freshAccessToken } = await load();
    await expect(freshAccessToken()).resolves.toBe("access-1"); // offline
    answers = [() => ({ status: 401 }), () => ({ status: 401 })];
    await expect(freshAccessToken()).resolves.toBeNull();
  });
});
