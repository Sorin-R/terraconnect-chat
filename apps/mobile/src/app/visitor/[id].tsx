import { useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { api } from "@/lib/api";
import { colors, STATUS_LABEL, timeLabel, visitorLabel } from "@/lib/format";
import type { ConversationDetails } from "@/lib/types";

export default function Visitor() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [d, setD] = useState<ConversationDetails | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<ConversationDetails>(`/conversations/${id}`)
      .then(setD)
      .catch((e) => setError(e instanceof Error ? e.message : "Could not load"));
  }, [id]);

  if (error) return <Text style={styles.error}>{error}</Text>;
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
        <Field label="Email" value={v.email} link={v.email ? `mailto:${v.email}` : undefined} />
      </Section>

      <Section title="Visit">
        <Field label="Website" value={c.siteName ?? null} />
        <Field label="Page" value={v.pageUrl} link={v.pageUrl ?? undefined} />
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
              <Field label="Email" value={l.email} link={l.email ? `mailto:${l.email}` : undefined} />
              <Field label="Phone" value={l.phone} link={l.phone ? `tel:${l.phone.replace(/\s/g, "")}` : undefined} />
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

function Field({ label, value, link }: { label: string; value: string | null; link?: string }) {
  if (!value) return null;
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <Text style={[styles.value, link && { color: colors.brand }]} onPress={link ? () => Linking.openURL(link) : undefined} selectable>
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
