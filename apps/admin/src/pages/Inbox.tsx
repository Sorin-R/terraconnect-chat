import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import type { Socket } from "socket.io-client";
import { EVENTS, type ConversationDTO, type ConversationStatus, type MessageDTO } from "@tc/shared";
import { api, errorText } from "../api";
import { connectAgent, typingSignal } from "../live";
import { catchUp, mergeMessages, placeConversation } from "../messages";
import type { Me } from "../App";

const TABS: { key: ConversationStatus | "mine"; label: string }[] = [
  { key: "waiting_human", label: "Needs human" },
  { key: "mine", label: "Mine" },
  { key: "ai", label: "AI handling" },
  { key: "closed", label: "Closed" },
];

/** How many messages the server returns at a time. */
const PAGE = 50;
const ANSWER_TIMEOUT_MS = 10_000;
/** The visitor's window repeats "typing" every few seconds; without news it is over. */
const TYPING_SHOWN_MS = 8000;

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const visitorName = (c: ConversationDTO) => c.visitorName ?? c.visitorEmail ?? "Visitor";

interface Chat {
  /** The conversation these messages belong to; another one than the selected chat while that is loading. */
  id: string | null;
  messages: MessageDTO[];
  mayHaveMore: boolean;
}
const NO_CHAT: Chat = { id: null, messages: [], mayHaveMore: false };

