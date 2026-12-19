import { useEffect, useState } from "react";
import { api, apiUrl, freshAccessToken } from "../api";

interface Backup {
  name: string;
  size: number;
  createdAt: string;
  kind: "nightly" | "manual";
}

const mb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function BackupsPage() {
  const [list, setList] = useState<Backup[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = () =>
    api<{ backups: Backup[] }>("/backups").then(
      (d) => setList(d.backups),
      (e) => setMsg(e.message),
    );
  useEffect(() => void load(), []);

  async function backupNow() {
    setBusy(true);
    setMsg(null);
    try {
      const b = await api<Backup>("/backups", { method: "POST" });
      setMsg(`Backup made (${mb(b.size)}). Download it to keep a copy off the server.`);
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function download(b: Backup) {
    // Fetch with the sign-in token, then hand the file to the browser.
    const res = await fetch(`${apiUrl}/backups/${encodeURIComponent(b.name)}`, {
      headers: { authorization: `Bearer ${(await freshAccessToken()) ?? ""}` },
    });
    if (!res.ok) return setMsg(res.status === 401 ? "Your session expired. Reload the page and try again." : `Download failed (${res.status})`);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = b.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  async function remove(b: Backup) {
    if (!confirm(`Delete ${b.name}? This can't be undone.`)) return;
    await api(`/backups/${encodeURIComponent(b.name)}`, { method: "DELETE" }).catch((e) => setMsg(e.message));
    load();
  }

  return (
    <section>
      <h1>Backups</h1>
      <p className="muted">
        A full backup of the chat database (conversations, knowledge, settings, team) is made automatically every night after 02:00 and kept
        for 14 days. Download one now and then to keep a copy off the server, for example in Google Drive.
      </p>
      <div className="card">
        <div className="row">
          <button onClick={backupNow} disabled={busy}>{busy ? "Backing up…" : "Back up now"}</button>
        </div>
        {msg && <div className="small">{msg}</div>}
        {!list ? (
          <div className="muted">Loading…</div>
        ) : list.length === 0 ? (
          <div className="muted">No backups yet. The first nightly backup runs after 02:00, or press "Back up now".</div>
        ) : (
          <table>
            <thead>
              <tr><th>When</th><th>Type</th><th>Size</th><th></th></tr>
            </thead>
            <tbody>
              {list.map((b) => (
                <tr key={b.name}>
                  <td>{new Date(b.createdAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</td>
                  <td>{b.kind === "nightly" ? "Nightly" : "Manual"}</td>
                  <td>{mb(b.size)}</td>
                  <td className="row">
                    <button className="secondary" onClick={() => download(b)}>Download</button>
                    <button className="danger" onClick={() => remove(b)}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <p className="small muted">Restoring a backup replaces all current data, so it's done on the server. See the restore steps in the install guide (section 9, Backups).</p>
    </section>
  );
}
