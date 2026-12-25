import * as LocalAuthentication from "expo-local-authentication";
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { useAuth } from "./auth";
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

/**
 * Covers the app until the agent unlocks with biometrics (falls back to the phone passcode), and whenever it is not in
 * front, so the picture an iPhone keeps for its app switcher shows no visitor messages.
 */
export function LockGate({ children }: { children: ReactNode }) {
  const { ready, session, signOut } = useAuth();
  const [enabled, setEnabled] = useState(false);
  const [locked, setLocked] = useState(true);
  const [checked, setChecked] = useState(false);
  const [inFront, setInFront] = useState(AppState.currentState !== "background");
  const [problem, setProblem] = useState<string | null>(null);
  /** How often the app came back from the background: each time the question is asked again. */
  const [returns, setReturns] = useState(0);
  const backgroundAt = useRef<number | null>(null);
  const asking = useRef(false);
  const signedIn = !!session;

  const unlock = useCallback(async () => {
    if (asking.current) return;
    asking.current = true;
    setProblem(null);
    try {
      const r = await LocalAuthentication.authenticateAsync({ promptMessage: "Unlock Terraconnect Support" });
      if (r.success) setLocked(false);
      else if (r.error === "not_enrolled" || r.error === "passcode_not_set" || r.error === "not_available")
        setProblem("This phone has no Face ID, fingerprint or passcode any more. Set one up in the phone settings, or sign out and in again.");
    } catch {
      setProblem("Unlocking didn't work. Try again.");
    } finally {
      asking.current = false;
    }
  }, []);

  useEffect(() => {
    void isLockEnabled().then((on) => {
      setEnabled(on);
      setLocked(on);
      setChecked(true);
    });
    const l = (on: boolean) => {
      setEnabled(on);
      setLocked(false); // they just confirmed it is them
    };
    lockListeners.add(l);
    return () => void lockListeners.delete(l);
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      setInFront(s === "active");
      if (!enabled) return;
      if (s === "background") backgroundAt.current = Date.now();
      if (s !== "active") return;
      if (backgroundAt.current && Date.now() - backgroundAt.current > RELOCK_AFTER_MS) setLocked(true);
      if (backgroundAt.current) setReturns((n) => n + 1);
      backgroundAt.current = null;
    });
    return () => sub.remove();
  }, [enabled]);

  // Nothing to protect on the sign-in screen, and whoever just typed the password needs no second check.
  const mustUnlock = checked && enabled && locked && signedIn;
  useEffect(() => {
    if (mustUnlock) void unlock();
  }, [mustUnlock, returns, unlock]);
  useEffect(() => {
    if (checked && ready && !signedIn) setLocked(false);
  }, [checked, ready, signedIn]);

  function askSignOut() {
    Alert.alert("Sign out?", "You will need your email and password to come back.", [
      { text: "Cancel", style: "cancel" },
      { text: "Sign out", style: "destructive", onPress: () => void signOut() },
    ]);
  }

  if (!checked) return null;
  return (
    <View style={{ flex: 1 }}>
      {children}
      {signedIn && enabled && (locked || !inFront) && (
        <View style={[StyleSheet.absoluteFill, styles.cover]}>
          {locked && (
            <>
              <Text style={styles.title}>Terraconnect Support is locked</Text>
              {problem && <Text style={styles.problem}>{problem}</Text>}
              <Pressable style={styles.button} onPress={() => void unlock()}>
                <Text style={styles.buttonText}>Unlock</Text>
              </Pressable>
              <Pressable onPress={askSignOut} hitSlop={12}>
                <Text style={styles.link}>Sign out</Text>
              </Pressable>
            </>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  cover: { backgroundColor: colors.header, alignItems: "center", justifyContent: "center", gap: 24 },
  title: { color: "#fff", fontSize: 18, fontWeight: "600" },
  problem: { color: "#d1f4ec", fontSize: 14, textAlign: "center", paddingHorizontal: 32 },
  link: { color: "#d1f4ec", fontSize: 14 },
  button: { backgroundColor: "#fff", paddingHorizontal: 32, paddingVertical: 12, borderRadius: 24 },
  buttonText: { color: colors.header, fontWeight: "700", fontSize: 16 },
});
