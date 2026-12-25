import * as SecureStore from "expo-secure-store";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { api, errorText, getSession, loadSession, login, logout, onSessionChange, type Session } from "./api";
import { unregisterPush } from "./push";
import type { Me } from "./types";

interface AuthState {
  ready: boolean;
  session: Session | null;
  me: Me | null;
  workspaceId: string | null;
  /** Why the account could not be loaded. It is tried again by itself. */
  problem: string | null;
  setWorkspaceId: (id: string) => void;
  signIn: (server: string, email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);
const WS_KEY = "tc_workspace";
const RETRY_FIRST_MS = 3000;
const RETRY_MAX_MS = 60_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [workspaceId, setWs] = useState<string | null>(null);

  const [problem, setProblem] = useState<string | null>(null);

  /** Loads who is signed in and picks their workspace. */
  const loadMe = useCallback(async () => {
    const userId = getSession()?.userId;
    if (!userId) return;
    const [m, saved] = await Promise.all([api<Me>("/me"), SecureStore.getItemAsync(WS_KEY).catch(() => null)]);
    if (getSession()?.userId !== userId) return; // signed out meanwhile
    setMe(m);
    setWs(m.workspaces.find((w) => w.id === saved)?.id ?? m.workspaces[0]?.id ?? null);
    setProblem(m.workspaces.length ? null : "Your account isn't part of a team any more. Ask the owner of the chat to add you again.");
  }, []);

  useEffect(() => {
    const off = onSessionChange((s) => {
      setSession(s);
      if (s) return;
      setMe(null);
      setWs(null);
      setProblem(null);
    });
    void loadSession()
      .then(setSession)
      .finally(() => setReady(true));
    return off;
  }, []);

  // The app may start without internet. Keep the stored session and try until the server answers.
  const signedIn = !!session;
  useEffect(() => {
    if (!signedIn || me) return;
    let stopped = false;
    let delay = RETRY_FIRST_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = () => {
      clearTimeout(timer);
      loadMe().catch((e: unknown) => {
        if (stopped || !getSession()) return;
        setProblem(errorText(e));
        clearTimeout(timer);
        timer = setTimeout(attempt, delay);
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      });
    };
    attempt();
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") attempt();
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
      sub.remove();
    };
  }, [signedIn, me, loadMe]);

  const value = useMemo<AuthState>(
    () => ({
      ready,
      session,
      me,
      workspaceId,
      problem,
      setWorkspaceId: (id) => {
        setWs(id);
        SecureStore.setItemAsync(WS_KEY, id).catch(() => {});
      },
      signIn: login,
      signOut: async () => {
        await unregisterPush();
        await logout();
      },
    }),
    [ready, session, me, workspaceId, problem],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth outside AuthProvider");
  return ctx;
}
