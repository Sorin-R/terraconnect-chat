import type { EVENTS, FormCardMeta, MessageDTO } from "@tc/shared";
import { io, type Socket } from "socket.io-client";
import { formatMessage } from "./format";
import { storage } from "./storage";
import { css, palette } from "./styles";
import { pageTheme } from "./theme";

type Msg = Pick<MessageDTO, "id" | "senderType" | "body" | "createdAt" | "readAt" | "meta"> & Partial<Pick<MessageDTO, "conversationId" | "clientId">>;
type FormCard = FormCardMeta;

interface Session {
  visitorToken: string;
  conversationId: string | null;
  messages: Msg[];
}

type Ack<T> = { ok: true; data: T } | { ok: false; error: string };

export interface Config {
  name: string;
  settings: { primaryColor?: string; greeting?: string; position?: "left" | "right"; title?: string; theme?: "light" | "dark" | "auto"; assistantName?: string };
}

// Written out here, checked against the shared list: importing the values would pull the whole schema library into the widget.
const EV: Omit<typeof EVENTS, "error" | "handoff"> = {
  messageSend: "message:send",
  messageNew: "message:new",
  messageRead: "message:read",
  typing: "typing",
  conversationUpdated: "conversation:updated",
  aiDelta: "ai:delta",
  aiDone: "ai:done",
  requestHuman: "human:request",
  conversationEnd: "conversation:end",
  formStatus: "form:status",
};

const REQUEST_TIMEOUT_MS = 15_000;
const ACK_TIMEOUT_MS = 10_000;
/** While the visitor types, the team hears about it at most this often; this long after the last key it stops. */
const TYPING_EVERY_MS = 3000;
const TYPING_IDLE_MS = 2500;
/** "is writing…" disappears after this long without news, in case the message that ends it got lost. */
const TYPING_SHOWN_MS = 60_000;
const RECONNECT_FIRST_MS = 2000;
const RECONNECT_MAX_MS = 60_000;

const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const isUnsent = (m: Msg) => m.id.startsWith("tmp-");

class RequestError extends Error {
  constructor(public status: number) {
    super(`chat request failed (${status})`);
  }
}

const ICON_CHAT = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3C6.5 3 2 6.9 2 11.6c0 2.6 1.4 4.9 3.6 6.5L5 22l4.2-2.3c.9.2 1.8.3 2.8.3 5.5 0 10-3.9 10-8.6S17.5 3 12 3z"/></svg>`;
const ICON_MORE = `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>`;
const ICON_MIN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>`;
const ICON_SEND = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M3 20.5l18-8.5L3 3.5v6.6l12 1.9-12 1.9z"/></svg>`;

