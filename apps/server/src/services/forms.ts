import type { FastifyInstance } from "fastify";
import { EVENTS, type FormCardMeta, type FormCardStatus, type FormField, type FormSubmissionDTO, type SiteFormDTO } from "@tc/shared";
import { z } from "zod";
import type { ToolDef } from "../ai/llm.js";
import { guardedFetch, readText } from "../ai/safe-fetch.js";
import type { Db, Sql } from "../db/index.js";
import { errorMessage, isUniqueViolation } from "../lib/errors.js";
import { broadcastMessage, createMessage, getConversation, NAMESPACES, rooms } from "./chat.js";

/**
 * Forms the AI fills in with the visitor (e.g. "Quote request").
 * The AI can only prepare a summary card; nothing is sent until the visitor presses "Send request".
 * Every confirmed request is saved first, then emailed (EmailJS REST API) with retries.
 */

export interface FormRow {
  id: string;
  site_id: string;
  name: string;
  enabled: boolean;
  instructions: string;
  fields: FormField[];
  delivery: "emailjs" | "terraforms" | "none";
  endpoint_url: string | null;
  api_key_enc: string | null;
  api_key_last4: string | null;
  emailjs: { serviceId?: string; templateId?: string; publicKey?: string; copyTemplateId?: string };
  emailjs_private_key_enc: string | null;
  emailjs_private_key_last4: string | null;
  form_type: string;
  created_at: Date;
  updated_at: Date;
}

export interface SubmissionRow {
  id: string;
  form_id: string | null;
  site_id: string;
  conversation_id: string | null;
  visitor_id: string | null;
  message_id: string | null;
  form_name: string;
  data: Record<string, string>;
  visitor_copy: boolean;
  status: FormCardStatus;
  attempts: number;
  last_error: string | null;
  page_url: string | null;
  created_at: Date;
  confirmed_at: Date | null;
  sent_at: Date | null;
}

export const MAX_ATTEMPTS = 6;
export const FORM_TOOL = "prepare_form";