export function InboxPage({ workspaceId, me }: { workspaceId: string; me: Me }) {
  // Opened from Analytics or Forms with ?c=<id>: show that chat whatever tab it is in.
  const [params] = useSearchParams();
  const linkedId = params.get("c");
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("waiting_human");
  const [conversations, setConversations] = useState<ConversationDTO[]>([]);
  const [selected, setSelected] = useState<string | null>(linkedId);
  const [chat, setChat] = useState<Chat>(NO_CHAT);
  const [typingIn, setTypingIn] = useState<string | null>(null);
  /** Unsent replies, one per chat, so a half-written answer never ends up with another visitor. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [online, setOnline] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const selectedRef = useRef(selected);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  const markRead = useCallback((conversationId: string, messages: MessageDTO[]) => {
    const last = messages.findLast((m) => m.senderType === "visitor" && !m.readAt);
    if (last) socketRef.current?.emit(EVENTS.messageRead, { conversationId, messageId: last.id });
  }, []);

  // ---------- The list of chats ----------

  const query = tab === "mine" ? "mine=true" : `status=${tab}`;
  const listRequest = useRef(0);
  const loadList = useCallback(async () => {
    const mine = ++listRequest.current;
    try {
      const rows = await api<ConversationDTO[]>(`/workspaces/${workspaceId}/conversations?${query}`);
      if (mine !== listRequest.current) return; // another tab was opened meanwhile
      // The open chat stays, also when it isn't in this tab.
      setConversations((prev) => [...rows, ...prev.filter((c) => c.id === selectedRef.current && !rows.some((r) => r.id === c.id))]);
    } catch (err) {
      if (mine === listRequest.current) setProblem(`Could not load the chats: ${errorText(err)}`);
    }
  }, [workspaceId, query]);
  useEffect(() => void loadList(), [loadList]);

  useEffect(() => {
    if (!linkedId) return;
    let current = true;
    api<{ conversation: ConversationDTO }>(`/conversations/${linkedId}`).then(
      (r) => {
        if (current) setConversations((prev) => (prev.some((c) => c.id === linkedId) ? prev : [...prev, r.conversation]));
      },
      (err) => {
        if (current) setProblem(`Could not open that chat: ${errorText(err)}`);
      },
    );
    return () => {
      current = false;
    };
  }, [linkedId]);

  // ---------- The open chat ----------

  /** Loads the newest messages of a chat, and keeps the ones that were loaded before. */
  const loadMessages = useCallback(
    async (id: string) => {
      try {
        const rows = await api<MessageDTO[]>(`/conversations/${id}/messages`);
        if (selectedRef.current !== id) return; // another chat was opened meanwhile
        setChat((prev) => {
          if (prev.id !== id) return { id, messages: rows, mayHaveMore: rows.length >= PAGE };
          const { messages, gap } = catchUp(prev.messages, rows, PAGE);
          return { id, messages, mayHaveMore: gap || prev.mayHaveMore };
        });
        markRead(id, rows);
      } catch (err) {
        if (selectedRef.current === id) setProblem(`Could not load the messages: ${errorText(err)}`);
      }
    },
    [markRead],
  );
  useEffect(() => {
    if (selected) void loadMessages(selected);
  }, [selected, loadMessages]);

  async function loadEarlier() {
    const { id, messages } = chat;
    if (!id || !messages[0]) return;
    try {
      const older = await api<MessageDTO[]>(`/conversations/${id}/messages?before=${messages[0].id}`);
      setChat((prev) => (prev.id === id ? { id, messages: mergeMessages(older, prev.messages), mayHaveMore: older.length >= PAGE } : prev));
    } catch (err) {
      setProblem(`Could not load earlier messages: ${errorText(err)}`);
    }
  }

  // ---------- Live updates ----------

  const reloadAll = useRef(() => {});
  useEffect(() => {
    reloadAll.current = () => {
      void loadList();
      if (selected) void loadMessages(selected);
    };
  }, [loadList, loadMessages, selected]);

  useEffect(() => {
    const { socket, close } = connectAgent();
    socketRef.current = socket;
    askForNotifications();
    let connectedBefore = false;
    let typingTimer: ReturnType<typeof setTimeout> | undefined;
    const showTyping = (id: string | null) => {
      clearTimeout(typingTimer);
      setTypingIn(id);
      if (id) typingTimer = setTimeout(() => setTypingIn(null), TYPING_SHOWN_MS);
    };
    const update = (c: ConversationDTO, onTop: boolean) => setConversations((prev) => placeConversation(prev, c, onTop));

    socket.on("connect", () => {
      setOnline(true);
      if (connectedBefore) reloadAll.current(); // catch up on what happened while we were away
      connectedBefore = true;
    });
    socket.on("disconnect", () => {
      setOnline(false);
      showTyping(null);
    });
    socket.on(EVENTS.messageNew, ({ conversation, message }: { conversation: ConversationDTO; message: MessageDTO }) => {
      update(conversation, true);
      if (conversation.id !== selectedRef.current) return;
      setChat((prev) => (prev.id === conversation.id ? { ...prev, messages: mergeMessages(prev.messages, [message]) } : prev));
      if (message.senderType === "visitor") {
        showTyping(null);
        markRead(conversation.id, [message]);
      }
    });
    socket.on(EVENTS.handoff, ({ conversation }: { conversation: ConversationDTO }) => {
      update(conversation, true);
      notify("A visitor needs a person", conversation.handoffSummary ?? conversation.siteName ?? "");
    });
    socket.on(EVENTS.conversationUpdated, ({ conversation }: { conversation: ConversationDTO }) => update(conversation, false));
    socket.on(EVENTS.typing, (d: { conversationId: string; isTyping: boolean }) => {
      if (d.conversationId === selectedRef.current) showTyping(d.isTyping ? d.conversationId : null);
    });
    socket.on(EVENTS.messageRead, (d: { conversationId: string; messageIds: string[] }) => {
      const now = new Date().toISOString();
      setChat((prev) => (prev.id === d.conversationId ? { ...prev, messages: prev.messages.map((m) => (d.messageIds.includes(m.id) ? { ...m, readAt: now } : m)) } : prev));
    });
    return () => {
      clearTimeout(typingTimer);
      socketRef.current = null;
      close();
    };
  }, [workspaceId, markRead]);

  // ---------- Answering ----------

  const typing = useMemo(
    () =>
      typingSignal((isTyping) => {
        // Not worth keeping for later when the connection is down.
        if (socketRef.current?.connected && selected) socketRef.current.emit(EVENTS.typing, { conversationId: selected, isTyping });
      }),
    [selected],
  );
  useEffect(() => () => typing.stop(), [typing]);

  const draft = (selected && drafts[selected]) || "";
  const setDraft = (id: string, change: (now: string) => string) => setDrafts((prev) => ({ ...prev, [id]: change(prev[id] ?? "") }));
  /** A reply that failed. The same text sent again keeps its id, so the visitor never gets it twice. */
  const failed = useRef<{ conversationId: string; body: string; clientId: string } | null>(null);

  async function send(e: FormEvent) {
    e.preventDefault();
    const conversationId = selected;
    const body = draft.trim();
    if (!body || !conversationId) return;
    const again = failed.current;
    const clientId = again?.conversationId === conversationId && again.body === body ? again.clientId : newId();
    failed.current = null;
    setProblem(null);
    setDraft(conversationId, () => "");
    typing.stop();
    try {
      const message = await deliver(socketRef.current, conversationId, body, clientId);
      setChat((prev) => (prev.id === conversationId ? { ...prev, messages: mergeMessages(prev.messages, [message]) } : prev));
    } catch (err) {
      failed.current = { conversationId, body, clientId };
      setDraft(conversationId, (now) => (now.trim() ? `${body}\n${now}` : body));
      setProblem(`Your reply wasn't sent: ${errorText(err)}`);
    }
  }

  const current = conversations.find((c) => c.id === selected);

  async function change(patch: { status?: ConversationStatus; excludeFromAnalytics?: boolean }) {
    if (!current) return;
    setProblem(null);
    try {
      const updated = await api<ConversationDTO>(`/conversations/${current.id}`, { method: "PATCH", body: patch });
      setConversations((prev) => placeConversation(prev, updated, false));
    } catch (err) {
      setProblem(errorText(err));
    }
  }

  const visible = conversations.filter((c) => (tab === "mine" ? c.assigneeId === me.user.id && c.status !== "closed" : c.status === tab));

  return (
    <div className="inbox">
      <div className="list">
        <div className="tabs">
          {TABS.map((t) => (
            <button key={t.key} className={t.key === tab ? "active" : ""} onClick={() => setTab(t.key)}>
              {t.label}
            </button>
          ))}
        </div>
        <div className={`status ${online ? "ok" : ""}`}>{online ? "Live" : "Connecting…"}</div>
        {visible.length === 0 && <div className="muted pad">No conversations here.</div>}
        {visible.map((c) => (
          <button
            key={c.id}
            className={`conv ${c.id === selected ? "selected" : ""}`}
            onClick={() => {
              setProblem(null);
              setSelected(c.id);
            }}
          >
            <div className="row between">
              <strong>{visitorName(c)}</strong>
              <span className="small muted">{c.lastMessageAt ? time(c.lastMessageAt) : ""}</span>
            </div>
            <div className="small muted">{c.siteName}</div>
            <div className="small ellipsis">{c.lastMessagePreview}</div>
          </button>
        ))}
      </div>
      <div className="chat">
        {!current ? (
          <div className="center muted">{problem ?? "Pick a conversation"}</div>
        ) : (
          <>
            <div className="chat-head row between">
              <div>
                <strong>{visitorName(current)}</strong>
                <div className="small muted">
                  {current.siteName} · {current.status.replace("_", " ")}
                  {current.rating && <> · rated {current.rating === "good" ? "👍" : "👎"}</>}
                  {current.insights && <> · {current.insights.topic}</>}
                </div>
              </div>
              <div className="row">
                <button className="secondary" title="Test chats and spam shouldn't count in Analytics" onClick={() => void change({ excludeFromAnalytics: !current.excludeFromAnalytics })}>
                  {current.excludeFromAnalytics ? "Count in analytics" : "Exclude from analytics"}
                </button>
                {current.status === "ai" && <button className="secondary" onClick={() => void change({ status: "human" })}>Take over</button>}
                {(current.status === "human" || current.status === "waiting_human") && (
                  <button className="secondary" onClick={() => void change({ status: "ai" })}>Hand back to AI</button>
                )}
                {current.status !== "closed" ? (
                  <button className="secondary" onClick={() => void change({ status: "closed" })}>Close</button>
                ) : (
                  <button className="secondary" onClick={() => void change({ status: "human" })}>Reopen</button>
                )}
              </div>
            </div>
            {current.handoffSummary && current.status !== "ai" && <div className="handoff-note">AI handoff: {current.handoffSummary}</div>}
            {current.insights?.summary && (
              <div className="handoff-note">
                Chat summary: {current.insights.summary}
                {current.insights.readiness === "hot" && " · Hot lead"}
              </div>
            )}
            <Messages
              key={current.id}
              messages={chat.id === current.id ? chat.messages : null}
              typing={typingIn === current.id}
              onEarlier={chat.id === current.id && chat.mayHaveMore ? loadEarlier : null}
            />
            {problem && <div className="error problem" role="alert">{problem}</div>}
            <form className="composer" onSubmit={(e) => void send(e)}>
              <input
                value={draft}
                maxLength={4000}
                onChange={(e) => {
                  const text = e.target.value;
                  setDraft(current.id, () => text);
                  if (text) typing.keyPressed();
                  else typing.stop();
                }}
                placeholder="Type a reply"
              />
              <button disabled={!draft.trim()}>Send</button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

function Messages({ messages, typing, onEarlier }: { messages: MessageDTO[] | null; typing: boolean; onEarlier: (() => Promise<void>) | null }) {
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const height = useRef(0);
  const first = messages?.[0]?.id;
  const firstShown = useRef(first);

  // Follow new messages, unless somebody scrolled up to read; loading earlier ones keeps the text in place.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (atEnd.current) el.scrollTop = el.scrollHeight;
    else if (first !== firstShown.current) el.scrollTop += el.scrollHeight - height.current;
    height.current = el.scrollHeight;
    firstShown.current = first;
  }, [messages, first, typing]);

  return (
    <div
      className="messages"
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget;
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      {!messages && <div className="small muted">Loading…</div>}
      {onEarlier && <button className="secondary earlier" onClick={() => void onEarlier()}>Show earlier messages</button>}
      {messages?.map((m) => (
        <div key={m.id} className={`bubble ${m.senderType === "visitor" ? "in" : m.senderType === "system" ? "sys" : "out"}`}>
          {m.senderType === "ai" && <div className="small muted">AI assistant</div>}
          <div>{m.body}</div>
          <div className="meta">
            {time(m.createdAt)}
            {m.senderType !== "visitor" && <span className={m.readAt ? "ticks read" : "ticks"}>{m.readAt ? " ✓✓" : " ✓"}</span>}
          </div>
        </div>
      ))}
      {typing && <div className="small muted">Visitor is typing…</div>}
    </div>
  );
}

const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Sends a reply over the live connection or, when that gives no answer, as a plain request with the same id. */
async function deliver(socket: Socket | null, conversationId: string, body: string, clientId: string): Promise<MessageDTO> {
  if (socket?.connected) {
    const answer = await socket
      .timeout(ANSWER_TIMEOUT_MS)
      .emitWithAck(EVENTS.messageSend, { conversationId, body, clientId })
      .then((a: { ok: true; data: MessageDTO } | { ok: false; error: string }) => a, () => null);
    if (answer?.ok) return answer.data;
    if (answer) throw new Error(answer.error);
  }
  return api<MessageDTO>(`/conversations/${conversationId}/messages`, { method: "POST", body: { body, clientId } });
}

const canNotify = () => typeof Notification !== "undefined";

function askForNotifications() {
  if (canNotify() && Notification.permission === "default") void Promise.resolve(Notification.requestPermission()).catch(() => {});
}

function notify(title: string, body: string) {
  if (!canNotify() || Notification.permission !== "granted" || !document.hidden) return;
  try {
    new Notification(title, { body });
  } catch {
    /* phones only allow notifications from a service worker */
  }
}
