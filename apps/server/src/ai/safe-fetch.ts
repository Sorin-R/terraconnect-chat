import dns from "node:dns";
import net from "node:net";
import { Agent, fetch, type RequestInit, type Response } from "undici";

/**
 * Fetches addresses that people type in (knowledge pages, sitemaps, form endpoints) without letting them reach
 * this server's own network. The address is checked at the moment of connecting, on the very IP that is used,
 * so a domain that changes its DNS answer after the check gains nothing.
 */

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 127], // unspecified and loopback
  ["64:ff9b::", 96], // IPv4 addresses in IPv6 clothing (NAT64, Teredo, 6to4)
  ["64:ff9b:1::", 48],
  ["2001::", 32],
  ["2002::", 16],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(address, prefix, "ipv6");
}

/** True for private, loopback, link-local and other addresses that aren't on the public internet. Text that isn't an IP is refused too. */
export function isPrivateAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (!family) return true;
  return blocked.check(ip, family === 6 ? "ipv6" : "ipv4");
}

/** Whether a host name or IP currently leads to the public internet only. */
export async function isPublicHost(hostname: string): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) return !isPrivateAddress(host);
  const addresses = await dns.promises.lookup(host, { all: true }).catch(() => []);
  return addresses.length > 0 && !addresses.some((a) => isPrivateAddress(a.address));
}

const NOT_ALLOWED = "That address is not allowed";

const lookupPublicOnly: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const first = addresses[0];
    if (!first || addresses.some((a) => isPrivateAddress(a.address))) return callback(new Error(NOT_ALLOWED), "", 0);
    if (options.all) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
};

const publicOnly = new Agent({ connect: { lookup: lookupPublicOnly, timeout: 10_000 } });

/** `fetch` that refuses private addresses (unless allowed) and explains connection problems in one line. */
export async function guardedFetch(url: string | URL, init: RequestInit = {}, allowPrivate = false): Promise<Response> {
  const target = new URL(url);
  if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("Only http and https links are allowed");
  const host = target.hostname.replace(/^\[|\]$/g, "");
  // Connecting to a literal IP skips the DNS lookup above, so check it here.
  if (!allowPrivate && net.isIP(host) && isPrivateAddress(host)) throw new Error(NOT_ALLOWED);
  try {
    return await fetch(target, allowPrivate ? init : { ...init, dispatcher: publicOnly });
  } catch (err) {
    throw readable(err);
  }
}

/** fetch hides the reason ("getaddrinfo ENOTFOUND …") behind "fetch failed". */
function readable(err: unknown): Error {
  if (!(err instanceof Error)) return new Error(String(err));
  if (err.name === "TimeoutError") return new Error("The address took too long to answer");
  let cause: unknown = err.cause;
  if (cause instanceof AggregateError) cause = cause.errors[0];
  return cause instanceof Error && cause.message ? new Error(cause.message, { cause: err }) : err;
}

/** Reads a response body as text, giving up once it is larger than maxBytes. */
export async function readText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    // Leaving the loop closes the connection.
    if (size > maxBytes) throw new Error("The page is too large");
    chunks.push(chunk);
  }
  return decode(Buffer.concat(chunks), res.headers.get("content-type") ?? "");
}

/** Uses the page's own character set (header first, then its <meta> tag), so older sites don't turn into "caf�". */
function decode(bytes: Buffer, contentType: string): string {
  const declared = /charset=["']?([\w-]+)/i;
  const charset = declared.exec(contentType)?.[1] ?? declared.exec(bytes.subarray(0, 2048).toString("latin1"))?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes); // a character set we don't know
  }
}

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  /** Tests only: allow localhost targets. */
  allowPrivate?: boolean;
}

const MAX_HOPS = 5;

export async function safeFetchText(url: string, opts: SafeFetchOptions = {}): Promise<{ text: string; contentType: string; finalUrl: string }> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  let current = new URL(url);
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const res = await guardedFetch(
      current,
      {
        redirect: "manual",
        signal,
        headers: {
          "user-agent": `TerraconnectChatBot/1.0 (+${process.env.PUBLIC_URL ?? "https://github.com/Sorin-R/terraconnect-chat"})`,
          accept: "text/html,application/xml,text/plain;q=0.9,*/*;q=0.5",
        },
      },
      opts.allowPrivate,
    );
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      current = new URL(location, current);
      continue;
    }
    const contentType = res.headers.get("content-type") ?? "";
    const problem = !res.ok
      ? `The page returned ${res.status}`
      : !/text\/|xml|json/.test(contentType)
        ? `Unsupported content type ${contentType || "unknown"}`
        : null;
    if (problem) {
      await res.body?.cancel();
      throw new Error(problem);
    }
    try {
      return { text: await readText(res, opts.maxBytes ?? 3_000_000), contentType, finalUrl: current.toString() };
    } catch (err) {
      throw readable(err);
    }
  }
  throw new Error("Too many redirects");
}
