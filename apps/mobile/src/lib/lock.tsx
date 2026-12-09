import * as LocalAuthentication from "expo-local-authentication";
import * as SecureStore from "expo-secure-store";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { colors } from "./format";

const KEY = "tc_app_lock";
const RELOCK_AFTER_MS = 30_000;

export async function isLockEnabled(): Promise<boolean> {
  return (await SecureStore.getItemAsync(KEY).catch(() => null)) === "1";
}

/** Turning the lock on asks for Face ID / fingerprint once, so nobody locks themselves out. */
export async function setLockEnabled(on: boolean): Promise<string | null> {
  if (on) {
    if (!(await LocalAuthentication.hasHardwareAsync()) || !(await LocalAuthentication.isEnrolledAsync()))
      return "Set up Face ID, Touch ID or a fingerprint on this phone first.";
    const r = await LocalAuthentication.authenticateAsync({ promptMessage: "Turn on app lock" });
    if (!r.success) return "Not confirmed, app lock stays off.";
  }
  await SecureStore.setItemAsync(KEY, on ? "1" : "0");
  lockListeners.forEach((l) => l(on));
  return null;
}

const lockListeners = new Set<(on: boolean) => void>();

/** Covers the app until the agent unlocks with biometrics (falls back to the phone passcode). */
export function LockGate({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useState(false);
  const [locked, setLocked] = useState(true);
  const [checked, setChecked] = useState(false);
  const backgroundAt = useRef<number | null>(null);

  async function unlock() {
    const r = await LocalAuthentication.authenticateAsync({ promptMessage: "Unlock Terraconnect Support" });
    if (r.success) setLocked(false);
  }

  useEffect(() => {
    isLockEnabled().then((on) => {
      setEnabled(on);
      setLocked(on);
      setChecked(true);
      if (on) unlock();
    });
    const l = (on: boolean) => {
      setEnabled(on);
      if (!on) setLocked(false);
    };
    lockListeners.add(l);
    return () => void lockListeners.delete(l);
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (!enabled) return;
      if (s === "background") backgroundAt.current = Date.now();
      if (s === "active" && backgroundAt.current && Date.now() - backgroundAt.current > RELOCK_AFTER_MS) {
        setLocked(true);
        unlock();
      }
      if (s === "active") backgroundAt.current = null;
    });
    return () => sub.remove();
  }, [enabled]);

  if (!checked) return null;
  return (
    <View style={{ flex: 1 }}>
      {children}
      {enabled && locked && (
        <View style={[StyleSheet.absoluteFill, styles.cover]}>
          <Text style={styles.title}>Terraconnect Support is locked</Text>
          <Pressable style={styles.button} onPress={unlock}>
            <Text style={styles.buttonText}>Unlock</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  cover: { backgroundColor: colors.header, alignItems: "center", justifyContent: "center", gap: 24 },
  title: { color: "#fff", fontSize: 18, fontWeight: "600" },
  button: { backgroundColor: "#fff", paddingHorizontal: 32, paddingVertical: 12, borderRadius: 24 },
  buttonText: { color: colors.header, fontWeight: "700", fontSize: 16 },
});
