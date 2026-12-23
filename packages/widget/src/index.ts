import { io, type Socket } from "socket.io-client";
import { css, palette } from "./styles";
import { formatMessage } from "./format";

interface Msg {
  id: string;
  senderType: "visitor" | "agent" | "ai" | "system";
  body: string;
  createdAt: string;
  readAt: string | null;
  meta?: FormCard | null;
}
interface FormCard {
  kind: "form";
  submissionId: string;
  formName: string;
  status: "draft" | "queued" | "sent" | "failed" | "cancelled";
  rows: { label: string; value: string }[];
  visitorCopy: boolean;
}
interface Config {
  name: string;
  settings: { primaryColor?: string; greeting?: string; position?: "left" | "right"; title?: string; theme?: "light" | "dark" | "auto"; assistantName?: string };
}

const EV = { send: "message:send", new: "message:new", read: "message:read", typing: "typing", delta: "ai:delta", done: "ai:done", human: "human:request", end: "conversation:end", updated: "conversation:updated", form: "form:status" };
const ICON_CHAT = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3C6.5 3 2 6.9 2 11.6c0 2.6 1.4 4.9 3.6 6.5L5 22l4.2-2.3c.9.2 1.8.3 2.8.3 5.5 0 10-3.9 10-8.6S17.5 3 12 3z"/></svg>`;
const ICON_MORE = `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>`;
const ICON_MIN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>`;
const ICON_SEND = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M3 20.5l18-8.5L3 3.5v6.6l12 1.9-12 1.9z"/></svg>`;

function currentScript(): HTMLScriptElement | null {
  return (document.currentScript as HTMLScriptElement | null) ?? document.querySelector<HTMLScriptElement>("script[data-site][src*='widget.js']");
}

class TerraconnectChat {
  private root!: ShadowRoot;
  private els!: {
    panel: HTMLElement; msgs: HTMLElement; input: HTMLTextAreaElement; send: HTMLButtonElement; badge: HTMLElement; typing: HTMLElement; human: HTMLButtonElement;
    menu: HTMLElement; more: HTMLButtonElement; confirm: HTMLElement; confirmText: HTMLElement; foot: HTMLElement; ended: HTMLElement; endItem: HTMLButtonElement;
  };
  private conversationId: string | null = null;
  /** The chat was ended (by the visitor or the team): the composer is replaced by "Start a new chat". */
  private isEnded = false;
  private pendingConfirm: "end" | "new" | null = null;
  private socket: Socket | null = null;
  private token: string | null;
  private messages: Msg[] = [];
  private streaming = new Map<string, HTMLElement>();
  private unread = 0;
  private open = false;
  private storageKey: string;

  constructor(private base: string, private siteKey: string, private config: Config) {
    this.storageKey = `tc_chat_${siteKey}`;
    this.token = localStorage.getItem(this.storageKey);
  }

