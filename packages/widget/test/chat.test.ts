import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerraconnectChat } from "../src/chat";

/** A stand-in for the socket.io client: the test plays the server. */
class FakeSocket {
  connected = false;
  active = true;
  sent: { event: string; data: unknown }[] = [];
  answer: (event: string, data: unknown) => unknown = () => ({ ok: true, data: {} });
  connect = vi.fn();
  private handlers = new Map<string, ((d?: unknown) => void)[]>();
  on(event: string, fn: (d?: unknown) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }
  emit(event: string, data: unknown) {
    this.sent.push({ event, data });
  }
  timeout() {
    return {
      emitWithAck: async (event: string, data: unknown) => {
        this.emit(event, data);
        return this.answer(event, data);
      },
    };
  }
  /** Something arrives from the server. */
  receive(event: string, data?: unknown) {
    if (event === "connect") this.connected = true;
    if (event === "disconnect") this.connected = false;
    this.handlers.get(event)?.forEach((fn) => fn(data));
  }
  of = (event: string) => this.sent.filter((s) => s.event === event);
}

let socket: FakeSocket;
let auth: (cb: (data: unknown) => void) => void;
vi.mock("socket.io-client", () => ({
  io: (_url: string, opts: { auth: typeof auth }) => {
    auth = opts.auth;
    return socket;
  },
}));

