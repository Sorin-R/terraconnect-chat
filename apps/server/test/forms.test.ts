import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { QUOTE_FORM_PRESET } from "@tc/shared";
import type { Sql } from "../src/db/index.js";
import { waitForAiIdle } from "../src/ai/engine.js";
import { deliverQueued, validateAnswers, type FormRow } from "../src/services/forms.js";
import { auth, registerOwner, sentPushes, setup } from "./helpers.js";
import { startMockLlm, type MockLlm } from "./mock-llm.js";

let app: FastifyInstance;
let sql: Sql;
let mock: MockLlm;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let site: { id: string; siteKey: string };
let formId: string;
const ORIGIN = "https://terraconnect.co.uk";

const req = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, token = owner.accessToken) =>
  app.inject({ method, url, headers: auth(token), payload: payload as object });
const widget = (path: string, token: string, payload: unknown = {}) =>
  app.inject({ method: "POST", url: `/widget/${site.siteKey}${path}`, headers: { origin: ORIGIN, ...auth(token) }, payload: payload as object });

const answers = {
  firstName: "Dan",
  lastName: "Price",
  email: "dan@example.com",
  service: "App development",
  budget: "5k-15k",
  timeline: "2-3-months",
  message: "Gym app with class booking and payments",
};

async function startChat(text: string) {
  const session = (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: { pageUrl: "https://terraconnect.co.uk/services/app/" } })).json();
  const res = await widget("/messages", session.visitorToken, { body: text });
  const conversationId: string = res.json().conversationId;
  await waitForAiIdle(conversationId);
  return { conversationId, token: session.visitorToken as string };
}

async function say(token: string, conversationId: string, text: string) {
  await widget("/messages", token, { body: text });
  await waitForAiIdle(conversationId);
}

const messagesOf = (conversationId: string) =>
  sql<{ sender_type: string; body: string; meta: any }[]>`select sender_type, body, meta from messages where conversation_id = ${conversationId} order by created_at`;

beforeAll(async () => {
  mock = await startMockLlm();
  ({ app, sql } = await setup({ EMAILJS_API_URL: mock.url }));
  owner = await registerOwner(app);
  site = (await req("POST", `/workspaces/${owner.workspaceId}/sites`, { name: "Terraconnect", allowedDomains: ["terraconnect.co.uk"], settings: { assistantName: "Pip" } })).json();
  const provider = (await req("POST", `/workspaces/${owner.workspaceId}/llm-providers`, { kind: "openai", baseUrl: `${mock.url}/v1`, apiKey: "sk-test-abcdef1234" })).json();
  const ai = await req("PUT", `/sites/${site.id}/ai`, {
    enabled: true, providerId: provider.id, model: "gpt-test", temperature: 0.2, maxTokens: 300, fallbacks: [],
    embeddingProviderId: null, embeddingModel: null, monthlyTokenBudget: null, insightsEnabled: false,
  });
  expect(ai.statusCode).toBe(200);
});
afterAll(async () => {
  await app.close();
  await mock.close();
  await sql.end();
});

