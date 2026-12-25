import Constants from "expo-constants";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { api, errorText, getServer } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { colors } from "@/lib/format";
import { isLockEnabled, setLockEnabled } from "@/lib/lock";
import { registerPush } from "@/lib/push";
import type { NotificationPrefs } from "@/lib/types";

const MODES: { key: NotificationPrefs["mode"]; label: string; hint: string }[] = [
  { key: "all", label: "Every visitor message", hint: "Every new chat, even while the AI is answering, plus handoffs." },
  { key: "handoffs", label: "When a person is needed", hint: "Handoffs, plus replies in chats you took over." },
  { key: "mine", label: "Only my chats", hint: "Replies in chats assigned to you." },
  { key: "off", label: "Off", hint: "No notifications on any device." },
];

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export default function Settings() {
  const { me, workspaceId, setWorkspaceId, signOut } = useAuth();
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [quiet, setQuiet] = useState(false);
  const [start, setStart] = useState("22:00");
  const [end, setEnd] = useState("07:00");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [lock, setLock] = useState(false);
  const [pushStatus, setPushStatus] = useState<string>("Checking…");

  const loadPrefs = useCallback(async () => {
    setLoadError(null);
    try {
      const p = await api<NotificationPrefs>("/me/notifications");
      setPrefs(p);
      setQuiet(!!(p.quietStart && p.quietEnd));
      if (p.quietStart) setStart(p.quietStart);
      if (p.quietEnd) setEnd(p.quietEnd);
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void loadPrefs();
    void isLockEnabled().then(setLock);
    void registerPush().then((r) => setPushStatus(r.ok ? "This phone gets notifications." : r.reason));
  }, [loadPrefs]);

  async function save(next: Partial<NotificationPrefs> & { quietOn?: boolean } = {}) {
    if (!prefs) return;
    const quietOn = next.quietOn ?? quiet;
    if (quietOn && (!HHMM.test(start) || !HHMM.test(end))) return setNote("Use 24-hour times like 22:00.");
    setSaving(true);
    setNote(null);
    try {
      const body = {
        mode: next.mode ?? prefs.mode,
        quietStart: quietOn ? start : null,
        quietEnd: quietOn ? end : null,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/London",
      };
      setPrefs({ ...prefs, ...(await api<NotificationPrefs>("/me/notifications", { method: "PUT", body })) });
      setNote("Saved");
    } catch (e) {
      setNote(errorText(e, "Not saved"));
      setQuiet(!!(prefs.quietStart && prefs.quietEnd)); // show what is really set
    } finally {
      setSaving(false);
    }
  }

  async function toggleLock(on: boolean) {
    try {
      const err = await setLockEnabled(on);
      if (err) Alert.alert("App lock", err);
      else setLock(on);
    } catch (e) {
      Alert.alert("App lock", errorText(e));
    }
  }

  return (
    <ScrollView style={styles.page} contentContainerStyle={{ paddingBottom: 40 }}>
      <Text style={styles.heading}>Notify me about</Text>
      <View style={styles.card}>
        {loadError ? (
          <Pressable onPress={() => void loadPrefs()}>
            <Text style={{ color: colors.danger }}>{loadError} Tap to try again.</Text>
          </Pressable>
        ) : !prefs ? (
          <ActivityIndicator color={colors.header} />
        ) : (
          MODES.map((m) => (
            <Pressable key={m.key} style={styles.option} onPress={() => void save({ mode: m.key })} disabled={saving}>
              <View style={[styles.radio, prefs.mode === m.key && styles.radioOn]} />
              <View style={{ flex: 1 }}>
                <Text style={styles.optionLabel}>{m.label}</Text>
                <Text style={styles.hint}>{m.hint}</Text>
              </View>
            </Pressable>
          ))
        )}
        <Text style={styles.hint}>{pushStatus}</Text>
      </View>

      <Text style={styles.heading}>Quiet hours</Text>
      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <Text style={styles.optionLabel}>Silence notifications at night</Text>
          <Switch
            value={quiet}
            disabled={!prefs || saving}
            onValueChange={(v) => {
              setQuiet(v);
              void save({ quietOn: v });
            }}
          />
        </View>
        {quiet && (
          <View style={styles.times}>
            <TimeBox label="From" value={start} onChange={setStart} onDone={() => void save()} />
            <TimeBox label="To" value={end} onChange={setEnd} onDone={() => void save()} />
          </View>
        )}
        <Text style={styles.hint}>A visitor who has waited 2 minutes for a person still alerts you, even in quiet hours.</Text>
      </View>
      {note && <Text style={[styles.note, note !== "Saved" && { color: colors.danger }]}>{note}</Text>}

      <Text style={styles.heading}>Security</Text>
      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <View style={{ flex: 1 }}>
            <Text style={styles.optionLabel}>Lock with Face ID / fingerprint</Text>
            <Text style={styles.hint}>Asks again after the app has been in the background for 30 seconds.</Text>
          </View>
          <Switch value={lock} onValueChange={(on) => void toggleLock(on)} />
        </View>
      </View>

      {me && me.workspaces.length > 1 && (
        <>
          <Text style={styles.heading}>Workspace</Text>
          <View style={styles.card}>
            {me.workspaces.map((w) => (
              <Pressable key={w.id} style={styles.option} onPress={() => setWorkspaceId(w.id)}>
                <View style={[styles.radio, workspaceId === w.id && styles.radioOn]} />
                <Text style={styles.optionLabel}>{w.name}</Text>
              </Pressable>
            ))}
          </View>
        </>
      )}

      <Text style={styles.heading}>Account</Text>
      <View style={styles.card}>
        <Text style={styles.optionLabel}>{me?.user.name}</Text>
        <Text style={styles.hint}>{me?.user.email}</Text>
        <Text style={styles.hint}>{getServer().replace(/^https:\/\//, "")}</Text>
        <Pressable
          style={styles.signOut}
          onPress={() =>
            Alert.alert("Sign out?", "This phone will stop getting notifications.", [
              { text: "Cancel", style: "cancel" },
              { text: "Sign out", style: "destructive", onPress: () => void signOut() },
            ])
          }
        >
          <Text style={styles.signOutText}>Sign out</Text>
        </Pressable>
      </View>
      <Text style={styles.version}>Version {Constants.expoConfig?.version}</Text>
    </ScrollView>
  );
}

function TimeBox({ label, value, onChange, onDone }: { label: string; value: string; onChange: (v: string) => void; onDone: () => void }) {
  return (
    <View style={{ flex: 1 }}>
      <Text style={styles.hint}>{label}</Text>
      <TextInput
        style={styles.timeInput}
        value={value}
        onChangeText={(t) => onChange(t.replace(/[^\d:]/g, "").slice(0, 5))}
        onEndEditing={onDone}
        keyboardType="numbers-and-punctuation"
        placeholder="22:00"
        maxLength={5}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#f0f2f5" },
  heading: { color: colors.header, fontWeight: "700", fontSize: 13, marginTop: 20, marginBottom: 6, marginHorizontal: 16 },
  card: { backgroundColor: "#fff", padding: 16, gap: 12 },
  option: { flexDirection: "row", alignItems: "center", gap: 12 },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, borderColor: "#8696a0" },
  radioOn: { borderColor: colors.header, backgroundColor: colors.header },
  optionLabel: { fontSize: 16, color: colors.text },
  hint: { fontSize: 13, color: colors.muted },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  times: { flexDirection: "row", gap: 16 },
  timeInput: { borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10, fontSize: 18, marginTop: 4 },
  note: { color: colors.header, marginHorizontal: 16, marginTop: 8 },
  signOut: { alignSelf: "flex-start", paddingVertical: 8 },
  signOutText: { color: colors.danger, fontSize: 16, fontWeight: "600" },
  version: { textAlign: "center", color: colors.muted, marginTop: 24, fontSize: 12 },
});