type Handler = (body: Record<string, unknown>, init: RequestInit) => { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>;
let routes: Record<string, Handler>;
let requests: { path: string; body: Record<string, unknown>; token: string | undefined }[];

let n = 0;
const message = (senderType: string, body: string, extra: object = {}) => ({
  id: `m${++n}`,
  conversationId: "c1",
  senderType,
  body,
  clientId: null,
  createdAt: new Date(1_750_000_000_000 + n * 1000).toISOString(),
  readAt: null,
  ...extra,
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const root = () => document.querySelector("#terraconnect-chat")!.shadowRoot!;
const $ = <T extends HTMLElement>(sel: string) => root().querySelector<T>(sel)!;
const shown = () => [...root().querySelectorAll(".msgs .b")].map((el) => (el.firstChild?.textContent ?? "").trim());
const click = async (sel: string) => {
  $(sel).click();
  await settle();
};
async function type(text: string, send = true) {
  const input = $<HTMLTextAreaElement>("textarea");
  input.value = text;
  input.dispatchEvent(new Event("input"));
  if (send) input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  await settle();
}

async function openChat(live = true) {
  new TerraconnectChat("https://chat.test", "tc_key", { name: "Site", settings: { greeting: "Hello!", assistantName: "Robin" } }).mount();
  await click(".launcher");
  if (live) socket.receive("connect");
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  socket = new FakeSocket();
  requests = [];
  routes = {
    "/session": () => ({ body: { visitorToken: "token-1", conversationId: null, messages: [] } }),
    "/messages": (b) => ({ body: { conversationId: "c1", message: message("visitor", String(b.body), { clientId: b.clientId }) } }),
    "/open": () => ({ status: 204 }),
    "/human": () => ({ body: { status: "waiting_human" } }),
    "/end": () => ({ body: { conversationId: "c1" } }),
    "/rate": () => ({ status: 204 }),
  };
  socket.answer = (event, data) => {
    const d = data as { body: string; clientId: string };
    return event === "message:send" ? { ok: true, data: { conversationId: "c1", message: message("visitor", d.body, { clientId: d.clientId }) } } : { ok: true, data: { conversationId: "c1" } };
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname.replace("/widget/tc_key", "");
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    requests.push({ path, body, token: (init.headers as Record<string, string> | undefined)?.authorization });
    const answer = routes[path];
    const res = answer ? await answer(body, init) : { status: 404, body: undefined };
    return { ok: (res.status ?? 200) < 400, status: res.status ?? 200, json: async () => res.body };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("sending", () => {
  it("shows the message at once and stores it once, also when it arrives as an event before the answer", async () => {
    await openChat();
    socket.answer = (_e, data) => {
      const d = data as { body: string; clientId: string };
      const stored = message("visitor", d.body, { clientId: d.clientId });
      socket.receive("message:new", { message: stored });
      expect(shown()).toEqual(["Hello!", "Hi there"]);
      return { ok: true, data: { conversationId: "c1", message: stored } };
    };
    await type("Hi there");
    expect(shown()).toEqual(["Hello!", "Hi there"]);
    expect(localStorage.getItem("tc_chat_tc_key")).toBe("token-1");
  });

  it("keeps the text when the chat can't be reached, and sends it after a second try", async () => {
    routes["/session"] = () => Promise.reject(new TypeError("offline"));
    await openChat(false);
    await type("Is anybody there?");
    expect($<HTMLTextAreaElement>("textarea").value).toBe("Is anybody there?");
    expect(shown().at(-1)).toContain("didn't send");

    routes["/session"] = () => ({ body: { visitorToken: "token-1", conversationId: null, messages: [] } });
    await type("Is anybody there?");
    expect($<HTMLTextAreaElement>("textarea").value).toBe("");
    expect(shown()).toEqual(["Hello!", "Is anybody there?"]);
  });

  it("asks again with a plain request and the same id when the live connection doesn't answer", async () => {
    await openChat();
    socket.answer = () => Promise.reject(new Error("operation has timed out"));
    await type("Hello?");
    const viaSocket = socket.of("message:send")[0]!.data as { clientId: string };
    expect(requests.find((r) => r.path === "/messages")!.body.clientId).toBe(viaSocket.clientId);
    expect(shown()).toEqual(["Hello!", "Hello?"]);
  });

  it("a repeated message after a failure keeps its id, a different one gets its own", async () => {
    await openChat();
    socket.answer = () => ({ ok: false, error: "Server error" });
    await type("One");
    await type("One");
    await type("Two");
    const ids = socket.of("message:send").map((s) => (s.data as { clientId: string }).clientId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("gets a new token when the old one has run out", async () => {
    await openChat(false);
    let first = true;
    const send = routes["/messages"]!;
    routes["/messages"] = (b, i) => (first ? ((first = false), { status: 401 }) : send(b, i));
    routes["/session"] = () => ({ body: { visitorToken: "token-2", conversationId: null, messages: [] } });
    await type("Hi");
    expect(requests.filter((r) => r.path === "/messages").map((r) => r.token)).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(localStorage.getItem("tc_chat_tc_key")).toBe("token-2");
  });

  it("tells the team about typing now and then, not on every key", async () => {
    await openChat();
    for (let i = 0; i < 20; i++) {
      await type("x".repeat(i + 1), false);
      vi.advanceTimersByTime(200);
    }
    expect(socket.of("typing").map((s) => s.data)).toEqual([{ isTyping: true }, { isTyping: true }]);
    vi.advanceTimersByTime(5000);
    expect(socket.of("typing").at(-1)!.data).toEqual({ isTyping: false });
  });
});

describe("AI answers", () => {
  it("streams an answer, then shows the stored message in its place", async () => {
    await openChat();
    await type("Hi");
    socket.receive("typing", { isTyping: true, from: "ai" });
    expect($(".typing").textContent).toBe("Robin is writing…");
    socket.receive("ai:delta", { streamId: "s1", delta: "Hello " });
    socket.receive("ai:delta", { streamId: "s1", delta: "you" });
    expect(shown()).toEqual(["Hello!", "Hi", "Hello you"]);
    socket.receive("typing", { isTyping: false, from: "ai" });
    socket.receive("message:new", { message: message("ai", "Hello you.") });
    socket.receive("ai:done", { streamId: "s1", messageId: "x" });
    expect(shown()).toEqual(["Hello!", "Hi", "Hello you."]);
    expect($(".typing").hidden).toBe(true);
  });

  it("removes a withdrawn answer, and a half one when the connection drops", async () => {
    await openChat();
    await type("Hi");
    socket.receive("ai:delta", { streamId: "s1", delta: "Half" });
    socket.receive("ai:done", { streamId: "s1", messageId: null });
    expect(shown()).toEqual(["Hello!", "Hi"]);
    socket.receive("typing", { isTyping: true, from: "ai" });
    socket.receive("ai:delta", { streamId: "s2", delta: "Another half" });
    socket.receive("disconnect");
    expect(shown()).toEqual(["Hello!", "Hi"]);
    expect($(".typing").hidden).toBe(true);
  });

  it("doesn't show 'is writing' for ever", async () => {
    await openChat();
    socket.receive("typing", { isTyping: true, from: "ai" });
    vi.advanceTimersByTime(61_000);
    expect($(".typing").hidden).toBe(true);
  });
});

describe("reconnecting", () => {
  it("catches up on missed messages without repeating any", async () => {
    await openChat();
    const known = message("visitor", "Hi");
    socket.answer = () => ({ ok: true, data: { conversationId: "c1", message: known } });
    await type("Hi");
    expect(shown()).toEqual(["Hello!", "Hi"]);
    const missed = message("agent", "Sam here");
    routes["/session"] = () => ({ body: { visitorToken: "token-2", conversationId: "c1", messages: [known, missed] } });
    socket.receive("disconnect");
    socket.receive("connect");
    await settle();
    expect(shown()).toEqual(["Hello!", "Hi", "Sam here"]);
  });

  it("asks for a fresh session when the server refuses the connection, waiting longer each time", async () => {
    await openChat();
    socket.receive("disconnect");
    socket.active = false;
    let sessions = 0;
    routes["/session"] = () => (++sessions < 3 ? { status: 503 } : { body: { visitorToken: "token-9", conversationId: null, messages: [] } });
    socket.receive("connect_error", new Error("unauthorized"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(sessions).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(sessions).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sessions).toBe(2);
    await vi.advanceTimersByTimeAsync(8000);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    const sent = vi.fn();
    auth(sent);
    expect(sent).toHaveBeenCalledWith({ siteKey: "tc_key", token: "token-9" });
  });

  it("clears a chat that was closed while the visitor was away", async () => {
    await openChat();
    await type("Hi");
    socket.receive("disconnect");
    socket.receive("connect");
    await settle();
    expect($(".ended").classList.contains("open")).toBe(true);
    expect(shown()).toEqual([]);
  });
});

describe("ending and handing over", () => {
  it("the visitor can still rate a chat they ended themselves", async () => {
    await openChat();
    await type("Hi");
    socket.answer = () => {
      socket.receive("message:new", { message: message("system", "The visitor ended the chat.") });
      socket.receive("conversation:updated", { conversationId: "c1", status: "closed" });
      return { ok: true, data: { conversationId: "c1" } };
    };
    await click(".end-item");
    await click(".confirm-yes");
    expect(shown()).toEqual([]);
    expect($(".rate").hidden).toBe(false);
    await click('.rate-btn[data-r="good"]');
    expect(requests.at(-1)).toMatchObject({ path: "/rate", body: { conversationId: "c1", rating: "good" } });
    expect($(".rated").hidden).toBe(false);
  });

  it("late news from the old chat doesn't appear in the new one", async () => {
    await openChat();
    await type("Hi");
    socket.receive("conversation:updated", { conversationId: "c1", status: "closed" });
    await click(".restart");
    socket.receive("message:new", { message: message("system", "The visitor ended the chat.") });
    expect(shown()).toEqual(["Hello!"]);
  });

  it("'Talk to a person' works without a live connection and can be tried again after a failure", async () => {
    await openChat(false);
    await type("Hi");
    routes["/human"] = () => ({ status: 503 });
    await click(".human");
    expect($(".human").hidden).toBe(false);
    expect(shown().at(-1)).toContain("didn't go through");
    routes["/human"] = () => ({ body: { status: "waiting_human" } });
    await click(".human");
    expect($(".human").hidden).toBe(true);
  });

  it("a request card can't be sent twice, even when a new message redraws it", async () => {
    const card = message("system", "form", {
      meta: { kind: "form", submissionId: "f1", formName: "Quote request", status: "draft", rows: [{ label: "Name", value: "<b>Jo</b>" }], visitorCopy: false },
    });
    routes["/session"] = () => ({ body: { visitorToken: "token-1", conversationId: "c1", messages: [message("visitor", "Quote please"), card] } });
    let finish = () => {};
    routes["/forms/f1/send"] = () => new Promise((r) => (finish = () => r({ body: { status: "sent" } })));
    await openChat();
    expect($(".card dd").innerHTML).toBe("&lt;b&gt;Jo&lt;/b&gt;");
    await click(".card .btn");
    socket.receive("message:new", { message: message("agent", "One moment") });
    expect($<HTMLButtonElement>(".card .btn").disabled).toBe(true);
    $(".card .btn").click();
    finish();
    await settle();
    expect(requests.filter((r) => r.path === "/forms/f1/send")).toHaveLength(1);
    expect($(".card .state").textContent).toBe("✓ Sent");
  });
});
