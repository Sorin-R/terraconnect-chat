import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api, newClientId } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { clockTime, colors, dayLabel, initials, STATUS_LABEL, visitorLabel } from "@/lib/format";
import { useInbox } from "@/lib/inbox";
import { setOpenConversation } from "@/lib/push";
import type { ConversationDTO, ConversationStatus, MessageDTO } from "@/lib/types";

type Row = { kind: "msg"; m: MessageDTO } | { kind: "day"; id: string; label: string };

export default function Chat() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = useSafeAreaInsets();
  const { me } = useAuth();
  const inbox = useInbox();
  const fromList = inbox.conversations.find((c) => c.id === id);
  const [conv, setConv] = useState<ConversationDTO | undefined>(fromList);
  const [messages, setMessages] = useState<MessageDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [olderDone, setOlderDone] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const typingSent = useRef(false);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const myId = me?.user.id;

  useEffect(() => {
    if (fromList) setConv((c) => ({ ...c, ...fromList }));
  }, [fromList]);

  // Load the latest page, and the conversation itself when we came from a notification.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [msgs, details] = await Promise.all([
          api<MessageDTO[]>(`/conversations/${id}/messages`),
          fromList ? null : api<{ conversation: ConversationDTO }>(`/conversations/${id}`),
        ]);
        if (!alive) return;
        setMessages(msgs);
        setOlderDone(msgs.length < 50);
        if (details) setConv(details.conversation);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const lastVisitorId = useMemo(() => [...messages].reverse().find((m) => m.senderType === "visitor")?.id, [messages]);

  // While this chat is on screen: no banners for it, and visitor messages are marked read.
  useFocusEffect(
    useCallback(() => {
      setOpenConversation(id);
      inbox.markSeen(id, lastVisitorId);
      return () => {
        setOpenConversation(null);
        inbox.markSeen("");
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [id, lastVisitorId]),
  );

  useEffect(
    () =>
      inbox.subscribe((e) => {
        if (e.type === "message" && e.conversation.id === id) {
          setConv((c) => ({ ...c, ...e.conversation }));
          setMessages((prev) => {
            const i = prev.findIndex((m) => m.id === e.message.id || (e.message.clientId && m.clientId === e.message.clientId));
            if (i >= 0) return prev.map((m, j) => (j === i ? e.message : m));
            return [...prev, e.message];
          });
        }
        if (e.type === "read" && e.conversationId === id) {
          const ids = new Set(e.messageIds);
          const now = new Date().toISOString();
          setMessages((prev) => prev.map((m) => (ids.has(m.id) && !m.readAt ? { ...m, readAt: now } : m)));
        }
      }),
    [id, inbox],
  );

  async function loadOlder() {
    if (olderDone || loading || !messages[0]) return;
    const older = await api<MessageDTO[]>(`/conversations/${id}/messages?before=${encodeURIComponent(messages[0].createdAt)}`).catch(() => []);
    if (older.length < 50) setOlderDone(true);
    setMessages((prev) => [...older.filter((o) => !prev.some((p) => p.id === o.id)), ...prev]);
  }

  function onType(text: string) {
    setDraft(text);
    if (!typingSent.current && text) {
      typingSent.current = true;
      inbox.sendTyping(id, true);
    }
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => {
      typingSent.current = false;
      inbox.sendTyping(id, false);
    }, 3000);
  }

  async function deliver(body: string, clientId: string) {
    try {
      const saved = await inbox.send(id, body, clientId);
      setMessages((prev) => {
        const withoutDup = prev.filter((m) => m.id !== saved.id || m.clientId === clientId);
        return withoutDup.map((m) => (m.clientId === clientId ? saved : m));
      });
    } catch {
      setMessages((prev) => prev.map((m) => (m.clientId === clientId ? { ...m, pending: "failed" } : m)));
    }
  }

  function send() {
    const body = draft.trim();
    if (!body) return;
    setDraft("");
    typingSent.current = false;
    inbox.sendTyping(id, false);
    const clientId = newClientId();
    const optimistic: MessageDTO = {
      id: `local-${clientId}`,
      clientId,
      conversationId: id,
      senderType: "agent",
      senderUserId: myId ?? null,
      body,
      createdAt: new Date().toISOString(),
      readAt: null,
      pending: "sending",
    };
    setMessages((prev) => [...prev, optimistic]);
    deliver(body, clientId);
  }

  function retry(m: MessageDTO) {
    if (!m.clientId) return;
    setMessages((prev) => prev.map((x) => (x.clientId === m.clientId ? { ...x, pending: "sending" } : x)));
    deliver(m.body, m.clientId);
  }

  async function update(patch: { status?: ConversationStatus; assigneeId?: string | null }) {
    setBusy(true);
    try {
      const c = await api<ConversationDTO>(`/conversations/${id}`, { method: "PATCH", body: patch });
      setConv(c);
      inbox.upsert(c);
    } finally {
      setBusy(false);
    }
  }

  // Newest first for the inverted list, with day separators.
  const rows = useMemo(() => {
    const out: Row[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      out.push({ kind: "msg", m });
      const prev = messages[i - 1];
      if (!prev || new Date(prev.createdAt).toDateString() !== new Date(m.createdAt).toDateString())
        out.push({ kind: "day", id: `day-${m.createdAt}`, label: dayLabel(m.createdAt) });
    }
    return out;
  }, [messages]);

  const name = conv ? visitorLabel(conv) : "Chat";
  const isTyping = !!inbox.typing[id];
  const status = conv?.status;
  const mine = conv?.assigneeId === myId;

  return (
    <View style={[styles.page, { paddingBottom: insets.bottom }]}>
      <View style={[styles.header, { paddingTop: insets.top + 6 }]}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={{ paddingRight: 4 }}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Pressable style={styles.headerMain} onPress={() => router.push({ pathname: "/visitor/[id]", params: { id } })}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{initials(name)}</Text>
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.headerName} numberOfLines={1}>
              {name}
            </Text>
            <Text style={styles.headerSub} numberOfLines={1}>
              {isTyping ? "typing…" : `${status ? STATUS_LABEL[status] : ""}${conv?.siteName ? ` · ${conv.siteName}` : ""}`}
            </Text>
          </View>
        </Pressable>
      </View>

      {conv && (
        <View style={styles.actions}>
          {(status === "ai" || status === "waiting_human" || (status === "human" && !mine)) && (
            <Action label="Take over" primary disabled={busy} onPress={() => update({ status: "human", assigneeId: myId })} />
          )}
          {(status === "human" || status === "waiting_human") && (
            <Action label="Hand back to AI" disabled={busy} onPress={() => update({ status: "ai", assigneeId: null })} />
          )}
          {status !== "closed" ? (
            <Action label="Close" disabled={busy} onPress={() => update({ status: "closed" })} />
          ) : (
            <Action label="Reopen" disabled={busy} onPress={() => update({ status: "human", assigneeId: myId })} />
          )}
        </View>
      )}

      {status === "waiting_human" && conv?.handoffSummary ? (
        <View style={styles.handoff}>
          <Text style={styles.handoffTitle}>Why the AI handed over</Text>
          <Text style={styles.handoffText}>{conv.handoffSummary}</Text>
        </View>
      ) : null}

      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={Platform.OS === "ios" ? 0 : insets.bottom}>
        {loading ? (
          <ActivityIndicator style={{ flex: 1 }} color={colors.header} />
        ) : (
          <FlatList
            inverted
            data={rows}
            style={{ backgroundColor: colors.chatBg }}
            contentContainerStyle={{ paddingVertical: 8 }}
            keyExtractor={(r) => (r.kind === "msg" ? r.m.id : r.id)}
            onEndReached={loadOlder}
            onEndReachedThreshold={0.3}
            renderItem={({ item }) =>
              item.kind === "day" ? (
                <View style={styles.dayWrap}>
                  <Text style={styles.day}>{item.label}</Text>
                </View>
              ) : (
                <Bubble m={item.m} myId={myId} onRetry={retry} />
              )
            }
          />
        )}
        {status === "closed" ? (
          <Text style={styles.closedNote}>This chat is closed. Reopen it to reply.</Text>
        ) : (
          <View style={styles.composer}>
            <TextInput
              style={styles.input}
              placeholder={status === "ai" ? "Reply (this takes the chat over from the AI)" : "Message"}
              value={draft}
              onChangeText={onType}
              multiline
              maxLength={4000}
            />
            <Pressable style={[styles.sendBtn, !draft.trim() && { opacity: 0.5 }]} onPress={send} disabled={!draft.trim()}>
              <Text style={styles.sendIcon}>➤</Text>
            </Pressable>
          </View>
        )}
      </KeyboardAvoidingView>
    </View>
  );
}

