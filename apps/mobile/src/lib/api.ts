import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";

/** Server address suggested on the sign-in screen (app.json extra.apiUrl). Each install can use its own. */
export const DEFAULT_SERVER: string = (Constants.expoConfig?.extra?.apiUrl as string | undefined) ?? "";

const SERVER_KEY = "tc_server";
const TIMEOUT_MS = 30_000;
/** Signing out must not hang on a bad connection. */
export const SIGN_OUT_TIMEOUT_MS = 6000;
const NO_CONNECTION = "No connection. Check your internet and try again.";
let serverUrl = "";

/** The chat server this phone is signed in to, e.g. https://chat.example.com. */
export const getServer = () => serverUrl;

/** A computer on the same network, which usually has no HTTPS certificate. */
function isLocalHost(host: string): boolean {
  return !host.includes(".") || /\.(local|localhost|lan|internal)$/i.test(host) || /^(127|10)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

/** Turns what people type ("chat.example.com/app/") into https://chat.example.com. */
export function normaliseServer(input: string): string {
  let s = input.trim().replace(/\s+/g, "");
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    // A password must never cross the internet without encryption, whatever was typed.
    const protocol = isLocalHost(u.hostname) ? u.protocol : "https:";
    return `${protocol}//${u.host}`.toLowerCase();
  } catch {
    return "";
  }
}

/** fetch that gives up after a while and says so in plain words. */
async function reach(url: string, init: RequestInit, timeoutMs: number, problem: string): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch {
    throw new ApiError(0, problem);
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(res: Response): Promise<unknown> {
  return res.headers.get("content-type")?.includes("json") ? res.json().catch(() => null) : null;
}

/** Checks that the address answers like a Terraconnect Chat server. */
export async function checkServer(url: string): Promise<void> {
  const res = await reach(`${url}/health`, {}, 10_000, `Can't reach ${url.replace(/^https?:\/\//, "")}. Check the address and your internet.`);
  const data = (await readJson(res)) as { service?: string } | null;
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

function parseSession(raw: string | null): Session | null {
  try {
    const s = JSON.parse(raw ?? "null") as Partial<Session> | null;
    return s && typeof s.userId === "string" && typeof s.accessToken === "string" && typeof s.refreshToken === "string" ? (s as Session) : null;
  } catch {
    return null; // unreadable: sign in again
  }
}

export async function loadSession(): Promise<Session | null> {
  serverUrl = (await SecureStore.getItemAsync(SERVER_KEY).catch(() => null)) ?? "";
  session = parseSession(await SecureStore.getItemAsync(KEY).catch(() => null));
  // Sessions from app versions before the server field: use the default server if there is one, else sign in again.
  if (session && !serverUrl) {
    if (DEFAULT_SERVER) serverUrl = DEFAULT_SERVER;
    else session = null;
  }
  return session;
}

async function setSession(s: Session | null) {
  session = s;
  listeners.forEach((l) => l(s));
  try {
    if (s) await SecureStore.setItemAsync(KEY, JSON.stringify(s));
    else await SecureStore.deleteItemAsync(KEY);
  } catch {
    /* the phone's secure storage is busy or locked: the session works until the app closes */
  }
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

/** For answers without a message of their own. 502 to 504 come from the web server while the chat server restarts. */
const failedText = (status: number) => (status >= 502 && status <= 504 ? "The server isn't available right now. Try again in a moment." : `Request failed (${status})`);

/** Swaps the refresh token for a new pair. False: signed out, or the server can't be asked right now. */
async function renewSession(): Promise<boolean> {
  const old = session;
  if (!old) return false;
  try {
    const res = await reach(
      `${serverUrl}/auth/refresh`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: old.refreshToken }) },
      TIMEOUT_MS,
      NO_CONNECTION,
    );
    if (session !== old) return !!session; // signed out, or in again, while we were asking
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      await setSession(null);
      return false;
    }
    if (!res.ok) return false; // Server or network trouble: keep the session and try later.
    const d = (await res.json()) as Session;
    if (session !== old) return !!session;
    await setSession({ userId: d.userId, accessToken: d.accessToken, refreshToken: d.refreshToken });
    return true;
  } catch {
    return false;
  }
}

let refreshing: Promise<boolean> | null = null;
/** Only one refresh runs at a time, because the server gives every refresh token a single use. */
function refresh(): Promise<boolean> {
  refreshing ??= renewSession().finally(() => (refreshing = null));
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

interface Init {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
}

export async function api<T = unknown>(path: string, init: Init = {}, retry = true): Promise<T> {
  const res = await reach(
    `${serverUrl}${path}`,
    {
      method: init.method ?? "GET",
      headers: {
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    },
    init.timeoutMs ?? TIMEOUT_MS,
    NO_CONNECTION,
  );
  if (res.status === 401 && retry && session && (await refresh())) return api<T>(path, init, false);
  const data = (await readJson(res)) as { message?: string } | null;
  if (!res.ok) throw new ApiError(res.status, data?.message ?? failedText(res.status));
  return data as T;
}

/** What to show a person when something failed. */
export const errorText = (e: unknown, fallback = "Something went wrong. Try again.") => (e instanceof Error && e.message ? e.message : fallback);

export async function login(server: string, email: string, password: string): Promise<void> {
  const url = normaliseServer(server);
  if (!url) throw new ApiError(0, "Enter your chat server address, for example chat.yourcompany.com.");
  await checkServer(url);
  serverUrl = url;
  const d = await api<Session>("/auth/login", { method: "POST", body: { email, password } }, false);
  await SecureStore.setItemAsync(SERVER_KEY, url).catch(() => {});
  await setSession({ userId: d.userId, accessToken: d.accessToken, refreshToken: d.refreshToken });
}

/** The address last used on this phone, to pre-fill the sign-in screen. */
export async function savedServer(): Promise<string> {
  return (await SecureStore.getItemAsync(SERVER_KEY).catch(() => null)) ?? DEFAULT_SERVER;
}

export async function logout(): Promise<void> {
  const s = session;
  if (s) await api("/auth/logout", { method: "POST", body: { refreshToken: s.refreshToken }, timeoutMs: SIGN_OUT_TIMEOUT_MS }, false).catch(() => {});
  await setSession(null);
}

export function newClientId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
