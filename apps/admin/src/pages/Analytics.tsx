import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { SiteDTO } from "@tc/shared";
import { api, apiUrl, freshAccessToken } from "../api";

// ---------------------------------------------------------------- data shape (GET /workspaces/:id/analytics)

type Kpis = Record<string, number | null>;
interface Row {
  [k: string]: string | number | null;
}
interface Analytics {
  range: { from: string; to: string; prevFrom: string; prevTo: string; days: number; timezone: string };
  settings: { missedAfterMinutes: number };
  current: Kpis;
  previous: Kpis;
  daily: { day: string; conversations: number; ai_only: number; human: number; missed: number; leads: number }[];
  heatmap: { dow: number; hour: number; n: number }[];
  handoffReasons: { reason: string; n: number }[];
  insights: Record<"topics" | "intents" | "outcomes" | "sentiment" | "readiness" | "services", { key: string; n: number; leads: number; ai_only: number; good: number; bad: number }[]>;
  knowledgeGaps: { conversation_id: string; question: string; at: string; sources: string[]; site: string; times: number; chats: number }[];
  team: { id: string; name: string; conversations: number; messages: number; first_response_median: number | null; good: number; bad: number; closed: number }[];
  sites: { id: string; name: string; conversations: number; ai_only: number; handed_off: number; leads: number; good: number; bad: number }[];
  pages: { page: string; n: number; leads: number }[];
  devices: { device: string; n: number }[];
  usage: { model: string; kind: string; input: number; output: number; calls: number }[];
  hotLeads: { conversation_id: string; summary: string | null; service: string | null; budget: string | null; timeline: string | null; readiness: string; name: string | null; email: string | null; phone: string | null; at: string }[];
}

// ---------------------------------------------------------------- palette (validated reference palette, light mode)

const C = {
  ai: "#257de0", // series 1: handled by AI
  team: "#f47230", // series 2: team replied
  missed: "#dc3c3d", // status critical: nobody replied
  other: "#b8bcc4", // neutral: still open / no reply needed yet
  seq: ["#eef4fc", "#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"],
  bar: "#257de0",
  grid: "#e7e7e7",
  ink2: "#666666",
};

// ---------------------------------------------------------------- formatting

const nf = new Intl.NumberFormat("en-GB");
const fmtN = (v: number | null | undefined) => (v === null || v === undefined ? "–" : nf.format(Math.round(v)));
const pct = (part: number | null | undefined, whole: number | null | undefined) =>
  whole ? Math.round(((part ?? 0) / whole) * 1000) / 10 : null;
