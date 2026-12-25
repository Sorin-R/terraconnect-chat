import { useSyncExternalStore } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { api, getSession, onSessionChange, setSession } from "./api";
import { useApi } from "./hooks";
import { LoginPage } from "./pages/Login";
import { SitesPage } from "./pages/Sites";
import { TeamPage } from "./pages/Team";
import { InboxPage } from "./pages/Inbox";
import { AiPage } from "./pages/Ai";
import { BackupsPage } from "./pages/Backups";
import { AccountPage } from "./pages/Account";
import { AnalyticsPage } from "./pages/Analytics";

export interface Me {
  user: { id: string; email: string; name: string };
  workspaces: { id: string; name: string; role: "owner" | "admin" | "agent" }[];
}

export function App() {
  const session = useSyncExternalStore(onSessionChange, getSession);
  // The key gives every account a console of its own: nothing of one person is left for the next.
  return session ? <Console key={session.userId} /> : <LoginPage />;
}

function Console() {
  const { data: me, error, reload } = useApi<Me>("/me");
  if (!me) {
    if (!error) return <div className="center">Loading…</div>;
    return (
      <div className="center">
        <div className="card">
          <p>Could not load your account: {error}</p>
          <div className="row">
            <button onClick={reload}>Try again</button>
            <button className="secondary" onClick={() => setSession(null)}>Sign out</button>
          </div>
        </div>
      </div>
    );
  }
  const ws = me.workspaces[0];
  if (!ws) return <div className="center">You are not a member of any workspace yet.</div>;
  const canAdmin = ws.role !== "agent";

  return (
    <div className="layout">
      <aside>
        <div className="brand">Terraconnect Chat</div>
        <div className="muted small">{ws.name}</div>
        <nav>
          <NavLink to="/inbox">Inbox</NavLink>
          {canAdmin && <NavLink to="/analytics">Analytics</NavLink>}
          <NavLink to="/sites">Websites</NavLink>
          {canAdmin && <NavLink to="/ai">AI assistant</NavLink>}
          <NavLink to="/team">Team</NavLink>
          {ws.role === "owner" && <NavLink to="/backups">Backups</NavLink>}
        </nav>
        <div className="spacer" />
        <NavLink to="/account" className="small">{me.user.name}</NavLink>
        <button
          className="link"
          onClick={async () => {
            const s = getSession();
            if (s) await api("/auth/logout", { method: "POST", body: { refreshToken: s.refreshToken } }).catch(() => {});
            setSession(null);
          }}
        >
          Sign out
        </button>
        <a className="small muted" href="https://github.com/Sorin-R/terraconnect-chat" target="_blank" rel="noopener">Source code (AGPL-3.0)</a>
      </aside>
      <main>
        <Routes>
          <Route path="/inbox" element={<InboxPage workspaceId={ws.id} me={me} />} />
          <Route path="/sites" element={<SitesPage workspaceId={ws.id} canAdmin={canAdmin} />} />
          {canAdmin && <Route path="/analytics" element={<AnalyticsPage workspaceId={ws.id} />} />}
          {canAdmin && <Route path="/ai" element={<AiPage workspaceId={ws.id} />} />}
          <Route path="/team" element={<TeamPage workspaceId={ws.id} canAdmin={canAdmin} />} />
          {ws.role === "owner" && <Route path="/backups" element={<BackupsPage />} />}
          <Route path="/account" element={<AccountPage me={me} />} />
          <Route path="*" element={<Navigate to="/inbox" replace />} />
        </Routes>
      </main>
    </div>
  );
}
