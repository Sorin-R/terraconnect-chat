import { useState } from "react";
import { api, setSession } from "../api";
import type { Me } from "../App";

export function AccountPage({ me }: { me: Me }) {
  const [form, setForm] = useState({ currentPassword: "", newPassword: "", repeat: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (form.newPassword !== form.repeat) return setError("The new passwords don't match.");
    setBusy(true);
    setError(null);
    try {
      await api("/me/password", { method: "POST", body: { currentPassword: form.currentPassword, newPassword: form.newPassword } });
      alert("Password changed. Please sign in again with the new password.");
      setSession(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change the password");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <h2>Your account</h2>
      <p className="muted small">
        {me.user.name} · {me.user.email}
      </p>
      <form onSubmit={submit}>
        <h3>Change password</h3>
        <label>Current password<input type="password" autoComplete="current-password" required value={form.currentPassword} onChange={(e) => setForm({ ...form, currentPassword: e.target.value })} /></label>
        <label>New password (10 characters or more)<input type="password" autoComplete="new-password" minLength={10} required value={form.newPassword} onChange={(e) => setForm({ ...form, newPassword: e.target.value })} /></label>
        <label>Repeat new password<input type="password" autoComplete="new-password" minLength={10} required value={form.repeat} onChange={(e) => setForm({ ...form, repeat: e.target.value })} /></label>
        {error && <div className="error">{error}</div>}
        <button disabled={busy}>{busy ? "Please wait…" : "Change password"}</button>
        <p className="muted small">You'll be signed out on all devices, including the phone app.</p>
      </form>
    </div>
  );
}
