// Same origin in production (Caddy serves the console at /app and proxies the API); the dev server talks to :4000.
const API_URL: string = import.meta.env.VITE_API_URL ?? (import.meta.env.DEV ? "http://localhost:4000" : window.location.origin);

export interface Session {
  userId: string;
  accessToken: string;
  refreshToken: string;
}

const KEY = "tc_session";
let session: Session | null = JSON.parse(localStorage.getItem(KEY) ?? "null");
const listeners = new Set<() => void>();

export const getSession = () => session;
export const apiUrl = API_URL;

export function setSession(s: Session | null) {
  session = s;
  if (s) localStorage.setItem(KEY, JSON.stringify(s));
  else localStorage.removeItem(KEY);
  listeners.forEach((l) => l());
}

export function onSessionChange(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

let refreshing: Promise<boolean> | null = null;
async function refresh(): Promise<boolean> {
  if (!session) return false;
  refreshing ??= (async () => {
    const res = await fetch(`${API_URL}/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: session!.refreshToken }),
    });
    if (!res.ok) {
      setSession(null);
      return false;
    }
    const data = await res.json();
    setSession({ userId: data.userId, accessToken: data.accessToken, refreshToken: data.refreshToken });
    return true;
  })().finally(() => (refreshing = null));
  return refreshing;
}

/** Returns a fresh access token, refreshing it first if needed. Used by the WebSocket connection. */
export async function freshAccessToken(): Promise<string | null> {
  if (!session) return null;
  const res = await fetch(`${API_URL}/me`, { headers: { authorization: `Bearer ${session.accessToken}` } });
  if (res.status === 401 && !(await refresh())) return null;
  return session?.accessToken ?? null;
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}, retry = true): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 401 && retry && session && (await refresh())) return api<T>(path, init, false);
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data?.message ?? `Request failed (${res.status})`);
  return data as T;
}

/** Multipart upload with the same auth and refresh handling as api(). */
export async function apiUpload<T = unknown>(path: string, form: FormData, retry = true): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: session ? { authorization: `Bearer ${session.accessToken}` } : {},
    body: form,
  });
  if (res.status === 401 && retry && session && (await refresh())) return apiUpload<T>(path, form, false);
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok && !(data && "failed" in data)) throw new ApiError(res.status, data?.message ?? `Upload failed (${res.status})`);
  return data as T;
}
