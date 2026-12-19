import { useEffect, useState, type FormEvent } from "react";
import type { SiteDTO } from "@tc/shared";
import { api, apiUpload } from "../api";
import { FormsTab } from "./Forms";

interface Preset {
  kind: string;
  label: string;
  baseUrl: string;
  tools: boolean;
  embeddings: boolean;
  dataOutsideUkEu: boolean;
  modelHint: string;
  embeddingModelHint?: string;
}
interface Provider {
  id: string;
  kind: string;
  label: string;
  baseUrl: string;
  keyLast4: string;
}
interface AiConfig {
  enabled: boolean;
  providerId: string | null;
  model: string | null;
  temperature: number;
  maxTokens: number;
  fallbacks: { providerId: string; model: string }[];
  embeddingProviderId: string | null;
  embeddingModel: string | null;
  monthlyTokenBudget: number | null;
  insightsEnabled: boolean;
}
interface Source {
  id: string;
  kind: "text" | "qa" | "url" | "file";
  fileName?: string | null;
  title: string;
  url: string | null;
  status: string;
  error: string | null;
  chunkCount: number;
  answer: string | null;
}

const TABS = ["Providers", "AI settings", "Skill", "Knowledge", "Forms", "Test chat", "Leads & usage"] as const;

export function AiPage({ workspaceId }: { workspaceId: string }) {
  const [sites, setSites] = useState<SiteDTO[]>([]);
  const [siteId, setSiteId] = useState<string>("");
  const [tab, setTab] = useState<(typeof TABS)[number]>("Providers");
  const [presets, setPresets] = useState<Preset[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);

  const loadProviders = () => api<Provider[]>(`/workspaces/${workspaceId}/llm-providers`).then(setProviders);
  useEffect(() => {
    api<SiteDTO[]>(`/workspaces/${workspaceId}/sites`).then((s) => {
      setSites(s);
      setSiteId((cur) => cur || s[0]?.id || "");
    });
    api<Preset[]>("/llm/presets").then(setPresets);
    loadProviders();
  }, [workspaceId]);

  return (
    <section className="wide">
      <h1>AI assistant</h1>
      <div className="row">
        <label className="inline">
          Website
          <select value={siteId} onChange={(e) => setSiteId(e.target.value)}>
            {sites.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="tabs flat">
        {TABS.map((t) => (
          <button key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>{t}</button>
        ))}
      </div>
      {tab === "Providers" && <ProvidersTab workspaceId={workspaceId} presets={presets} providers={providers} reload={loadProviders} />}
      {!siteId && tab !== "Providers" && <p className="muted">Add a website first.</p>}
      {siteId && tab === "AI settings" && <SettingsTab key={siteId} siteId={siteId} providers={providers} presets={presets} />}
      {siteId && tab === "Skill" && <SkillTab key={siteId} siteId={siteId} />}
      {siteId && tab === "Knowledge" && <KnowledgeTab key={siteId} siteId={siteId} />}
      {siteId && tab === "Forms" && <FormsTab key={siteId} siteId={siteId} />}
      {siteId && tab === "Test chat" && <TestTab key={siteId} siteId={siteId} />}
      {siteId && tab === "Leads & usage" && <LeadsTab key={siteId} siteId={siteId} />}
    </section>
  );
}

function ProvidersTab({ workspaceId, presets, providers, reload }: { workspaceId: string; presets: Preset[]; providers: Provider[]; reload: () => void }) {
  const [kind, setKind] = useState("openai");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [label, setLabel] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [testModel, setTestModel] = useState<Record<string, string>>({});
  const [testResult, setTestResult] = useState<Record<string, string>>({});
  const preset = presets.find((p) => p.kind === kind);

  async function add(e: FormEvent) {
    e.preventDefault();
    setMsg(null);
    try {
      await api(`/workspaces/${workspaceId}/llm-providers`, { method: "POST", body: { kind, apiKey, baseUrl: baseUrl || undefined, label: label || undefined } });
      setApiKey("");
      setBaseUrl("");
      setLabel("");
      reload();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  async function test(p: Provider) {
    const pre = presets.find((x) => x.kind === p.kind);
    const model = testModel[p.id] || pre?.modelHint || "";
    setTestResult((r) => ({ ...r, [p.id]: "Testing…" }));
    const res = await api<{ ok: boolean; latencyMs: number; reply?: string; error?: string }>(`/llm-providers/${p.id}/test`, { method: "POST", body: { model } });
    setTestResult((r) => ({ ...r, [p.id]: res.ok ? `Works (${res.latencyMs} ms): "${res.reply}"` : `Failed: ${res.error}` }));
  }

  return (
    <>
      <p className="muted">Add the API keys you want to use. Keys are encrypted and never shown again; only the last 4 characters are displayed.</p>
      <table className="card table">
        <thead><tr><th>Provider</th><th>Key</th><th>Test with model</th><th></th></tr></thead>
        <tbody>
          {providers.map((p) => (
            <tr key={p.id}>
              <td>{p.label}<div className="small muted">{p.baseUrl}</div></td>
              <td>…{p.keyLast4}</td>
              <td>
                <div className="row">
                  <input placeholder={presets.find((x) => x.kind === p.kind)?.modelHint} value={testModel[p.id] ?? ""} onChange={(e) => setTestModel({ ...testModel, [p.id]: e.target.value })} />
                  <button className="secondary" onClick={() => test(p)}>Test</button>
                </div>
                {testResult[p.id] && <div className="small">{testResult[p.id]}</div>}
              </td>
              <td>
                <button className="danger" onClick={async () => { if (confirm(`Remove ${p.label}?`)) { await api(`/llm-providers/${p.id}`, { method: "DELETE" }); reload(); } }}>Remove</button>
              </td>
            </tr>
          ))}
          {!providers.length && <tr><td colSpan={4} className="muted">No providers yet.</td></tr>}
        </tbody>
      </table>
      <form className="card" onSubmit={add}>
        <h2>Add a provider</h2>
        <label>
          Provider
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {presets.map((p) => <option key={p.kind} value={p.kind}>{p.label}</option>)}
          </select>
        </label>
        {preset?.dataOutsideUkEu && <div className="warn">This provider processes data outside the UK and EU. Check your privacy notice before using it for visitor chats.</div>}
        {preset && !preset.tools && <div className="warn">This provider has no tool calling. Handoff still works, but lead capture does not.</div>}
        <label>API key<input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} required minLength={8} autoComplete="off" /></label>
        <label>Name (optional)<input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={preset?.label} /></label>
        <label>Base URL (optional)<input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={preset?.baseUrl || "https://…/v1"} required={kind === "custom"} /></label>
        {msg && <div className="error">{msg}</div>}
        <button>Add provider</button>
      </form>
    </>
  );
}

function SettingsTab({ siteId, providers, presets }: { siteId: string; providers: Provider[]; presets: Preset[] }) {
  const [cfg, setCfg] = useState<AiConfig | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => void api<AiConfig>(`/sites/${siteId}/ai`).then(setCfg), [siteId]);
  if (!cfg) return <p>Loading…</p>;
  const set = (p: Partial<AiConfig>) => setCfg({ ...cfg, ...p });
  const hint = (id: string | null, emb = false) => {
    const k = providers.find((p) => p.id === id)?.kind;
    const pre = presets.find((x) => x.kind === k);
    return emb ? pre?.embeddingModelHint : pre?.modelHint;
  };
  const embProviders = providers.filter((p) => presets.find((x) => x.kind === p.kind)?.embeddings);

  async function save() {
    setMsg(null);
    try {
      setCfg(await api<AiConfig>(`/sites/${siteId}/ai`, { method: "PUT", body: cfg }));
      setMsg("Saved");
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  return (
    <div className="card">
      <label className="check"><input type="checkbox" checked={cfg.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> AI answers new chats on this website</label>
      <p className="small muted">When off, every new chat goes straight to your team.</p>
      <div className="grid2">
        <label>
          Main provider
          <select value={cfg.providerId ?? ""} onChange={(e) => set({ providerId: e.target.value || null })}>
            <option value="">Choose…</option>
            {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label>Model<input value={cfg.model ?? ""} onChange={(e) => set({ model: e.target.value || null })} placeholder={hint(cfg.providerId)} /></label>
        <label>Creativity (0 = strict, 1 = creative)<input type="number" step="0.1" min="0" max="1.5" value={cfg.temperature} onChange={(e) => set({ temperature: Number(e.target.value) })} /></label>
        <label>Max reply length (tokens)<input type="number" min="50" max="4000" value={cfg.maxTokens} onChange={(e) => set({ maxTokens: Number(e.target.value) })} /></label>
      </div>
      <h2>Fallback models</h2>
      <p className="small muted">Used in order if the main model fails or times out. If all fail, the chat goes to your team.</p>
      {cfg.fallbacks.map((f, i) => (
        <div className="row" key={i}>
          <select value={f.providerId} onChange={(e) => set({ fallbacks: cfg.fallbacks.map((x, j) => (j === i ? { ...x, providerId: e.target.value } : x)) })}>
            {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <input value={f.model} placeholder={hint(f.providerId)} onChange={(e) => set({ fallbacks: cfg.fallbacks.map((x, j) => (j === i ? { ...x, model: e.target.value } : x)) })} />
          <button className="secondary" onClick={() => set({ fallbacks: cfg.fallbacks.filter((_, j) => j !== i) })}>Remove</button>
        </div>
      ))}
      {providers.length > 0 && cfg.fallbacks.length < 4 && (
        <button className="secondary" onClick={() => set({ fallbacks: [...cfg.fallbacks, { providerId: providers[0]!.id, model: "" }] })}>Add fallback</button>
      )}
      <h2>Knowledge search</h2>
      <p className="small muted">Embeddings let the AI find answers by meaning, not just keywords. Optional; changing them re-indexes the knowledge base.</p>
      <div className="grid2">
        <label>
          Embedding provider
          <select value={cfg.embeddingProviderId ?? ""} onChange={(e) => set({ embeddingProviderId: e.target.value || null })}>
            <option value="">None (keywords only)</option>
            {embProviders.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label>Embedding model<input value={cfg.embeddingModel ?? ""} onChange={(e) => set({ embeddingModel: e.target.value || null })} placeholder={hint(cfg.embeddingProviderId, true)} /></label>
      </div>
      <label>Monthly token budget (empty = no limit)<input type="number" min="0" value={cfg.monthlyTokenBudget ?? ""} onChange={(e) => set({ monthlyTokenBudget: e.target.value ? Number(e.target.value) : null })} /></label>
      <label className="check">
        <input type="checkbox" checked={cfg.insightsEnabled} onChange={(e) => set({ insightsEnabled: e.target.checked })} />
        Chat insights for Analytics: after each chat, the AI notes its topic, intent, outcome and sentiment (uses a few hundred tokens per chat)
      </label>
      <div className="row"><button onClick={save}>Save settings</button>{msg && <span className="small">{msg}</span>}</div>
    </div>
  );
}

function SkillTab({ siteId }: { siteId: string }) {
  const [content, setContent] = useState("");
  const [version, setVersion] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => void api<{ content: string; version: number }>(`/sites/${siteId}/skill`).then((s) => { setContent(s.content); setVersion(s.version); }), [siteId]);
  async function save() {
    try {
      const r = await api<{ version: number }>(`/sites/${siteId}/skill`, { method: "PUT", body: { content } });
      setVersion(r.version);
      setMsg(`Saved as version ${r.version}`);
    } catch (err) {
      setMsg((err as Error).message);
    }
  }
  return (
    <div className="card">
      <p className="small muted">How the assistant answers and when it hands the chat to your team. {version === 0 ? "This is the starting template; save it to make it yours." : `Version ${version}.`}</p>
      <textarea className="editor" value={content} onChange={(e) => setContent(e.target.value)} spellCheck />
      <div className="row"><button onClick={save}>Save skill</button>{msg && <span className="small">{msg}</span>}</div>
    </div>
  );
}

function KnowledgeTab({ siteId }: { siteId: string }) {
  const [sources, setSources] = useState<Source[]>([]);
  const [kind, setKind] = useState<"file" | "url" | "sitemap" | "text" | "qa">("file");
  const [files, setFiles] = useState<FileList | null>(null);
  const [editing, setEditing] = useState<{ id: string; kind: string; title: string; content: string } | null>(null);
  const [f, setF] = useState({ url: "", title: "", content: "", question: "", answer: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{ title: string; content: string; score: number }[]>([]);
  const load = () => api<Source[]>(`/sites/${siteId}/kb/sources`).then(setSources);
  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [siteId]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (kind === "file") {
      if (!files?.length) return;
      const form = new FormData();
      for (const file of Array.from(files)) form.append("file", file, file.name);
      try {
        const r = await apiUpload<{ added: { fileName: string }[]; failed: { fileName: string; error: string }[] }>(`/sites/${siteId}/kb/files`, form);
        setMsg(
          [r.added.length ? `Uploaded ${r.added.length} file(s). Indexing runs in the background.` : "", ...r.failed.map((f) => `${f.fileName}: ${f.error}`)]
            .filter(Boolean)
            .join(" "),
        );
        setFiles(null);
        (e.target as HTMLFormElement).reset();
        load();
      } catch (err) {
        setMsg((err as Error).message);
      }
      return;
    }
    const body =
      kind === "url" || kind === "sitemap" ? { kind, url: f.url } : kind === "text" ? { kind, title: f.title, content: f.content } : { kind, question: f.question, answer: f.answer };
    try {
      const r = await api<{ added: number }>(`/sites/${siteId}/kb/sources`, { method: "POST", body });
      setMsg(`Added ${r.added} item(s). Indexing runs in the background.`);
      setF({ url: "", title: "", content: "", question: "", answer: "" });
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  return (
    <>
      <form className="card" onSubmit={add}>
        <h2>Add knowledge</h2>
        <div className="tabs flat">
          {(["file", "text", "qa", "sitemap", "url"] as const).map((k) => (
            <button type="button" key={k} className={k === kind ? "active" : ""} onClick={() => setKind(k)}>
              {{ file: "Upload files", sitemap: "Whole website (sitemap)", url: "One web page", text: "Text", qa: "Question & answer" }[k]}
            </button>
          ))}
        </div>
        {kind === "file" && (
          <label>
            PDF, Word (.docx), text, Markdown or CSV files, up to 15 MB each. Price lists, service sheets, SLAs, proposals, FAQs.
            <input type="file" multiple accept=".pdf,.docx,.txt,.md,.csv" onChange={(e) => setFiles(e.target.files)} required />
          </label>
        )}
        <div className="small muted">Don't add anything you wouldn't tell a customer (passwords, internal costs). The assistant can quote it.</div>
        {(kind === "url" || kind === "sitemap") && (
          <label>{kind === "sitemap" ? "Sitemap address" : "Page address"}<input type="url" required value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} placeholder={kind === "sitemap" ? "https://example.com/sitemap.xml" : "https://example.com/services"} /></label>
        )}
        {kind === "text" && (
          <>
            <label>Title<input required value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Price guide 2027" /></label>
            <label>Text<textarea className="editor small-editor" required value={f.content} onChange={(e) => setF({ ...f, content: e.target.value })} /></label>
          </>
        )}
        {kind === "qa" && (
          <>
            <label>Question<input required value={f.question} onChange={(e) => setF({ ...f, question: e.target.value })} /></label>
            <label>Answer<textarea className="editor small-editor" required value={f.answer} onChange={(e) => setF({ ...f, answer: e.target.value })} /></label>
          </>
        )}
        {msg && <div className="small">{msg}</div>}
        <button>Add</button>
      </form>
      <div className="card">
        <h2>Try a search</h2>
        <div className="row">
          <input style={{ flex: 1 }} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. What are your opening hours?" />
          <button className="secondary" onClick={async () => setHits(await api(`/sites/${siteId}/kb/search`, { method: "POST", body: { query } }))} disabled={!query.trim()}>Search</button>
        </div>
        {hits.map((h, i) => (
          <div key={i} className="hit"><strong>{h.title}</strong><div className="small">{h.content.slice(0, 300)}…</div></div>
        ))}
      </div>
      {editing && (
        <form
          className="card"
          onSubmit={async (e) => {
            e.preventDefault();
            await api(`/kb/sources/${editing.id}`, { method: "PATCH", body: { title: editing.title, content: editing.content } });
            setEditing(null);
            setMsg("Saved. Re-indexing in the background.");
            load();
          }}
        >
          <h2>Edit {editing.kind === "qa" ? "question & answer" : editing.kind === "file" ? "file text" : "text"}</h2>
          <label>{editing.kind === "qa" ? "Question" : "Title"}<input value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} required /></label>
          <label>{editing.kind === "qa" ? "Answer" : "Text"}<textarea className="editor" value={editing.content} onChange={(e) => setEditing({ ...editing, content: e.target.value })} required /></label>
          <div className="row"><button>Save</button><button type="button" className="secondary" onClick={() => setEditing(null)}>Cancel</button></div>
        </form>
      )}
      <table className="card table">
        <thead><tr><th>Source</th><th>Type</th><th>Status</th><th></th></tr></thead>
        <tbody>
          {sources.map((s) => (
            <tr key={s.id}>
              <td>{s.title}{s.url && s.url !== s.title && <div className="small muted">{s.url}</div>}</td>
              <td>{{ url: "Web page", text: "Text", qa: "Q&A", file: "File" }[s.kind]}</td>
              <td>{s.status === "ready" ? `Ready (${s.chunkCount})` : s.status}{s.error && <div className="small error">{s.error}</div>}</td>
              <td className="row">
                {s.kind !== "url" && (
                  <button
                    className="secondary"
                    onClick={async () => {
                      const d = await api<{ id: string; kind: string; title: string; content: string }>(`/kb/sources/${s.id}`);
                      setEditing({ id: d.id, kind: d.kind, title: d.title, content: d.content });
                    }}
                  >
                    Edit
                  </button>
                )}
                {s.kind === "url" && <button className="secondary" onClick={async () => { await api(`/kb/sources/${s.id}/reindex`, { method: "POST" }); load(); }}>Refresh</button>}
                <button className="danger" onClick={async () => { await api(`/kb/sources/${s.id}`, { method: "DELETE" }); load(); }}>Delete</button>
              </td>
            </tr>
          ))}
          {!sources.length && <tr><td colSpan={4} className="muted">Nothing yet. Start with your website's sitemap.</td></tr>}
        </tbody>
      </table>
    </>
  );
}

function TestTab({ siteId }: { siteId: string }) {
  const [messages, setMessages] = useState<{ role: "user" | "assistant"; content: string }[]>([]);
  const [draft, setDraft] = useState("");
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function send(e: FormEvent) {
    e.preventDefault();
    const next = [...messages, { role: "user" as const, content: draft }];
    setMessages(next);
    setDraft("");
    setBusy(true);
    try {
      const r = await api<{ reply: string; handoff: { reason: string } | null; lead: unknown; form: { name: string; data: Record<string, string> } | null; hits: { title: string }[] }>(`/sites/${siteId}/test-chat`, { method: "POST", body: { messages: next } });
      setMessages([...next, { role: "assistant", content: r.reply || "(no text)" }]);
      setInfo(
        [
          `Knowledge used: ${r.hits.map((h) => h.title).join(", ") || "none"}`,
          r.handoff ? `Would hand off to a person: ${r.handoff.reason}` : "",
          r.lead ? `Would save a lead: ${JSON.stringify(r.lead)}` : "",
          r.form ? `Would show a ${r.form.name} card for the visitor to send: ${JSON.stringify(r.form.data)}` : "",
        ].filter(Boolean).join(" · "),
      );
    } catch (err) {
      setInfo((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="card">
      <p className="small muted">Try the assistant with the current settings, skill and knowledge. Nothing is saved and no visitor sees it.</p>
      <div className="test-msgs">
        {messages.map((m, i) => <div key={i} className={`bubble ${m.role === "user" ? "out" : "in"}`}>{m.content}</div>)}
        {busy && <div className="small muted">Thinking…</div>}
      </div>
      {info && <div className="small muted">{info}</div>}
      <form className="row" onSubmit={send}>
        <input style={{ flex: 1 }} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Ask what a visitor would ask" />
        <button disabled={!draft.trim() || busy}>Send</button>
        <button type="button" className="secondary" onClick={() => { setMessages([]); setInfo(null); }}>Clear</button>
      </form>
    </div>
  );
}

function LeadsTab({ siteId }: { siteId: string }) {
  const [leads, setLeads] = useState<{ id: string; name: string | null; email: string | null; phone: string | null; company: string | null; notes: string | null; createdAt: string }[]>([]);
  const [usage, setUsage] = useState<{ kind: string; provider: string; model: string; calls: number; inputTokens: number; outputTokens: number }[]>([]);
  useEffect(() => {
    api<typeof leads>(`/sites/${siteId}/leads`).then(setLeads);
    api<typeof usage>(`/sites/${siteId}/usage`).then(setUsage).catch(() => {});
  }, [siteId]);
  return (
    <>
      <table className="card table">
        <thead><tr><th>Date</th><th>Name</th><th>Email</th><th>Phone</th><th>Company</th><th>Notes</th></tr></thead>
        <tbody>
          {leads.map((l) => (
            <tr key={l.id}><td>{new Date(l.createdAt).toLocaleDateString("en-GB")}</td><td>{l.name}</td><td>{l.email}</td><td>{l.phone}</td><td>{l.company}</td><td>{l.notes}</td></tr>
          ))}
          {!leads.length && <tr><td colSpan={6} className="muted">No leads yet.</td></tr>}
        </tbody>
      </table>
      <h2>Usage this month</h2>
      <table className="card table">
        <thead><tr><th>Type</th><th>Provider</th><th>Model</th><th>Calls</th><th>Input tokens</th><th>Output tokens</th></tr></thead>
        <tbody>
          {usage.map((u, i) => (
            <tr key={i}><td>{u.kind}</td><td>{u.provider}</td><td>{u.model}</td><td>{u.calls}</td><td>{u.inputTokens.toLocaleString("en-GB")}</td><td>{u.outputTokens.toLocaleString("en-GB")}</td></tr>
          ))}
          {!usage.length && <tr><td colSpan={6} className="muted">No AI usage yet this month.</td></tr>}
        </tbody>
      </table>
    </>
  );
}