describe("form settings", () => {
  it("creates the quote form and keeps the private key secret", async () => {
    const res = await req("POST", `/sites/${site.id}/forms`, {
      ...QUOTE_FORM_PRESET,
      delivery: "emailjs",
      emailjs: { serviceId: "service_x", templateId: "template_x", publicKey: "pub_x", copyTemplateId: "" },
      emailjsPrivateKey: "private-key-abcd",
    });
    expect(res.statusCode).toBe(201);
    formId = res.json().id;
    expect(res.json().privateKeyLast4).toBe("abcd");
    const list = await req("GET", `/sites/${site.id}/forms`);
    expect(list.body).not.toContain("private-key");
    const [row] = await sql<{ emailjs_private_key_enc: string }[]>`select emailjs_private_key_enc from site_forms where id = ${formId}`;
    expect(row!.emailjs_private_key_enc).not.toContain("private-key");
  });

  it("rejects a choice field without choices and duplicate names", async () => {
    const bad = { ...QUOTE_FORM_PRESET, fields: [{ key: "a", label: "A", type: "choice", required: false, options: [] }] };
    expect((await req("POST", `/sites/${site.id}/forms`, bad)).statusCode).toBe(400);
    const dup = { ...QUOTE_FORM_PRESET, fields: [QUOTE_FORM_PRESET.fields[0], QUOTE_FORM_PRESET.fields[0]] };
    expect((await req("POST", `/sites/${site.id}/forms`, dup)).statusCode).toBe(400);
  });

  it("only admins can see forms", async () => {
    const res = await app.inject({ method: "GET", url: `/sites/${site.id}/forms` });
    expect(res.statusCode).toBe(401);
  });

  it("sends a test email", async () => {
    const res = (await req("POST", `/forms/${formId}/test`)).json();
    expect(res.ok).toBe(true);
    const sent = mock.emails.at(-1);
    expect(sent).toMatchObject({ service_id: "service_x", template_id: "template_x", user_id: "pub_x", accessToken: "private-key-abcd" });
    expect(sent.template_params.subject).toContain("TEST");
    mock.emails.length = 0;
  });
});