function Action({ label, onPress, primary, disabled }: { label: string; onPress: () => void; primary?: boolean; disabled?: boolean }) {
  return (
    <Pressable onPress={onPress} disabled={disabled} style={[styles.action, primary && styles.actionPrimary, disabled && { opacity: 0.5 }]}>
      <Text style={[styles.actionText, primary && { color: "#fff" }]}>{label}</Text>
    </Pressable>
  );
}

function Bubble({ m, myId, onRetry }: { m: MessageDTO; myId?: string; onRetry: (m: MessageDTO) => void }) {
  if (m.senderType === "system")
    return (
      <View style={styles.dayWrap}>
        <Text style={styles.system}>{m.body}</Text>
      </View>
    );
  const outgoing = m.senderType !== "visitor";
  const bg = m.senderType === "ai" ? colors.ai : outgoing ? colors.mine : colors.theirs;
  const label = m.senderType === "ai" ? "AI assistant" : m.senderType === "agent" && m.senderUserId !== myId ? "Colleague" : null;
  return (
    <Pressable
      onPress={m.pending === "failed" ? () => onRetry(m) : undefined}
      style={[styles.bubble, { backgroundColor: bg, alignSelf: outgoing ? "flex-end" : "flex-start" }, outgoing ? styles.bubbleOut : styles.bubbleIn]}
    >
      {label && <Text style={styles.sender}>{label}</Text>}
      <Text style={styles.body} selectable>
        {m.body}
      </Text>
      <View style={styles.meta}>
        <Text style={styles.metaTime}>{clockTime(m.createdAt)}</Text>
        {outgoing && <Ticks m={m} />}
      </View>
      {m.pending === "failed" && <Text style={styles.failed}>Not sent. Tap to retry.</Text>}
    </Pressable>
  );
}

