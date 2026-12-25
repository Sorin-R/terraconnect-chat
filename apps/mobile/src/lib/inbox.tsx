import * as Notifications from "expo-notifications";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import type { Socket } from "socket.io-client";
import { api, errorText } from "./api";
import { useAuth } from "./auth";
import { connectAgent } from "./live";
import { mergeList } from "./messages";
import { EVENTS, type ConversationDTO, type MessageDTO } from "./types";

type ChatEvent =
  | { type: "message"; conversation: ConversationDTO; message: MessageDTO }
  | { type: "read"; conversationId: string; messageIds: string[] }
  /** Connected again, or back on screen: something may have been missed. */
  | { type: "catchUp" };

interface InboxState {
  conversations: ConversationDTO[];
  online: boolean;
  loading: boolean;
  error: string | null;
  typing: Record<string, boolean>;
  reload: () => Promise<void>;
  upsert: (c: ConversationDTO) => void;
  /** The chat on screen: its visitor messages count as read. Null when none is. */
  markSeen: (conversationId: string | null, lastVisitorMessageId?: string) => void;
  send: (conversationId: string, body: string, clientId: string) => Promise<MessageDTO>;
  sendTyping: (conversationId: string, isTyping: boolean) => void;
  subscribe: (fn: (e: ChatEvent) => void) => () => void;
}

const InboxContext = createContext<InboxState | null>(null);

const SEND_TIMEOUT_MS = 10_000;
/** The visitor's window repeats "typing" every few seconds; without news it is over. */
const TYPING_SHOWN_MS = 8000;

