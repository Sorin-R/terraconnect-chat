import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, FlatList, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api, errorText, newClientId } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { clockTime, colors, dayLabel, initials, STATUS_LABEL, visitorLabel } from "@/lib/format";
import { useInbox } from "@/lib/inbox";
import { typingSignal } from "@/lib/live";
import { catchUp, mergeMessages, PAGE } from "@/lib/messages";
import { setOpenConversation } from "@/lib/push";
import type { ConversationDTO, ConversationStatus, MessageDTO } from "@/lib/types";

type Row = { kind: "msg"; m: MessageDTO } | { kind: "day"; id: string; label: string };

export default function Chat() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = useSafeAreaInsets();
  const { me } = useAuth();
  const { conversations, typing: typingIn, upsert, markSeen, send: sendMessage, sendTyping, subscribe } = useInbox();
  const fromList = conversations.find((c) => c.id === id);
  const [conv, setConv] = useState<ConversationDTO | undefined>(fromList);
  const [messages, setMessages] = useState<MessageDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [olderDone, setOlderDone] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [inFront, setInFront] = useState(AppState.currentState === "active");
  const loadingOlder = useRef(false);
  const myId = me?.user.id;

  useEffect(() => {
    if (fromList) setConv((c) => ({ ...c, ...fromList }));
  }, [fromList]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => setInFront(s === "active"));
    return () => sub.remove();
  }, []);

  /** Gets the newest messages, and the conversation itself: we may come from a notification. Keeps what is already here. */
  const load = useCallback(async () => {
    try {
      const [rows, details] = await Promise.all([
        api<MessageDTO[]>(`/conversations/${id}/messages`),
        api<{ conversation: ConversationDTO }>(`/conversations/${id}`),
      ]);
      setMessages((prev) => {
        const { messages: next, gap } = catchUp(prev, rows);
        if (gap || !prev.some((m) => !m.pending)) setOlderDone(rows.length < PAGE);
        return next;
      });
      setConv((c) => ({ ...c, ...details.conversation }));
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e, "Could not load this chat."));
    } finally {
      setLoading(false);
    }
  }, [id]);
  useEffect(() => void load(), [load]);

  const lastVisitorId = useMemo(() => messages.findLast((m) => m.senderType === "visitor")?.id, [messages]);

  // While this chat is on screen: no banners for it, and visitor messages are marked read.
  useFocusEffect(
    useCallback(() => {
      if (!inFront) return;
      setOpenConversation(id);
      markSeen(id, lastVisitorId);
      return () => {
        setOpenConversation(null);
        markSeen(null);
      };
    }, [id, lastVisitorId, inFront, markSeen]),
  );

  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === "catchUp") void load();
        if (e.type === "message" && e.conversation.id === id) {
          setConv((c) => ({ ...c, ...e.conversation }));
          setMessages((prev) => mergeMessages(prev, [e.message]));
        }
        if (e.type === "read" && e.conversationId === id) {
          const ids = new Set(e.messageIds);
          const now = new Date().toISOString();
          setMessages((prev) => prev.map((m) => (ids.has(m.id) && !m.readAt ? { ...m, readAt: now } : m)));
        }
      }),
    [id, subscribe, load],
  );

  async function loadOlder() {
    const oldest = messages.find((m) => !m.pending);
    if (olderDone || loading || loadingOlder.current || !oldest) return;
    loadingOlder.current = true;
    try {
      const older = await api<MessageDTO[]>(`/conversations/${id}/messages?before=${oldest.id}`);
      if (older.length < PAGE) setOlderDone(true);
      setMessages((prev) => mergeMessages(prev, older));
    } catch {
      /* no connection: scrolling up again asks again */
    } finally {
      loadingOlder.current = false;
    }
  }

  const typing = useMemo(() => typingSignal((isTyping) => sendTyping(id, isTyping)), [id, sendTyping]);
  useEffect(() => () => typing.stop(), [typing]);

  function onType(text: string) {
    setDraft(text);
    if (text) typing.keyPressed();
    else typing.stop();
  }

  async function deliver(body: string, clientId: string) {
    try {
      const saved = await sendMessage(id, body, clientId);
      setMessages((prev) => mergeMessages(prev, [{ ...saved, clientId }]));
    } catch (e) {
      // It may have arrived after all, with the answer lost: then it is no longer waiting here.
      setMessages((prev) => prev.map((m) => (m.clientId === clientId && m.pending ? { ...m, pending: "failed", problem: errorText(e) } : m)));
    }
  }

  function send() {
    const body = draft.trim();
    if (!body) return;
    setDraft("");
    typing.stop();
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
    void deliver(body, clientId);
  }

  function retry(m: MessageDTO) {
    if (!m.clientId) return;
    setMessages((prev) => prev.map((x) => (x.clientId === m.clientId ? { ...x, pending: "sending" } : x)));
    void deliver(m.body, m.clientId);
  }

  async function update(patch: { status?: ConversationStatus; assigneeId?: string | null }) {
    setBusy(true);
    try {
      const c = await api<ConversationDTO>(`/conversations/${id}`, { method: "PATCH", body: patch });
      setConv((old) => ({ ...old, ...c }));
      upsert(c);
    } catch (e) {
      Alert.alert("Not changed", errorText(e));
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
  const isTyping = !!typingIn[id];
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
            <Action label="Take over" primary disabled={busy} onPress={() => void update({ status: "human", assigneeId: myId })} />
          )}
          {(status === "human" || status === "waiting_human") && (
            <Action label="Hand back to AI" disabled={busy} onPress={() => void update({ status: "ai", assigneeId: null })} />
          )}
          {status !== "closed" ? (
            <Action label="Close" disabled={busy} onPress={() => void update({ status: "closed" })} />
          ) : (
            <Action label="Reopen" disabled={busy} onPress={() => void update({ status: "human", assigneeId: myId })} />
          )}
        </View>
      )}

      {status === "waiting_human" && conv?.handoffSummary ? (
        <View style={styles.handoff}>
          <Text style={styles.handoffTitle}>Why the AI handed over</Text>
          <Text style={styles.handoffText}>{conv.handoffSummary}</Text>
        </View>
      ) : null}

      {loadError && (
        <Pressable onPress={() => void load()}>
          <Text style={styles.problem}>{loadError} Tap to try again.</Text>
        </Pressable>
      )}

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
            onEndReached={() => void loadOlder()}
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
      {m.pending === "failed" && <Text style={styles.failed}>Not sent. {m.problem ?? ""} Tap to retry.</Text>}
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
  problem: { backgroundColor: "#fff4ce", color: "#5c4a00", padding: 8, textAlign: "center", fontSize: 13 },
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