  mount() {
    const host = document.createElement("div");
    host.id = "terraconnect-chat";
    document.body.appendChild(host);
    this.root = host.attachShadow({ mode: "open" });
    const s = this.config.settings;
    const color = /^#[0-9a-f]{6}$/i.test(s.primaryColor ?? "") ? s.primaryColor! : "#0b5fff";
    const style = document.createElement("style");
    const paint = (theme: "light" | "dark") => {
      const next = css(palette(color, theme), s.position === "left");
      if (style.textContent !== next) style.textContent = next;
    };
    if (s.theme === "auto") {
      paint(pageTheme());
      // Follow the site's light/dark switch and the OS setting while the page is open.
      const update = () => paint(pageTheme());
      const watch = new MutationObserver(update);
      for (const el of [document.documentElement, document.body]) {
        watch.observe(el, { attributes: true, attributeFilter: ["data-theme", "data-bs-theme", "data-mode", "class", "style"] });
      }
      window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", update);
    } else {
      paint(s.theme === "dark" ? "dark" : "light");
    }
    this.root.appendChild(style);

    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <button class="launcher" aria-label="Open chat">${ICON_CHAT}<span class="badge"></span></button>
      <div class="panel" role="dialog" aria-label="Chat">
        <div class="head"><div><div class="title"></div><div class="sub">We usually reply in a few minutes</div></div><span style="flex:1"></span>
          <button class="icon more" aria-label="Chat options" aria-haspopup="menu" aria-expanded="false" title="Options">${ICON_MORE}</button>
          <button class="icon close" aria-label="Minimise chat" title="Minimise">${ICON_MIN}</button>
          <div class="menu" role="menu">
            <button role="menuitem" class="new-item">Start a new chat</button>
            <button role="menuitem" class="end-item danger">End chat</button>
            <a role="menuitem" class="src" href="https://github.com/Sorin-R/terraconnect-chat" target="_blank" rel="noopener">Powered by Terraconnect Chat (open source)</a>
          </div></div>
        <div class="confirm" role="alertdialog"><span class="confirm-text"></span>
          <button class="btn confirm-yes">Yes</button><button class="btn ghost confirm-no">Cancel</button></div>
        <div class="msgs" aria-live="polite"></div>
        <div class="typing" hidden></div>
        <button class="human">Talk to a person</button>
        <div class="ended"><div>This chat has ended. Thanks for talking to us!</div><div class="rate"><span>How was this chat?</span><button class="rate-btn" data-r="good" aria-label="Good">👍</button><button class="rate-btn" data-r="bad" aria-label="Bad">👎</button></div><div class="rated" hidden>Thanks for your feedback!</div><button class="btn restart">Start a new chat</button></div>
        <div class="foot"><textarea rows="1" placeholder="Type your message…" aria-label="Message" maxlength="4000"></textarea>
          <button class="send" aria-label="Send" disabled>${ICON_SEND}</button></div>
        <div class="note">Replies may be written by an AI assistant. Chats are stored to help you.</div>
      </div>`;
    this.root.appendChild(wrap);
    const q = <T extends Element>(sel: string) => wrap.querySelector(sel) as T;
    q<HTMLElement>(".title").textContent = s.title || "Chat with us";
    this.els = {
      panel: q(".panel"),
      msgs: q(".msgs"),
      input: q("textarea"),
      send: q(".send"),
      badge: q(".badge"),
      typing: q(".typing"),
      human: q(".human"),
      menu: q(".menu"),
      more: q(".more"),
      confirm: q(".confirm"),
      confirmText: q(".confirm-text"),
      foot: q(".foot"),
      ended: q(".ended"),
      endItem: q(".end-item"),
    };
    this.els.more.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showMenu(!this.els.menu.classList.contains("open"));
    });
    this.root.addEventListener("click", (e) => {
      if (!this.els.menu.contains(e.target as Node)) this.showMenu(false);
    });
    q<HTMLButtonElement>(".new-item").addEventListener("click", () => {
      this.showMenu(false);
      if (this.hasActiveChat()) this.askConfirm("new");
      else this.startNewChat();
    });
    this.els.endItem.addEventListener("click", () => {
      this.showMenu(false);
      this.askConfirm("end");
    });
    q<HTMLButtonElement>(".confirm-yes").addEventListener("click", () => this.confirmYes());
    q<HTMLButtonElement>(".confirm-no").addEventListener("click", () => this.askConfirm(null));
    q<HTMLButtonElement>(".restart").addEventListener("click", () => this.startNewChat());
    q<HTMLButtonElement>(".launcher").addEventListener("click", () => this.toggle());
    this.root.querySelectorAll<HTMLButtonElement>(".rate-btn").forEach((b) => b.addEventListener("click", () => this.rate(b.dataset.r as "good" | "bad")));
    q<HTMLButtonElement>(".close").addEventListener("click", () => this.toggle(false));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void this.resync();
    });
    this.els.send.addEventListener("click", () => this.submit());
    this.els.human.addEventListener("click", () => this.requestHuman());
    let typingTimer: number | undefined;
    this.els.input.addEventListener("input", () => {
      this.els.send.disabled = !this.els.input.value.trim();
      this.els.input.style.height = "auto";
      this.els.input.style.height = `${Math.min(this.els.input.scrollHeight, 120)}px`;
      this.socket?.emit(EV.typing, { isTyping: true });
      clearTimeout(typingTimer);
      typingTimer = window.setTimeout(() => this.socket?.emit(EV.typing, { isTyping: false }), 2500);
    });
    this.els.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.submit();
      }
    });
    // Resume a previous conversation quietly so the unread badge works before the panel opens.
    if (this.token) this.start().catch(() => {});
  }

  private async api<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base}/widget/${this.siteKey}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`chat request failed (${res.status})`);
    return res.json();
  }

  private started: Promise<void> | null = null;
  private start(): Promise<void> {
    this.started ??= (async () => {
      const session = await this.api<{ visitorToken: string; conversationId: string | null; messages: Msg[] }>("/session", {
        visitorToken: this.token ?? undefined,
        pageUrl: location.href,
      });
      this.token = session.visitorToken;
      localStorage.setItem(this.storageKey, this.token);
      this.conversationId = session.conversationId;
      this.messages = session.messages;
      this.render();
      this.connect();
    })();
    this.started.catch(() => (this.started = null));
    return this.started;
  }

  private connect() {
    this.socket = io(`${this.base}/visitor`, { transports: ["websocket", "polling"], auth: { siteKey: this.siteKey, token: this.token } });
    this.socket.on(EV.updated, (d: { conversationId: string; status: string }) => {
      if (d.conversationId !== this.conversationId) return;
      if (d.status === "closed" && !this.isEnded) this.markEnded();
    });
    this.socket.on(EV.new, ({ message }: { message: Msg & { conversationId?: string } }) => {
      if (this.isEnded || (message.conversationId && this.conversationId && message.conversationId !== this.conversationId)) return;
      if (this.messages.some((m) => m.id === message.id)) return;
      this.messages.push(message);
      this.render();
      if (message.senderType !== "visitor") {
        if (this.open) this.markRead();
        else this.bump();
      }
    });
    this.socket.on(EV.form, (d: { messageId: string; status: FormCard["status"] }) => {
      const msg = this.messages.find((m) => m.id === d.messageId);
      if (msg?.meta) {
        msg.meta.status = d.status;
        this.render();
      }
    });
    this.socket.on(EV.typing, (d: { isTyping: boolean; from: string }) => {
      this.els.typing.hidden = !d.isTyping;
      this.els.typing.textContent = d.from === "ai" ? `${this.aiName()} is writing…` : "Typing…";
    });
    this.socket.on(EV.delta, (d: { streamId: string; delta: string }) => {
      let el = this.streaming.get(d.streamId);
      if (!el) {
        el = this.bubble("them", "");
        el.dataset.raw = "";
        this.els.msgs.appendChild(el);
        this.streaming.set(d.streamId, el);
      }
      el.dataset.raw = (el.dataset.raw ?? "") + d.delta;
      el.innerHTML = formatMessage(el.dataset.raw);
      this.scroll();
    });
    this.socket.on(EV.done, (d: { streamId: string }) => {
      this.streaming.get(d.streamId)?.remove();
      this.streaming.delete(d.streamId);
      this.render();
    });
    this.socket.on(EV.read, (d: { messageIds: string[] }) => {
      const now = new Date().toISOString();
      this.messages.forEach((m) => d.messageIds.includes(m.id) && (m.readAt = now));
      this.render();
    });
    let connectedBefore = false;
    this.socket.on("connect", () => {
      if (connectedBefore) void this.resync(true); // back after a dropped connection: catch up on what we missed
      connectedBefore = true;
    });
    this.socket.on("connect_error", () => {
      /* socket.io retries on its own */
    });
  }

  private lastSync = Date.now();

  /**
   * Checks the chat against the server, e.g. when the tab comes back after a while. If the chat was closed
   * meanwhile (say for inactivity while the computer slept), it is cleared; otherwise missed messages are added.
   */
  private async resync(force = false) {
    if (!this.started || this.isEnded || !this.conversationId) return;
    if (!force && Date.now() - this.lastSync < 30_000) return;
    this.lastSync = Date.now();
    try {
      const s = await this.api<{ conversationId: string | null; messages: Msg[] }>("/session", {
        visitorToken: this.token ?? undefined,
        pageUrl: location.href,
      });
      if (this.isEnded || !this.conversationId) return;
      if (s.conversationId !== this.conversationId) {
        this.markEnded();
        return;
      }
      const missed = s.messages.filter((m) => !this.messages.some((x) => x.id === m.id));
      if (missed.length) {
        this.messages.push(...missed);
        this.messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        this.render();
      }
    } catch {
      /* offline: try again next time */
    }
  }

  private openCounted = false;
  private endedConversationId: string | null = null;

  /** Thumbs up or down for the chat that just ended (one rating per chat). */
  private rate(rating: "good" | "bad") {
    const id = this.endedConversationId;
    const rate = this.root.querySelector<HTMLElement>(".rate")!;
    const done = this.root.querySelector<HTMLElement>(".rated")!;
    rate.hidden = true;
    done.hidden = false;
    if (id) this.api("/rate", { conversationId: id, rating }).catch(() => {});
  }

  private toggle(force?: boolean) {
    this.open = force ?? !this.open;
    this.els.panel.classList.toggle("open", this.open);
    if (this.open && !this.openCounted) {
      this.openCounted = true;
      fetch(`${this.base}/widget/${this.siteKey}/open`, { method: "POST" }).catch(() => {});
    }
    if (this.open) {
      this.unread = 0;
      this.els.badge.style.display = "none";
      this.start().then(() => this.markRead()).catch(() => this.renderError());
      void this.resync();
      setTimeout(() => this.els.input.focus(), 50);
    }
  }

  private bump() {
    this.unread++;
    this.els.badge.textContent = String(this.unread);
    this.els.badge.style.display = "flex";
  }

  private markRead() {
    const last = [...this.messages].reverse().find((m) => m.senderType !== "visitor" && !m.readAt);
    if (last) this.socket?.emit(EV.read, { messageId: last.id });
  }

  private async submit() {
    const body = this.els.input.value.trim();
    if (!body) return;
    this.els.input.value = "";
    this.els.send.disabled = true;
    this.els.input.style.height = "auto";
    await this.start();
    const clientId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const temp: Msg = { id: `tmp-${clientId}`, senderType: "visitor", body, createdAt: new Date().toISOString(), readAt: null };
    this.messages.push(temp);
    this.render();
    const replace = (m: Msg) => {
      this.messages = this.messages.filter((x) => x.id !== temp.id && x.id !== m.id);
      this.messages.push(m);
      this.render();
    };
    try {
      if (this.socket?.connected) {
        const ack = await this.socket.timeout(10_000).emitWithAck(EV.send, { body, clientId });
        if (!ack.ok) throw new Error(ack.error);
        this.conversationId = ack.data.conversationId;
        replace(ack.data.message);
      } else {
        const res = await this.api<{ conversationId: string; message: Msg }>("/messages", { body, clientId });
        this.conversationId = res.conversationId;
        replace(res.message);
      }
    } catch {
      this.messages = this.messages.filter((x) => x.id !== temp.id);
      this.render();
      this.system("Your message didn't send. Please try again.");
      this.els.input.value = body;
      this.els.send.disabled = false;
    }
  }

  private async requestHuman() {
    await this.start();
    if (!this.messages.length) {
      this.els.input.value = "I'd like to talk to a person, please.";
      return this.submit();
    }
    await this.socket?.emitWithAck(EV.human, {}).catch(() => {});
    this.els.human.hidden = true;
  }

  private aiName() {
    return this.config.settings.assistantName?.trim() || "Assistant";
  }

  private hasActiveChat() {
    return !this.isEnded && this.messages.some((m) => m.senderType === "visitor");
  }

  private showMenu(open: boolean) {
    this.els.menu.classList.toggle("open", open);
    this.els.more.setAttribute("aria-expanded", String(open));
    this.els.endItem.hidden = !this.hasActiveChat();
  }

  private askConfirm(kind: "end" | "new" | null) {
    this.pendingConfirm = kind;
    this.els.confirm.classList.toggle("open", !!kind);
    this.els.confirmText.textContent =
      kind === "end" ? "End this chat? You can start a new one any time." : "Start a new chat? This ends the current one.";
  }

  private async confirmYes() {
    const kind = this.pendingConfirm;
    this.askConfirm(null);
    try {
      await this.endChat();
    } catch {
      return this.system("Couldn't end the chat. Please try again.");
    }
    if (kind === "new") this.startNewChat();
  }

  private async endChat() {
    if (this.socket?.connected) {
      const ack = await this.socket.timeout(10_000).emitWithAck(EV.end, {});
      if (!ack.ok) throw new Error(ack.error);
    } else {
      await this.api("/end", {});
    }
    this.markEnded();
  }

  /** The chat ended (by the visitor, the team or for inactivity): the old messages are cleared from the window. */
  private markEnded() {
    this.isEnded = true;
    this.endedConversationId = this.conversationId;
    this.conversationId = null;
    this.messages = [];
    this.streaming.forEach((el) => el.remove());
    this.streaming.clear();
    const rate = this.root.querySelector<HTMLElement>(".rate");
    if (rate) rate.hidden = !this.endedConversationId;
    this.root.querySelector<HTMLElement>(".rated")!.hidden = true;
    this.els.typing.hidden = true;
    this.render();
  }

  private startNewChat() {
    this.isEnded = false;
    this.conversationId = null;
    this.messages = [];
    this.streaming.forEach((el) => el.remove());
    this.streaming.clear();
    this.els.human.hidden = false;
    this.render();
    setTimeout(() => this.els.input.focus(), 50);
  }

  private bubble(cls: string, html: string) {
    const el = document.createElement("div");
    el.className = `b ${cls}`;
    el.innerHTML = html;
    return el;
  }

  private system(text: string) {
    this.els.msgs.appendChild(this.bubble("sys", formatMessage(text)));
    this.scroll();
  }

  private renderError() {
    this.system("Chat is unavailable right now. Please try again later.");
  }

  private render() {
    const m = this.els.msgs;
    m.innerHTML = "";
    const greeting = this.config.settings.greeting || "Hi! How can we help you today?";
    if (!this.isEnded) m.appendChild(this.bubble("them", formatMessage(greeting)));
    let lastWho = "";
    for (const msg of this.messages) {
      if (msg.meta?.kind === "form") {
        m.appendChild(this.formCard(msg, msg.meta));
        lastWho = "";
        continue;
      }
      if (msg.senderType === "system") {
        const text = msg.body === "The visitor ended the chat." ? "You ended the chat." : msg.body;
        m.appendChild(this.bubble("sys", formatMessage(text)));
        continue;
      }
      const who = msg.senderType === "agent" ? "Team" : msg.senderType === "ai" ? this.aiName() : "";
      if (who && who !== lastWho) {
        const label = document.createElement("div");
        label.className = "who";
        label.textContent = who;
        m.appendChild(label);
      }
      lastWho = who;
      const el = this.bubble(msg.senderType === "visitor" ? "me" : "them", formatMessage(msg.body));
      const meta = document.createElement("div");
      meta.className = "meta";
      const time = new Date(msg.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      meta.textContent = msg.senderType === "visitor" ? `${time} ${msg.id.startsWith("tmp-") ? "·" : msg.readAt ? "✓✓" : "✓"}` : time;
      el.appendChild(meta);
      m.appendChild(el);
    }
    for (const el of this.streaming.values()) m.appendChild(el);
    this.els.foot.hidden = this.isEnded;
    this.els.human.hidden = this.isEnded || this.els.human.hidden;
    this.els.ended.classList.toggle("open", this.isEnded);
    this.scroll();
  }

  /** The summary of a request the assistant prepared. Nothing is sent until the visitor presses Send request. */
  private formCard(msg: Msg, card: FormCard): HTMLElement {
    const el = document.createElement("div");
    el.className = `card${card.status === "cancelled" ? " closed" : ""}`;
    const h = document.createElement("h4");
    h.textContent = `Your ${card.formName.toLowerCase()}`;
    const dl = document.createElement("dl");
    for (const r of card.rows) {
      const dt = document.createElement("dt");
      dt.textContent = r.label;
      const dd = document.createElement("dd");
      dd.textContent = r.value;
      dl.append(dt, dd);
    }
    el.append(h, dl);
    if (card.status === "draft" && !this.isEnded) {
      const actions = document.createElement("div");
      actions.className = "actions";
      const send = document.createElement("button");
      send.className = "btn";
      send.textContent = "Send request";
      const edit = document.createElement("button");
      edit.className = "btn ghost";
      edit.textContent = "Edit";
      const act = async (what: "send" | "edit") => {
        send.disabled = edit.disabled = true;
        send.textContent = what === "send" ? "Sending…" : send.textContent;
        try {
          const res = await this.api<{ status: FormCard["status"]; message?: Msg }>(`/forms/${card.submissionId}/${what}`, {});
          card.status = res.status;
          if (res.message && !this.messages.some((x) => x.id === res.message!.id)) this.messages.push(res.message);
        } catch {
          this.system("That didn't go through. Please try again.");
          send.disabled = edit.disabled = false;
          send.textContent = "Send request";
          return;
        }
        this.render();
      };
      send.addEventListener("click", () => act("send"));
      edit.addEventListener("click", () => act("edit"));
      actions.append(send, edit);
      const small = document.createElement("div");
      small.className = "small";
      small.textContent = `Pressing Send request emails these details to our team${card.visitorCopy ? ", with a copy to you" : ""}.`;
      el.append(actions, small);
    } else {
      const state = document.createElement("div");
      state.className = "state";
      state.textContent = card.status === "cancelled" ? "Not sent" : card.status === "draft" ? "Not sent" : "✓ Sent";
      el.append(state);
    }
    void msg;
    return el;
  }

  private scroll() {
    this.els.msgs.scrollTop = this.els.msgs.scrollHeight;
  }
}

(async () => {
  const w = window as unknown as { __terraconnectChat?: boolean };
  if (w.__terraconnectChat) return;
  w.__terraconnectChat = true;
  const script = currentScript();
  const siteKey = script?.dataset.site;
  if (!script || !siteKey) return console.warn("[Terraconnect Chat] missing data-site on the script tag");
  const base = new URL(script.src).origin;
  const ready = () =>
    fetch(`${base}/widget/${siteKey}/config`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`config ${r.status}`))))
      .then((config: Config) => new TerraconnectChat(base, siteKey, config).mount())
      .catch((err) => console.warn("[Terraconnect Chat] not loaded:", err.message));
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready, { once: true });
  else ready();
})();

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
