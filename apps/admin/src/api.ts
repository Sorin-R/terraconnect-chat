// Same origin in production (Caddy serves the console at /app and proxies the API); the dev server talks to :4000.
const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? (import.meta.env.DEV ? "http://localhost:4000" : window.location.origin);

export interface Session {
  userId: string;
  accessToken: string;
  refreshToken: string;
}

const KEY = "tc_session";
const listeners = new Set<() => void>();

/** What this browser remembers. Anything unreadable (or a browser that refuses storage) counts as signed out. */
function storedSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Session> | null;
    return s && typeof s.userId === "string" && typeof s.accessToken === "string" && typeof s.refreshToken === "string" ? (s as Session) : null;
  } catch {
    return null;
  }
}

let session = storedSession();

export const getSession = () => session;
export const apiUrl = API_URL;

function changeSession(s: Session | null) {
  session = s;
  listeners.forEach((l) => l());
}

export function setSession(s: Session | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch {
    /* signed in for this page only */
  }
  changeSession(s);
}

// Signing in or out in one tab, or renewing the sign-in there, counts for all of them.
window.addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) changeSession(storedSession());
});

export function onSessionChange(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Status 0 means the server could not be reached at all. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** For answers without a message of their own. 502 to 504 come from the web server while the chat server restarts. */
const failedText = (status: number) => (status >= 502 && status <= 504 ? "The server isn't available right now. Try again in a moment." : `Request failed (${status})`);

export const errorText = (err: unknown): string => (err instanceof Error && err.message ? err.message : "Something went wrong. Please try again.");

const UNREACHABLE = "Can't reach the server. Check your connection and try again.";

async function reach(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(0, UNREACHABLE);
  }
}

/** Trades the refresh token for new tokens. False: signed out. Throws when the server can't be asked right now. */
async function renewSession(): Promise<boolean> {
  if (!session) return false;
  // Another tab may have done it already. Every refresh token works only once, so use the newest one.
  const stored = storedSession();
  if (stored && stored.refreshToken !== session.refreshToken) {
    changeSession(stored);
    return true;
  }
  const res = await reach(`${API_URL}/auth/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refreshToken: session.refreshToken }),
  });
  if (res.ok) {
    const { userId, accessToken, refreshToken } = (await res.json()) as Session;
    setSession({ userId, accessToken, refreshToken });
    return true;
  }
  // Only these say that the sign-in is over. A server that is restarting (502) must not sign everybody out.
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    setSession(null);
    return false;
  }
  throw new ApiError(res.status, failedText(res.status));
}

let refreshing: Promise<boolean> | null = null;
function refresh(): Promise<boolean> {
  if (refreshing) return refreshing;
  const run = async () => {
    try {
      // One tab at a time, where the browser can arrange that.
      return await (navigator.locks ? navigator.locks.request("tc_refresh", renewSession) : renewSession());
    } finally {
      refreshing = null;
    }
  };
  refreshing = run();
  return refreshing;
}

/** A request with the sign-in token. When the token has run out it is renewed and the request sent once more. */
async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const send = () => reach(`${API_URL}${path}`, { ...init, headers: { ...init.headers, ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}) } });
  const res = await send();
  return res.status === 401 && session && (await refresh()) ? send() : res;
}

async function json(res: Response): Promise<{ message?: string } | null> {
  return res.headers.get("content-type")?.includes("json") ? ((await res.json()) as { message?: string } | null) : null;
}

/** Returns a fresh access token, refreshing it first if needed. Used by the WebSocket connection. Never rejects. */
export async function freshAccessToken(): Promise<string | null> {
  if (!session) return null;
  try {
    await request("/me");
  } catch {
    /* offline: connecting will fail too, and is tried again later */
  }
  return session?.accessToken ?? null;
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await request(path, {
    method: init.method ?? "GET",
    ...(init.body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : {}),
  });
  const data = await json(res);
  if (!res.ok) throw new ApiError(res.status, data?.message ?? failedText(res.status));
  return data as T;
}

/** Multipart upload. An answer that lists which files failed is returned, not thrown. */
export async function apiUpload<T = unknown>(path: string, form: FormData): Promise<T> {
  const res = await request(path, { method: "POST", body: form });
  const data = await json(res);
  if (!res.ok && !(data && "failed" in data)) throw new ApiError(res.status, data?.message ?? `Upload failed (${res.status})`);
  return data as T;
}

/** Fetches a file with the sign-in token, then hands it to the browser to save. */
export async function apiDownload(path: string, fileName: string): Promise<void> {
  const res = await request(path);
  if (!res.ok) throw new ApiError(res.status, (await json(res))?.message ?? `Download failed (${res.status})`);
  const url = URL.createObjectURL(await res.blob());
  Object.assign(document.createElement("a"), { href: url, download: fileName }).click();
  // The browser reads the file a moment after the click.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
