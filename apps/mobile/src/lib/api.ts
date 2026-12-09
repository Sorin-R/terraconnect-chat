import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";

export const API_URL: string = (Constants.expoConfig?.extra?.apiUrl as string | undefined) ?? "https://chat.terraconnect.co.uk";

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
  const raw = await SecureStore.getItemAsync(KEY).catch(() => null);
  session = raw ? (JSON.parse(raw) as Session) : null;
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
      const res = await fetch(`${API_URL}/auth/refresh`, {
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
    res = await fetch(`${API_URL}${path}`, {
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

export async function login(email: string, password: string): Promise<void> {
  const d = await api<Session>("/auth/login", { method: "POST", body: { email, password } }, false);
  await setSession({ userId: d.userId, accessToken: d.accessToken, refreshToken: d.refreshToken });
}

export async function logout(): Promise<void> {
  const s = session;
  if (s) await api("/auth/logout", { method: "POST", body: { refreshToken: s.refreshToken } }, false).catch(() => {});
  await setSession(null);
}

export function newClientId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
