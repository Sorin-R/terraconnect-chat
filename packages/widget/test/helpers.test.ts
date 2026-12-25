import { afterEach, describe, expect, it, vi } from "vitest";
import { formatMessage } from "../src/format";
import { storage } from "../src/storage";
import { contrastText, readableOn } from "../src/styles";
import { pageTheme } from "../src/theme";

afterEach(() => vi.restoreAllMocks());

describe("formatMessage", () => {
  it("never lets a message bring its own HTML", () => {
    const el = document.createElement("div");
    for (const attack of [
      `<img src=x onerror="alert(1)">`,
      `[x](javascript:alert(1))`,
      `[x](https://a.com/"onmouseover="alert(1))`,
      `https://a.com/"><script>alert(1)</script>`,
      `**<svg onload=alert(1)>**`,
    ]) {
      el.innerHTML = formatMessage(attack);
      expect(el.querySelectorAll("img,script,svg")).toHaveLength(0);
      for (const a of el.querySelectorAll("a")) {
        expect(a.protocol).toBe("https:");
        expect(a.getAttributeNames().sort()).toEqual(["href", "rel", "target"]);
      }
    }
  });
  it("shows bold text, links and lists", () => {
    expect(formatMessage("**Hi**\n- one")).toBe("<strong>Hi</strong><br>• one");
    expect(formatMessage("see [our site](https://a.com/x)")).toContain('<a href="https://a.com/x" target="_blank" rel="noopener noreferrer">our site</a>');
  });
});

describe("storage", () => {
  it("doesn't fail where the browser refuses localStorage", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect(storage.get("a")).toBeNull();
    expect(() => storage.set("a", "b")).not.toThrow();
  });
});

describe("colours", () => {
  it("picks text that can be read", () => {
    expect(contrastText("#ffffff")).toBe("#050517");
    expect(contrastText("#0b5fff")).toBe("#ffffff");
    expect(readableOn("#ffff00", "#ffffff")).not.toBe("#ffff00");
  });
  it("follows the page's theme", () => {
    document.documentElement.setAttribute("data-theme", "dark");
    expect(pageTheme()).toBe("dark");
    document.documentElement.setAttribute("data-theme", "light");
    expect(pageTheme()).toBe("light");
    document.documentElement.removeAttribute("data-theme");
    document.body.style.backgroundColor = "rgb(10, 10, 20)";
    expect(pageTheme()).toBe("dark");
    document.body.style.backgroundColor = "";
  });
});
