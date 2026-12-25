import { api, apiDownload } from "../api";
import { useAction, useApi } from "../hooks";

interface Backup {
  name: string;
  size: number;
  createdAt: string;
  kind: "nightly" | "manual";
}

const mb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function BackupsPage() {
  const { data, error, reload } = useApi<{ backups: Backup[] }>("/backups");
  const list = data?.backups;
  const making = useAction();
  const changing = useAction();
  const msg = making.message ?? changing.message ?? error;

  const backupNow = () =>
    making.run(async () => {
      changing.setMessage(null);
      const b = await api<Backup>("/backups", { method: "POST" });
      reload();
      return `Backup made (${mb(b.size)}). Download it to keep a copy off the server.`;
    });

  const download = (b: Backup) =>
    changing.run(async () => {
      making.setMessage(null);
      await apiDownload(`/backups/${encodeURIComponent(b.name)}`, b.name);
    });

  function remove(b: Backup) {
    if (!confirm(`Delete ${b.name}? This can't be undone.`)) return;
    making.setMessage(null);
    void changing.run(async () => {
      await api(`/backups/${encodeURIComponent(b.name)}`, { method: "DELETE" });
      reload();
    });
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
          <button onClick={() => void backupNow()} disabled={making.busy}>{making.busy ? "Backing up…" : "Back up now"}</button>
        </div>
        {msg && <div className="small">{msg}</div>}
        {!list ? (
          !error && <div className="muted">Loading…</div>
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
                    <button className="secondary" onClick={() => void download(b)}>Download</button>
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
