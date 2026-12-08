import { describe, expect, it } from "vitest";
import { originAllowed } from "../src/lib/origin.js";

describe("originAllowed", () => {
  const domains = ["terraconnect.co.uk", "*.clientsite.com", "localhost:8080"];
  it.each([
    ["https://terraconnect.co.uk", true],
    ["https://www.terraconnect.co.uk", true],
    ["https://evil-terraconnect.co.uk", false],
    ["https://terraconnect.co.uk.evil.com", false],
    ["https://shop.clientsite.com", true],
    ["https://clientsite.com", false],
    ["http://localhost:8080", true],
    ["http://localhost:3000", false],
    ["ftp://terraconnect.co.uk", false],
    ["not a url", false],
    [undefined, false],
  ])("%s -> %s", (origin, expected) => {
    expect(originAllowed(origin as string | undefined, domains)).toBe(expected);
  });

  it("allows localhost only when the dev flag is on", () => {
    expect(originAllowed("http://localhost:5174", [], false)).toBe(false);
    expect(originAllowed("http://localhost:5174", [], true)).toBe(true);
  });
});