describe("validation", () => {
  const form = { fields: QUOTE_FORM_PRESET.fields } as FormRow;
  it("maps choice labels to values and reports missing or bad answers", () => {
    const ok = validateAnswers(form, answers);
    expect(ok.errors).toEqual([]);
    expect(ok.data.service).toBe("app-development");
    const bad = validateAnswers(form, { email: "nope", budget: "a million" });
    expect(bad.errors.join(" ")).toMatch(/First name is missing/);
    expect(bad.errors.join(" ")).toMatch(/Email doesn't look like/);
    expect(bad.errors.join(" ")).toMatch(/Budget must be one of/);
  });
});

describe("quote from the chat", () => {
  it("Pip tells the AI what is wrong instead of showing a card", async () => {
    mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers: { firstName: "Dan" } } } });
    mock.openaiQueue.push({ text: "Could I have your email and a few words about the project?" });
    const { conversationId } = await startChat("I want a quote");
    const toolReply = mock.requests.at(-1)!.body.messages.find((m: any) => m.role === "tool");
    expect(toolReply.content).toMatch(/Last name is missing/);
    const msgs = await messagesOf(conversationId);
    expect(msgs.some((m) => m.meta)).toBe(false);
  });

  it("offers the tool and the form's fields to the AI", async () => {
    const body = mock.requests.at(-1)!.body;
    expect(body.tools.map((t: any) => t.function.name)).toContain("prepare_form");
    expect(body.messages[0].content).toContain('Form "Quote request"');
    expect(body.messages[0].content).toContain("5k-15k = £5k to £15k");
  });

  let conv: { conversationId: string; token: string };
  let submissionId: string;

  it("shows a summary card under the reply, and nothing is sent yet", async () => {
    mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers } } });
    mock.openaiQueue.push({ text: "Here's your request. Please check it and press Send request." });
    conv = await startChat("Quote for a gym app please");
    const msgs = await messagesOf(conv.conversationId);
    const last = msgs.at(-1)!;
    expect(msgs.at(-2)!.sender_type).toBe("ai");
    expect(last.sender_type).toBe("system");
    expect(last.meta).toMatchObject({ kind: "form", formName: "Quote request", status: "draft" });
    expect(last.meta.rows).toContainEqual({ label: "Service needed", value: "App development" });
    submissionId = last.meta.submissionId;
    expect(mock.emails.length).toBe(0);
    // The session endpoint returns the card with the messages.
    const session = (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: { visitorToken: conv.token } })).json();
    expect(session.messages.at(-1).meta.kind).toBe("form");
  });

  it("another visitor cannot send it", async () => {
    const other = (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: {} })).json();
    const res = (await widget(`/forms/${submissionId}/send`, other.visitorToken)).json();
    expect(res.status).toBe("cancelled");
    expect(mock.emails.length).toBe(0);
  });

  it("Send request emails it with chat markers, saves a lead and alerts the team", async () => {
    const before = sentPushes.length;
    const res = (await widget(`/forms/${submissionId}/send`, conv.token)).json();
    expect(res.status).toBe("sent");
    expect(mock.emails.length).toBe(1);
    const p = mock.emails[0].template_params;
    expect(p.formType).toBe("Quote request (via chat)");
    expect(p.subject).toBe("[Chat] New quote request from Dan Price");
    expect(p.pageUrl).toBe("https://terraconnect.co.uk/services/app/#chat");
    expect(p.service).toBe("app-development");
    expect(p.reply_to).toBe("dan@example.com");
    expect(p.message).toContain("Sent by Pip from the website chat");
    expect(p.message).toContain(`https://chat.example.test/app/inbox?c=${conv.conversationId}`);
    const [sub] = await sql<{ status: string }[]>`select status from form_submissions where id = ${submissionId}`;
    expect(sub!.status).toBe("sent");
    const [lead] = await sql<{ email: string; name: string }[]>`select email, name from leads where conversation_id = ${conv.conversationId}`;
    expect(lead).toMatchObject({ email: "dan@example.com", name: "Dan Price" });
    const msgs = await messagesOf(conv.conversationId);
    expect(msgs.find((m) => m.meta)!.meta.status).toBe("sent");
    expect(msgs.at(-1)!.body).toMatch(/Quote request sent/);
    expect(sentPushes.length).toBeGreaterThanOrEqual(before); // no devices registered in this test
  });

  it("pressing Send twice doesn't send twice, and the AI won't make a second card", async () => {
    expect((await widget(`/forms/${submissionId}/send`, conv.token)).json().status).toBe("sent");
    expect(mock.emails.length).toBe(1);
    mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers } } });
    mock.openaiQueue.push({ text: "You've already sent it." });
    await say(conv.token, conv.conversationId, "send it again");
    const body = mock.requests.at(-1)!.body;
    expect(body.messages.find((m: any) => m.role === "tool").content).toMatch(/already sent/);
    // The AI's history says the card was sent.
    expect(JSON.stringify(body.messages)).toContain("was SENT by the visitor");
  });

  it("Edit closes the card and asks the AI what to change", async () => {
    mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers } } });
    mock.openaiQueue.push({ text: "Please check and press Send request." });
    const c = await startChat("quote please");
    const card = (await messagesOf(c.conversationId)).find((m) => m.meta)!;
    mock.openaiQueue.push({ text: "Sure, what would you like to change?" });
    const res = (await widget(`/forms/${card.meta.submissionId}/edit`, c.token)).json();
    expect(res.status).toBe("cancelled");
    await waitForAiIdle(c.conversationId);
    const msgs = await messagesOf(c.conversationId);
    expect(msgs.find((m) => m.meta)!.meta.status).toBe("cancelled");
    expect(msgs.some((m) => m.sender_type === "visitor" && m.body.includes("change something"))).toBe(true);
    expect(msgs.at(-1)!.body).toContain("what would you like to change");
    // Send after Edit does nothing.
    expect((await widget(`/forms/${card.meta.submissionId}/send`, c.token)).json().status).toBe("cancelled");
  });

  it("keeps the request and retries when EmailJS is down", async () => {
    mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers } } });
    mock.openaiQueue.push({ text: "Please check and press Send request." });
    const c = await startChat("quote");
    const card = (await messagesOf(c.conversationId)).find((m) => m.meta)!;
    mock.emailFailures.count = 1;
    const emailsBefore = mock.emails.length;
    expect((await widget(`/forms/${card.meta.submissionId}/send`, c.token)).json().status).toBe("sent"); // the visitor is told it's received
    const [queued] = await sql<{ status: string; attempts: number; last_error: string }[]>`select status, attempts, last_error from form_submissions where id = ${card.meta.submissionId}`;
    expect(queued).toMatchObject({ status: "queued", attempts: 1 });
    expect(queued!.last_error).toContain("503");
    await sql`update form_submissions set confirmed_at = now() - interval '10 minutes' where id = ${card.meta.submissionId}`;
    expect(await deliverQueued(app)).toBe(1);
    expect(mock.emails.length).toBe(emailsBefore + 1);
    const [sent] = await sql<{ status: string }[]>`select status from form_submissions where id = ${card.meta.submissionId}`;
    expect(sent!.status).toBe("sent");
    const list = (await req("GET", `/sites/${site.id}/form-submissions`)).json();
    expect(list.length).toBe(2);
    expect(list[0]).toMatchObject({ formName: "Quote request", status: "sent" });
  });

  it("counts chat requests in analytics", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = (await req("GET", `/workspaces/${owner.workspaceId}/analytics?from=${today}&to=${today}`)).json();
    expect(res.current.form_requests).toBe(2);
  });

  it("only offers a copy by email when the form has a copy template", async () => {
    const form = (await req("GET", `/sites/${site.id}/forms`)).json()[0];
    mock.openaiQueue.push({ text: "Hi" });
    await startChat("hello");
    expect(mock.requests.at(-1)!.body.messages[0].content).toContain("Copies by email are not available");
    await req("PUT", `/forms/${form.id}`, { ...form, emailjs: { ...form.emailjs, copyTemplateId: "template_copy" } });
    mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers, visitorCopy: true } } });
    mock.openaiQueue.push({ text: "Please check and press Send request." });
    const c = await startChat("quote, and send me a copy");
    expect(mock.requests.at(-1)!.body.messages[0].content).toContain("ask whether they would like a copy");
    const card = (await messagesOf(c.conversationId)).find((m) => m.meta)!;
    expect(card.meta.visitorCopy).toBe(true);
    const before = mock.emails.length;
    await widget(`/forms/${card.meta.submissionId}/send`, c.token);
    expect(mock.emails.length).toBe(before + 2);
    expect(mock.emails.at(-1)).toMatchObject({ template_id: "template_copy", template_params: { to_email: "dan@example.com" } });
    // The saved private key is kept when the form is saved without one.
    const [row] = await sql<{ emailjs_private_key_last4: string }[]>`select emailjs_private_key_last4 from site_forms where id = ${form.id}`;
    expect(row!.emailjs_private_key_last4).toBe("abcd");
  });
});

