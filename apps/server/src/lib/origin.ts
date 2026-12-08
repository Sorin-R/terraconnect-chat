/**
 * Decide whether a browser Origin may use a site's widget.
 * Allowed entries: "example.com" (also matches www.example.com), "*.example.com" (any subdomain),
 * optionally with a port ("localhost:8080").
 */
export function originAllowed(origin: string | undefined, allowedDomains: string[], allowLocalhost = false): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  const hostWithPort = url.port ? `${host}:${url.port}` : host;

  if (allowLocalhost && (host === "localhost" || host === "127.0.0.1")) return true;

  for (const raw of allowedDomains) {
    const entry = raw.toLowerCase();
    const hasPort = /:\d+$/.test(entry);
    const target = hasPort ? hostWithPort : host;
    if (entry.startsWith("*.")) {
      const base = entry.slice(2);
      if (target.endsWith(`.${base}`)) return true;
      continue;
    }
    if (target === entry || target === `www.${entry}`) return true;
  }
  return false;
}