/** WhatsApp-style status: 🕓 sending, ✓ delivered to the server, ✓✓ blue when the visitor has read it. */
function Ticks({ m }: { m: MessageDTO }) {
  if (m.pending === "sending") return <Text style={styles.tick}>🕓</Text>;
  if (m.pending === "failed") return <Text style={[styles.tick, { color: colors.danger }]}>!</Text>;
  if (m.readAt) return <Text style={[styles.tick, { color: colors.tickRead }]}>✓✓</Text>;
  return <Text style={styles.tick}>✓</Text>;
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.chatBg },
  header: { backgroundColor: colors.header, flexDirection: "row", alignItems: "center", paddingHorizontal: 8, paddingBottom: 8, gap: 4 },
  back: { color: "#fff", fontSize: 34, lineHeight: 34, paddingHorizontal: 6 },
  headerMain: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  avatar: { width: 38, height: 38, borderRadius: 19, backgroundColor: "#8696a0", alignItems: "center", justifyContent: "center" },
  avatarText: { color: "#fff", fontWeight: "700" },
  headerName: { color: "#fff", fontSize: 17, fontWeight: "600" },
  headerSub: { color: "#d1f4ec", fontSize: 12 },
  actions: { flexDirection: "row", gap: 8, padding: 8, backgroundColor: "#fff", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  action: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 16, borderWidth: 1, borderColor: colors.header },
  actionPrimary: { backgroundColor: colors.header },
  actionText: { color: colors.header, fontWeight: "600", fontSize: 13 },
  handoff: { backgroundColor: "#fff4ce", padding: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "#e8d68c" },
  handoffTitle: { fontWeight: "700", color: "#5c4a00", fontSize: 12, marginBottom: 2 },
  handoffText: { color: "#5c4a00", fontSize: 13 },
  dayWrap: { alignItems: "center", marginVertical: 8 },
  day: { backgroundColor: "#ffffffdd", color: colors.muted, fontSize: 12, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8, overflow: "hidden" },
  system: { backgroundColor: "#fff4ce", color: "#5c4a00", fontSize: 12, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8, overflow: "hidden", maxWidth: "85%", textAlign: "center" },
  bubble: { maxWidth: "82%", marginHorizontal: 10, marginVertical: 2, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 4, borderRadius: 10, shadowColor: "#000", shadowOpacity: 0.06, shadowRadius: 1, shadowOffset: { width: 0, height: 1 }, elevation: 1 },
  bubbleOut: { borderTopRightRadius: 2 },
  bubbleIn: { borderTopLeftRadius: 2 },
  sender: { fontSize: 12, fontWeight: "700", color: colors.brand, marginBottom: 2 },
  body: { fontSize: 16, color: colors.text, lineHeight: 21 },
  meta: { flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 4, marginTop: 2 },
  metaTime: { fontSize: 11, color: colors.muted },
  tick: { fontSize: 11, color: colors.muted, fontWeight: "700" },
  failed: { color: colors.danger, fontSize: 12, marginTop: 2 },
  closedNote: { textAlign: "center", color: colors.muted, padding: 14, backgroundColor: "#fff" },
  composer: { flexDirection: "row", alignItems: "flex-end", padding: 6, gap: 6, backgroundColor: colors.chatBg },
  input: { flex: 1, backgroundColor: "#fff", borderRadius: 22, paddingHorizontal: 16, paddingTop: 10, paddingBottom: 10, fontSize: 16, maxHeight: 140 },
  sendBtn: { width: 46, height: 46, borderRadius: 23, backgroundColor: colors.header, alignItems: "center", justifyContent: "center" },
  sendIcon: { color: "#fff", fontSize: 20 },
});
