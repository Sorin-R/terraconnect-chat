import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { messageBodySchema, visitorSessionSchema } from "@tc/shared";
import { hideMarker } from "../src/ai/engine.js";
import { SecretBox } from "../src/lib/crypto.js";
import { every, inBackground, oneAtATime } from "../src/lib/background.js";
import { chunkText, decodeEntities, htmlToText, sitemapUrls } from "../src/ai/text.js";
import { isPrivateAddress, isPublicHost, safeFetchText } from "../src/ai/safe-fetch.js";
import { emailJsError } from "../src/services/forms.js";
import { withoutPassword } from "../src/services/backup.js";

describe("SecretBox", () => {
  const box = new SecretBox("a-long-test-encryption-key-of-enough-length");
  it("round-trips and never stores the plain key", () => {
    const sealed = box.seal("sk-live-123456");
    expect(sealed).not.toContain("sk-live");
    expect(box.open(sealed)).toBe("sk-live-123456");
  });
  it("rejects tampered values and the wrong master key", () => {
    const sealed = box.seal("secret");
    const parts = sealed.split(".");
    parts[3] = parts[3]!.slice(0, -2) + (parts[3]!.endsWith("A") ? "BB" : "AA");
    expect(() => box.open(parts.join("."))).toThrow();
    expect(() => new SecretBox("another-long-test-encryption-key-xxxx").open(sealed)).toThrow();
  });
});

