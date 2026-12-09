import * as Notifications from "expo-notifications";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { io, type Socket } from "socket.io-client";
import { api, freshAccessToken, getServer } from "./api";
import { useAuth } from "./auth";
import { EVENTS, type ConversationDTO, type MessageDTO } from "./types";

type ChatEvent =
  | { type: "message"; conversation: ConversationDTO; message: MessageDTO }
  | { type: "typing"; conversationId: string; isTyping: boolean }
  | { type: "read"; conversationId: string; messageIds: string[] };

interface InboxState {
  conversations: ConversationDTO[];
  online: boolean;
  loading: boolean;
  error: string | null;
  typing: Record<string, boolean>;
  reload: () => Promise<void>;
  upsert: (c: ConversationDTO) => void;
  markSeen: (conversationId: string, lastVisitorMessageId?: string) => void;
  send: (conversationId: string, body: string, clientId: string) => Promise<MessageDTO>;
  sendTyping: (conversationId: string, isTyping: boolean) => void;
  subscribe: (fn: (e: ChatEvent) => void) => () => void;
}

const InboxContext = createContext<InboxState | null>(null);

/** One live connection per signed-in agent: keeps the conversation list, unread counts and badge up to date. */
export function InboxProvider({ children }: { children: ReactNode }) {
  const { workspaceId } = useAuth();
  const [map, setMap] = useState<Record<string, ConversationDTO>>({});
  const [online, setOnline] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [typing, setTyping] = useState<Record<string, boolean>>({});
  const socketRef = useRef<Socket | null>(null);
  const listeners = useRef(new Set<(e: ChatEvent) => void>());
  const typingTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const openChat = useRef<string | null>(null);

  const upsert = useCallback((c: ConversationDTO) => {
    setMap((prev) => {
      const old = prev[c.id];
      // Keep the local unread count when the server sends an update without one.
      return { ...prev, [c.id]: { ...old, ...c, unreadCount: c.unreadCount ?? old?.unreadCount ?? 0 } };
    });
  }, []);

  const reload = useCallback(async () => {
    if (!workspaceId) return;
    try {
      const list = await api<ConversationDTO[]>(`/workspaces/${workspaceId}/conversations?limit=100`);
      setMap(Object.fromEntries(list.map((c) => [c.id, c])));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load chats");
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    if (!workspaceId) return;
    setMap({});
    setLoading(true);
    reload();
    const socket = io(`${getServer()}/agent`, {
      transports: ["websocket"],
      auth: async (cb) => cb({ token: (await freshAccessToken()) ?? "" }),
    });
    socketRef.current = socket;
    const emit = (e: ChatEvent) => listeners.current.forEach((l) => l(e));
    socket.on("connect", () => {
      setOnline(true);
      reload(); // Catch up on anything missed while offline.
    });
    socket.on("disconnect", () => setOnline(false));
    socket.on(EVENTS.messageNew, ({ conversation, message }: { conversation: ConversationDTO; message: MessageDTO }) => {
      setMap((prev) => {
        const old = prev[conversation.id];
        const seen = openChat.current === conversation.id;
        const unread = (old?.unreadCount ?? 0) + (message.senderType === "visitor" && !seen ? 1 : 0);
        return { ...prev, [conversation.id]: { ...old, ...conversation, lastMessagePreview: message.body, lastMessageAt: message.createdAt, unreadCount: seen ? 0 : unread } };
      });
      if (message.senderType === "visitor") setTyping((t) => ({ ...t, [conversation.id]: false }));
      emit({ type: "message", conversation, message });
    });
    socket.on(EVENTS.conversationUpdated, ({ conversation }: { conversation: ConversationDTO }) => upsert(conversation));
    socket.on(EVENTS.handoff, ({ conversation }: { conversation: ConversationDTO }) => upsert(conversation));
    socket.on(EVENTS.typing, (d: { conversationId: string; isTyping: boolean; from?: string }) => {
      if (d.from && d.from !== "visitor") return;
      setTyping((t) => ({ ...t, [d.conversationId]: d.isTyping }));
      clearTimeout(typingTimers.current[d.conversationId]);
      if (d.isTyping) typingTimers.current[d.conversationId] = setTimeout(() => setTyping((t) => ({ ...t, [d.conversationId]: false })), 8000);
      emit({ type: "typing", conversationId: d.conversationId, isTyping: d.isTyping });
    });
    socket.on(EVENTS.messageRead, (d: { conversationId: string; messageIds: string[] }) => emit({ type: "read", ...d }));

    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") {
        if (!socket.connected) socket.connect();
        reload();
      }
    });
    return () => {
      sub.remove();
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
    };
  }, [workspaceId, reload, upsert]);

  const conversations = useMemo(
    () => Object.values(map).sort((a, b) => (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt)),
    [map],
  );

  // App icon badge = unread visitor messages in open chats.
  const totalUnread = conversations.reduce((n, c) => n + (c.status !== "closed" ? (c.unreadCount ?? 0) : 0), 0);
  useEffect(() => {
    Notifications.setBadgeCountAsync(totalUnread).catch(() => {});
  }, [totalUnread]);

  const value: InboxState = {
    conversations,
    online,
    loading,
    error,
    typing,
    reload,
    upsert,
    markSeen: (conversationId, lastVisitorMessageId) => {
      openChat.current = conversationId || null;
      if (!conversationId) return;
      setMap((prev) => (prev[conversationId] ? { ...prev, [conversationId]: { ...prev[conversationId]!, unreadCount: 0 } } : prev));
      if (lastVisitorMessageId) socketRef.current?.emit(EVENTS.messageRead, { conversationId, messageId: lastVisitorMessageId });
      Notifications.getPresentedNotificationsAsync()
        .then((list) =>
          list
            .filter((n) => n.request.content.data?.conversationId === conversationId)
            .forEach((n) => Notifications.dismissNotificationAsync(n.request.identifier)),
        )
        .catch(() => {});
    },
    send: async (conversationId, body, clientId) => {
      const socket = socketRef.current;
      if (socket?.connected) {
        const res = await socket.timeout(15_000).emitWithAck(EVENTS.messageSend, { conversationId, body, clientId });
        if (!res?.ok) throw new Error(res?.error ?? "Message not sent");
        return res.data as MessageDTO;
      }
      // No live connection: the REST endpoint is idempotent on clientId, so a retry never duplicates.
      return api<MessageDTO>(`/conversations/${conversationId}/messages`, { method: "POST", body: { body, clientId } });
    },
    sendTyping: (conversationId, isTyping) => socketRef.current?.emit(EVENTS.typing, { conversationId, isTyping }),
    subscribe: (fn) => {
      listeners.current.add(fn);
      return () => void listeners.current.delete(fn);
    },
  };
  return <InboxContext.Provider value={value}>{children}</InboxContext.Provider>;
}

export function useInbox(): InboxState {
  const ctx = useContext(InboxContext);
  if (!ctx) throw new Error("useInbox outside InboxProvider");
  return ctx;
}
