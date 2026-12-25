import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import type { ConversationDTO, MessageDTO } from "@tc/shared";
import type { Me } from "../src/App";
import { InboxPage } from "../src/pages/Inbox";

class FakeSocket {
  connected = true;
  active = true;
  sent: { event: string; data: unknown }[] = [];
  answer: () => Promise<unknown> = async () => ({ ok: false, error: "not set" });
  private handlers = new Map<string, ((d?: unknown) => void)[]>();
  on(event: string, fn: (d?: unknown) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
  }
  emit(event: string, data: unknown) {
    this.sent.push({ event, data });
  }
  timeout() {
    return {
      emitWithAck: (event: string, data: unknown) => {
        this.emit(event, data);
        return this.answer();
      },
    };
  }
  connect() {}
  disconnect() {}
  receive(event: string, data?: unknown) {
    act(() => this.handlers.get(event)?.forEach((fn) => fn(data)));
  }
}

let socket: FakeSocket;
vi.mock("socket.io-client", () => ({ io: () => socket }));

let routes: Record<string, (body: { body: string; clientId: string }) => unknown>;
const requests: { path: string; body: { body: string; clientId: string } }[] = [];

const conv = (id: string, extra: Partial<ConversationDTO> = {}) =>
  ({ id, siteId: "s", visitorId: `v${id}`, status: "waiting_human", assigneeId: null, createdAt: "", lastMessageAt: null, visitorName: `Visitor ${id}`, siteName: "Site", ...extra }) as ConversationDTO;
let n = 0;
const msg = (conversationId: string, body: string, extra: Partial<MessageDTO> = {}): MessageDTO => ({
  id: `m${String(++n).padStart(5, "0")}`,
  conversationId,
  senderType: "visitor",
  senderUserId: null,
  body,
  clientId: null,
  createdAt: new Date(1_750_000_000_000 + n * 1000).toISOString(),
  readAt: null,
  ...extra,
});

const me = { user: { id: "u1", email: "", name: "Sam" }, workspaces: [] } as Me;
const open = (url = "/inbox") =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <InboxPage workspaceId="w" me={me} />
    </MemoryRouter>,
  );
const box = () => screen.getByPlaceholderText<HTMLInputElement>("Type a reply");
const write = (text: string) => fireEvent.change(box(), { target: { value: text } });
const pick = async (name: string) => fireEvent.click(await screen.findByText(name));

beforeEach(() => {
  socket = new FakeSocket();
  requests.length = 0;
  routes = {
    "/workspaces/w/conversations?status=waiting_human": () => [conv("1"), conv("2")],
    "/conversations/1/messages": () => [msg("1", "Hello from one")],
    "/conversations/2/messages": () => [msg("2", "Hello from two")],
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const { pathname, search } = new URL(url);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const path = `${init.method && init.method !== "GET" ? `${init.method} ` : ""}${pathname}${search}`;
    requests.push({ path, body });
    const data = await routes[path]?.(body);
    const status = data === undefined ? 500 : 200;
    return { ok: status < 400, status, headers: new Headers({ "content-type": "application/json" }), json: async () => data ?? { message: "Server error" } };
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("inbox", () => {
  it("never mixes up chats when the first one answers late", async () => {
    let answerOne = (_: unknown) => {};
    routes["/conversations/1/messages"] = () => new Promise((r) => (answerOne = r));
    open();
    await pick("Visitor 1");
    await pick("Visitor 2");
    await screen.findByText("Hello from two");
    await act(async () => answerOne([msg("1", "Hello from one")]));
    expect(screen.queryByText("Hello from one")).toBeNull();
  });

  it("keeps a half-written reply with its own chat", async () => {
    open();
    await pick("Visitor 1");
    write("For one only");
    await pick("Visitor 2");
    expect(box().value).toBe("");
    await pick("Visitor 1");
    expect(box().value).toBe("For one only");
  });

  it("gives the text back when a reply can't be sent, and repeats it with the same id", async () => {
    socket.answer = () => Promise.reject(new Error("timeout"));
    open();
    await pick("Visitor 1");
    write("On my way");
    fireEvent.click(screen.getByText("Send"));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("wasn't sent"));
    expect(box().value).toBe("On my way");

    routes["POST /conversations/1/messages"] = (b) => msg("1", b.body, { senderType: "agent", clientId: b.clientId });
    fireEvent.click(screen.getByText("Send"));
    await screen.findByText("On my way");
    expect(box().value).toBe("");
    const sent = requests.filter((r) => r.path.startsWith("POST")).map((r) => r.body.clientId);
    expect(new Set(sent).size).toBe(1);
  });

  it("catches up after the connection was lost", async () => {
    open();
    socket.receive("connect");
    await pick("Visitor 1");
    await screen.findByText("Hello from one");
    socket.receive("disconnect");
    expect(screen.getByText("Connecting…")).toBeTruthy();
    routes["/conversations/1/messages"] = () => [msg("1", "Are you still there?")];
    socket.receive("connect");
    await screen.findByText("Are you still there?");
  });

  it("shows typing only for the chat it belongs to", async () => {
    open();
    await pick("Visitor 1");
    socket.receive("typing", { conversationId: "1", isTyping: true });
    expect(screen.queryByText("Visitor is typing…")).toBeTruthy();
    await pick("Visitor 2");
    expect(screen.queryByText("Visitor is typing…")).toBeNull();
  });

  it("opens a linked chat from any tab and follows its changes", async () => {
    routes["/conversations/9"] = () => ({ conversation: conv("9", { status: "ai" }) });
    routes["/conversations/9/messages"] = () => [msg("9", "Linked hello")];
    open("/inbox?c=9");
    await screen.findByText("Linked hello");
    expect(screen.getByText("Take over")).toBeTruthy();
    socket.receive("conversation:updated", { conversation: conv("9", { status: "closed" }) });
    expect(screen.getByText("Reopen")).toBeTruthy();
  });

  it("loads earlier messages before the first one shown", async () => {
    const all = Array.from({ length: 60 }, (_, i) => msg("1", `Line ${i}`));
    routes["/conversations/1/messages"] = () => all.slice(10);
    routes[`/conversations/1/messages?before=${all[10]!.id}`] = () => all.slice(0, 10);
    open();
    await pick("Visitor 1");
    fireEvent.click(await screen.findByText("Show earlier messages"));
    await screen.findByText("Line 0");
    await waitFor(() => expect(screen.queryByText("Show earlier messages")).toBeNull());
  });

  it("says so when a change is refused", async () => {
    open();
    await pick("Visitor 1");
    fireEvent.click(await screen.findByText("Close"));
    expect((await screen.findByRole("alert")).textContent).toBe("Server error");
  });
});