describe("text helpers", () => {
  it("extracts readable text and drops navigation, scripts and footers", () => {
    const { title, text } = htmlToText(
      "<html><head><title>IT Support &amp; Help</title></head><body><nav>Menu</nav><script>alert(1)</script><h1>Support</h1><p>We fix&nbsp;things.</p><footer>F</footer></body></html>",
    );
    expect(title).toBe("IT Support & Help");
    expect(text).toContain("We fix things.");
    expect(text).not.toMatch(/Menu|alert|F$/);
  });
  it("stays fast on a page made of tags that never close", () => {
    const started = Date.now();
    htmlToText(`<body>${"<script ".repeat(100_000)}`);
    htmlToText(`<body>${"<!--".repeat(200_000)}`);
    htmlToText("<".repeat(500_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("decodes entities, and leaves impossible ones alone", () => {
    expect(decodeEntities("&#163;5 &#x20AC;6 &amp; &unknown; &#0; &#xD800; &#99999999;")).toBe("\u00a35 \u20ac6 & &unknown; &#0; &#xD800; &#99999999;");
  });

  it("chunks long text under the size limit", () => {
    const text = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}. ${"word ".repeat(60)}`).join("\n\n");
    const chunks = chunkText(text, 1800, 200);
    expect(chunks.length).toBeGreaterThan(5);
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(2100);
    expect(chunkText("short")).toEqual(["short"]);
  });
  it("reads sitemap links", () => {
    expect(sitemapUrls("<urlset><url><loc>https://a.com/x</loc></url><url><loc> https://a.com/y </loc></url><url><loc>https://a.com/x</loc></url></urlset>")).toEqual([
      "https://a.com/x",
      "https://a.com/y",
    ]);
  });
});

describe("crawler safety", () => {
  it.each([
    ["127.0.0.1", true],
    ["10.1.2.3", true],
    ["172.20.0.5", true],
    ["192.168.1.1", true],
    ["169.254.169.254", true],
    ["::1", true],
    ["::ffff:127.0.0.1", true],
    ["::ffff:10.0.0.1", true],
    ["::ffff:7f00:1", true],
    ["::", true],
    ["fd00::1", true],
    ["fe80::1", true],
    ["64:ff9b::7f00:1", true],
    ["2002:7f00:1::", true],
    ["0.0.0.0", true],
    ["100.64.0.1", true],
    ["198.18.0.1", true],
    ["255.255.255.255", true],
    ["not-an-ip", true],
    ["2606:4700:4700::1111", false],
    ["8.8.8.8", false],
    ["1.1.1.1", false],
  ])("%s private=%s", (ip, expected) => expect(isPrivateAddress(ip)).toBe(expected));

  it("refuses localhost and non-http links", async () => {
    await expect(safeFetchText("http://localhost:8080/")).rejects.toThrow("not allowed");
    await expect(safeFetchText("http://[::ffff:127.0.0.1]:8080/")).rejects.toThrow("not allowed");
    await expect(safeFetchText("http://2130706433:8080/")).rejects.toThrow("not allowed");
    await expect(safeFetchText("file:///etc/passwd")).rejects.toThrow("Only http");
    expect(await isPublicHost("localhost")).toBe(false);
    expect(await isPublicHost("[::1]")).toBe(false);
    expect(await isPublicHost("8.8.8.8")).toBe(true);
  });

  it("follows redirects, reads old character sets, and gives up on huge pages", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/old") return res.writeHead(302, { location: "/latin" }).end();
      if (req.url === "/loop") return res.writeHead(302, { location: "/loop" }).end();
      if (req.url === "/latin") return res.writeHead(200, { "content-type": "text/html; charset=iso-8859-1" }).end(Buffer.from("<p>caf\u00e9</p>", "latin1"));
      if (req.url === "/meta") return res.writeHead(200, { "content-type": "text/html" }).end(Buffer.from('<meta charset="windows-1252"><p>\u00a35</p>', "latin1"));
      if (req.url === "/image") return res.writeHead(200, { "content-type": "image/png" }).end("x");
      res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(5000));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const opts = { allowPrivate: true };
    try {
      expect(await safeFetchText(`${base}/old`, opts)).toMatchObject({ text: "<p>caf\u00e9</p>", finalUrl: `${base}/latin` });
      expect((await safeFetchText(`${base}/meta`, opts)).text).toContain("\u00a35");
      await expect(safeFetchText(`${base}/loop`, opts)).rejects.toThrow("Too many redirects");
      await expect(safeFetchText(`${base}/image`, opts)).rejects.toThrow("Unsupported content type");
      await expect(safeFetchText(`${base}/big`, { ...opts, maxBytes: 1000 })).rejects.toThrow("too large");
    } finally {
      server.close();
    }
  });
});


describe("emailJsError", () => {
  it("hides HTML error pages and keeps EmailJS's own text", () => {
    expect(emailJsError(502, "<!DOCTYPE html><html>...")).toBe("EmailJS 502: EmailJS's server had a problem; try again in a few minutes");
    expect(emailJsError(400, "The Public Key is invalid")).toBe("EmailJS 400: The Public Key is invalid");
  });
});

describe("hideMarker", () => {
  const run = (...pieces: string[]) => {
    const out: string[] = [];
    const visible = hideMarker((t) => out.push(t));
    pieces.forEach((p) => visible.push(p));
    visible.end();
    return out.join("");
  };
  it("never shows the handoff marker, even when it arrives in pieces", () => {
    expect(run("Someone will help. ", "[[HAND", "OFF]]")).toBe("Someone will help. ");
    expect(run("a[[HANDOFF]]b")).toBe("ab");
    expect(run(..."One moment.[[HANDOFF]]".split(""))).toBe("One moment.");
  });
  it("passes on text that only looks like it", () => {
    expect(run("see [", "[1]] and [[HAND", "BAG]]", " [")).toBe("see [[1]] and [[HANDBAG]] [");
  });
});

describe("background helpers", () => {
  const silent = { warn: () => {} };
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("runs jobs with the same key in order, also after one fails", async () => {
    const order: number[] = [];
    const slow = oneAtATime("k", async () => {
      await tick(30);
      order.push(1);
      throw new Error("no");
    });
    const next = oneAtATime("k", async () => order.push(2));
    const other = oneAtATime("other", async () => order.push(0));
    await expect(slow).rejects.toThrow("no");
    await Promise.all([next, other]);
    expect(order).toEqual([0, 1, 2]);
  });

  it("never starts a timer job twice, and survives a failing one", async () => {
    let started = 0;
    let running = 0;
    let most = 0;
    const stop = every(5, silent, "job", async () => {
      started++;
      most = Math.max(most, ++running);
      await tick(20);
      running--;
      throw new Error("no");
    });
    await tick(150);
    stop();
    const atStop = started;
    await tick(40);
    expect(most).toBe(1);
    expect(started).toBeGreaterThan(1);
    expect(started).toBe(atStop);
  });

  it("logs a failed background job, also one that throws straight away", async () => {
    const seen: string[] = [];
    inBackground({ warn: (_o, msg) => seen.push(msg ?? "") }, "the job", () => {
      throw new Error("no");
    });
    await tick(5);
    expect(seen).toEqual(["the job failed"]);
  });
});

describe("withoutPassword", () => {
  it("keeps the database password off the command line", () => {
    expect(withoutPassword("postgres://tc:p%40ss%2Fword@db:5432/chat?sslmode=disable")).toEqual({
      url: "postgres://tc@db:5432/chat?sslmode=disable",
      password: "p@ss/word",
    });
    expect(withoutPassword("postgres://postgres@localhost/x")).toEqual({ url: "postgres://postgres@localhost/x", password: undefined });
  });
});

describe("visitor input", () => {
  it("removes characters the database can't store", () => {
    expect(messageBodySchema.parse(" hi\u0000 there ")).toBe("hi there");
    expect(messageBodySchema.safeParse("\u0000 ").success).toBe(false);
  });
  it("keeps only http(s) page addresses and never fails on a strange one", () => {
    const page = (pageUrl: unknown) => visitorSessionSchema.parse({ pageUrl }).pageUrl;
    expect(page("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(page("javascript:alert(1)")).toBeUndefined();
    expect(page("not a url")).toBeUndefined();
    expect(page(42)).toBeUndefined();
    expect(visitorSessionSchema.parse({}).pageUrl).toBeUndefined();
  });
});
