import * as SecureStore from "expo-secure-store";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, loadSession, login, logout, onSessionChange, type Session } from "./api";
import { unregisterPush } from "./push";
import type { Me } from "./types";

interface AuthState {
  ready: boolean;
  session: Session | null;
  me: Me | null;
  workspaceId: string | null;
  setWorkspaceId: (id: string) => void;
  signIn: (server: string, email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  reloadMe: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);
const WS_KEY = "tc_workspace";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [workspaceId, setWs] = useState<string | null>(null);

  const reloadMe = useCallback(async () => {
    try {
      const m = await api<Me>("/me");
      setMe(m);
      const saved = await SecureStore.getItemAsync(WS_KEY).catch(() => null);
      setWs(m.workspaces.find((w) => w.id === saved)?.id ?? m.workspaces[0]?.id ?? null);
    } catch (e) {
      // Offline at start: keep the stored session and let the screens retry.
      if (!(e instanceof ApiError) || e.status !== 0) throw e;
    }
  }, []);

  useEffect(() => {
    const off = onSessionChange((s) => {
      setSession(s);
      if (!s) setMe(null);
    });
    loadSession()
      .then(async (s) => {
        setSession(s);
        if (s) await reloadMe().catch(() => {});
      })
      .finally(() => setReady(true));
    return off;
  }, [reloadMe]);

  const value: AuthState = {
    ready,
    session,
    me,
    workspaceId,
    setWorkspaceId: (id) => {
      setWs(id);
      SecureStore.setItemAsync(WS_KEY, id).catch(() => {});
    },
    signIn: async (server, email, password) => {
      await login(server, email, password);
      await reloadMe();
    },
    signOut: async () => {
      await unregisterPush();
      await logout();
    },
    reloadMe,
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth outside AuthProvider");
  return ctx;
}
