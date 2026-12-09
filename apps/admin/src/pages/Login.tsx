import { useEffect, useState, type FormEvent } from "react";
import { api, setSession } from "../api";

export function LoginPage() {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [form, setForm] = useState({ email: "", password: "", name: "", workspaceName: "", setupCode: "" });
  const [status, setStatus] = useState<{ needsOwner: boolean; needsSetupCode: boolean; signupOpen: boolean } | null>(null);

  // A fresh install opens straight on "Create the owner account".
  useEffect(() => {
    api<{ needsOwner: boolean; needsSetupCode: boolean; signupOpen: boolean }>("/setup-status")
      .then((s) => {
        setStatus(s);
        if (s.needsOwner) setMode("register");
      })
      .catch(() => {});
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { setupCode, ...rest } = form;
      const body = mode === "login" ? { email: form.email, password: form.password } : { ...rest, ...(setupCode ? { setupCode } : {}) };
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
        <h1>{mode === "login" ? "Sign in" : status?.needsOwner ? "Welcome! Create the owner account" : "Create your workspace"}</h1>
        {mode === "register" && status?.needsOwner && (
          <p className="small muted">This is a new installation. The first account becomes the owner and can add the rest of the team later.</p>
        )}
        {mode === "register" && (
          <>
            {status?.needsSetupCode && (
              <label>
                Setup code
                <input value={form.setupCode} onChange={set("setupCode")} required placeholder="Shown at the end of the installation" autoComplete="off" />
              </label>
            )}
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
        {(status?.signupOpen ?? true) && !status?.needsOwner && (
          <button type="button" className="link" onClick={() => setMode(mode === "login" ? "register" : "login")}>
            {mode === "login" ? "First time? Create the workspace" : "Have an account? Sign in"}
          </button>
        )}
      </form>
    </div>
  );
}
