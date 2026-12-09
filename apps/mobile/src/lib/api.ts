import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";

/** Server address suggested on the sign-in screen (app.json extra.apiUrl). Each install can use its own. */
export const DEFAULT_SERVER: string = (Constants.expoConfig?.extra?.apiUrl as string | undefined) ?? "";

const SERVER_KEY = "tc_server";
let serverUrl = "";

/** The chat server this phone is signed in to, e.g. https://chat.example.com. */
export const getServer = () => serverUrl;

/** Turns what people type ("chat.example.com/app/") into https://chat.example.com. */
export function normaliseServer(input: string): string {
  let s = input.trim().replace(/\s+/g, "");
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return "";
  }
}

/** Checks that the address answers like a Terraconnect Chat server. */
export async function checkServer(url: string): Promise<void> {
  let res: Response;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    res = await fetch(`${url}/health`, { signal: ctrl.signal });
  } catch {
    throw new ApiError(0, `Can't reach ${url.replace(/^https?:\/\//, "")}. Check the address and your internet.`);
  } finally {
    clearTimeout(timer);
  }
  const data = res.headers.get("content-type")?.includes("json") ? ((await res.json().catch(() => null)) as { service?: string } | null) : null;
  if (!res.ok || data?.service !== "terraconnect-chat") {
    throw new ApiError(res.status, "That address isn't a Terraconnect Chat server. Use the address of your chat console, without /app.");
  }
}

export interface Session {
  userId: string;
  accessToken: string;
  refreshToken: string;
}

const KEY = "tc_session";
let session: Session | null = null;
const listeners = new Set<(s: Session | null) => void>();

export const getSession = () => session;

export async function loadSession(): Promise<Session | null> {
  serverUrl = (await SecureStore.getItemAsync(SERVER_KEY).catch(() => null)) ?? "";
  const raw = await SecureStore.getItemAsync(KEY).catch(() => null);
  session = raw ? (JSON.parse(raw) as Session) : null;
  // Sessions from app versions before the server field: use the default server if there is one, else sign in again.
  if (session && !serverUrl) {
    if (DEFAULT_SERVER) serverUrl = DEFAULT_SERVER;
    else session = null;
  }
  return session;
}

async function setSession(s: Session | null) {
  session = s;
  if (s) await SecureStore.setItemAsync(KEY, JSON.stringify(s));
  else await SecureStore.deleteItemAsync(KEY);
  listeners.forEach((l) => l(s));
}

export function onSessionChange(fn: (s: Session | null) => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

let refreshing: Promise<boolean> | null = null;
/** Swaps the refresh token for a new pair. Only one refresh runs at a time, because the server rotates tokens. */
function refresh(): Promise<boolean> {
  if (!session) return Promise.resolve(false);
  refreshing ??= (async () => {
    try {
      const res = await fetch(`${serverUrl}/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: session!.refreshToken }),
      });
      if (res.status === 401) {
        await setSession(null);
        return false;
      }
      if (!res.ok) return false; // Server or network trouble: keep the session and try later.
      const d = (await res.json()) as Session;
      await setSession({ userId: d.userId, accessToken: d.accessToken, refreshToken: d.refreshToken });
      return true;
    } catch {
      return false;
    }
  })().finally(() => (refreshing = null));
  return refreshing;
}

function tokenExpiresSoon(token: string): boolean {
  try {
    const part = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const { exp } = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, "="))) as { exp?: number };
    return !exp || exp * 1000 - Date.now() < 60_000;
  } catch {
    return true;
  }
}

/** A valid access token for the WebSocket, refreshed first if it is about to expire. */
export async function freshAccessToken(): Promise<string | null> {
  if (!session) return null;
  if (tokenExpiresSoon(session.accessToken)) await refresh();
  return session?.accessToken ?? null;
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}, retry = true): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${serverUrl}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new ApiError(0, "No connection. Check your internet and try again.");
  }
  if (res.status === 401 && retry && session && (await refresh())) return api<T>(path, init, false);
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data?.message ?? `Request failed (${res.status})`);
  return data as T;
}

export async function login(server: string, email: string, password: string): Promise<void> {
  const url = normaliseServer(server);
  if (!url) throw new ApiError(0, "Enter your chat server address, for example chat.yourcompany.com.");
  await checkServer(url);
  serverUrl = url;
  const d = await api<Session>("/auth/login", { method: "POST", body: { email, password } }, false);
  await SecureStore.setItemAsync(SERVER_KEY, url);
  await setSession({ userId: d.userId, accessToken: d.accessToken, refreshToken: d.refreshToken });
}

/** The address last used on this phone, to pre-fill the sign-in screen. */
export async function savedServer(): Promise<string> {
  return (await SecureStore.getItemAsync(SERVER_KEY).catch(() => null)) ?? DEFAULT_SERVER;
}

export async function logout(): Promise<void> {
  const s = session;
  if (s) await api("/auth/logout", { method: "POST", body: { refreshToken: s.refreshToken } }, false).catch(() => {});
  await setSession(null);
}

export function newClientId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
