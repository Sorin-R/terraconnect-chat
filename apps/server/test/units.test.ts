import { describe, expect, it } from "vitest";
import { SecretBox } from "../src/lib/crypto.js";
import { chunkText, htmlToText, sitemapUrls } from "../src/ai/text.js";
import { isPrivateAddress, safeFetchText } from "../src/ai/safe-fetch.js";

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
    ["fd00::1", true],
    ["8.8.8.8", false],
    ["2.24.129.129", false],
  ])("%s private=%s", (ip, expected) => expect(isPrivateAddress(ip)).toBe(expected));

  it("refuses localhost and non-http links", async () => {
    await expect(safeFetchText("http://localhost:1/")).rejects.toThrow("not allowed");
    await expect(safeFetchText("file:///etc/passwd")).rejects.toThrow("Only http");
  });
});

import { emailJsError } from "../src/services/forms.js";
describe("emailJsError", () => {
  it("hides HTML error pages and keeps EmailJS's own text", () => {
    expect(emailJsError(502, "<!DOCTYPE html><html>...")).toBe("EmailJS 502: EmailJS's server had a problem; try again in a few minutes");
    expect(emailJsError(400, "The Public Key is invalid")).toBe("EmailJS 400: The Public Key is invalid");
  });
});