export function toFormDTO(r: FormRow): SiteFormDTO {
  return {
    id: r.id,
    siteId: r.site_id,
    name: r.name,
    enabled: r.enabled,
    instructions: r.instructions,
    fields: r.fields,
    delivery: r.delivery,
    endpointUrl: r.endpoint_url ?? "",
    emailjs: {
      serviceId: r.emailjs.serviceId ?? "",
      templateId: r.emailjs.templateId ?? "",
      publicKey: r.emailjs.publicKey ?? "",
      copyTemplateId: r.emailjs.copyTemplateId ?? "",
    },
    formType: r.form_type,
    privateKeyLast4: r.emailjs_private_key_last4,
    terraKeyLast4: r.api_key_last4,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

export function toSubmissionDTO(r: SubmissionRow): FormSubmissionDTO {
  return {
    id: r.id,
    formId: r.form_id,
    formName: r.form_name,
    siteId: r.site_id,
    conversationId: r.conversation_id,
    data: r.data,
    visitorCopy: r.visitor_copy,
    status: r.status,
    attempts: r.attempts,
    lastError: r.last_error,
    pageUrl: r.page_url,
    createdAt: r.created_at.toISOString(),
    sentAt: r.sent_at ? r.sent_at.toISOString() : null,
  };
}

export async function enabledForms(sql: Sql, siteId: string): Promise<FormRow[]> {
  return sql<FormRow[]>`select * from site_forms where site_id = ${siteId} and enabled order by created_at`;
}

/** Copies to the visitor are only offered when the form has a copy template to send them with. */
const canCopy = (f: FormRow) => f.delivery === "emailjs" && !!f.emailjs.copyTemplateId;

/** The tool the AI calls once it has the answers. One tool covers all of a site's forms. */
export function formTool(forms: FormRow[]): ToolDef {
  const keys = new Map<string, FormField>();
  for (const f of forms) for (const field of f.fields) if (field.type !== "conversation" && !keys.has(field.key)) keys.set(field.key, field);
  const properties: Record<string, unknown> = {};
  for (const [key, field] of keys) {
    properties[key] = {
      type: "string",
      description: field.type === "choice" ? `${field.label}. One of: ${field.options.map((o) => o.value).join(", ")}` : field.label,
    };
  }
  return {
    name: FORM_TOOL,
    description:
      "Show the visitor a summary card of a form (e.g. a quote request) with Send and Edit buttons. " +
      "Call it only after you have collected the required answers in the chat. It does NOT send anything: " +
      "the visitor must press Send request on the card.",
    parameters: {
      type: "object",
      properties: {
        form: { type: "string", enum: forms.map((f) => f.name), description: "Which form" },
        answers: { type: "object", properties, description: "The visitor's answers. Leave out anything they did not give." },
        visitorCopy: { type: "boolean", description: "True only if the visitor asked for a copy by email" },
      },
      required: ["form", "answers"],
    },
  };
}

/** What the system prompt says about the site's forms. */
export function formsPrompt(forms: FormRow[]): string {
  if (!forms.length) return "";
  const parts = forms.map((f) => {
    const fields = f.fields
      .filter((x) => x.type !== "conversation")
      .map((x) => {
        const opts = x.type === "choice" ? ` (choose from: ${x.options.map((o) => `${o.value} = ${o.label}`).join("; ")})` : "";
        return `  - ${x.key}: ${x.label}${x.required ? " [required]" : " [optional]"}${opts}`;
      })
      .join("\n");
    const copy = canCopy(f)
      ? "Before showing the card, ask whether they would like a copy by email, and set visitorCopy to their answer."
      : "Copies by email are not available for this form, so don't offer one.";
    return `Form "${f.name}". ${f.instructions}\nFields:\n${fields}\n${copy}`;
  });
  return `=== FORMS you can fill in with the visitor ===
When a visitor wants what a form is for (for example a quote), offer to fill it in with them here in the chat. For those requests this comes before any skill rule about handing off or only saving contact details; still hand off if the visitor asks for a person.
Ask the questions conversationally, one or two at a time, and never ask again for something the visitor already told you.
Map their answers to the listed choices yourself (for example "about ten grand" -> 5k-15k); leave optional fields out if they don't want to say.
When you have the required answers, call ${FORM_TOOL}. A summary card appears under your reply; ask the visitor to check it and press "Send request".
Never say a request was sent unless a later note says the visitor sent it. If they prefer, give them the website's form page instead.

${parts.join("\n\n")}`;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Checks the AI's answers against the form. Returns clean values (choice labels mapped to values) or the problems. */
export function validateAnswers(form: FormRow, raw: unknown): { data: Record<string, string>; errors: string[] } {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const data: Record<string, string> = {};
  const errors: string[] = [];
  for (const field of form.fields) {
    if (field.type === "conversation") continue;
    const v = input[field.key];
    let value = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
    if (value) {
      value = value.slice(0, field.type === "longtext" ? 3000 : 200);
      if (field.type === "email" && !EMAIL_RE.test(value)) errors.push(`${field.label} doesn't look like an email address`);
      if (field.type === "phone" && !/^[+()\d\s.-]{6,25}$/.test(value)) errors.push(`${field.label} doesn't look like a phone number`);
      if (field.type === "choice") {
        const low = value.toLowerCase();
        const opt = field.options.find((o) => o.value.toLowerCase() === low || o.label.toLowerCase() === low);
        if (!opt) {
          errors.push(`${field.label} must be one of: ${field.options.map((o) => o.value).join(", ")}`);
          continue;
        }
        value = opt.value;
      }
      data[field.key] = value;
    } else if (field.required) {
      errors.push(`${field.label} is missing`);
    }
  }
  return { data, errors };
}

/** Label/value rows for the summary card and emails, in the form's order. */
export function summaryRows(fields: FormField[], data: Record<string, string>): { label: string; value: string }[] {
  return fields
    .filter((f) => f.type !== "conversation" && data[f.key])
    .map((f) => ({
      label: f.label,
      value: f.type === "choice" ? (f.options.find((o) => o.value === data[f.key])?.label ?? data[f.key]!) : data[f.key]!,
    }));
}

const cardBody = (formName: string, rows: { label: string; value: string }[]) =>
  `${formName}, waiting for the visitor to press Send:\n${rows.map((r) => `${r.label}: ${r.value}`).join("\n")}`;

async function setCardStatus(sql: Db, messageId: string | null, status: FormCardStatus) {
  if (!messageId) return;
  await sql`update messages set meta = jsonb_set(meta, '{status}', to_jsonb(${status}::text)) where id = ${messageId} and meta is not null`;
}

function emitCard(app: FastifyInstance, workspaceId: string, visitorId: string, messageId: string, status: FormCardStatus) {
  const { io } = app.ctx;
  // The widget updates the card in place; agents see the follow-up system note.
  io?.of(NAMESPACES.visitor).to(rooms.visitor(visitorId)).emit(EVENTS.formStatus, { messageId, status });
  io?.of(NAMESPACES.agent).to(rooms.workspace(workspaceId)).emit(EVENTS.formStatus, { messageId, status });
}

export interface Draft {
  form: FormRow;
  data: Record<string, string>;
  visitorCopy: boolean;
}

/** Checks the AI's form call. Returns the draft, or what to tell the AI instead. */
export async function checkDraft(
  sql: Sql,
  conversationId: string | null,
  forms: FormRow[],
  args: Record<string, unknown>,
): Promise<{ draft: Draft } | { output: string }> {
  const wanted = typeof args.form === "string" ? args.form.trim().toLowerCase() : "";
  const form = forms.find((f) => f.name.toLowerCase() === wanted) ?? (forms.length === 1 ? forms[0] : undefined);
  if (!form) return { output: `Unknown form. Use one of: ${forms.map((f) => f.name).join(", ")}` };
  const { data, errors } = validateAnswers(form, args.answers);
  if (errors.length) return { output: `Not shown yet. Fix these first by asking the visitor: ${errors.join("; ")}.` };
  if (conversationId) {
    const [already] = await sql`select 1 from form_submissions where conversation_id = ${conversationId} and form_id = ${form.id} and status in ('queued', 'sent', 'failed')`;
    if (already) return { output: `The visitor already sent a ${form.name} in this chat. Don't send another; offer a person if they need changes.` };
  }
  return { draft: { form, data, visitorCopy: canCopy(form) && args.visitorCopy === true && !!data.email } };
}

export const DRAFT_SHOWN =
  "The summary card will be shown under your reply with Send request and Edit buttons. In one short sentence, ask the visitor to check it and press Send request. Do not say it has been sent.";

/** Saves the draft and posts the summary card (after the AI's reply, so the card sits under it). */
export async function postDraft(app: FastifyInstance, conversationId: string, workspaceId: string, draft: Draft): Promise<string> {
  const { sql, io } = app.ctx;
  const { form, data, visitorCopy } = draft;
  const conv = await getConversation(sql, conversationId);
  if (!conv) throw new Error("the chat no longer exists");
  // An older card the visitor didn't send is replaced by the new one.
  const old = await sql<{ id: string; message_id: string | null }[]>`
    update form_submissions set status = 'cancelled' where conversation_id = ${conversationId} and status = 'draft' returning id, message_id`;
  for (const o of old) {
    await setCardStatus(sql, o.message_id, "cancelled");
    if (o.message_id) emitCard(app, workspaceId, conv.visitorId, o.message_id, "cancelled");
  }
  const [entry] = await sql<{ entry_page: string | null }[]>`select entry_page from conversations where id = ${conversationId}`;
  const [sub] = await sql<{ id: string }[]>`
    insert into form_submissions (form_id, site_id, conversation_id, visitor_id, form_name, data, visitor_copy, page_url)
    values (${form.id}, ${form.site_id}, ${conversationId}, ${conv.visitorId}, ${form.name}, ${sql.json(data)}, ${visitorCopy}, ${entry?.entry_page ?? null})
    returning id`;
  const rows = summaryRows(form.fields, data);
  const meta: FormCardMeta = { kind: "form", submissionId: sub!.id, formName: form.name, status: "draft", rows, visitorCopy };
  const { message } = await createMessage(sql, { conversationId, senderType: "system", body: cardBody(form.name, rows), meta });
  await sql`update form_submissions set message_id = ${message.id} where id = ${sub!.id}`;
  broadcastMessage(io, workspaceId, (await getConversation(sql, conversationId)) ?? conv, message);
  return sub!.id;
}

/** How a form card appears in the AI's chat history. */
export function cardNote(meta: FormCardMeta): string {
  const state =
    meta.status === "draft"
      ? "is shown and waiting for the visitor to press Send request"
      : meta.status === "cancelled"
        ? "was closed because the visitor wants to change something (ask what to change, then call the tool again)"
        : "was SENT by the visitor; the team has it";
  return `[Note: the "${meta.formName}" summary card ${state}.]`;
}

async function loadForVisitor(sql: Sql, siteId: string, visitorId: string, submissionId: string) {
  const [sub] = await sql<SubmissionRow[]>`select * from form_submissions where id = ${submissionId} and site_id = ${siteId} and visitor_id = ${visitorId}`;
  return sub ?? null;
}

/** The visitor pressed "Send request". Saves the lead, alerts the team and starts delivery. */
export async function confirmSubmission(
  app: FastifyInstance,
  site: { id: string; workspace_id: string },
  visitorId: string,
  submissionId: string,
): Promise<{ status: FormCardStatus }> {
  const { sql } = app.ctx;
  const sub = await loadForVisitor(sql, site.id, visitorId, submissionId);
  if (!sub) return { status: "cancelled" };
  if (sub.status !== "draft") return { status: sub.status };
  const d = sub.data;
  const name = fullName(d);
  let saved: boolean;
  try {
    // All or nothing: once the request is in the queue, its lead and card are saved too.
    saved = await sql.begin(async (tx) => {
      const moved = await tx`
        update form_submissions set status = 'queued', confirmed_at = now() where id = ${sub.id} and status = 'draft' returning id`;
      if (!moved.length) return false;
      await setCardStatus(tx, sub.message_id, "sent");
      await tx`insert into leads (site_id, conversation_id, visitor_id, name, email, phone, company, notes)
        values (${site.id}, ${sub.conversation_id}, ${visitorId}, ${name || null}, ${d.email ?? null}, ${d.phone ?? null}, ${d.company ?? null},
          ${`${sub.form_name} sent from the chat`})`;
      await tx`update visitors set name = coalesce(name, ${name || null}), email = coalesce(email, ${d.email ?? null}) where id = ${visitorId}`;
      return true;
    });
  } catch (err) {
    // Unique index: this chat already sent this form. Anything else is a real error the visitor should see.
    if (isUniqueViolation(err)) return { status: "cancelled" };
    throw err;
  }
  if (!saved) return { status: (await loadForVisitor(sql, site.id, visitorId, submissionId))?.status ?? "cancelled" };

  // The request is safe now. A problem from here on must not tell the visitor that it failed.
  if (sub.message_id) emitCard(app, site.workspace_id, visitorId, sub.message_id, "sent");
  await announceRequest(app, site.workspace_id, sub, name).catch((err) => app.log.warn({ err }, "could not announce a form request"));
  await deliver(app, sub.id).catch((err) => app.log.warn({ err }, "form delivery crashed"));
  return { status: "sent" };
}

/** Notes the sent request in the chat and alerts the team. */
async function announceRequest(app: FastifyInstance, workspaceId: string, sub: SubmissionRow, name: string): Promise<void> {
  const { sql, io, push } = app.ctx;
  if (!sub.conversation_id) return;
  const d = sub.data;
  const { message } = await createMessage(sql, {
    conversationId: sub.conversation_id,
    senderType: "system",
    body: `${sub.form_name} sent. The team will reply by email${d.email ? ` to ${d.email}` : ""}.`,
  });
  const conv = await getConversation(sql, sub.conversation_id);
  if (!conv) return;
  broadcastMessage(io, workspaceId, conv, message);
  void push.notify({
    type: "handoff",
    conversationId: sub.conversation_id,
    workspaceId,
    title: `New ${sub.form_name.toLowerCase()} from the chat · ${conv.siteName ?? "Website"}`,
    body: [name, d.service, d.budget, d.message].filter(Boolean).join(" · "),
  });
}

/** The visitor pressed "Edit": the card closes and the AI asks what to change. */
export async function cancelSubmission(app: FastifyInstance, site: { id: string; workspace_id: string }, visitorId: string, submissionId: string) {
  const { sql } = app.ctx;
  const sub = await loadForVisitor(sql, site.id, visitorId, submissionId);
  if (!sub || sub.status !== "draft") return { status: sub?.status ?? "cancelled", conversationId: sub?.conversation_id ?? null };
  const closed = await sql`update form_submissions set status = 'cancelled' where id = ${sub.id} and status = 'draft' returning id`;
  if (!closed.length) {
    // "Send request" was pressed at the same moment and won.
    const now = await loadForVisitor(sql, site.id, visitorId, submissionId);
    return { status: now?.status ?? "cancelled", conversationId: sub.conversation_id };
  }
  await setCardStatus(sql, sub.message_id, "cancelled");
  if (sub.message_id) emitCard(app, site.workspace_id, visitorId, sub.message_id, "cancelled");
  return { status: "cancelled" as const, conversationId: sub.conversation_id };
}

function fullName(d: Record<string, string>): string {
  return (d.name ?? `${d.firstName ?? d.first_name ?? ""} ${d.lastName ?? d.last_name ?? ""}`).trim();
}

/**
 * The answers as Terra Forms takes them: only filled-in fields, choices as their labels (Terra Forms checks them
 * against its own option labels), and the console link in a "conversation" field if the form has one.
 * Terra Forms marks chat forms itself ("[Chat]" subject, Website Chat lead), so nothing else is added.
 */
export function terraAnswers(
  sub: Pick<SubmissionRow, "data" | "conversation_id">,
  form: Pick<FormRow, "fields">,
  opts: { publicUrl: string },
): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const f of form.fields) {
    if (f.type === "conversation") {
      if (sub.conversation_id) answers[f.key] = conversationLink(opts.publicUrl, sub.conversation_id);
      continue;
    }
    const v = sub.data[f.key];
    if (!v) continue;
    answers[f.key] = f.type === "choice" ? (f.options.find((o) => o.value === v)?.label ?? v) : v;
  }
  return answers;
}

const conversationLink = (publicUrl: string, id: string) => `${publicUrl.replace(/\/$/, "")}/app/inbox?c=${id}`;

const MAX_TERRA_REPLY = 500_000;

/** Calls Terra Forms and reads its JSON reply (an empty object when it isn't JSON). */
async function terraFetch(url: string, key: string, timeoutMs: number, allowPrivate: boolean, post?: object) {
  const res = await guardedFetch(
    url,
    {
      method: post ? "POST" : "GET",
      redirect: "error",
      headers: { accept: "application/json", authorization: `Bearer ${key}`, ...(post ? { "content-type": "application/json" } : {}) },
      ...(post ? { body: JSON.stringify(post) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    },
    allowPrivate,
  );
  const text = await readText(res, MAX_TERRA_REPLY);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  return { status: res.status, ok: res.ok, text, body };
}

const terraReply = z.object({ received: z.boolean().optional(), error: z.string().optional() }).catch({});

/** Reads a Terra Forms form's questions (its JSON Schema) and turns them into this form's fields. */
export async function terraImport(url: string, key: string, allowPrivate = false): Promise<TerraForm> {
  const { status, ok, body } = await terraFetch(url, key, 15_000, allowPrivate);
  if (status === 401) throw new Error("Terra Forms didn't accept the key. Check that it belongs to this form.");
  const { error } = terraReply.parse(body);
  if (!ok) throw new Error(`Terra Forms ${status}${error ? `: ${error}` : ""}`);
  return terraFieldsFromSchema(body);
}

export interface TerraForm {
  name: string;
  fields: FormField[];
  /** Questions that a chat can't ask, such as file uploads. */
  skipped: string[];
}

/** The part of a question's JSON Schema that decides which kind of field it becomes. */
const terraQuestion = z.object({
  description: z.string().optional().catch(undefined),
  type: z.unknown().optional(),
  const: z.unknown().optional(),
  enum: z.array(z.coerce.string()).optional().catch(undefined),
  format: z.string().optional().catch(undefined),
  pattern: z.string().optional().catch(undefined),
  maxLength: z.number().optional().catch(undefined),
});

const terraSchema = z.object({
  name: z.string().catch(""),
  parameters: z.object({
    properties: z.object({
      answers: z.object({ properties: z.record(z.string(), terraQuestion), required: z.array(z.string()).catch([]) }),
    }),
  }),
});

function terraFieldType(key: string, label: string, q: z.infer<typeof terraQuestion>): FormField["type"] | null {
  if (q.enum) return "choice";
  if (q.type !== "string" || q.const !== undefined) return null;
  if (q.format === "email") return "email";
  if (q.format === "uri" || q.format === "url") return key === "conversation" || /conversation|chat/i.test(label) ? "conversation" : "text";
  if (q.pattern?.includes("\\d") && (q.maxLength ?? 45) <= 45) return "phone";
  if ((q.maxLength ?? 0) > 500) return "longtext";
  return q.format ? null : "text";
}

/** Choices with a short, unique value each; the label stays exactly as Terra Forms has it. */
function terraOptions(labels: string[]): FormField["options"] {
  const slug = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 50) || "option";
  const used = new Set<string>();
  return labels.map((label) => {
    const base = slug(label);
    let value = base;
    for (let n = 2; used.has(value); n++) value = `${base}-${n}`;
    used.add(value);
    return { value, label: label.slice(0, 80) };
  });
}

export function terraFieldsFromSchema(body: unknown): TerraForm {
  const parsed = terraSchema.safeParse(body);
  if (!parsed.success) throw new Error("This doesn't look like a Terra Forms chat form. Publish it as Private website chat API.");
  const { properties, required } = parsed.data.parameters.properties.answers;
  const fields: FormField[] = [];
  const skipped: string[] = [];
  for (const [key, question] of Object.entries(properties)) {
    const label = (question.description ?? key).slice(0, 80);
    const type = terraFieldType(key, label, question);
    if (type) fields.push({ key, label, type, required: required.includes(key), options: terraOptions(question.enum ?? []) });
    else skipped.push(label);
  }
  return { name: parsed.data.name, fields, skipped };
}

/** Refused for good (bad answers, or the id was used for other content): retrying won't help. */
export class TerraRejected extends Error {}

/** POSTs one request to a Terra Forms "Private website chat API" form. The submission id makes retries safe. */
export async function terraSend(url: string, key: string, submissionId: string, answers: Record<string, string>, allowPrivate = false): Promise<void> {
  const { status, ok, text, body } = await terraFetch(url, key, 20_000, allowPrivate, { submissionId, answers });
  const reply = terraReply.parse(body);
  const detail = reply.error ?? (/^\s*</.test(text) ? "" : text.trim().slice(0, 200));
  if (status === 422 || (status === 409 && /submission id/i.test(detail))) throw new TerraRejected(`Terra Forms refused it (${status})${detail ? `: ${detail}` : ""}`);
  if (status === 401 || status === 403) throw new Error(`Terra Forms didn't accept the key (${status}). Check the form address and key.`);
  if (!ok || reply.received !== true) throw new Error(`Terra Forms ${status}${detail ? `: ${detail}` : ""}`);
}

export interface EmailJsRequest {
  service_id: string;
  template_id: string;
  user_id: string;
  accessToken: string;
  template_params: Record<string, string>;
}

/** The values the email template gets: the same names as the website form, plus chat markers. */
export function templateParams(
  sub: Pick<SubmissionRow, "id" | "data" | "form_name" | "page_url" | "conversation_id" | "confirmed_at">,
  form: Pick<FormRow, "form_type" | "fields">,
  opts: { publicUrl: string; assistantName: string; timeZone: string },
): Record<string, string> {
  const d = sub.data;
  const name = fullName(d);
  const when = sub.confirmed_at ?? new Date();
  const subject = `[Chat] New ${sub.form_name.toLowerCase()}${name ? ` from ${name}` : ""}`;
  const conversationUrl = sub.conversation_id ? conversationLink(opts.publicUrl, sub.conversation_id) : "";
  const page = sub.page_url ? `${sub.page_url.split("#")[0]}#chat` : "Website chat";
  const footer = `\n\n---\nSent by ${opts.assistantName} from the website chat.${conversationUrl ? `\nRead the conversation: ${conversationUrl}` : ""}`;
  const longKey = form.fields.find((f) => f.type === "longtext")?.key ?? "message";
  const summary = summaryRows(form.fields, d)
    .map((r) => `${r.label}: ${r.value}`)
    .join("\n");
  const convKeys = Object.fromEntries(form.fields.filter((f) => f.type === "conversation").map((f) => [f.key, conversationUrl]));
  return {
    ...d,
    ...convKeys,
    [longKey]: `${d[longKey] ?? summary}${footer}`,
    formType: form.form_type,
    subject,
    title: subject,
    name,
    from_name: name,
    reply_to: d.email ?? "",
    time: when.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: opts.timeZone }),
    pageUrl: page,
    submittedAt: when.toISOString(),
    source: `Website chat (${opts.assistantName})`,
    conversationUrl,
    summary,
  };
}

