import type { FastifyInstance } from "fastify";
import { siteFormSchema, type SiteFormInput } from "@tc/shared";
import { z } from "zod";
import { agentAuth, assertUuid, requireWorkspaceRole, siteWorkspace } from "../lib/access.js";
import { badRequest, notFound } from "../lib/errors.js";
import { deliver, templateParams, toFormDTO, toSubmissionDTO, type FormRow } from "../services/forms.js";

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
    const [row] = await sql<FormRow[]>`
      insert into site_forms (site_id, name, enabled, instructions, fields, delivery, emailjs, emailjs_private_key_enc, emailjs_private_key_last4, form_type)
      values (${req.params.id}, ${body.name}, ${body.enabled}, ${body.instructions}, ${sql.json(body.fields)}, ${body.delivery},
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
    const [row] = await sql<FormRow[]>`
      update site_forms set name = ${body.name}, enabled = ${body.enabled}, instructions = ${body.instructions},
        fields = ${sql.json(body.fields)}, delivery = ${body.delivery}, emailjs = ${sql.json(body.emailjs)}, form_type = ${body.formType},
        emailjs_private_key_enc = ${"enc" in k ? k.enc! : form.emailjs_private_key_enc},
        emailjs_private_key_last4 = ${"last4" in k ? k.last4! : form.emailjs_private_key_last4},
        updated_at = now()
      where id = ${form.id} returning *`;
    return toFormDTO(row!);
  });

  app.delete<{ Params: { id: string } }>("/forms/:id", async (req, reply) => {
    const form = await formAccess(req.params.id, req.userId!);
    await sql`delete from site_forms where id = ${form.id}`;
    return reply.code(204).send();
  });

  /** Sends a sample request marked TEST, so the owner can check the email arrives and looks right. */
  app.post<{ Params: { id: string } }>("/forms/:id/test", async (req) => {
    const form = await formAccess(req.params.id, req.userId!);
    const e = form.emailjs;
    if (form.delivery !== "emailjs") throw badRequest("This form is only saved in the console; there is no email to test");
    if (!e.serviceId || !e.templateId || !e.publicKey || !form.emailjs_private_key_enc) throw badRequest("Fill in the EmailJS service, template, public key and private key first");
    const data: Record<string, string> = {};
    for (const f of form.fields) {
      data[f.key] =
        f.type === "email" ? "test@example.com" : f.type === "choice" ? f.options[0]!.value : f.type === "phone" ? "+44 20 0000 0000" : `TEST ${f.label}`;
    }
    const [site] = await sql<{ name: string | null }[]>`select settings->>'assistantName' as name from sites where id = ${form.site_id}`;
    const params = templateParams(
      { id: "test", data, form_name: `TEST ${form.name}`, page_url: null, conversation_id: null, confirmed_at: new Date() },
      form,
      { publicUrl: config.PUBLIC_URL, assistantName: site?.name?.trim() || "the AI assistant", timeZone: config.TIMEZONE },
    );
    const res = await fetch(`${config.EMAILJS_API_URL.replace(/\/$/, "")}/api/v1.0/email/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service_id: e.serviceId,
        template_id: e.templateId,
        user_id: e.publicKey,
        accessToken: box.open(form.emailjs_private_key_enc),
        template_params: params,
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch((err: Error) => ({ ok: false, status: 0, text: async () => err.message }));
    if (!res.ok) return { ok: false, error: `EmailJS said: ${(await res.text()).slice(0, 300)} (${res.status})` };
    return { ok: true };
  });

  const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

  app.get<{ Params: { id: string } }>("/sites/:id/form-submissions", async (req) => {
    await siteAccess(req.params.id, req.userId!, "agent");
    const { limit } = listQuery.parse(req.query);
    const rows = await sql`select * from form_submissions where site_id = ${req.params.id} and status <> 'draft' and status <> 'cancelled'
      order by created_at desc limit ${limit}`;
    return rows.map((r) => toSubmissionDTO(r as never));
  });

  /** Try a failed or waiting request again now. */
  app.post<{ Params: { id: string } }>("/form-submissions/:id/retry", async (req) => {
    assertUuid(req.params.id, "Request not found");
    const [sub] = await sql<{ id: string; site_id: string; status: string }[]>`select id, site_id, status from form_submissions where id = ${req.params.id}`;
    if (!sub) throw notFound("Request not found");
    await siteAccess(sub.site_id, req.userId!, "admin");
    if (sub.status !== "failed" && sub.status !== "queued") throw badRequest("Only waiting or failed requests can be sent again");
    await sql`update form_submissions set status = 'queued', attempts = 0 where id = ${sub.id}`;
    const status = await deliver(app, sub.id);
    const [row] = await sql`select * from form_submissions where id = ${sub.id}`;
    return { status, submission: toSubmissionDTO(row as never) };
  });
}