const fmtPct = (v: number | null) => (v === null ? "–" : `${v % 1 === 0 ? v : v.toFixed(1)}%`);
function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "–";
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
  return `${(sec / 86400).toFixed(1)}d`;
}
const compact = (v: number) => new Intl.NumberFormat("en-GB", { notation: "compact", maximumFractionDigits: 1 }).format(v);
const dayLabel = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const when = (d: string | null) => (d ? new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const LABELS: Record<string, string> = {
  visitor_request: "Visitor asked for a person",
  ai_decision: "AI passed it on (skill rules)",
  ai_error: "AI provider error",
  ai_off: "AI switched off",
  budget: "Monthly AI budget reached",
  no_ai: "No AI on this website",
  other: "Other",
  answered: "Answered",
  lead_captured: "Lead captured",
  handed_to_human: "Handed to team",
  unresolved: "Not resolved",
  abandoned: "Visitor left",
  positive: "Positive",
  neutral: "Neutral",
  negative: "Negative",
  hot: "Hot: ready to buy",
  warm: "Warm: interested",
  cold: "Cold: browsing",
  unknown: "Unknown",
  sales: "Sales",
  pricing: "Pricing",
  support: "Support",
  booking: "Booking",
  complaint: "Complaint",
  job: "Job enquiry",
  partnership: "Partnership",
  spam: "Spam",
  mobile: "Mobile",
  tablet: "Tablet",
  desktop: "Desktop",
  chat: "Chat replies",
  embedding: "Knowledge search",
  insights: "Chat insights",
};
const label = (k: string) => LABELS[k] ?? k;

// ---------------------------------------------------------------- page

type Preset = "7" | "30" | "90" | "month" | "custom";

export function AnalyticsPage({ workspaceId }: { workspaceId: string }) {
  const [sites, setSites] = useState<SiteDTO[]>([]);
  const [siteId, setSiteId] = useState("");
  const [preset, setPreset] = useState<Preset>("30");
  const [custom, setCustom] = useState({ from: iso(new Date(Date.now() - 29 * 86400000)), to: iso(new Date()) });
  const [data, setData] = useState<Analytics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const range = useMemo(() => {
    const today = new Date();
    if (preset === "custom") return custom;
    if (preset === "month") return { from: iso(new Date(today.getFullYear(), today.getMonth(), 1)), to: iso(today) };
    return { from: iso(new Date(today.getTime() - (Number(preset) - 1) * 86400000)), to: iso(today) };
  }, [preset, custom]);
  const qs = `from=${range.from}&to=${range.to}${siteId ? `&siteId=${siteId}` : ""}`;

  useEffect(() => {
    api<SiteDTO[]>(`/workspaces/${workspaceId}/sites`).then(setSites, () => {});
  }, [workspaceId]);

  const load = () => {
    setLoading(true);
    setError(null);
    api<Analytics>(`/workspaces/${workspaceId}/analytics?${qs}`)
      .then(setData, (e) => setError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(load, [workspaceId, qs]);

  async function exportCsv() {
    const token = await freshAccessToken();
    const res = await fetch(`${apiUrl}/workspaces/${workspaceId}/analytics/conversations.csv?${qs}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) return setError("Export failed");
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: `chats-${range.from}-to-${range.to}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="analytics">
      <div className="an-head">
        <div>
          <h1>Analytics</h1>
          <div className="muted small">
            {data ? `${dayLabel(data.range.from)} – ${dayLabel(data.range.to)} · compared with the ${data.range.days} days before · ${data.range.timezone}` : "Loading…"}
          </div>
        </div>
        <div className="an-filters">
          <div className="seg" role="group" aria-label="Period">
            {(
              [
                ["7", "7 days"],
                ["30", "30 days"],
                ["90", "90 days"],
                ["month", "This month"],
                ["custom", "Custom"],
              ] as [Preset, string][]
            ).map(([k, l]) => (
              <button key={k} className={preset === k ? "active" : ""} onClick={() => setPreset(k)}>
                {l}
              </button>
            ))}
          </div>
          {preset === "custom" && (
            <>
              <input type="date" value={custom.from} max={custom.to} onChange={(e) => setCustom({ ...custom, from: e.target.value })} aria-label="From" />
              <input type="date" value={custom.to} min={custom.from} onChange={(e) => setCustom({ ...custom, to: e.target.value })} aria-label="To" />
            </>
          )}
          <select value={siteId} onChange={(e) => setSiteId(e.target.value)} aria-label="Website">
            <option value="">All websites</option>
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <button className="secondary" onClick={exportCsv} disabled={!data}>
            Export CSV
          </button>
        </div>
      </div>

      {error && <div className="card error">{error}</div>}
      {loading && !data && <div className="muted pad">Loading…</div>}
      {data && <Dashboard d={data} loading={loading} />}
    </div>
  );
}

function Dashboard({ d, loading }: { d: Analytics; loading: boolean }) {
  const k = d.current;
  const p = d.previous;
  const total = k.conversations ?? 0;
  const ratings = (k.rating_good ?? 0) + (k.rating_bad ?? 0);
  const prevRatings = (p.rating_good ?? 0) + (p.rating_bad ?? 0);
  const small = total > 0 && total < 20;

  return (
    <div style={{ opacity: loading ? 0.6 : 1 }}>
      {small && (
        <div className="an-note">
          Only {total} chats in this period, so percentages can swing a lot. Mark test chats with "Exclude from analytics" in the inbox.
        </div>
      )}

      <div className="kpis">
        <Kpi label="Chats" value={fmtN(total)} sub={`${fmtN(k.visitors)} visitors · ${fmtN(k.visitor_messages)} messages`} delta={change(total, p.conversations)} />
        <Kpi
          label="Handled by AI only"
          value={fmtPct(pct(k.ai_only, total))}
          sub={`${fmtN(k.ai_only)} of ${fmtN(total)} chats`}
          delta={pts(pct(k.ai_only, total), pct(p.ai_only, p.conversations))}
          hint="Chats the AI answered with no handover and no team reply. A visitor who gave up also counts, so read it with 'Resolved'."
        />
        <Kpi
          label="Resolved"
          value={fmtPct(pct(k.resolved, k.with_insights))}
          sub={k.with_insights ? `${fmtN(k.resolved)} of ${fmtN(k.with_insights)} analysed chats` : "Waiting for chat insights"}
          delta={pts(pct(k.resolved, k.with_insights), pct(p.resolved, p.with_insights))}
          hint="From chat insights: the visitor's question was answered or they left contact details."
        />
        <Kpi
          label="Handed to team"
          value={fmtPct(pct(k.handed_off, total))}
          sub={`${fmtN(k.handed_off)} chats`}
          delta={pts(pct(k.handed_off, total), pct(p.handed_off, p.conversations))}
          goodWhenDown
        />
        <Kpi
          label="First team reply"
          value={fmtDuration(k.first_response_median)}
          sub={`median · 90% within ${fmtDuration(k.first_response_p90)}`}
          delta={change(k.first_response_median, p.first_response_median)}
          goodWhenDown
          hint="Time from handover to the first message from a person."
        />
        <Kpi
          label="Missed chats"
          value={fmtN(k.missed)}
          sub={`no reply within ${d.settings.missedAfterMinutes} min`}
          delta={change(k.missed, p.missed)}
          goodWhenDown
          alert={(k.missed ?? 0) > 0}
        />
        <Kpi
          label="Satisfaction"
          value={fmtPct(pct(k.rating_good, ratings))}
          sub={ratings ? `${fmtN(ratings)} ratings · AI ${fmtPct(Math.round(pct(k.rating_good_ai, k.rating_count_ai) ?? 0))} · team ${fmtPct(Math.round(pct(k.rating_good_human, k.rating_count_human) ?? 0))}` : "No ratings yet"}
          delta={pts(pct(k.rating_good, ratings), pct(p.rating_good, prevRatings))}
          hint="Thumbs up out of all thumbs given at the end of a chat."
        />
        <Kpi
          label="Leads"
          value={fmtN(k.leads)}
          sub={`${fmtPct(pct(k.lead_conversations, total))} of chats · ${fmtN(k.hot)} hot · ${fmtN(k.form_requests)} requests sent`}
          delta={change(k.leads, p.leads)}
        />
      </div>

      <div className="an-grid">
        <Panel title="Chats per day" sub="Who handled each chat" wide>
          <DailyChart days={d.daily} />
        </Panel>

        <Panel title="From page view to lead" sub="Pages where the chat loaded, then opened, started, turned into a lead and sent a request (e.g. a quote)">
          <Funnel
            steps={[
              ["Chat shown", k.widget_loads ?? 0],
              ["Chat opened", k.widget_opens ?? 0],
              ["Chat started", total],
              ["Lead", k.lead_conversations ?? 0],
              ["Request sent", k.form_requests ?? 0],
            ]}
          />
        </Panel>

        <Panel title="AI quality" sub="Every AI answer in this period">
          <dl className="facts">
            <Fact k="AI answers" v={fmtN(k.ai_answers)} />
            <Fact k="Answers with no knowledge found" v={`${fmtPct(pct(k.no_knowledge, k.ai_answers))} (${fmtN(k.no_knowledge)})`} warn={(pct(k.no_knowledge, k.ai_answers) ?? 0) > 30} />
            <Fact k="AI reply time (median)" v={k.latency_median ? `${(k.latency_median / 1000).toFixed(1)}s` : "–"} />
            <Fact k="Provider errors" v={fmtN(k.errors)} warn={(k.errors ?? 0) > 0} />
            <Fact k="AI resolved (no handover)" v={`${fmtPct(pct(k.ai_resolved, k.ai_only_with_insights))} of ${fmtN(k.ai_only_with_insights)}`} />
            <Fact k="Tokens used" v={compact(k.tokens ?? 0)} />
          </dl>
        </Panel>

        <Panel title="Why chats went to the team">
          <Bars rows={d.handoffReasons.map((r) => ({ key: label(r.reason), n: r.n }))} empty="No handovers in this period." />
        </Panel>
        <Panel title="Devices">
          <Bars rows={d.devices.map((r) => ({ key: label(r.device), n: r.n }))} empty="No chats yet." />
        </Panel>

        <Panel title="Busiest times" sub={`Chats started, by weekday and hour (${d.range.timezone})`} wide>
          <Heatmap cells={d.heatmap} />
        </Panel>

        <Panel title="Top topics" sub="From chat insights" wide>
          <TopicTable rows={d.insights.topics} />
        </Panel>

        <Panel title="What visitors wanted">
          <Bars rows={d.insights.intents.map((r) => ({ key: label(r.key), n: r.n }))} empty="No chat insights yet." />
        </Panel>
        <Panel title="How chats ended">
          <Bars rows={d.insights.outcomes.map((r) => ({ key: label(r.key), n: r.n }))} empty="No chat insights yet." />
        </Panel>
        <Panel title="Visitor mood at the end">
          <Bars rows={d.insights.sentiment.map((r) => ({ key: label(r.key), n: r.n }))} empty="No chat insights yet." />
        </Panel>
        <Panel title="Buying readiness">
          <Bars rows={d.insights.readiness.map((r) => ({ key: label(r.key), n: r.n }))} empty="No chat insights yet." />
        </Panel>

        <Panel title="Hot and warm leads" sub="Chats where the visitor looked ready or interested" wide>
          <LeadsTable rows={d.hotLeads} />
        </Panel>

        <Panel title="Questions the AI couldn't answer well" sub="Add the answers to Knowledge so the AI can handle them next time" wide>
          <Gaps rows={d.knowledgeGaps} />
        </Panel>

        <Panel title="Team" sub="People who replied to chats in this period" wide>
          <TeamTable rows={d.team} />
        </Panel>

        {d.sites.length > 1 && (
          <Panel title="Websites" wide>
            <table className="table an-table">
              <thead>
                <tr>
                  <th>Website</th>
                  <th className="num">Chats</th>
                  <th className="num">AI only</th>
                  <th className="num">Handed over</th>
                  <th className="num">Leads</th>
                  <th className="num">Satisfaction</th>
                </tr>
              </thead>
              <tbody>
                {d.sites.map((s) => (
                  <tr key={s.id}>
                    <td>{s.name}</td>
                    <td className="num">{fmtN(s.conversations)}</td>
                    <td className="num">{fmtPct(pct(s.ai_only, s.conversations))}</td>
                    <td className="num">{fmtPct(pct(s.handed_off, s.conversations))}</td>
                    <td className="num">{fmtN(s.leads)}</td>
                    <td className="num">{s.good + s.bad ? `${fmtPct(pct(s.good, s.good + s.bad))} (${s.good + s.bad})` : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}

        <Panel title="Pages where chats start" wide>
          {d.pages.length ? (
            <table className="table an-table">
              <thead>
                <tr>
                  <th>Page</th>
                  <th className="num">Chats</th>
                  <th className="num">Leads</th>
                </tr>
              </thead>
              <tbody>
                {d.pages.map((r) => (
                  <tr key={r.page}>
                    <td className="ellipsis" title={r.page} style={{ maxWidth: 520 }}>
                      {r.page.replace(/^https?:\/\/[^/]+/, "") || "/"}
                    </td>
                    <td className="num">{fmtN(r.n)}</td>
                    <td className="num">{r.leads || "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted small">No page data yet.</p>
          )}
        </Panel>


        <Panel title="AI usage by model" wide>
          {d.usage.length ? (
            <table className="table an-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Used for</th>
                  <th className="num">Calls</th>
                  <th className="num">Input tokens</th>
                  <th className="num">Output tokens</th>
                </tr>
              </thead>
              <tbody>
                {d.usage.map((u) => (
                  <tr key={`${u.model}-${u.kind}`}>
                    <td>{u.model}</td>
                    <td>{label(u.kind)}</td>
                    <td className="num">{fmtN(u.calls)}</td>
                    <td className="num">{fmtN(u.input)}</td>
                    <td className="num">{fmtN(u.output)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted small">No AI usage in this period.</p>
          )}
        </Panel>
      </div>

      <details className="an-defs">
        <summary>How these numbers are worked out</summary>
        <ul>
          <li>Chats are counted on the day they started. Chats marked "Exclude from analytics" are left out everywhere.</li>
          <li><b>Handled by AI only</b>: the AI replied, the chat was never handed over and no team member wrote in it.</li>
          <li><b>Resolved</b> and the topic, intent, mood and readiness breakdowns come from chat insights: after a chat closes or has been quiet for 30 minutes, the AI reads it once and notes what happened. Switch this off in AI assistant &gt; AI settings.</li>
          <li><b>First team reply</b>: from the first handover to the first message from a person. Chats a person took over before any handover aren't included.</li>
          <li><b>Missed</b>: handed over, but no person replied within {d.settings.missedAfterMinutes} minutes (or the chat closed first).</li>
          <li>Changes compare with the same number of days just before the chosen period. Percentages show the change in points.</li>
        </ul>
      </details>
    </div>
  );
}

// ---------------------------------------------------------------- pieces

interface Delta {
  text: string;
  dir: -1 | 0 | 1;
}
function change(cur: number | null | undefined, prev: number | null | undefined): Delta | null {
  if (cur === null || cur === undefined || prev === null || prev === undefined) return null;
  if (prev === 0) return cur === 0 ? { text: "no change", dir: 0 } : { text: "new", dir: 1 };
  const v = Math.round(((cur - prev) / prev) * 100);
  return { text: `${v > 0 ? "+" : ""}${v}%`, dir: v > 0 ? 1 : v < 0 ? -1 : 0 };
}
function pts(cur: number | null, prev: number | null): Delta | null {
  if (cur === null || prev === null) return null;
  const v = Math.round((cur - prev) * 10) / 10;
  return { text: `${v > 0 ? "+" : ""}${v} pts`, dir: v > 0 ? 1 : v < 0 ? -1 : 0 };
}

function Kpi(props: { label: string; value: string; sub?: string; delta?: Delta | null; goodWhenDown?: boolean; hint?: string; alert?: boolean }) {
  const { delta } = props;
  const good = delta && delta.dir !== 0 ? (delta.dir > 0) !== !!props.goodWhenDown : null;
  return (
    <div className={`kpi ${props.alert ? "alert" : ""}`} title={props.hint}>
      <div className="kpi-label">
        {props.label}
        {props.hint && <span className="kpi-i" aria-hidden> ⓘ</span>}
      </div>
      <div className="kpi-value">{props.value}</div>
      {delta && (
        <div className={`kpi-delta ${good === null ? "" : good ? "up" : "down"}`}>
          {delta.dir > 0 ? "▲" : delta.dir < 0 ? "▼" : "•"} {delta.text} <span className="muted">vs before</span>
        </div>
      )}
      {props.sub && <div className="kpi-sub">{props.sub}</div>}
    </div>
  );
}

function Panel({ title, sub, wide, children }: { title: string; sub?: string; wide?: boolean; children: ReactNode }) {
  return (
    <section className={`panel ${wide ? "wide" : ""}`}>
      <h2>{title}</h2>
      {sub && <div className="muted small panel-sub">{sub}</div>}
      {children}
    </section>
  );
}

const Fact = ({ k, v, warn }: { k: string; v: string; warn?: boolean }) => (
  <>
    <dt>{k}</dt>
    <dd className={warn ? "warn" : ""}>
      {warn && "⚠ "}
      {v}
    </dd>
  </>
);

/** Horizontal bars, one hue: the value job is magnitude, the label carries identity. */
function Bars({ rows, empty }: { rows: { key: string; n: number }[]; empty: string }) {
  const total = rows.reduce((a, r) => a + r.n, 0);
  const max = Math.max(1, ...rows.map((r) => r.n));
  if (!rows.length) return <p className="muted small">{empty}</p>;
  return (
    <div className="hbars">
      {rows.map((r) => (
        <div key={r.key} className="hbar" title={`${r.key}: ${r.n} (${fmtPct(pct(r.n, total))})`}>
          <div className="hbar-label">{r.key}</div>
          <div className="hbar-track">
            <div className="hbar-fill" style={{ width: `${(r.n / max) * 100}%` }} />
          </div>
          <div className="hbar-val">
            {fmtN(r.n)} <span className="muted">{fmtPct(pct(r.n, total))}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function Funnel({ steps }: { steps: [string, number][] }) {
  const top = Math.max(1, steps[0]![1], ...steps.map((s) => s[1]));
  if (!steps[0]![1]) {
    return <p className="muted small">Counting starts after this update: the chat now notes each page view and each time it's opened.</p>;
  }
  return (
    <div className="hbars">
      {steps.map(([name, n], i) => (
        <div key={name} className="hbar" title={`${name}: ${n}`}>
          <div className="hbar-label">{name}</div>
          <div className="hbar-track">
            <div className="hbar-fill" style={{ width: `${(n / top) * 100}%` }} />
          </div>
          <div className="hbar-val">
            {fmtN(n)} {i > 0 && <span className="muted">{fmtPct(pct(n, steps[i - 1]![1]))}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}

const SERIES = [
  { key: "ai_only", name: "AI only", color: C.ai },
  { key: "human", name: "Team replied", color: C.team },
  { key: "missed", name: "Missed", color: C.missed },
  { key: "other", name: "Other (open, no reply yet)", color: C.other },
] as const;

/** Stacked daily bars with a hover tooltip. Drawn in SVG from the data (no chart library). */
function DailyChart({ days }: { days: Analytics["daily"] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 760;
  const H = 220;
  const pad = { l: 34, r: 8, t: 8, b: 26 };
  const rows = days.map((d) => ({ ...d, other: Math.max(0, d.conversations - d.ai_only - d.human - d.missed) }));
  const max = Math.max(1, ...rows.map((r) => r.conversations));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1]!;
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const step = iw / rows.length;
  const bw = Math.max(2, Math.min(28, step - 2));
  const y = (v: number) => pad.t + ih - (v / top) * ih;
  const labelEvery = Math.ceil(rows.length / 10);
  const h = hover !== null ? rows[hover] : null;

  return (
    <div className="chart-wrap">
      <Legend items={SERIES.map((s) => ({ name: s.name, color: s.color }))} />
      <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Chats per day, split by who handled them" onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke={C.grid} strokeWidth={1} />
            <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" className="axis">
              {t}
            </text>
          </g>
        ))}
        {rows.map((r, i) => {
          const x = pad.l + i * step + (step - bw) / 2;
          let acc = 0;
          const segs = SERIES.map((s) => {
            const v = r[s.key];
            const seg = { s, v, y0: acc };
            acc += v;
            return seg;
          }).filter((g) => g.v > 0);
          return (
            <g key={r.day}>
              {segs.map((g, j) => {
                const yTop = y(g.y0 + g.v);
                const hgt = y(g.y0) - yTop - (j < segs.length - 1 ? 2 : 0); // 2px surface gap between stacked fills
                const isTop = j === segs.length - 1;
                return isTop ? (
                  <path key={g.s.key} d={roundTop(x, yTop, bw, Math.max(1, y(g.y0) - yTop), Math.min(4, bw / 2))} fill={g.s.color} />
                ) : (
                  <rect key={g.s.key} x={x} y={yTop + 2} width={bw} height={Math.max(0.5, hgt)} fill={g.s.color} />
                );
              })}
              {i % labelEvery === 0 && (
                <text x={x + bw / 2} y={H - 8} textAnchor="middle" className="axis">
                  {dayLabel(r.day)}
                </text>
              )}
              <rect x={pad.l + i * step} y={pad.t} width={step} height={ih} fill="transparent" onMouseEnter={() => setHover(i)} />
            </g>
          );
        })}
        {hover !== null && <line x1={pad.l + hover * step + step / 2} x2={pad.l + hover * step + step / 2} y1={pad.t} y2={pad.t + ih} stroke="#191919" strokeOpacity={0.15} />}
      </svg>
      {h && (
        <div className="tip" style={{ left: `${((pad.l + hover! * step + step / 2) / W) * 100}%` }}>
          <b>
            {dayLabel(h.day)} · {h.conversations} {h.conversations === 1 ? "chat" : "chats"}
          </b>
          {SERIES.map((s) => (
            <div key={s.key}>
              <span className="sw" style={{ background: s.color }} /> {s.name}: {h[s.key]}
            </div>
          ))}
          {h.leads > 0 && <div>Leads: {h.leads}</div>}
        </div>
      )}
      <details className="table-view">
        <summary>Show as table</summary>
        <table className="table an-table">
          <thead>
            <tr>
              <th>Day</th>
              <th className="num">Chats</th>
              {SERIES.map((s) => (
                <th key={s.key} className="num">
                  {s.name}
                </th>
              ))}
              <th className="num">Leads</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.day}>
                <td>{dayLabel(r.day)}</td>
                <td className="num">{r.conversations}</td>
                {SERIES.map((s) => (
                  <td key={s.key} className="num">
                    {r[s.key]}
                  </td>
                ))}
                <td className="num">{r.leads}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

function roundTop(x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, h);
  return `M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + h} Z`;
}

function niceTicks(max: number): number[] {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const stepN = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const step = Math.max(1, Math.round(stepN));
  const out: number[] = [];
  for (let v = 0; v <= max + step - 1; v += step) out.push(v);
  if (out[out.length - 1]! < max) out.push(out[out.length - 1]! + step);
  return out;
}

function Legend({ items }: { items: { name: string; color: string }[] }) {
  return (
    <div className="legend">
      {items.map((i) => (
        <span key={i.name}>
          <span className="sw" style={{ background: i.color }} />
          {i.name}
        </span>
      ))}
    </div>
  );
}

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Weekday by hour: one sequential blue ramp, light = few chats, dark = many. */
function Heatmap({ cells }: { cells: Analytics["heatmap"] }) {
  const grid = new Map(cells.map((c) => [`${c.dow}-${c.hour}`, c.n]));
  const max = Math.max(0, ...cells.map((c) => c.n));
  const color = (n: number) => (n === 0 ? "#f4f5f7" : C.seq[Math.min(C.seq.length - 1, 1 + Math.floor((n / max) * (C.seq.length - 2)))]!);
  const ink = (n: number) => (n / max > 0.55 ? "#fff" : "#191919");
  if (!max) return <p className="muted small">No chats in this period.</p>;
  return (
    <div className="heat">
      <div className="heat-row heat-hours">
        <span />
        {Array.from({ length: 24 }, (_, h) => (
          <span key={h}>{h % 3 === 0 ? String(h).padStart(2, "0") : ""}</span>
        ))}
      </div>
      {DAYS.map((d, i) => (
        <div key={d} className="heat-row">
          <span className="heat-day">{d}</span>
          {Array.from({ length: 24 }, (_, h) => {
            const n = grid.get(`${i + 1}-${h}`) ?? 0;
            return (
              <span key={h} className="heat-cell" style={{ background: color(n), color: ink(n) }} title={`${d} ${String(h).padStart(2, "0")}:00–${String(h).padStart(2, "0")}:59 · ${n} chats`}>
                {n > 0 && max <= 99 ? n : ""}
              </span>
            );
          })}
        </div>
      ))}
      <div className="heat-scale muted small">
        Fewer
        {C.seq.slice(1).map((c) => (
          <span key={c} style={{ background: c }} />
        ))}
        More (max {max} in one hour)
      </div>
    </div>
  );
}

function TopicTable({ rows }: { rows: Analytics["insights"]["topics"] }) {
  if (!rows.length) return <p className="muted small">Topics appear once chat insights have run on finished chats (within a few minutes of a chat closing).</p>;
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <table className="table an-table">
      <thead>
        <tr>
          <th>Topic</th>
          <th style={{ width: "34%" }}>Chats</th>
          <th className="num">AI only</th>
          <th className="num">Leads</th>
          <th className="num">👍 / 👎</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key}>
            <td>{r.key}</td>
            <td>
              <div className="inline-bar">
                <div style={{ width: `${(r.n / max) * 100}%` }} />
                <span>{r.n}</span>
              </div>
            </td>
            <td className="num">{fmtPct(pct(r.ai_only, r.n))}</td>
            <td className="num">{r.leads || "–"}</td>
            <td className="num">{r.good || r.bad ? `${r.good} / ${r.bad}` : "–"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const openChat = (id: string) => `/app/inbox?c=${id}`;

function Gaps({ rows }: { rows: Analytics["knowledgeGaps"] }) {
  if (!rows.length) return <p className="muted small">Nothing here: the AI found knowledge for every question in this period.</p>;
  const why: Record<string, string> = { insight: "Not answered", no_knowledge: "No knowledge found", handoff: "Handed over" };
  return (
    <table className="table an-table">
      <thead>
        <tr>
          <th>Question</th>
          <th className="num">Chats</th>
          <th>Why</th>
          <th>Last asked</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((g, i) => (
          <tr key={`${g.conversation_id}-${i}`}>
            <td>{g.question}</td>
            <td className="num">{g.chats}</td>
            <td className="small">{g.sources.map((s) => why[s] ?? s).join(", ")}</td>
            <td className="small muted">{when(g.at)}</td>
            <td>
              <a href={openChat(g.conversation_id)}>Open chat</a>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function LeadsTable({ rows }: { rows: Analytics["hotLeads"] }) {
  if (!rows.length) return <p className="muted small">No hot or warm leads in this period yet.</p>;
  return (
    <table className="table an-table">
      <thead>
        <tr>
          <th>Visitor</th>
          <th>Readiness</th>
          <th>Interested in</th>
          <th>Budget</th>
          <th>Timeline</th>
          <th>Summary</th>
          <th>When</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.conversation_id}>
            <td>
              {r.name ?? "Visitor"}
              {r.email && <div className="small muted">{r.email}</div>}
              {r.phone && <div className="small muted">{r.phone}</div>}
            </td>
            <td>{r.readiness === "hot" ? "🔥 Hot" : "Warm"}</td>
            <td>{r.service ?? "–"}</td>
            <td>{r.budget ?? "–"}</td>
            <td>{r.timeline ?? "–"}</td>
            <td className="small">{r.summary}</td>
            <td className="small muted">{when(r.at)}</td>
            <td>
              <a href={openChat(r.conversation_id)}>Open chat</a>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TeamTable({ rows }: { rows: Analytics["team"] }) {
  if (!rows.length) return <p className="muted small">No team replies in this period.</p>;
  return (
    <table className="table an-table">
      <thead>
        <tr>
          <th>Name</th>
          <th className="num">Chats</th>
          <th className="num">Messages</th>
          <th className="num">First reply (median)</th>
          <th className="num">Closed</th>
          <th className="num">Satisfaction</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((t) => (
          <tr key={t.id}>
            <td>{t.name}</td>
            <td className="num">{fmtN(t.conversations)}</td>
            <td className="num">{fmtN(t.messages)}</td>
            <td className="num">{fmtDuration(t.first_response_median)}</td>
            <td className="num">{fmtN(t.closed)}</td>
            <td className="num">{t.good + t.bad ? `${fmtPct(pct(t.good, t.good + t.bad))} (${t.good + t.bad})` : "–"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export type { Row };
