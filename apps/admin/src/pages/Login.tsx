import { useState, type FormEvent } from "react";
import { api, setSession } from "../api";

export function LoginPage() {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [form, setForm] = useState({ email: "", password: "", name: "", workspaceName: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = mode === "login" ? { email: form.email, password: form.password } : form;
      const data = await api<{ userId: string; accessToken: string; refreshToken: string }>(`/auth/${mode}`, {
        method: "POST",
        body,
      });
      setSession({ userId: data.userId, accessToken: data.accessToken, refreshToken: data.refreshToken });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="center">
      <form className="card auth" onSubmit={submit}>
        <h1>{mode === "login" ? "Sign in" : "Create your workspace"}</h1>
        {mode === "register" && (
          <>
            <label>Your name<input value={form.name} onChange={set("name")} required /></label>
            <label>Company name<input value={form.workspaceName} onChange={set("workspaceName")} required /></label>
          </>
        )}
        <label>Email<input type="email" value={form.email} onChange={set("email")} required autoComplete="email" /></label>
        <label>
          Password
          <input
            type="password"
            value={form.password}
            onChange={set("password")}
            required
            minLength={mode === "register" ? 10 : 1}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
          />
        </label>
        {error && <div className="error">{error}</div>}
        <button disabled={busy}>{busy ? "Please wait…" : mode === "login" ? "Sign in" : "Create workspace"}</button>
        <button type="button" className="link" onClick={() => setMode(mode === "login" ? "register" : "login")}>
          {mode === "login" ? "First time? Create the workspace" : "Have an account? Sign in"}
        </button>
      </form>
    </div>
  );
}
