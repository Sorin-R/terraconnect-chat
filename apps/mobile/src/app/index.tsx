import { router, Stack } from "expo-router";
import { useMemo, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { useAuth } from "@/lib/auth";
import { colors, initials, timeLabel, visitorLabel } from "@/lib/format";
import { useInbox } from "@/lib/inbox";
import type { ConversationDTO } from "@/lib/types";

type Tab = "waiting" | "mine" | "ai" | "closed";
const TABS: { key: Tab; label: string }[] = [
  { key: "waiting", label: "Needs you" },
  { key: "mine", label: "Mine" },
  { key: "ai", label: "AI" },
  { key: "closed", label: "Closed" },
];

export default function Inbox() {
  const { me } = useAuth();
  const { conversations, online, loading, error, reload, typing } = useInbox();
  const [tab, setTab] = useState<Tab>("waiting");
  const [refreshing, setRefreshing] = useState(false);
  const myId = me?.user.id;

  const byTab = useMemo(() => {
    const f: Record<Tab, ConversationDTO[]> = { waiting: [], mine: [], ai: [], closed: [] };
    for (const c of conversations) {
      if (c.status === "waiting_human") f.waiting.push(c);
      else if (c.status === "ai") f.ai.push(c);
      else if (c.status === "closed") f.closed.push(c);
      if (c.status !== "closed" && c.assigneeId === myId) f.mine.push(c);
    }
    return f;
  }, [conversations, myId]);

  const unreadIn = (t: Tab) => byTab[t].reduce((n, c) => n + (c.unreadCount ?? 0), 0);
  const list = byTab[tab];

  return (
    <View style={styles.page}>
      <Stack.Screen
        options={{
          title: "Chats",
          headerRight: () => (
            <Pressable onPress={() => router.push("/settings")} hitSlop={12}>
              <Text style={{ color: "#fff", fontSize: 15 }}>Settings</Text>
            </Pressable>
          ),
        }}
      />
      <View style={styles.tabs}>
        {TABS.map((t) => {
          const n = t.key === "closed" ? 0 : t.key === "waiting" ? byTab.waiting.length : unreadIn(t.key);
          const active = tab === t.key;
          return (
            <Pressable key={t.key} style={[styles.tab, active && styles.tabActive]} onPress={() => setTab(t.key)}>
              <Text style={[styles.tabText, active && styles.tabTextActive]}>{t.label}</Text>
              {n > 0 && (
                <View style={[styles.tabBadge, t.key === "waiting" && { backgroundColor: colors.danger }]}>
                  <Text style={styles.badgeText}>{n > 99 ? "99+" : n}</Text>
                </View>
              )}
            </Pressable>
          );
        })}
      </View>
      {!online && !loading && <Text style={styles.offline}>Connecting… new messages will appear when you are back online.</Text>}
      {error && <Text style={styles.offline}>{error}</Text>}
      {loading ? (
        <ActivityIndicator style={{ marginTop: 40 }} color={colors.header} />
      ) : (
        <FlatList
          data={list}
          keyExtractor={(c) => c.id}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={async () => {
                setRefreshing(true);
                await reload();
                setRefreshing(false);
              }}
            />
          }
          ItemSeparatorComponent={() => <View style={styles.sep} />}
          ListEmptyComponent={<Text style={styles.empty}>{EMPTY[tab]}</Text>}
          renderItem={({ item }) => <Row c={item} typing={!!typing[item.id]} />}
        />
      )}
    </View>
  );
}

const EMPTY: Record<Tab, string> = {
  waiting: "Nobody is waiting for a person right now.",
  mine: "You have no open chats.",
  ai: "No chats with the AI right now.",
  closed: "No closed chats yet.",
};

function Row({ c, typing }: { c: ConversationDTO; typing: boolean }) {
  const name = visitorLabel(c);
  const unread = c.unreadCount ?? 0;
  return (
    <Pressable style={({ pressed }) => [styles.row, pressed && { backgroundColor: "#f5f6f6" }]} onPress={() => router.push({ pathname: "/chat/[id]", params: { id: c.id } })}>
      <View style={[styles.avatar, c.status === "waiting_human" && { backgroundColor: colors.danger }]}>
        <Text style={styles.avatarText}>{initials(name)}</Text>
      </View>
      <View style={{ flex: 1 }}>
        <View style={styles.rowTop}>
          <Text style={styles.name} numberOfLines={1}>
            {name}
          </Text>
          <Text style={[styles.time, unread > 0 && { color: colors.badge }]}>{timeLabel(c.lastMessageAt ?? c.createdAt)}</Text>
        </View>
        <View style={styles.rowTop}>
          <Text style={[styles.preview, typing && { color: colors.badge }]} numberOfLines={1}>
            {typing ? "typing…" : (c.lastMessagePreview ?? "New conversation")}
          </Text>
          {unread > 0 && (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{unread > 99 ? "99+" : unread}</Text>
            </View>
          )}
        </View>
        {c.siteName ? <Text style={styles.site}>{c.siteName}</Text> : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#fff" },
  tabs: { flexDirection: "row", backgroundColor: colors.header },
  tab: { flex: 1, flexDirection: "row", justifyContent: "center", alignItems: "center", paddingVertical: 12, gap: 6, borderBottomWidth: 3, borderBottomColor: "transparent" },
  tabActive: { borderBottomColor: "#fff" },
  tabText: { color: "#cde7e3", fontWeight: "600" },
  tabTextActive: { color: "#fff" },
  tabBadge: { backgroundColor: colors.badge, borderRadius: 10, minWidth: 20, paddingHorizontal: 5, alignItems: "center" },
  offline: { backgroundColor: "#fff4ce", color: "#5c4a00", padding: 8, textAlign: "center", fontSize: 13 },
  row: { flexDirection: "row", paddingHorizontal: 16, paddingVertical: 12, gap: 12, alignItems: "center" },
  avatar: { width: 48, height: 48, borderRadius: 24, backgroundColor: "#8696a0", alignItems: "center", justifyContent: "center" },
  avatarText: { color: "#fff", fontWeight: "700", fontSize: 17 },
  rowTop: { flexDirection: "row", alignItems: "center", gap: 8 },
  name: { flex: 1, fontSize: 16, fontWeight: "600", color: colors.text },
  time: { fontSize: 12, color: colors.muted },
  preview: { flex: 1, color: colors.muted, fontSize: 14, marginTop: 2 },
  site: { color: colors.muted, fontSize: 11, marginTop: 2 },
  badge: { backgroundColor: colors.badge, borderRadius: 11, minWidth: 22, height: 22, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  badgeText: { color: "#fff", fontSize: 12, fontWeight: "700" },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginLeft: 76 },
  empty: { textAlign: "center", color: colors.muted, marginTop: 48, paddingHorizontal: 32 },
});
