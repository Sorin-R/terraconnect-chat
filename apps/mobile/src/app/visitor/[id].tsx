import { useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { api, errorText } from "@/lib/api";
import { colors, STATUS_LABEL, timeLabel, visitorLabel } from "@/lib/format";
import { mailLink, phoneLink, webLink } from "@/lib/messages";
import type { ConversationDetails } from "@/lib/types";

export default function Visitor() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [d, setD] = useState<ConversationDetails | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setD(await api<ConversationDetails>(`/conversations/${id}`));
    } catch (e) {
      setError(errorText(e, "Could not load"));
    }
  }, [id]);
  useEffect(() => void load(), [load]);

  if (error)
    return (
      <Pressable onPress={() => void load()}>
        <Text style={styles.error}>{error} Tap to try again.</Text>
      </Pressable>
    );
  if (!d) return <ActivityIndicator style={{ marginTop: 40 }} color={colors.header} />;
  const { visitor: v, conversation: c } = d;

  return (
    <ScrollView style={styles.page} contentContainerStyle={{ paddingBottom: 32 }}>
      <View style={styles.hero}>
        <Text style={styles.name}>{visitorLabel(c)}</Text>
        <Text style={styles.sub}>{STATUS_LABEL[c.status]}{d.assigneeName ? ` · ${d.assigneeName}` : ""}</Text>
      </View>

      <Section title="Contact">
        <Field label="Name" value={v.name} />
        <Field label="Email" value={v.email} link={mailLink(v.email)} />
      </Section>

      <Section title="Visit">
        <Field label="Website" value={c.siteName ?? null} />
        <Field label="Page" value={v.pageUrl} link={webLink(v.pageUrl)} />
        <Field label="First seen" value={v.firstSeen ? new Date(v.firstSeen).toLocaleString() : null} />
        <Field label="Last seen" value={v.lastSeen ? timeLabel(v.lastSeen) : null} />
        <Field label="Chats" value={String(v.conversations)} />
        <Field label="Device" value={v.userAgent} />
      </Section>

      {c.handoffSummary ? (
        <Section title="Why the AI handed over">
          <Text style={styles.para}>{c.handoffSummary}</Text>
        </Section>
      ) : null}

      {d.leads.length > 0 && (
        <Section title="Details the AI collected">
          {d.leads.map((l, i) => (
            <View key={i} style={i > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: 8 } : undefined}>
              <Field label="Name" value={l.name} />
              <Field label="Email" value={l.email} link={mailLink(l.email)} />
              <Field label="Phone" value={l.phone} link={phoneLink(l.phone)} />
              <Field label="Company" value={l.company} />
              <Field label="Notes" value={l.notes} />
            </View>
          ))}
        </Section>
      )}
    </ScrollView>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

async function openLink(link: string) {
  try {
    await Linking.openURL(link);
  } catch {
    Alert.alert("Can't open that", "No app on this phone can open it.");
  }
}

function Field({ label, value, link }: { label: string; value: string | null; link?: string }) {
  if (!value) return null;
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <Text style={[styles.value, link && { color: colors.brand }]} onPress={link ? () => void openLink(link) : undefined} selectable>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#f0f2f5" },
  hero: { backgroundColor: "#fff", alignItems: "center", padding: 20, marginBottom: 8 },
  name: { fontSize: 22, fontWeight: "600", color: colors.text },
  sub: { color: colors.muted, marginTop: 4 },
  section: { backgroundColor: "#fff", padding: 16, marginBottom: 8, gap: 8 },
  sectionTitle: { color: colors.header, fontWeight: "700", fontSize: 13 },
  field: { gap: 2 },
  label: { color: colors.muted, fontSize: 12 },
  value: { color: colors.text, fontSize: 15 },
  para: { color: colors.text, fontSize: 15, lineHeight: 21 },
  error: { color: colors.danger, padding: 24, textAlign: "center" },
});
