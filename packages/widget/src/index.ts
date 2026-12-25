import { TerraconnectChat, type Config } from "./chat";

function currentScript(): HTMLScriptElement | null {
  const running = document.currentScript;
  return running instanceof HTMLScriptElement ? running : document.querySelector<HTMLScriptElement>("script[data-site][src*='widget.js']");
}

function boot(): void {
  const w = window as Window & { __terraconnectChat?: boolean };
  if (w.__terraconnectChat) return;
  w.__terraconnectChat = true;
  const script = currentScript();
  const siteKey = script?.dataset.site;
  if (!script || !siteKey) {
    console.warn("[Terraconnect Chat] missing data-site on the script tag");
    return;
  }
  const base = new URL(script.src).origin;
  const load = async () => {
    try {
      const res = await fetch(`${base}/widget/${siteKey}/config`);
      if (!res.ok) throw new Error(`config ${res.status}`);
      new TerraconnectChat(base, siteKey, (await res.json()) as Config).mount();
    } catch (err) {
      console.warn("[Terraconnect Chat] not loaded:", err instanceof Error ? err.message : err);
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => void load(), { once: true });
  else void load();
}

boot();
