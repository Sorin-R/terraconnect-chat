import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { siteFormSchema, type SiteFormInput } from "@tc/shared";
import { z } from "zod";
import { agentAuth, assertUuid, requireWorkspaceRole, siteWorkspace } from "../lib/access.js";
import { badRequest, errorMessage, notFound } from "../lib/errors.js";
import {
  deliver,
  emailJsSend,
  terraAnswers,
  terraImport,
  terraSend,
  templateParams,
  toFormDTO,
  toSubmissionDTO,
  type FormRow,
  type SubmissionRow,
} from "../services/forms.js";

/** Made-up answers for a form's "Send a test", clearly marked as a test. */
function sampleAnswers(form: FormRow): Record<string, string> {
  const data: Record<string, string> = {};
  for (const f of form.fields) {
    if (f.type === "conversation") continue;
    data[f.key] =
      f.type === "email"
        ? "test@example.com"
        : f.type === "choice"
          ? (f.options[0]?.value ?? "")
          : f.type === "phone"
            ? "+44 20 0000 0000"
            : `TEST ${f.label}`;
  }
  return data;
}

/** Console API for the forms the AI fills in with visitors, and the requests they sent. */
export async function formRoutes(app: FastifyInstance) {
  const { sql, tokens, box, config } = app.ctx;
  app.addHook("preHandler", agentAuth(tokens));

  async function siteAccess(siteId: string, userId: string, min: "agent" | "admin") {
    assertUuid(siteId, "Site not found");
    const wid = await siteWorkspace(sql, siteId);
    await requireWorkspaceRole(sql, wid, userId, min);
    return wid;
  }

  async function formAccess(formId: string, userId: string) {
    assertUuid(formId, "Form not found");
    const [form] = await sql<FormRow[]>`select * from site_forms where id = ${formId}`;
    if (!form) throw notFound("Form not found");
    await siteAccess(form.site_id, userId, "admin");
    return form;
  }

  function check(body: SiteFormInput) {
    const keys = new Set<string>();
    for (const f of body.fields) {
      if (keys.has(f.key)) throw badRequest(`Two fields use the name "${f.key}"`);
      keys.add(f.key);
      if (f.type === "choice" && !f.options.length) throw badRequest(`Add the choices for "${f.label}"`);
    }
    if (body.delivery === "terraforms" && !body.endpointUrl) throw badRequest("Enter the Terra Forms address");
    if (body.terraFormsKey && !/^tf_[A-Za-z0-9]{16,}$/.test(body.terraFormsKey)) throw badRequest("A Terra Forms key starts with tf_");
  }

  const keyColumns = (key: string | undefined) =>
    key === undefined ? {} : key === "" ? { enc: null, last4: null } : { enc: box.seal(key), last4: key.slice(-4) };

  app.get<{ Params: { id: string } }>("/sites/:id/forms", async (req) => {
    await siteAccess(req.params.id, req.userId!, "admin");
    const rows = await sql<FormRow[]>`select * from site_forms where site_id = ${req.params.id} order by created_at`;
    return rows.map(toFormDTO);
  });

  app.post<{ Params: { id: string } }>("/sites/:id/forms", async (req, reply) => {
    const wid = await siteAccess(req.params.id, req.userId!, "admin");
    const body = siteFormSchema.parse(req.body);
    check(body);
    const k = keyColumns(body.emailjsPrivateKey);
    const t = keyColumns(body.terraFormsKey);
    const [row] = await sql<FormRow[]>`
      insert into site_forms (site_id, name, enabled, instructions, fields, delivery, endpoint_url, api_key_enc, api_key_last4, emailjs, emailjs_private_key_enc, emailjs_private_key_last4, form_type)
      values (${req.params.id}, ${body.name}, ${body.enabled}, ${body.instructions}, ${sql.json(body.fields)}, ${body.delivery}, ${body.endpointUrl || null}, ${t.enc ?? null}, ${t.last4 ?? null},
        ${sql.json(body.emailjs)}, ${k.enc ?? null}, ${k.last4 ?? null}, ${body.formType})
      returning *`;
    await sql`insert into audit_log (workspace_id, user_id, action, data) values (${wid}, ${req.userId!}, 'form.created', ${sql.json({ formId: row!.id })})`;
    reply.code(201);
    return toFormDTO(row!);
  });

  app.put<{ Params: { id: string } }>("/forms/:id", async (req) => {
    const form = await formAccess(req.params.id, req.userId!);
    const body = siteFormSchema.parse(req.body);
    check(body);
    const k = keyColumns(body.emailjsPrivateKey);
    const t = keyColumns(body.terraFormsKey);
    const [row] = await sql<FormRow[]>`
      update site_forms set name = ${body.name}, enabled = ${body.enabled}, instructions = ${body.instructions},
        fields = ${sql.json(body.fields)}, delivery = ${body.delivery}, endpoint_url = ${body.endpointUrl || null}, emailjs = ${sql.json(body.emailjs)}, form_type = ${body.formType},
        emailjs_private_key_enc = ${"enc" in k ? k.enc! : form.emailjs_private_key_enc},
        emailjs_private_key_last4 = ${"last4" in k ? k.last4! : form.emailjs_private_key_last4},
        api_key_enc = ${"enc" in t ? t.enc! : form.api_key_enc},
        api_key_last4 = ${"last4" in t ? t.last4! : form.api_key_last4},
        updated_at = now()
      where id = ${form.id} returning *`;
    return toFormDTO(row!);
  });

  app.delete<{ Params: { id: string } }>("/forms/:id", async (req, reply) => {
    const form = await formAccess(req.params.id, req.userId!);
    await sql`delete from site_forms where id = ${form.id}`;
    return reply.code(204).send();
  });

  /** Reads the questions of a Terra Forms chat form, so the console can copy them. Uses the saved key unless a new one is given. */
  app.post<{ Params: { id: string } }>("/sites/:id/forms/terra-import", async (req) => {
    await siteAccess(req.params.id, req.userId!, "admin");
    const body = z
      .object({ endpointUrl: z.string().trim().url().startsWith("https://"), terraFormsKey: z.string().trim().max(200).optional(), formId: z.string().uuid().optional() })
      .parse(req.body);
    let key = body.terraFormsKey;
    if (!key && body.formId) {
      const [f] = await sql<{ api_key_enc: string | null }[]>`select api_key_enc from site_forms where id = ${body.formId} and site_id = ${req.params.id}`;
      if (f?.api_key_enc) key = box.open(f.api_key_enc);
    }
    if (!key) throw badRequest("Paste the Terra Forms key first");
    try {
      return await terraImport(body.endpointUrl, key, config.CRAWL_ALLOW_PRIVATE);
    } catch (err) {
      throw badRequest(errorMessage(err));
    }
  });

  /** Sends a sample request marked TEST, so the owner can check the email arrives and looks right. */
  app.post<{ Params: { id: string } }>("/forms/:id/test", async (req) => {
    const form = await formAccess(req.params.id, req.userId!);
    const e = form.emailjs;
    if (form.delivery === "none") throw badRequest("This form is only saved in the console; there is nothing to test");
    if (form.delivery === "terraforms") {
      if (!form.endpoint_url || !form.api_key_enc) throw badRequest("Enter the Terra Forms address and key first");
      const answers = terraAnswers({ data: sampleAnswers(form), conversation_id: null }, form, { publicUrl: config.PUBLIC_URL });
      try {
        await terraSend(form.endpoint_url, box.open(form.api_key_enc), randomUUID(), answers, config.CRAWL_ALLOW_PRIVATE);
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
      return { ok: true };
    }
    if (!e.serviceId || !e.templateId || !e.publicKey || !form.emailjs_private_key_enc) throw badRequest("Fill in the EmailJS service, template, public key and private key first");
    const [site] = await sql<{ name: string | null }[]>`select settings->>'assistantName' as name from sites where id = ${form.site_id}`;
    const params = templateParams(
      { id: "test", data: sampleAnswers(form), form_name: `TEST ${form.name}`, page_url: null, conversation_id: null, confirmed_at: new Date() },
      form,
      { publicUrl: config.PUBLIC_URL, assistantName: site?.name?.trim() || "the AI assistant", timeZone: config.TIMEZONE },
    );
    try {
      await emailJsSend(config.EMAILJS_API_URL, {
        service_id: e.serviceId,
        template_id: e.templateId,
        user_id: e.publicKey,
        accessToken: box.open(form.emailjs_private_key_enc),
        template_params: params,
      });
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
    return { ok: true };
  });

  const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

  app.get<{ Params: { id: string } }>("/sites/:id/form-submissions", async (req) => {
    await siteAccess(req.params.id, req.userId!, "agent");
    const { limit } = listQuery.parse(req.query);
    const rows = await sql<SubmissionRow[]>`select * from form_submissions where site_id = ${req.params.id} and status <> 'draft' and status <> 'cancelled'
      order by created_at desc limit ${limit}`;
    return rows.map(toSubmissionDTO);
  });

  /** Try a failed or waiting request again now. */
  app.post<{ Params: { id: string } }>("/form-submissions/:id/retry", async (req) => {
    assertUuid(req.params.id, "Request not found");
    const [sub] = await sql<{ id: string; site_id: string; status: string }[]>`select id, site_id, status from form_submissions where id = ${req.params.id}`;
    if (!sub) throw notFound("Request not found");
    await siteAccess(sub.site_id, req.userId!, "admin");
    if (sub.status !== "failed" && sub.status !== "queued") throw badRequest("Only waiting or failed requests can be sent again");
    await sql`update form_submissions set status = 'queued', attempts = 0 where id = ${sub.id} and status in ('failed', 'queued')`;
    const status = await deliver(app, sub.id);
    const [row] = await sql<SubmissionRow[]>`select * from form_submissions where id = ${sub.id}`;
    if (!row) throw notFound("Request not found");
    return { status, submission: toSubmissionDTO(row) };
  });
}
