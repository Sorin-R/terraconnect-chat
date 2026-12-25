/**
 * The host page's light/dark mode, for theme "auto": an explicit attribute or class first
 * (data-theme, data-bs-theme, data-mode, or a "dark"/"light" class on html or body), then the page's
 * declared color-scheme, then how dark its background actually is, then the visitor's OS setting.
 */
export function pageTheme(doc: Document = document, win: Window = window): "light" | "dark" {
  for (const el of [doc.documentElement, doc.body]) {
    if (!el) continue;
    for (const a of ["data-theme", "data-bs-theme", "data-mode"]) {
      const v = el.getAttribute(a)?.toLowerCase() ?? "";
      if (v.includes("dark")) return "dark";
      if (v.includes("light")) return "light";
    }
    if (el.classList.contains("dark") || el.classList.contains("dark-mode") || el.classList.contains("theme-dark")) return "dark";
    if (el.classList.contains("light") || el.classList.contains("light-mode") || el.classList.contains("theme-light")) return "light";
  }
  const scheme = win.getComputedStyle(doc.documentElement).colorScheme?.trim();
  if (scheme === "dark") return "dark";
  if (scheme === "light") return "light";
  for (const el of [doc.body, doc.documentElement]) {
    if (!el) continue;
    const lum = luminance(win.getComputedStyle(el).backgroundColor);
    if (lum !== null) return lum < 0.4 ? "dark" : "light";
  }
  return win.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** 0 (black) to 1 (white) for an opaque rgb()/rgba() colour; null when transparent or unreadable. */
function luminance(color: string): number | null {
  const m = color.match(/rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+%?))?/);
  if (!m) return null;
  const alpha = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  if (alpha < 0.5) return null;
  const [r, g, b] = [m[1], m[2], m[3]].map((x) => Number(x) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