/** One live connection per signed-in agent: keeps the conversation list, unread counts and badge up to date. */
export function InboxProvider({ children }: { children: ReactNode }) {
  const { workspaceId, problem } = useAuth();
  const [map, setMap] = useState<Record<string, ConversationDTO>>({});
  const [online, setOnline] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [typing, setTyping] = useState<Record<string, boolean>>({});
  const socketRef = useRef<Socket | null>(null);
  const listeners = useRef(new Set<(e: ChatEvent) => void>());
  const openChat = useRef<string | null>(null);
  const request = useRef(0);
  /** Chats that changed since the newest list was asked for. */
  const changed = useRef(new Set<string>());

  const put = useCallback((id: string, change: (old: ConversationDTO | undefined) => ConversationDTO) => {
    changed.current.add(id);
    setMap((prev) => ({ ...prev, [id]: change(prev[id]) }));
  }, []);

  // Keep the local unread count when the server sends an update without one.
  const upsert = useCallback((c: ConversationDTO) => put(c.id, (old) => ({ ...old, ...c, unreadCount: c.unreadCount ?? old?.unreadCount ?? 0 })), [put]);

  const reload = useCallback(async () => {
    if (!workspaceId) return;
    const mine = ++request.current;
    changed.current = new Set();
    try {
      const list = await api<ConversationDTO[]>(`/workspaces/${workspaceId}/conversations?limit=100`);
      if (mine !== request.current) return; // a newer request is on its way
      setMap((prev) => mergeList(prev, list, changed.current));
      setError(null);
    } catch (e) {
      if (mine === request.current) setError(errorText(e, "Could not load chats"));
    } finally {
      if (mine === request.current) setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    if (!workspaceId) return;
    setMap({});
    setTyping({});
    setError(null);
    setLoading(true);
    void reload();
    const { socket, wake, close } = connectAgent();
    socketRef.current = socket;
    const emit = (e: ChatEvent) => listeners.current.forEach((l) => l(e));
    const timers: Record<string, ReturnType<typeof setTimeout>> = {};
    const showTyping = (id: string, isTyping: boolean) => {
      clearTimeout(timers[id]);
      if (isTyping) timers[id] = setTimeout(() => showTyping(id, false), TYPING_SHOWN_MS);
      setTyping((t) => (!!t[id] === isTyping ? t : { ...t, [id]: isTyping }));
    };
    socket.on("connect", () => {
      setOnline(true);
      void reload(); // Catch up on anything missed while offline.
      emit({ type: "catchUp" });
    });
    socket.on("disconnect", () => {
      setOnline(false);
      setTyping({});
    });
    socket.on(EVENTS.messageNew, ({ conversation, message }: { conversation: ConversationDTO; message: MessageDTO }) => {
      const seen = openChat.current === conversation.id;
      put(conversation.id, (old) => ({
        ...old,
        ...conversation,
        lastMessagePreview: message.body,
        lastMessageAt: message.createdAt,
        unreadCount: seen ? 0 : (old?.unreadCount ?? 0) + (message.senderType === "visitor" ? 1 : 0),
      }));
      if (message.senderType === "visitor") showTyping(conversation.id, false);
      emit({ type: "message", conversation, message });
    });
    socket.on(EVENTS.conversationUpdated, ({ conversation }: { conversation: ConversationDTO }) => upsert(conversation));
    socket.on(EVENTS.handoff, ({ conversation }: { conversation: ConversationDTO }) => upsert(conversation));
    socket.on(EVENTS.typing, (d: { conversationId: string; isTyping: boolean; from?: string }) => {
      if (!d.from || d.from === "visitor") showTyping(d.conversationId, d.isTyping);
    });
    socket.on(EVENTS.messageRead, (d: { conversationId: string; messageIds: string[] }) => emit({ type: "read", ...d }));

    const sub = AppState.addEventListener("change", (s) => {
      if (s !== "active") return;
      wake();
      void reload();
      emit({ type: "catchUp" });
    });
    return () => {
      sub.remove();
      close();
      Object.values(timers).forEach(clearTimeout);
      socketRef.current = null;
      setOnline(false);
    };
  }, [workspaceId, reload, upsert, put]);

  const conversations = useMemo(
    () => Object.values(map).sort((a, b) => (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt)),
    [map],
  );

  // App icon badge = unread visitor messages in open chats.
  const totalUnread = conversations.reduce((n, c) => n + (c.status !== "closed" ? (c.unreadCount ?? 0) : 0), 0);
  useEffect(() => {
    Notifications.setBadgeCountAsync(totalUnread).catch(() => {});
  }, [totalUnread]);

  const markSeen = useCallback((conversationId: string | null, lastVisitorMessageId?: string) => {
    openChat.current = conversationId;
    if (!conversationId) return;
    setMap((prev) => (prev[conversationId]?.unreadCount ? { ...prev, [conversationId]: { ...prev[conversationId], unreadCount: 0 } } : prev));
    if (lastVisitorMessageId) socketRef.current?.emit(EVENTS.messageRead, { conversationId, messageId: lastVisitorMessageId });
    Notifications.getPresentedNotificationsAsync()
      .then((list) =>
        Promise.all(
          list
            .filter((n) => n.request.content.data?.conversationId === conversationId)
            .map((n) => Notifications.dismissNotificationAsync(n.request.identifier)),
        ),
      )
      .catch(() => {});
  }, []);

  const send = useCallback(async (conversationId: string, body: string, clientId: string): Promise<MessageDTO> => {
    const socket = socketRef.current;
    if (socket?.connected) {
      let res: { ok?: boolean; error?: string; data?: MessageDTO } | undefined;
      try {
        res = (await socket.timeout(SEND_TIMEOUT_MS).emitWithAck(EVENTS.messageSend, { conversationId, body, clientId })) as typeof res;
      } catch {
        /* no answer: ask the normal way below */
      }
      if (res?.ok && res.data) return res.data;
      if (res) throw new Error(res.error ?? "Message not sent");
    }
    // No live connection: the server stores a clientId only once, so a second try never duplicates.
    return api<MessageDTO>(`/conversations/${conversationId}/messages`, { method: "POST", body: { body, clientId } });
  }, []);

  const sendTyping = useCallback((conversationId: string, isTyping: boolean) => {
    // Not worth keeping for later when the connection is down.
    if (socketRef.current?.connected) socketRef.current.emit(EVENTS.typing, { conversationId, isTyping });
  }, []);

  const subscribe = useCallback((fn: (e: ChatEvent) => void) => {
    listeners.current.add(fn);
    return () => void listeners.current.delete(fn);
  }, []);

  // Without a workspace there is nothing to load: say why instead of showing a spinner for ever.
  const shownError = error ?? problem;
  const shownLoading = loading && !(problem && !workspaceId);
  const value = useMemo<InboxState>(
    () => ({ conversations, online, loading: shownLoading, error: shownError, typing, reload, upsert, markSeen, send, sendTyping, subscribe }),
    [conversations, online, shownLoading, shownError, typing, reload, upsert, markSeen, send, sendTyping, subscribe],
  );
  return <InboxContext.Provider value={value}>{children}</InboxContext.Provider>;
}

export function useInbox(): InboxState {
  const ctx = useContext(InboxContext);
  if (!ctx) throw new Error("useInbox outside InboxProvider");
  return ctx;
}