export async function emailJsSend(apiUrl: string, body: EmailJsRequest): Promise<void> {
  const res = await fetch(`${apiUrl.replace(/\/$/, "")}/api/v1.0/email/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(emailJsError(res.status, await res.text()));
}

/** A short, readable error: EmailJS sends plain text, but a proxy in front of it may send a whole HTML page. */
export function emailJsError(status: number, body: string): string {
  const text = /^\s*<(!doctype|html)/i.test(body) ? "" : body.trim().slice(0, 200);
  return `EmailJS ${status}${text ? `: ${text}` : status >= 500 ? ": EmailJS's server had a problem; try again in a few minutes" : ""}`;
}

/** A send that takes longer than this was cut off (the server restarted), so another attempt may start. */
const CLAIM_MINUTES = 3;

/** Sends one confirmed request. Leaves it queued (to retry) on failure; gives up after MAX_ATTEMPTS. */
export async function deliver(app: FastifyInstance, submissionId: string): Promise<FormCardStatus> {
  const { sql } = app.ctx;
  // Only one sender at a time: the visitor's click, the retry timer and "Send again" may all get here together.
  const [sub] = await sql<SubmissionRow[]>`
    update form_submissions set claimed_at = now()
    where id = ${submissionId} and status = 'queued' and (claimed_at is null or claimed_at < now() - make_interval(mins => ${CLAIM_MINUTES}))
    returning *`;
  if (!sub) {
    const [now] = await sql<{ status: FormCardStatus }[]>`select status from form_submissions where id = ${submissionId}`;
    return now?.status ?? "cancelled";
  }
  try {
    return await sendRequest(app, sub);
  } catch (err) {
    const attempts = sub.attempts + 1;
    const status: FormCardStatus = err instanceof TerraRejected || attempts >= MAX_ATTEMPTS ? "failed" : "queued";
    await sql`update form_submissions set attempts = ${attempts}, last_error = ${errorMessage(err).slice(0, 300)}, status = ${status} where id = ${sub.id}`;
    app.log.warn({ err, submissionId }, "form delivery failed");
    return status;
  } finally {
    await sql`update form_submissions set claimed_at = null where id = ${sub.id}`;
  }
}

/** Sends a claimed request the way its form says. Throws when that fails. */
async function sendRequest(app: FastifyInstance, sub: SubmissionRow): Promise<FormCardStatus> {
  const { sql, box, config } = app.ctx;
  const sent = async (note: string | null = null) => {
    await sql`update form_submissions set status = 'sent', sent_at = now(), attempts = ${sub.attempts + 1}, last_error = ${note} where id = ${sub.id}`;
    return "sent" as const;
  };
  const notReady = async (why: string) => {
    await sql`update form_submissions set last_error = ${why} where id = ${sub.id}`;
    return "queued" as const;
  };
  const openKey = (sealed: string) => {
    try {
      return box.open(sealed);
    } catch {
      throw new Error("The saved key can't be read. Paste it again in the form's settings.");
    }
  };

  const [form] = sub.form_id ? await sql<FormRow[]>`select * from site_forms where id = ${sub.form_id}` : [];
  if (!form || form.delivery === "none") {
    await sql`update form_submissions set status = 'sent', sent_at = now() where id = ${sub.id}`;
    return "sent";
  }
  if (form.delivery === "terraforms") {
    if (!form.endpoint_url || !form.api_key_enc) return notReady("Terra Forms address or key is not set for this form yet");
    const answers = terraAnswers(sub, form, { publicUrl: config.PUBLIC_URL });
    await terraSend(form.endpoint_url, openKey(form.api_key_enc), sub.id, answers, config.CRAWL_ALLOW_PRIVATE);
    return sent();
  }

  const e = form.emailjs;
  if (!e.serviceId || !e.templateId || !e.publicKey || !form.emailjs_private_key_enc) return notReady("EmailJS is not fully set up for this form yet");
  const [site] = await sql<{ name: string | null }[]>`select settings->>'assistantName' as name from sites where id = ${sub.site_id}`;
  const params = templateParams(sub, form, {
    publicUrl: config.PUBLIC_URL,
    assistantName: site?.name?.trim() || "the AI assistant",
    timeZone: config.TIMEZONE,
  });
  const base = { service_id: e.serviceId, user_id: e.publicKey, accessToken: openKey(form.emailjs_private_key_enc) };
  await emailJsSend(config.EMAILJS_API_URL, { ...base, template_id: e.templateId, template_params: params });
  if (!sub.visitor_copy || !e.copyTemplateId || !sub.data.email) return sent();
  try {
    await emailJsSend(config.EMAILJS_API_URL, {
      ...base,
      template_id: e.copyTemplateId,
      template_params: { ...params, to_email: sub.data.email, to_name: params.name ?? "" },
    });
    return sent();
  } catch (err) {
    return sent(`Sent to the team, but the visitor's copy failed: ${errorMessage(err).slice(0, 200)}`);
  }
}

/** Retries queued requests (e.g. EmailJS was down, or the key was added later). Waits longer after each failure. */
export async function deliverQueued(app: FastifyInstance): Promise<number> {
  const due = await app.ctx.sql<{ id: string }[]>`
    select id from form_submissions
    where status = 'queued' and confirmed_at < now() - make_interval(mins => least(60, power(2, attempts)::int))
    order by confirmed_at limit 20`;
  for (const r of due) await deliver(app, r.id).catch((err) => app.log.warn({ err }, "form retry crashed"));
  return due.length;
}
