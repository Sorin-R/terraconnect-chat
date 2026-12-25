// Generates the docs screenshots with a made-up company and scripted (mock) AI replies.
// Needs the test Postgres (TEST_DATABASE_URL) and a built console; run: npx tsx docs-demo.mts

// Builds a demo install with made-up data and screenshots it for the docs. Not part of the app.
import { createRequire } from "node:module";
import http from "node:http";
import { readFile, stat, mkdir } from "node:fs/promises";
import path from "node:path";
import { QUOTE_FORM_PRESET } from "@tc/shared";
import { buildApp } from "./src/app.js";
import { loadConfig } from "./src/config.js";
import { createDb } from "./src/db/index.js";
import { migrate } from "./src/db/migrate.js";
import { waitForAiIdle } from "./src/ai/engine.js";
import { startMockLlm } from "./test/mock-llm.js";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.OUT ?? "/tmp/docs-shots";
await mkdir(OUT, { recursive: true });

const DB = "postgres://postgres@localhost:5433/tc_test";
const sql = createDb(DB);
await sql.unsafe("drop schema public cascade; create schema public;");
await sql.unsafe("drop type if exists member_role, conversation_status, sender_type cascade");
await migrate(sql, () => {});
const mock = await startMockLlm();
const config = loadConfig({
  NODE_ENV: "test", DATABASE_URL: DB, JWT_SECRET: "x".repeat(40), ENCRYPTION_KEY: "y".repeat(40),
  PUBLIC_URL: "https://chat.brightside.example", WIDGET_FILE: path.resolve("../../packages/widget/dist/widget.js"),
  WIDGET_ALLOW_LOCALHOST: "true", ADMIN_ORIGINS: "http://localhost:4102", SETUP_CODE: "3f9a1c7e20b4", BACKUP_DIR: "/tmp/docs-backups",
});
const app = await buildApp(config, sql, { pushTransport: async (m) => m.map(() => ({ status: "ok" as const })) });
await app.listen({ port: 4100, host: "127.0.0.1" });

// Console (built with VITE_API_URL=http://localhost:4100) at :4102/app, with SPA fallback.
http.createServer(async (req, res) => {
  const url = new URL(req.url!, "http://x");
  let file = path.join("/tmp/site", url.pathname);
  try { if ((await stat(file)).isDirectory()) file = path.join(file, "index.html"); } catch { file = "/tmp/site/app/index.html"; }
  const type = file.endsWith(".js") ? "application/javascript" : file.endsWith(".css") ? "text/css" : file.endsWith(".svg") ? "image/svg+xml" : "text/html";
  res.setHeader("content-type", type);
  res.end(await readFile(file));
}).listen(4102);