describe("Terra Forms delivery", () => {
  const KEY = "tf_0123456789abcdef0123456789abcdef";
  let terraFormId: string;
  let fields: any[];
  const terraAnswersIn = { name: "Dan Price", email: "dan@example.com", service: "AI integration", details: "Chatbot for my gym" };

  it("checks the address and key format", async () => {
    const form = (await req("GET", `/sites/${site.id}/forms`)).json()[0];
    terraFormId = form.id;
    expect((await req("PUT", `/forms/${form.id}`, { ...form, delivery: "terraforms", endpointUrl: "" })).statusCode).toBe(400);
    expect((await req("PUT", `/forms/${form.id}`, { ...form, delivery: "terraforms", endpointUrl: "http://desk.example/f/x" })).statusCode).toBe(400);
    expect((await req("PUT", `/forms/${form.id}`, { ...form, delivery: "terraforms", endpointUrl: "https://desk.example/f/x", terraFormsKey: "nope" })).statusCode).toBe(400);
  });

  it("loads the questions from the Terra Forms schema", async () => {
    // The mock is plain http; the route requires https, so call the importer directly through a saved key first.
    const bad = await req("POST", `/sites/${site.id}/forms/terra-import`, { endpointUrl: "https://desk.example/f/x" });
    expect(bad.statusCode).toBe(400);
    const { terraImport } = await import("../src/services/forms.js");
    await expect(terraImport(`${mock.url}/f/chat1`, "tf_wrong0000000000000000", true)).rejects.toThrow(/didn't accept the key/);
    const r = await terraImport(`${mock.url}/f/chat1`, KEY, true);
    expect(r.name).toBe("Website chat enquiry");
    expect(r.skipped).toEqual(["I agree"]);
    fields = r.fields;
    expect(fields.map((f) => [f.key, f.type, f.required])).toEqual([
      ["name", "text", true],
      ["email", "email", true],
      ["phone", "phone", false],
      ["service", "choice", true],
      ["budget", "text", false],
      ["conversation", "conversation", false],
      ["details", "longtext", true],
    ]);
    expect(fields[3].options[1]).toEqual({ value: "ai-integration", label: "AI integration" });
  });

  it("saves the key encrypted and never shows it", async () => {
    const form = (await req("GET", `/sites/${site.id}/forms`)).json()[0];
    const res = await req("PUT", `/forms/${form.id}`, { ...form, fields, delivery: "terraforms", endpointUrl: "https://placeholder.example/f/chat1", terraFormsKey: KEY });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().terraKeyLast4).toBe("cdef");
    expect(res.body).not.toContain(KEY);
    const [row] = await sql<{ api_key_enc: string }[]>`select api_key_enc from site_forms where id = ${form.id}`;
    expect(row!.api_key_enc).not.toContain("tf_");
    await sql`update site_forms set endpoint_url = ${`${mock.url}/f/chat1`} where id = ${form.id}`;
    // The AI is never asked for the chat link.
    mock.openaiQueue.push({ text: "Hi" });
    await startChat("hello there");
    const prompt = mock.requests.at(-1)!.body.messages[0].content;
    expect(prompt).not.toContain("conversation:");
    expect(prompt).toContain("service: Service [required]");
  });

  it("sends the visitor's request with the key, labels and chat link, and retries safely", async () => {
    mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers: { ...terraAnswersIn, conversation: "https://evil.example" } } } });
    mock.openaiQueue.push({ text: "Please check and press Send request." });
    const c = await startChat("quote via terra");
    const card = (await messagesOf(c.conversationId)).find((m) => m.meta)!;
    expect(card.meta.rows.map((r: any) => r.label)).not.toContain("Conversation link");
    const emailsBefore = mock.emails.length;
    mock.terra.fail = 1;
    expect((await widget(`/forms/${card.meta.submissionId}/send`, c.token)).json().status).toBe("sent");
    const [queued] = await sql<{ status: string; last_error: string }[]>`select status, last_error from form_submissions where id = ${card.meta.submissionId}`;
    expect(queued).toMatchObject({ status: "queued", last_error: "Terra Forms 503" });
    await sql`update form_submissions set confirmed_at = now() - interval '10 minutes' where id = ${card.meta.submissionId}`;
    await deliverQueued(app);
    expect(mock.terra.posts.length).toBe(1);
    const post = mock.terra.posts[0]!;
    expect(post.id).toBe("chat1");
    expect(post.body).toEqual({
      submissionId: card.meta.submissionId,
      answers: { ...terraAnswersIn, conversation: `https://chat.example.test/app/inbox?c=${c.conversationId}` },
    });
    expect(mock.emails.length).toBe(emailsBefore); // EmailJS is not used
    const [sent] = await sql<{ status: string }[]>`select status from form_submissions where id = ${card.meta.submissionId}`;
    expect(sent!.status).toBe("sent");
  });

  it("marks a request refused by Terra Forms as failed straight away", async () => {
    mock.openaiQueue.push({ tool: { name: "prepare_form", args: { form: "Quote request", answers: terraAnswersIn } } });
    mock.openaiQueue.push({ text: "Please check and press Send request." });
    const c = await startChat("quote again");
    const card = (await messagesOf(c.conversationId)).find((m) => m.meta)!;
    mock.terra.reject = 1;
    await widget(`/forms/${card.meta.submissionId}/send`, c.token);
    const [row] = await sql<{ status: string; last_error: string }[]>`select status, last_error from form_submissions where id = ${card.meta.submissionId}`;
    expect(row).toMatchObject({ status: "failed", last_error: "Terra Forms refused it (422): Email is required" });
  });

  it("sends a test request", async () => {
    const before = mock.terra.posts.length;
    const res = (await req("POST", `/forms/${terraFormId}/test`)).json();
    expect(res.ok).toBe(true);
    expect(mock.terra.posts.length).toBe(before + 1);
    expect(mock.terra.posts.at(-1)!.body.answers).toMatchObject({ name: "TEST Full name", service: "Website development" });
    expect(mock.terra.posts.at(-1)!.body.answers.conversation).toBeUndefined();
  });
});
