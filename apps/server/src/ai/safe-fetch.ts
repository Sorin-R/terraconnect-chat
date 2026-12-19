import { lookup } from "node:dns/promises";
import net from "node:net";

/** Blocks requests to private, loopback and link-local addresses (SSRF protection for website crawling). */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 10 || a === 127 || a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  /** Tests only: allow localhost targets. */
  allowPrivate?: boolean;
}

export async function safeFetchText(url: string, opts: SafeFetchOptions = {}): Promise<{ text: string; contentType: string; finalUrl: string }> {
  const maxBytes = opts.maxBytes ?? 3_000_000;
  let current = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    if (current.protocol !== "http:" && current.protocol !== "https:") throw new Error("Only http and https links are allowed");
    if (!opts.allowPrivate) {
      const addrs = await lookup(current.hostname, { all: true });
      if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) throw new Error("That address is not allowed");
    }
    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      headers: { "user-agent": `TerraconnectChatBot/1.0 (+${process.env.PUBLIC_URL ?? "https://github.com/Sorin-R/terraconnect-chat"})`, accept: "text/html,application/xml,text/plain;q=0.9,*/*;q=0.5" },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current);
      continue;
    }
    if (!res.ok) throw new Error(`The page returned ${res.status}`);
    const contentType = res.headers.get("content-type") ?? "";
    if (!/text\/|xml|json/.test(contentType)) throw new Error(`Unsupported content type ${contentType || "unknown"}`);
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("The page is too large");
      }
      chunks.push(value);
    }
    return { text: new TextDecoder().decode(Buffer.concat(chunks)), contentType, finalUrl: current.toString() };
  }
  throw new Error("Too many redirects");
}