export class TerraconnectChat {
  private root!: ShadowRoot;
  private els!: {
    panel: HTMLElement; msgs: HTMLElement; input: HTMLTextAreaElement; send: HTMLButtonElement; badge: HTMLElement; typing: HTMLElement; human: HTMLButtonElement;
    menu: HTMLElement; more: HTMLButtonElement; confirm: HTMLElement; confirmText: HTMLElement; foot: HTMLElement; ended: HTMLElement; endItem: HTMLButtonElement;
    rate: HTMLElement; rated: HTMLElement;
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
    this.token = storage.get(this.storageKey);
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
      rate: q(".rate"),
      rated: q(".rated"),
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
    q<HTMLButtonElement>(".confirm-yes").addEventListener("click", () => void this.confirmYes());
    q<HTMLButtonElement>(".confirm-no").addEventListener("click", () => this.askConfirm(null));
    q<HTMLButtonElement>(".restart").addEventListener("click", () => this.startNewChat());
    q<HTMLButtonElement>(".launcher").addEventListener("click", () => this.toggle());
    this.root.querySelectorAll<HTMLButtonElement>(".rate-btn").forEach((b) => b.addEventListener("click", () => this.rate(b.dataset.r as "good" | "bad")));
    q<HTMLButtonElement>(".close").addEventListener("click", () => this.toggle(false));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void this.resync();
    });
    this.els.send.addEventListener("click", () => void this.submit());
    this.els.human.addEventListener("click", () => void this.requestHuman());
    this.els.input.addEventListener("input", () => {
      this.fitInput();
      this.visitorTyping();
    });
    this.els.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void this.submit();
      }
    });
    // Resume a previous conversation quietly so the unread badge works before the panel opens.
    if (this.token) this.start().catch(() => {});
  }

  // ---------- Requests and the session ----------

  private async api<T>(path: string, body?: unknown, mayRenew = true): Promise<T> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.base}/widget/${this.siteKey}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: abort.signal,
      });
      if (res.status === 401 && mayRenew) {
        // The token ran out or is no longer known: get a new one and ask again.
        await this.renew();
        return await this.api<T>(path, body, false);
      }
      if (!res.ok) throw new RequestError(res.status);
      return (res.status === 204 ? undefined : await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Starts or resumes the session on the server and keeps the token it returns. */
  private async loadSession(): Promise<Session> {
    // Another tab may have started the chat since this page was opened.
    this.token ??= storage.get(this.storageKey);
    const session = await this.api<Session>("/session", { visitorToken: this.token ?? undefined, pageUrl: location.href }, false);
    this.token = session.visitorToken;
    storage.set(this.storageKey, session.visitorToken);
    return session;
  }

  private started: Promise<void> | null = null;
  private start(): Promise<void> {
    this.started ??= (async () => {
      try {
        const session = await this.loadSession();
        this.conversationId = session.conversationId;
        this.add(session.messages);
        this.render();
        this.connect();
      } catch (err) {
        this.started = null; // the next try starts over
        throw err;
      }
    })();
    return this.started;
  }

  private async renew() {
    this.catchUp(await this.loadSession());
  }

  /** Brings the window up to date with the chat as the server has it. */
  private catchUp(session: Session) {
    this.lastSync = Date.now();
    if (this.isEnded) return;
    if (this.conversationId && session.conversationId !== this.conversationId) {
      this.markEnded();
      return;
    }
    this.conversationId = session.conversationId;
    if (this.add(session.messages)) this.render();
  }

  /** Adds messages, or replaces the copy we have, in the order they were written. Returns whether anything changed. */
  private add(incoming: Msg[]): boolean {
    let changed = false;
    for (const m of incoming) {
      const known = this.messages.findIndex((x) => x.id === m.id || (!!m.clientId && x.id === `tmp-${m.clientId}`));
      if (known < 0) this.messages.push(m);
      else if (JSON.stringify(this.messages[known]) !== JSON.stringify(m)) this.messages[known] = m;
      else continue;
      changed = true;
    }
    // Messages still on their way have this computer's time, which may be wrong: they always come last.
    if (changed) this.messages.sort((a, b) => Number(isUnsent(a)) - Number(isUnsent(b)) || a.createdAt.localeCompare(b.createdAt));
    return changed;
  }

  // ---------- Live connection ----------

  private connect() {
    const socket = io(`${this.base}/visitor`, {
      transports: ["websocket", "polling"],
      auth: (send) => send({ siteKey: this.siteKey, token: this.token }),
    });
    this.socket = socket;
    socket.on(EV.conversationUpdated, (d: { conversationId: string; status: string }) => {
      if (d.conversationId === this.conversationId && d.status === "closed") this.markEnded();
    });
    socket.on(EV.messageNew, ({ message }: { message: Msg }) => {
      if (this.isEnded || (message.conversationId && !this.isCurrent(message.conversationId))) return;
      const isNew = !this.messages.some((m) => m.id === message.id);
      if (this.add([message])) this.render();
      if (isNew && message.senderType !== "visitor") {
        if (message.senderType !== "system") this.showTyping(null);
        if (this.open) this.markRead();
        else this.bump();
      }
    });
    socket.on(EV.formStatus, (d: { messageId: string; status: FormCard["status"] }) => {
      const msg = this.messages.find((m) => m.id === d.messageId);
      if (msg?.meta) {
        msg.meta.status = d.status;
        this.render();
      }
    });
    socket.on(EV.typing, (d: { isTyping: boolean; from: string }) => {
      if (this.isEnded) return;
      this.showTyping(!d.isTyping ? null : d.from === "ai" ? `${this.aiName()} is writing…` : "Typing…");
    });
    socket.on(EV.aiDelta, (d: { streamId: string; delta: string }) => {
      if (this.isEnded) return;
      const follow = this.atEnd();
      let el = this.streaming.get(d.streamId);
      if (!el) {
        el = this.bubble("them", "");
        el.dataset.raw = "";
        this.els.msgs.appendChild(el);
        this.streaming.set(d.streamId, el);
      }
      el.dataset.raw = (el.dataset.raw ?? "") + d.delta;
      el.innerHTML = formatMessage(el.dataset.raw);
      if (follow) this.scroll();
    });
    // The stored message has arrived by now, or the answer was withdrawn (messageId null): either way the preview goes.
    socket.on(EV.aiDone, (d: { streamId: string; messageId: string | null }) => {
      this.streaming.get(d.streamId)?.remove();
      this.streaming.delete(d.streamId);
      this.render();
    });
    socket.on(EV.messageRead, (d: { messageIds: string[] }) => {
      const now = new Date().toISOString();
      this.messages.forEach((m) => d.messageIds.includes(m.id) && (m.readAt = now));
      this.render();
    });
    let connectedBefore = false;
    socket.on("connect", () => {
      this.reconnectDelay = RECONNECT_FIRST_MS;
      if (connectedBefore) void this.resync(true); // back after a dropped connection: catch up on what we missed
      connectedBefore = true;
    });
    socket.on("disconnect", () => {
      // Half-written answers won't be finished on the new connection; the stored message comes with the catch-up.
      this.showTyping(null);
      this.clearStreams();
      this.reconnectLater();
    });
    socket.on("connect_error", () => this.reconnectLater());
  }

  private reconnectDelay = RECONNECT_FIRST_MS;
  private reconnectTimer: number | undefined;

  /**
   * socket.io reconnects by itself after network trouble, but not when the server refused or closed the connection
   * (an expired token, say). Then we ask for a fresh session first, waiting longer after each failure.
   */
  private reconnectLater() {
    if (!this.socket || this.socket.active) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(async () => {
      try {
        await this.renew();
        this.socket?.connect();
      } catch {
        this.reconnectLater();
      }
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  /** Whether a message belongs to the chat in the window. Before the first answer we don't know the chat's id yet. */
  private isCurrent(conversationId: string): boolean {
    return this.conversationId ? conversationId === this.conversationId : conversationId !== this.endedConversationId;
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
      await this.renew();
      if (this.open) this.markRead();
    } catch {
      /* offline: try again next time */
    }
  }

  // ---------- Typing ----------

  private typingShownTimer: number | undefined;

  private showTyping(text: string | null) {
    clearTimeout(this.typingShownTimer);
    this.els.typing.hidden = !text;
    this.els.typing.textContent = text ?? "";
    if (text) this.typingShownTimer = window.setTimeout(() => this.showTyping(null), TYPING_SHOWN_MS);
  }

  private typingSentAt = 0;
  private typingIdleTimer: number | undefined;

  private visitorTyping() {
    const now = Date.now();
    if (now - this.typingSentAt >= TYPING_EVERY_MS) {
      this.typingSentAt = now;
      this.sendTyping(true);
    }
    clearTimeout(this.typingIdleTimer);
    this.typingIdleTimer = window.setTimeout(() => this.stopTyping(), TYPING_IDLE_MS);
  }

  private stopTyping() {
    clearTimeout(this.typingIdleTimer);
    if (!this.typingSentAt) return;
    this.typingSentAt = 0;
    this.sendTyping(false);
  }

  private sendTyping(isTyping: boolean) {
    // Old news once the connection is back, so it isn't kept for later.
    if (this.socket?.connected) this.socket.emit(EV.typing, { isTyping });
  }

  private openCounted = false;
  private endedConversationId: string | null = null;

  /** Thumbs up or down for the chat that just ended (one rating per chat). */
  private rate(rating: "good" | "bad") {
    const id = this.endedConversationId;
    this.els.rate.hidden = true;
    this.els.rated.hidden = false;
    if (id) this.api("/rate", { conversationId: id, rating }).catch(() => {}); // only a rating: nothing to bother the visitor with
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
      this.scroll(); // messages drawn while the panel was closed couldn't scroll yet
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
    if (last) this.socket?.emit(EV.messageRead, { messageId: last.id });
  }

  private fitInput() {
    const { input, send } = this.els;
    send.disabled = !input.value.trim();
    input.style.height = "auto";
    if (input.value) input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  }

  /** A message that failed. The same text sent again keeps its id, so the server never stores it twice. */
  private failed: { body: string; clientId: string } | null = null;

  private async submit() {
    const { input } = this.els;
    const body = input.value.trim();
    if (!body) return;
    input.value = "";
    this.fitInput();
    this.stopTyping();
    const clientId = this.failed?.body === body ? this.failed.clientId : newId();
    this.failed = null;
    const tempId = `tmp-${clientId}`;
    this.add([{ id: tempId, senderType: "visitor", body, createdAt: new Date().toISOString(), readAt: null }]);
    this.render(true);
    try {
      await this.start();
      const sent = await this.deliver(body, clientId);
      this.messages = this.messages.filter((m) => m.id !== tempId);
      if (this.isEnded) {
        if (sent.conversationId === this.endedConversationId) return;
        this.startNewChat(); // the chat was closed at that very moment, so the message opened a new one
      }
      this.conversationId = sent.conversationId;
      this.add([sent.message]);
      this.render();
    } catch {
      this.failed = { body, clientId };
      this.messages = this.messages.filter((m) => m.id !== tempId);
      this.render();
      this.system("Your message didn't send. Please try again.");
      // Keep what they wrote, together with anything typed in the meantime.
      input.value = input.value.trim() ? `${body}\n${input.value}` : body;
      this.fitInput();
    }
  }

  private async deliver(body: string, clientId: string): Promise<{ conversationId: string; message: Msg }> {
    const ack = await this.ask<{ conversationId: string; message: Msg }>(EV.messageSend, { body, clientId });
    return ack ?? this.api("/messages", { body, clientId });
  }

  /**
   * Asks over the live connection. Returns null when there is none or no answer came, so the caller can ask again
   * with a plain request; throws when the server said no.
   */
  private async ask<T>(event: string, payload: object): Promise<T | null> {
    if (!this.socket?.connected) return null;
    let ack: Ack<T>;
    try {
      ack = (await this.socket.timeout(ACK_TIMEOUT_MS).emitWithAck(event, payload)) as Ack<T>;
    } catch {
      return null;
    }
    if (!ack.ok) throw new Error(ack.error);
    return ack.data;
  }

  private async requestHuman() {
    const button = this.els.human;
    button.disabled = true;
    try {
      await this.start();
      if (!this.messages.length) {
        this.els.input.value = "I'd like to talk to a person, please.";
        await this.submit();
        return;
      }
      if (!(await this.ask(EV.requestHuman, {}))) await this.api("/human", {});
      button.hidden = true;
    } catch {
      this.system("That didn't go through. Please try again.");
    } finally {
      button.disabled = false;
    }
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
    if (!(await this.ask(EV.conversationEnd, {}))) await this.api("/end", {});
    this.markEnded();
  }

  /** The chat ended (by the visitor, the team or for inactivity): the old messages are cleared from the window. */
  private markEnded() {
    if (this.isEnded) return; // the news comes twice: with the answer to "End chat" and as an event
    this.isEnded = true;
    this.endedConversationId = this.conversationId;
    this.conversationId = null;
    this.messages = [];
    this.clearStreams();
    this.els.rate.hidden = !this.endedConversationId;
    this.els.rated.hidden = true;
    this.showTyping(null);
    this.render();
  }

  private clearStreams() {
    this.streaming.forEach((el) => el.remove());
    this.streaming.clear();
  }

  private startNewChat() {
    this.isEnded = false;
    this.conversationId = null;
    this.messages = [];
    this.clearStreams();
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

  private render(toEnd = false) {
    const m = this.els.msgs;
    const readingFrom = this.atEnd() ? null : m.scrollTop;
    m.innerHTML = "";
    const greeting = this.config.settings.greeting || "Hi! How can we help you today?";
    if (!this.isEnded) m.appendChild(this.bubble("them", formatMessage(greeting)));
    let lastWho = "";
    for (const msg of this.messages) {
      if (msg.meta?.kind === "form") {
        m.appendChild(this.formCard(msg.meta));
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
      meta.textContent = msg.senderType === "visitor" ? `${time} ${isUnsent(msg) ? "·" : msg.readAt ? "✓✓" : "✓"}` : time;
      el.appendChild(meta);
      m.appendChild(el);
    }
    for (const el of this.streaming.values()) m.appendChild(el);
    this.els.foot.hidden = this.isEnded;
    this.els.human.hidden = this.isEnded || this.els.human.hidden;
    this.els.ended.classList.toggle("open", this.isEnded);
    if (toEnd || readingFrom === null) this.scroll();
    else m.scrollTop = readingFrom; // the visitor scrolled up to read something: stay there
  }

  /** Cards whose button was pressed and that wait for the server. Kept apart, because a new message redraws them. */
  private busyCards = new Map<string, "send" | "edit">();

  private async act(card: FormCard, what: "send" | "edit") {
    if (this.busyCards.has(card.submissionId)) return;
    this.busyCards.set(card.submissionId, what);
    this.render();
    let failed = false;
    try {
      const res = await this.api<{ status: FormCard["status"]; message?: Msg }>(`/forms/${card.submissionId}/${what}`, {});
      const current = this.messages.find((m) => m.meta?.submissionId === card.submissionId)?.meta;
      if (current) current.status = res.status;
      if (res.message && !this.isEnded) this.add([res.message]);
    } catch {
      failed = true;
    }
    this.busyCards.delete(card.submissionId);
    this.render();
    if (failed) this.system("That didn't go through. Please try again.");
  }

  /** The summary of a request the assistant prepared. Nothing is sent until the visitor presses Send request. */
  private formCard(card: FormCard): HTMLElement {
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
      const busy = this.busyCards.get(card.submissionId);
      send.disabled = edit.disabled = !!busy;
      if (busy === "send") send.textContent = "Sending…";
      send.addEventListener("click", () => void this.act(card, "send"));
      edit.addEventListener("click", () => void this.act(card, "edit"));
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
    return el;
  }

  /** Whether the newest message is in view (or nearly). */
  private atEnd(): boolean {
    const m = this.els.msgs;
    return m.scrollHeight - m.scrollTop - m.clientHeight < 80;
  }

  private scroll() {
    this.els.msgs.scrollTop = this.els.msgs.scrollHeight;
  }
}
