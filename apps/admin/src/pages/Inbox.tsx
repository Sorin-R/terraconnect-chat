import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { io, type Socket } from "socket.io-client";
import { EVENTS, type ConversationDTO, type ConversationStatus, type MessageDTO } from "@tc/shared";
import { api, apiUrl, freshAccessToken } from "../api";
import type { Me } from "../App";

const TABS: { key: ConversationStatus | "mine"; label: string }[] = [
  { key: "waiting_human", label: "Needs human" },
  { key: "mine", label: "Mine" },
  { key: "ai", label: "AI handling" },
  { key: "closed", label: "Closed" },
];

export function InboxPage({ workspaceId, me }: { workspaceId: string; me: Me }) {
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("waiting_human");
  const [conversations, setConversations] = useState<ConversationDTO[]>([]);
  // Opened from Analytics with ?c=<id>: show that chat whatever tab it is in.
  const linkedId = new URLSearchParams(window.location.search).get("c");
  const [selected, setSelected] = useState<string | null>(linkedId);
  const [linked, setLinked] = useState<ConversationDTO | null>(null);
  useEffect(() => {
    if (linkedId) api<{ conversation: ConversationDTO }>(`/conversations/${linkedId}`).then((r) => setLinked(r.conversation), () => {});
  }, [linkedId]);
  const [messages, setMessages] = useState<MessageDTO[]>([]);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState("");
  const [online, setOnline] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  const query = tab === "mine" ? "mine=true" : `status=${tab}`;
  const loadList = () => api<ConversationDTO[]>(`/workspaces/${workspaceId}/conversations?${query}`).then(setConversations);
  useEffect(() => void loadList(), [workspaceId, tab]);

  useEffect(() => {
    if (!selected) return setMessages([]);
    api<MessageDTO[]>(`/conversations/${selected}/messages`).then((m) => {
      setMessages(m);
      const lastVisitor = [...m].reverse().find((x) => x.senderType === "visitor" && !x.readAt);
      if (lastVisitor) socketRef.current?.emit(EVENTS.messageRead, { conversationId: selected, messageId: lastVisitor.id });
    });
  }, [selected]);

  useEffect(() => {
    const socket = io(`${apiUrl}/agent`, {
      transports: ["websocket"],
      auth: async (cb) => cb({ token: (await freshAccessToken()) ?? "" }),
    });
    socketRef.current = socket;
    if (typeof Notification !== "undefined" && Notification.permission === "default") Notification.requestPermission().catch(() => {});
    socket.on("connect", () => setOnline(true));
    socket.on("disconnect", () => setOnline(false));
    socket.on(EVENTS.messageNew, ({ conversation, message }: { conversation: ConversationDTO; message: MessageDTO }) => {
      upsertConversation(conversation);
      if (conversation.id === selectedRef.current) {
        setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]));
        if (message.senderType === "visitor") socket.emit(EVENTS.messageRead, { conversationId: conversation.id, messageId: message.id });
      }
    });
    socket.on(EVENTS.handoff, ({ conversation }: { conversation: ConversationDTO }) => {
      upsertConversation(conversation);
      if (typeof Notification !== "undefined" && Notification.permission === "granted" && document.hidden) new Notification("A visitor needs a person", { body: conversation.handoffSummary ?? conversation.siteName ?? "" });
    });
    socket.on(EVENTS.conversationUpdated, ({ conversation }: { conversation: ConversationDTO }) => upsertConversation(conversation));
    socket.on(EVENTS.typing, (d: { conversationId: string; isTyping: boolean }) => {
      if (d.conversationId === selectedRef.current) setTyping(d.isTyping);
    });
    socket.on(EVENTS.messageRead, (d: { conversationId: string; messageIds: string[] }) => {
      if (d.conversationId !== selectedRef.current) return;
      const now = new Date().toISOString();
      setMessages((prev) => prev.map((m) => (d.messageIds.includes(m.id) ? { ...m, readAt: now } : m)));
    });
    return () => void socket.disconnect();
  }, [workspaceId]);

  function upsertConversation(c: ConversationDTO) {
    setConversations((prev) => {
      const rest = prev.filter((x) => x.id !== c.id);
      return [c, ...rest];
    });
  }

  const current = useMemo(
    () => conversations.find((c) => c.id === selected) ?? (linked?.id === selected ? linked : undefined),
    [conversations, selected, linked],
  );

  async function send(e: FormEvent) {
    e.preventDefault();
    const body = draft.trim();
    if (!body || !selected) return;
    setDraft("");
    const clientId = crypto.randomUUID();
    const res = await socketRef.current?.emitWithAck(EVENTS.messageSend, { conversationId: selected, body, clientId });
    if (res?.ok) setMessages((prev) => (prev.some((m) => m.id === res.data.id) ? prev : [...prev, res.data]));
    else alertError(res?.error ?? "Not connected");
  }

  async function setStatus(status: ConversationStatus) {
    if (!selected) return;
    await api(`/conversations/${selected}`, { method: "PATCH", body: { status } });
  }

  async function toggleExclude() {
    if (!current) return;
    const updated = await api<ConversationDTO>(`/conversations/${current.id}`, { method: "PATCH", body: { excludeFromAnalytics: !current.excludeFromAnalytics } });
    setConversations((list) => list.map((c) => (c.id === updated.id ? updated : c)));
    if (linked?.id === updated.id) setLinked(updated);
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
          <button key={c.id} className={`conv ${c.id === selected ? "selected" : ""}`} onClick={() => setSelected(c.id)}>
            <div className="row between">
              <strong>{c.visitorName ?? c.visitorEmail ?? "Visitor"}</strong>
              <span className="small muted">{c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : ""}</span>
            </div>
            <div className="small muted">{c.siteName}</div>
            <div className="small ellipsis">{c.lastMessagePreview}</div>
          </button>
        ))}
      </div>
      <div className="chat">
        {!current ? (
          <div className="center muted">Pick a conversation</div>
        ) : (
          <>
            <div className="chat-head row between">
              <div>
                <strong>{current.visitorName ?? current.visitorEmail ?? "Visitor"}</strong>
                <div className="small muted">
                  {current.siteName} · {current.status.replace("_", " ")}
                  {current.rating && <> · rated {current.rating === "good" ? "👍" : "👎"}</>}
                  {current.insights && <> · {current.insights.topic}</>}
                </div>
              </div>
              <div className="row">
                <button className="secondary" title="Test chats and spam shouldn't count in Analytics" onClick={toggleExclude}>
                  {current.excludeFromAnalytics ? "Count in analytics" : "Exclude from analytics"}
                </button>
                {current.status === "ai" && <button className="secondary" onClick={() => setStatus("human")}>Take over</button>}
                {(current.status === "human" || current.status === "waiting_human") && (
                  <button className="secondary" onClick={() => setStatus("ai")}>Hand back to AI</button>
                )}
                {current.status !== "closed" ? (
                  <button className="secondary" onClick={() => setStatus("closed")}>Close</button>
                ) : (
                  <button className="secondary" onClick={() => setStatus("human")}>Reopen</button>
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
            <div className="messages">
              {messages.map((m) => (
                <div key={m.id} className={`bubble ${m.senderType === "visitor" ? "in" : m.senderType === "system" ? "sys" : "out"}`}>
                  {m.senderType === "ai" && <div className="small muted">AI assistant</div>}
                  <div>{m.body}</div>
                  <div className="meta">
                    {new Date(m.createdAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
                    {m.senderType !== "visitor" && <span className={m.readAt ? "ticks read" : "ticks"}>{m.readAt ? " ✓✓" : " ✓"}</span>}
                  </div>
                </div>
              ))}
              {typing && <div className="small muted">Visitor is typing…</div>}
            </div>
            <form className="composer" onSubmit={send}>
              <input
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  socketRef.current?.emit(EVENTS.typing, { conversationId: selected, isTyping: e.target.value.length > 0 });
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

function alertError(msg: string) {
  // Kept simple for phase 1; replaced by toasts later.
  console.error(msg);
}
