import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api";

interface Member {
  id: string;
  email: string;
  name: string;
  role: string;
}

export function TeamPage({ workspaceId, canAdmin }: { workspaceId: string; canAdmin: boolean }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [form, setForm] = useState({ name: "", email: "", password: "", role: "agent" });
  const [error, setError] = useState<string | null>(null);
  const load = () => api<Member[]>(`/workspaces/${workspaceId}/members`).then(setMembers, (e) => setError(e.message));
  useEffect(() => void load(), [workspaceId]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api(`/workspaces/${workspaceId}/members`, { method: "POST", body: form });
      setForm({ name: "", email: "", password: "", role: "agent" });
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <section>
      <h1>Team</h1>
      {error && <div className="error">{error}</div>}
      <table className="card table">
        <thead>
          <tr><th>Name</th><th>Email</th><th>Role</th></tr>
        </thead>
        <tbody>
          {members.map((m) => (
            <tr key={m.id}><td>{m.name}</td><td>{m.email}</td><td>{m.role}</td></tr>
          ))}
        </tbody>
      </table>
      {canAdmin && (
        <form className="card" onSubmit={add}>
          <h2>Add a team member</h2>
          <label>Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
          <label>Email<input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required /></label>
          <label>
            Starting password (at least 10 characters)
            <input type="password" minLength={10} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required />
          </label>
          <label>
            Role
            <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              <option value="agent">Agent: answers chats</option>
              <option value="admin">Admin: also manages websites and team</option>
            </select>
          </label>
          <button>Add member</button>
        </form>
      )}
    </section>
  );
}
