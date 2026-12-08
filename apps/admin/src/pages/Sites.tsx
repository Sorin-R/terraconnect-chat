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
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Terraconnect" required /></label>
          <label>
            Allowed domains
            <input value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="terraconnect.co.uk, *.client.com" />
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
      {msg && <div className="small">{msg}</div>}
    </div>
  );
}