const api = async (method: string, url: string, body?: unknown, token?: string) => {
  const r = await app.inject({ method: method as never, url, payload: body as never, headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (r.statusCode >= 400) throw new Error(`${method} ${url}: ${r.body}`);
  return r.body ? r.json() : null;
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const shot = async (name: string, opts: Record<string, unknown> = {}) => {
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/${name}.png`, ...opts });
  console.log("shot", name);
};

// 1. First visit: create the owner account with the setup code.
await page.goto("http://localhost:4102/app/");
await page.getByText("Create the owner account").waitFor();
await page.getByLabel("Setup code").fill("3f9a1c7e20b4");
await page.getByLabel("Your name").fill("Alex Morgan");
await page.getByLabel("Company name").fill("Brightside Studio");
await page.getByLabel("Email").fill("alex@brightside.example");
await page.getByLabel("Password").fill("demo-password-1234");
await shot("setup-owner");
await page.getByRole("button", { name: "Create workspace" }).click();
await page.waitForTimeout(1500);

const login = await api("POST", "/auth/login", { email: "alex@brightside.example", password: "demo-password-1234" });
const t = login.accessToken as string;
const me = await api("GET", "/me", undefined, t);
const wid = (me.workspaces?.[0]?.id ?? me.workspaces?.[0]?.workspaceId) as string;
if (!wid) throw new Error("no workspace " + JSON.stringify(me));

// Team.
await api("POST", `/workspaces/${wid}/members`, { email: "priya@brightside.example", name: "Priya Shah", password: "demo-password-1234", role: "admin" }, t);
const sam = await api("POST", `/workspaces/${wid}/members`, { email: "sam@brightside.example", name: "Sam Lee", password: "demo-password-1234", role: "agent" }, t);

// Website.
const site = await api("POST", `/workspaces/${wid}/sites`, {
  name: "Brightside Studio", allowedDomains: ["brightside.example", "www.brightside.example"],
  settings: { title: "Chat with Brightside", greeting: "Hi! 👋 I'm Ava. Ask me anything about our websites and apps.", assistantName: "Ava", primaryColor: "#4f46e5", theme: "auto", position: "right", autoCloseMinutes: 5 },
}, t);

// AI: providers, settings, knowledge, skill, form.
const openai = await api("POST", `/workspaces/${wid}/llm-providers`, { kind: "openai", baseUrl: `${mock.url}/v1`, apiKey: "sk-demo-not-a-real-key-7Kq2" }, t);
const claude = await api("POST", `/workspaces/${wid}/llm-providers`, { kind: "anthropic", baseUrl: `${mock.url}/v1`, apiKey: "sk-ant-demo-not-real-91Xd" }, t);
await api("PUT", `/sites/${site.id}/ai`, {
  enabled: true, providerId: openai.id, model: "gpt-4.1-mini", temperature: 0.3, maxTokens: 600,
  fallbacks: [{ providerId: claude.id, model: "claude-haiku-5-5" }], embeddingProviderId: null, embeddingModel: null, monthlyTokenBudget: 2000000, insightsEnabled: true,
}, t);
const kb: Array<Record<string, unknown>> = [
  { kind: "text", title: "Services and prices", content: "Brightside Studio builds websites (from £1,500), online shops (from £3,500) and mobile apps (from £8,000). Every project includes hosting set-up and 30 days of support." },
  { kind: "text", title: "How we work", content: "1. Free 20-minute call. 2. Written proposal and fixed price within 2 working days. 3. Design, build and weekly demos. 4. Launch and training." },
  { kind: "qa", question: "What are your opening hours?", answer: "Monday to Friday, 9:00 to 17:30 (UK time)." },
  { kind: "qa", question: "Do you offer maintenance?", answer: "Yes. Care plans start at £49 a month and include updates, backups and small changes." },
  { kind: "qa", question: "Where are you based?", answer: "Bristol, UK. We work with clients across the UK, mostly remotely." },
  { kind: "qa", question: "How long does a website take?", answer: "Most websites take 3 to 6 weeks from the signed proposal." },
];
for (const k of kb) await api("POST", `/sites/${site.id}/kb/sources`, k, t);
await api("POST", `/sites/${site.id}/forms`, {
  ...QUOTE_FORM_PRESET,
  fields: QUOTE_FORM_PRESET.fields.map((f) => f.key === "service" ? { ...f, options: [
    { value: "website", label: "Website" }, { value: "online-shop", label: "Online shop" }, { value: "mobile-app", label: "Mobile app" }, { value: "other", label: "Other" }] } : f),
  delivery: "emailjs",
  emailjs: { serviceId: "service_demo123", templateId: "template_quote", publicKey: "pk_demo_4f9a", copyTemplateId: "" },
  emailjsPrivateKey: "demo-private-key-x8Qz",
  formType: "Quote request (via chat)",
}, t);

// Live chats through the widget API, answered by a scripted AI.
const ORIGIN = "http://localhost:4101";
const winj = async (url: string, body: unknown, token?: string) => {
  const r = await app.inject({ method: "POST", url: `/widget/${site.siteKey}${url}`, payload: body as never, headers: { origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  return r.json();
};
async function visitor(name: string, email: string, page: string, lines: string[], replies: Array<Record<string, unknown> | Record<string, unknown>[]>) {
  const s = await winj("/session", { pageUrl: page, name, email });
  let conversationId = "";
  for (let i = 0; i < lines.length; i++) {
    if (replies[i]) for (const r of [replies[i]].flat()) mock.openaiQueue.push(r as never);
    const r = await winj("/messages", { body: lines[i] }, s.visitorToken);
    conversationId = r.conversationId;
    await waitForAiIdle(conversationId);
  }
  return { conversationId, token: s.visitorToken as string };
}
const c1 = await visitor("Jordan Blake", "jordan@example.com", "https://brightside.example/services/online-shops/",
  ["Hi, do you build online shops?", "Can I talk to someone about moving from Etsy?"],
  [{ text: "Yes! We build online shops from £3,500, including hosting set-up and 30 days of support. Would you like to tell me a bit about your shop?" },
   [{ tool: { name: "handoff_to_human", args: { reason: "Visitor wants to discuss a migration", summary: "Jordan (jordan@example.com) sells on Etsy and wants their own online shop. Asked to talk to a person about migrating." } } }, { text: "Of course, I'll bring in a member of the team now." }]]);
const c2 = await visitor("Maria Costa", "maria@example.com", "https://brightside.example/",
  ["What are your opening hours?"], [{ text: "We're open Monday to Friday, 9:00 to 17:30 (UK time). Is there anything I can help with now?" }]);
const c3 = await visitor("Tom Price", "tom@example.com", "https://brightside.example/pricing/",
  ["My care plan site is showing an error", "Yes please, a person"],
  [{ text: "Sorry to hear that. I can pass this to the team straight away. Shall I?" },
   [{ tool: { name: "handoff_to_human", args: { reason: "Existing client reports an error", summary: "Tom (tom@example.com), care plan client, says their site shows an error." } } }, { text: "Done. A member of the team will reply here shortly." }]]);
// Sam takes over Tom's chat and replies.
const samLogin = await api("POST", "/auth/login", { email: "sam@brightside.example", password: "demo-password-1234" });
await api("PATCH", `/conversations/${c3.conversationId}`, { status: "human", assigneeId: sam.userId ?? sam.id }, t).catch(async () => api("PATCH", `/conversations/${c3.conversationId}`, { status: "human" }, t));
await api("POST", `/conversations/${c3.conversationId}/messages`, { body: "Hi Tom, Sam here. I'm looking at it now. Which page shows the error?" }, samLogin.accessToken);

// History for Analytics: 3 weeks of made-up chats.
const topics: [string, string | null, string][] = [["Website pricing", "website", "pricing"], ["Online shop", "online shop", "sales"], ["Opening hours", null, "other"], ["Mobile app quote", "mobile app", "sales"], ["Site error", "maintenance", "support"], ["Care plans", "maintenance", "pricing"], ["Job enquiry", null, "job"]] as const;
const pages = ["https://brightside.example/", "https://brightside.example/pricing/", "https://brightside.example/services/websites/", "https://brightside.example/services/online-shops/", "https://brightside.example/contact/"];
let seed = 7;
const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
for (let d = 21; d >= 1; d--) {
  const n = 3 + Math.floor(rnd() * 7) + (d % 7 < 2 ? -2 : 0);
  await sql`insert into widget_daily (site_id, day, loads, opens) values (${site.id}, current_date - ${d}::int, ${n * 28 + Math.floor(rnd() * 40)}, ${n * 3 + 2})`;
  for (let i = 0; i < n; i++) {
    const at = new Date(Date.now() - d * 86400_000 + (9 + rnd() * 9) * 3600_000);
    const [tp, service, intent] = topics[Math.floor(rnd() * topics.length)]!;
    const handed = rnd() < 0.3;
    const lead = rnd() < 0.35;
    const [v] = await sql<{ id: string }[]>`insert into visitors (site_id, name, email, created_at, last_seen_at) values (${site.id}, ${lead ? "Visitor" : null}, ${lead ? `lead${d}${i}@example.com` : null}, ${at}, ${at}) returning id`;
    const close = new Date(at.getTime() + (3 + rnd() * 12) * 60_000);
    const insights = { topic: tp, service, intent, outcome: handed ? "handed_to_human" : lead ? "lead_captured" : "answered", sentiment: rnd() < 0.15 ? "negative" : rnd() < 0.5 ? "positive" : "neutral",
      readiness: lead ? (rnd() < 0.4 ? "hot" : "warm") : "cold", budget: null, timeline: null, unansweredQuestion: rnd() < 0.12 ? (rnd() < 0.5 ? "Do you build Shopify themes?" : "Can you translate my site into Welsh?") : null, summary: `${tp}.`, language: "en" };
    const [c] = await sql<{ id: string }[]>`insert into conversations (site_id, visitor_id, status, created_at, last_message_at, closed_at, closed_by, handoff_kind, first_handoff_at, first_agent_reply_at, rating, entry_page, device, insights, insights_at)
      values (${site.id}, ${v!.id}, 'closed', ${at}, ${close}, ${close}, ${rnd() < 0.5 ? "visitor" : "system"}, ${handed ? (rnd() < 0.6 ? "visitor_request" : "ai_decision") : null},
        ${handed ? new Date(at.getTime() + 90_000) : null}, ${handed && rnd() < 0.85 ? new Date(at.getTime() + (90 + 30 + rnd() * 300) * 1000) : null},
        ${rnd() < 0.4 ? (rnd() < 0.85 ? "good" : "bad") : null}, ${pages[Math.floor(rnd() * pages.length)]!}, ${rnd() < 0.55 ? "mobile" : "desktop"}, ${sql.json(insights)}, ${close}) returning id`;
    await sql`insert into messages (conversation_id, sender_type, body, created_at) values (${c!.id}, 'visitor', ${`About ${tp.toLowerCase()}`}, ${at}), (${c!.id}, 'ai', 'Thanks for asking!', ${new Date(at.getTime() + 4000)})`;
    await sql`insert into ai_turns (conversation_id, site_id, question, kb_hits, latency_ms, outcome, created_at) values (${c!.id}, ${site.id}, ${`About ${tp.toLowerCase()}`}, ${rnd() < 0.2 ? 0 : 3}, ${1200 + Math.floor(rnd() * 1800)}, ${handed ? "handoff" : "answered"}, ${at})`;
    if (lead) await sql`insert into leads (site_id, conversation_id, visitor_id, name, email, notes, created_at) values (${site.id}, ${c!.id}, ${v!.id}, 'Visitor', ${`lead${d}${i}@example.com`}, ${tp}, ${at})`;
  }
}

// 2. Console screens, signed in as Alex.
await page.goto("http://localhost:4102/app/inbox");
await page.waitForTimeout(1200);
await page.goto(`http://localhost:4102/app/inbox?c=${c1.conversationId}`);
await page.waitForTimeout(1500);
await shot("inbox-handover");
await page.goto(`http://localhost:4102/app/inbox?c=${c3.conversationId}`);
await page.waitForTimeout(1200);
await shot("inbox-reply");

await page.goto("http://localhost:4102/app/sites");
await page.waitForTimeout(1500);
await shot("websites", { fullPage: true });

// Show real provider addresses in the screenshot (the demo talks to a local fake AI).
await sql`update llm_providers set base_url = case kind when 'openai' then 'https://api.openai.com/v1' else 'https://api.anthropic.com/v1' end`;
await page.goto("http://localhost:4102/app/ai");
await page.waitForTimeout(1200);
await shot("ai-providers");
await sql`update llm_providers set base_url = ${`${mock.url}/v1`}`;
const tab = async (name: string, file: string, full = false) => {
  await page.getByRole("button", { name, exact: true }).click();
  await page.waitForTimeout(1200);
  await shot(file, full ? { fullPage: true } : {});
};
await tab("AI settings", "ai-settings", true);
await tab("Skill", "ai-skill");
await tab("Knowledge", "ai-knowledge", true);
await tab("Forms", "ai-forms");
await page.getByRole("button", { name: "Edit" }).first().click();
await page.waitForTimeout(800);
await shot("ai-forms-edit", { fullPage: true });
mock.openaiQueue.push({ text: "Most websites take 3 to 6 weeks from the signed proposal. Would you like a quote?" });
await page.getByRole("button", { name: "Test chat", exact: true }).click();
await page.waitForTimeout(600);
await page.getByPlaceholder("Ask what a visitor would ask").fill("How long does a website take?");
await page.keyboard.press("Enter");
await page.waitForTimeout(2000);
await shot("ai-test-chat");

await page.goto("http://localhost:4102/app/analytics");
await page.waitForTimeout(2500);
await shot("analytics", { fullPage: true, clip: { x: 0, y: 0, width: 1280, height: 1240 } });
await page.goto("http://localhost:4102/app/team");
await page.waitForTimeout(1200);
await shot("team");
await page.goto("http://localhost:4102/app/backups");
await page.waitForTimeout(1200);
await shot("backups");

// 3. The widget on a made-up website.
const siteHtml = (theme: string) => `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><title>Brightside Studio</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:${theme === "dark" ? "#0f172a" : "#f8fafc"};color:${theme === "dark" ? "#e2e8f0" : "#0f172a"}}
header{display:flex;justify-content:space-between;align-items:center;padding:22px 48px}header b{font-size:20px}nav a{margin-left:24px;color:inherit;text-decoration:none;opacity:.8}
.hero{padding:90px 48px;max-width:620px}.hero h1{font-size:48px;line-height:1.1;margin:0 0 18px}.hero p{font-size:19px;opacity:.8;line-height:1.5}
.btn{display:inline-block;margin-top:18px;background:#4f46e5;color:#fff;padding:14px 22px;border-radius:10px;text-decoration:none}</style></head>
<body><header><b>Brightside Studio</b><nav><a>Services</a><a>Pricing</a><a>Work</a><a>Contact</a></nav></header>
<section class="hero"><h1>Websites and apps that bring you customers</h1><p>We design, build and look after websites, online shops and mobile apps for UK businesses.</p><a class="btn">Get a quote</a></section>
<script src="http://localhost:4100/widget.js" data-site="${site.siteKey}"></script></body></html>`;
let theme = "light";
http.createServer((_q, r) => { r.setHeader("content-type", "text/html"); r.end(siteHtml(theme)); }).listen(4101);
const w = await ctx.newPage();
await w.goto("http://localhost:4101/");
await w.waitForTimeout(1500);
await w.screenshot({ path: `${OUT}/widget-closed.png` });
await w.locator("#terraconnect-chat .launcher").click();
await w.waitForTimeout(800);
mock.openaiQueue.push({ text: "Most websites take **3 to 6 weeks** from the signed proposal, and prices start at **£1,500**. Would you like me to put a quote request together for you?" });
await w.locator("#terraconnect-chat textarea").fill("How long does a new website take?");
await w.keyboard.press("Enter");
await w.waitForTimeout(2500);
await w.screenshot({ path: `${OUT}/widget-chat.png` });
mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers: { firstName: "Dan", lastName: "Price", email: "dan@example.com", service: "website", budget: "5k-15k", timeline: "2-3-months", message: "New website for my gym, with class booking" } } } });
mock.openaiQueue.push({ text: "Here's your request, Dan. Please check it and press **Send request**." });
await w.locator("#terraconnect-chat textarea").fill("Yes please. Dan Price, dan@example.com. A gym website with class booking, budget around £10k, in 2 to 3 months.");
await w.keyboard.press("Enter");
await w.waitForTimeout(3000);
await w.screenshot({ path: `${OUT}/widget-quote-card.png` });
theme = "dark";
await w.reload();
await w.waitForTimeout(1500);
await w.locator("#terraconnect-chat .launcher").click();
await w.waitForTimeout(1500);
await w.screenshot({ path: `${OUT}/widget-dark.png` });
console.log("DONE");
await browser.close();
process.exit(0);
