import { useEffect, useState, type FormEvent } from "react";
import type { SiteDTO } from "@tc/shared";
import { api } from "../api";

const parseDomains = (s: string) => s.split(/[\s,]+/).map((d) => d.trim()).filter(Boolean);

export function SitesPage({ workspaceId, canAdmin }: { workspaceId: string; canAdmin: boolean }) {
  const [sites, setSites] = useState<SiteDTO[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [domains, setDomains] = useState("");

  const load = () => api<SiteDTO[]>(`/workspaces/${workspaceId}/sites`).then(setSites, (e) => setError(e.message));
  useEffect(() => void load(), [workspaceId]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api(`/workspaces/${workspaceId}/sites`, { method: "POST", body: { name, allowedDomains: parseDomains(domains) } });
      setName("");
      setDomains("");
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <section>
      <h1>Websites</h1>
      <p className="muted">Each website gets its own chat key. The chat only works on the domains you list.</p>
      {error && <div className="error">{error}</div>}
      {sites.map((s) => (
        <SiteCard key={s.id} site={s} canAdmin={canAdmin} onChange={load} />
      ))}
      {canAdmin && (
        <form className="card" onSubmit={create}>
          <h2>Add a website</h2>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="My company" required /></label>
          <label>
            Allowed domains
            <input value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="example.com, *.example.com" />
          </label>
          <button>Add website</button>
        </form>
      )}
    </section>
  );
}

function SiteCard({ site, canAdmin, onChange }: { site: SiteDTO; canAdmin: boolean; onChange: () => void }) {
  const [embed, setEmbed] = useState<string>("");
  const [domains, setDomains] = useState(site.allowedDomains.join(", "));
  const [msg, setMsg] = useState<string | null>(null);
  const [look, setLook] = useState({
    title: site.settings.title ?? "Chat with us",
    greeting: site.settings.greeting ?? "Hi! How can we help you today?",
    primaryColor: site.settings.primaryColor ?? "#0b5fff",
    theme: site.settings.theme ?? "light",
    assistantName: site.settings.assistantName ?? "Assistant",
    autoCloseMinutes: site.settings.autoCloseMinutes ?? 5,
    position: site.settings.position ?? "right",
  });

  async function saveLook() {
    try {
      await api(`/sites/${site.id}`, { method: "PATCH", body: { settings: look } });
      setMsg("Chat appearance saved. Visitors see it on their next page load.");
      onChange();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  useEffect(() => {
    api<{ embedCode: string }>(`/sites/${site.id}`).then((d) => setEmbed(d.embedCode));
  }, [site.id, site.siteKey]);

  async function saveDomains() {
    try {
      await api(`/sites/${site.id}`, { method: "PATCH", body: { allowedDomains: parseDomains(domains) } });
      setMsg("Saved");
      onChange();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  async function rotate() {
    if (!confirm("The current code stops working on every website using it. Continue?")) return;
    await api(`/sites/${site.id}/rotate-key`, { method: "POST" });
    onChange();
  }

  return (
    <div className="card">
      <h2>{site.name}</h2>
      <div className="small muted">Install: paste this before &lt;/body&gt; on every page.</div>
      <pre className="code">{embed}</pre>
      <button className="secondary" onClick={() => navigator.clipboard.writeText(embed).then(() => setMsg("Copied"))}>
        Copy code
      </button>
      <label>
        Allowed domains
        <input value={domains} onChange={(e) => setDomains(e.target.value)} disabled={!canAdmin} />
      </label>
      {canAdmin && (
        <div className="row">
          <button onClick={saveDomains}>Save domains</button>
          <button className="danger" onClick={rotate}>New key</button>
        </div>
      )}
      <h3>Chat appearance</h3>
      <label>Title<input value={look.title} maxLength={80} onChange={(e) => setLook({ ...look, title: e.target.value })} disabled={!canAdmin} /></label>
      <label>Greeting<input value={look.greeting} maxLength={500} onChange={(e) => setLook({ ...look, greeting: e.target.value })} disabled={!canAdmin} /></label>
      <label>
        End quiet chats after (minutes, 0 = never)
        <input type="number" min={0} max={1440} value={look.autoCloseMinutes} onChange={(e) => setLook({ ...look, autoCloseMinutes: Math.max(0, Math.min(1440, Number(e.target.value) || 0)) })} disabled={!canAdmin} />
        <span className="small muted">Only when the visitor has had a reply. A visitor still waiting for an answer is never cut off.</span>
      </label>
      <label>AI assistant name<input value={look.assistantName} maxLength={40} onChange={(e) => setLook({ ...look, assistantName: e.target.value })} disabled={!canAdmin} /></label>
      <div className="row">
        <label>
          Main colour
          <input type="color" value={look.primaryColor} onChange={(e) => setLook({ ...look, primaryColor: e.target.value })} disabled={!canAdmin} />
        </label>
        <label>
          Theme
          <select value={look.theme} onChange={(e) => setLook({ ...look, theme: e.target.value as "light" | "dark" | "auto" })} disabled={!canAdmin}>
            <option value="light">Light</option>
            <option value="dark">Dark (for dark websites)</option>
            <option value="auto">Match website (follows its light/dark switch)</option>
          </select>
        </label>
        <label>
          Position
          <select value={look.position} onChange={(e) => setLook({ ...look, position: e.target.value as "left" | "right" })} disabled={!canAdmin}>
            <option value="right">Bottom right</option>
            <option value="left">Bottom left</option>
          </select>
        </label>
      </div>
      {canAdmin && <button onClick={saveLook}>Save appearance</button>}
      {msg && <div className="small">{msg}</div>}
    </div>
  );
}
