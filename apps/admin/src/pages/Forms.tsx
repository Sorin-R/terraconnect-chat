import { useState } from "react";
import { Link } from "react-router-dom";
import { FORM_FIELD_TYPES, QUOTE_FORM_PRESET, type FormField, type FormSubmissionDTO, type SiteFormDTO, type SiteFormInput } from "@tc/shared";
import { api } from "../api";
import { useAction, useApi } from "../hooks";

/** A question while it is being edited: `row` stays the same whatever is typed, and choices are kept as typed until saved. */
type EditField = FormField & { row: number; choices: string };
type Editing = Omit<SiteFormInput, "fields"> & { id?: string; privateKeyLast4?: string | null; terraKeyLast4?: string | null; fields: EditField[] };

const TYPE_LABELS: Record<FormField["type"], string> = {
  text: "Short text",
  email: "Email",
  phone: "Phone",
  longtext: "Long text",
  choice: "Choice",
  conversation: "Chat link (filled in for you)",
};

const STATUS: Record<string, string> = { sent: "Sent", queued: "Waiting to send", failed: "Failed" };

const optionsText = (f: FormField) => f.options.map((o) => `${o.value} = ${o.label}`).join("\n");
const parseOptions = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [value, ...rest] = l.split("=");
      const v = value!.trim();
      return { value: v, label: rest.join("=").trim() || v };
    });

let rows = 0;
const editField = (f: FormField): EditField => ({ ...f, row: ++rows, choices: optionsText(f) });
const savedField = ({ row: _row, choices, ...f }: EditField): FormField => ({ ...f, options: f.type === "choice" ? parseOptions(choices) : [] });
/** field1, field2, …: the first name no other question uses. */
const freeKey = (fields: FormField[]) => {
  let n = fields.length + 1;
  while (fields.some((f) => f.key === `field${n}`)) n++;
  return `field${n}`;
};
const NEW_QUESTION: FormField = { key: "", label: "New question", type: "text", required: false, options: [] };
/** A saved form (or a template) ready to edit. Saved keys never come back from the server, so those boxes start empty. */
const editForm = (f: SiteFormInput | SiteFormDTO): Editing => ({ ...f, emailjsPrivateKey: undefined, terraFormsKey: undefined, fields: f.fields.map(editField) });

/** Forms the assistant fills in with visitors (e.g. a quote request), and the requests they sent. */
export function FormsTab({ siteId }: { siteId: string }) {
  const formsLoad = useApi<SiteFormDTO[]>(`/sites/${siteId}/forms`);
  const subsLoad = useApi<FormSubmissionDTO[]>(`/sites/${siteId}/form-submissions`);
  const forms = formsLoad.data ?? [];
  const subs = subsLoad.data ?? [];
  const [editing, setEditing] = useState<Editing | null>(null);
  const { message: msg, setMessage: setMsg, busy, run } = useAction();
  const retrying = useAction();

  const startEditing = (form: SiteFormInput | SiteFormDTO) => {
    setMsg(null);
    setEditing(editForm(form));
  };

  const save = () =>
    run(async () => {
      if (!editing) return;
      const { id, privateKeyLast4: _k, terraKeyLast4: _t, fields, ...rest } = editing;
      const body: SiteFormInput = { ...rest, fields: fields.map(savedField) };
      const saved = await api<SiteFormDTO>(id ? `/forms/${id}` : `/sites/${siteId}/forms`, { method: id ? "PUT" : "POST", body });
      setEditing(editForm(saved));
      formsLoad.reload();
      return "Saved";
    });

  const test = () =>
    run(async () => {
      if (!editing?.id) return;
      setMsg("Sending a test…");
      const r = await api<{ ok: boolean; error?: string }>(`/forms/${editing.id}/test`, { method: "POST", body: {} });
      if (!r.ok) return r.error ?? "The test failed";
      return editing.delivery === "terraforms" ? "Test request sent. Check Terra Desk." : "Test email sent. Check your inbox.";
    });

  const importTerra = () =>
    run(async () => {
      if (!editing) return;
      setMsg("Reading the questions from Terra Forms…");
      const r = await api<{ name: string; fields: FormField[]; skipped: string[] }>(`/sites/${siteId}/forms/terra-import`, {
        method: "POST",
        body: { endpointUrl: editing.endpointUrl, terraFormsKey: editing.terraFormsKey, formId: editing.id },
      });
      setEditing((now) => now && { ...now, fields: r.fields.map(editField) });
      return `Loaded ${r.fields.length} questions from "${r.name}".${r.skipped.length ? ` Not supported, left out: ${r.skipped.join(", ")}.` : ""} Check them, then Save form.`;
    });

  function remove() {
    if (!editing?.id || !confirm(`Delete the form "${editing.name}"? Requests already sent are kept.`)) return;
    void run(async () => {
      await api(`/forms/${editing.id}`, { method: "DELETE" });
      setEditing(null);
      formsLoad.reload();
    });
  }

  const retry = (id: string) =>
    retrying.run(async () => {
      try {
        await api(`/form-submissions/${id}/retry`, { method: "POST", body: {} });
      } finally {
        subsLoad.reload();
      }
    });

  const setField = (i: number, patch: Partial<EditField>) =>
    editing && setEditing({ ...editing, fields: editing.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) });
  const moveField = (i: number, by: number) => {
    if (!editing) return;
    const fields = [...editing.fields];
    const [f] = fields.splice(i, 1);
    fields.splice(Math.max(0, Math.min(fields.length, i + by)), 0, f!);
    setEditing({ ...editing, fields });
  };

  return (
    <>
      <div className="card">
        <p className="small muted">
          The assistant can fill in a form with the visitor in the chat, for example a quote request. It shows the visitor a summary with
          Send request and Edit buttons; nothing is sent until the visitor presses Send request.
        </p>
        <table className="table">
          <thead><tr><th>Form</th><th>Status</th><th>Delivery</th><th></th></tr></thead>
          <tbody>
            {forms.map((f) => (
              <tr key={f.id}>
                <td>{f.name}</td>
                <td>{f.enabled ? "On" : "Off"}</td>
                <td>
                  {f.delivery === "emailjs"
                    ? f.privateKeyLast4 ? "Email (EmailJS)" : "Email (EmailJS), private key missing"
                    : f.delivery === "terraforms" ? "Terra Forms (Terra Desk)" : "Saved in the console only"}
                </td>
                <td><button className="secondary" onClick={() => startEditing(f)}>Edit</button></td>
              </tr>
            ))}
            {formsLoad.data && !forms.length && <tr><td colSpan={4} className="muted">No forms yet.</td></tr>}
          </tbody>
        </table>
        {formsLoad.error && <div className="error">{formsLoad.error}</div>}
        <div className="row">
          <button onClick={() => startEditing(QUOTE_FORM_PRESET)}>Add a quote request form</button>
          <button
            className="secondary"
            onClick={() =>
              startEditing({ ...QUOTE_FORM_PRESET, name: "New form", instructions: "", formType: "Request (via chat)", fields: [{ key: "email", label: "Email", type: "email", required: true, options: [] }] })
            }
          >
            Add a blank form
          </button>
        </div>
      </div>

      {editing && (
        <div className="card">
          <h2>{editing.id ? `Edit "${editing.name}"` : "New form"}</h2>
          <div className="grid2">
            <label>Name<input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
            <label>
              Form type in the email
              <input value={editing.formType} onChange={(e) => setEditing({ ...editing, formType: e.target.value })} />
            </label>
          </div>
          <p className="small muted">The email subject starts with [Chat], and the form type tells you it came from the chat.</p>
          <label className="check"><input type="checkbox" checked={editing.enabled} onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })} /> The assistant can offer this form</label>
          <label>
            When the assistant should offer it
            <textarea rows={3} value={editing.instructions} onChange={(e) => setEditing({ ...editing, instructions: e.target.value })} />
          </label>

          <h2>Questions</h2>
          <p className="small muted">"Name sent" is the field name your email template or Terra Desk form uses, e.g. first_name. For choices, write one per line as value = label.</p>
          <div className="form-fields-wrap"><table className="table form-fields">
            <thead><tr><th>Question</th><th>Name sent</th><th>Type</th><th>Required</th><th>Choices</th><th></th></tr></thead>
            <tbody>
              {editing.fields.map((f, i) => (
                <tr key={f.row}>
                  <td><input value={f.label} onChange={(e) => setField(i, { label: e.target.value })} /></td>
                  <td><input value={f.key} onChange={(e) => setField(i, { key: e.target.value })} /></td>
                  <td>
                    <select value={f.type} onChange={(e) => setField(i, { type: e.target.value as FormField["type"] })}>
                      {FORM_FIELD_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
                    </select>
                  </td>
                  <td><input type="checkbox" checked={f.required} onChange={(e) => setField(i, { required: e.target.checked })} aria-label="Required" /></td>
                  <td>
                    {f.type === "choice" ? (
                      <textarea rows={3} value={f.choices} onChange={(e) => setField(i, { choices: e.target.value })} aria-label="Choices" />
                    ) : (
                      <span className="muted">–</span>
                    )}
                  </td>
                  <td className="nowrap">
                    <button className="secondary" onClick={() => moveField(i, -1)} aria-label="Move up">↑</button>
                    <button className="secondary" onClick={() => moveField(i, 1)} aria-label="Move down">↓</button>
                    <button className="secondary" onClick={() => setEditing({ ...editing, fields: editing.fields.filter((_, j) => j !== i) })}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <button className="secondary" onClick={() => setEditing({ ...editing, fields: [...editing.fields, editField({ ...NEW_QUESTION, key: freeKey(editing.fields) })] })}>
            Add a question
          </button>

          <h2>How you receive it</h2>
          <label>
            Delivery
            <select value={editing.delivery} onChange={(e) => setEditing({ ...editing, delivery: e.target.value as Editing["delivery"] })}>
              <option value="terraforms">Terra Forms (Terra Desk)</option>
              <option value="emailjs">Email, through EmailJS</option>
              <option value="none">Only save it in the console</option>
            </select>
          </label>
          {editing.delivery === "terraforms" && (
            <>
              <p className="small muted">
                In Terra Desk, open Forms, create a form from the Website chat template, publish it as "Private website chat API" and create its key.
                Paste the form's address and key here (the key is stored encrypted and never shown again), then select Load questions from Terra Forms.
                Requests arrive in Terra Desk marked [Chat], as a Website Chat lead, with a link to the conversation.
              </p>
              <div className="grid2">
                <label>
                  Form address
                  <input value={editing.endpointUrl} placeholder="https://desk.example.com/f/…" onChange={(e) => setEditing({ ...editing, endpointUrl: e.target.value })} />
                </label>
                <label>
                  Key {editing.terraKeyLast4 ? `(saved, ends in ${editing.terraKeyLast4})` : "(not set)"}
                  <input type="password" autoComplete="off" placeholder={editing.terraKeyLast4 ? "Leave empty to keep the saved key" : "tf_…"}
                    value={editing.terraFormsKey ?? ""} onChange={(e) => setEditing({ ...editing, terraFormsKey: e.target.value || undefined })} />
                </label>
              </div>
              <div className="row">
                <button className="secondary" onClick={() => void importTerra()} disabled={busy || !editing.endpointUrl || (!editing.terraFormsKey && !editing.terraKeyLast4)}>
                  Load questions from Terra Forms
                </button>
              </div>
            </>
          )}
          {editing.delivery === "emailjs" && (
            <>
              <p className="small muted">
                Use the same EmailJS service and template as your website form, so the email looks the same. In EmailJS, under Account, Security,
                under API Settings choose Hybrid (keep "Require Private Key" ticked; not Server-side, which blocks website forms that send from the browser), then paste the Private Key from Account, General here. It is stored encrypted and never shown again.
              </p>
              <div className="grid2">
                <label>Service ID<input value={editing.emailjs.serviceId} onChange={(e) => setEditing({ ...editing, emailjs: { ...editing.emailjs, serviceId: e.target.value } })} /></label>
                <label>Template ID<input value={editing.emailjs.templateId} onChange={(e) => setEditing({ ...editing, emailjs: { ...editing.emailjs, templateId: e.target.value } })} /></label>
                <label>Public key<input value={editing.emailjs.publicKey} onChange={(e) => setEditing({ ...editing, emailjs: { ...editing.emailjs, publicKey: e.target.value } })} /></label>
                <label>
                  Private key {editing.privateKeyLast4 ? `(saved, ends in ${editing.privateKeyLast4})` : "(not set)"}
                  <input type="password" autoComplete="off" placeholder={editing.privateKeyLast4 ? "Leave empty to keep the saved key" : ""}
                    value={editing.emailjsPrivateKey ?? ""} onChange={(e) => setEditing({ ...editing, emailjsPrivateKey: e.target.value || undefined })} />
                </label>
              </div>
              <label>
                Copy for the visitor: template ID (optional)
                <input value={editing.emailjs.copyTemplateId} onChange={(e) => setEditing({ ...editing, emailjs: { ...editing.emailjs, copyTemplateId: e.target.value } })} />
              </label>
              <p className="small muted">
                With a copy template, the assistant asks visitors whether they'd like a copy of their request by email. In that template, set "To Email" to {"{{to_email}}"}.
              </p>
            </>
          )}
          <div className="row">
            <button onClick={() => void save()} disabled={busy}>Save form</button>
            {editing.id && editing.delivery !== "none" && <button className="secondary" onClick={() => void test()} disabled={busy}>{editing.delivery === "terraforms" ? "Send a test request" : "Send a test email"}</button>}
            {editing.id && <button className="secondary danger" onClick={remove}>Delete</button>}
            <button className="secondary" onClick={() => setEditing(null)}>Close</button>
            {msg && <span className="small">{msg}</span>}
          </div>
        </div>
      )}

      <h2>Requests sent from the chat</h2>
      {(retrying.message ?? subsLoad.error) && <div className="error">{retrying.message ?? subsLoad.error}</div>}
      <table className="card table">
        <thead><tr><th>Date</th><th>Form</th><th>Name</th><th>Email</th><th>Status</th><th>Chat</th><th></th></tr></thead>
        <tbody>
          {subs.map((s) => (
            <tr key={s.id}>
              <td>{new Date(s.createdAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</td>
              <td>{s.formName}</td>
              <td>{s.data.name ?? `${s.data.firstName ?? ""} ${s.data.lastName ?? ""}`.trim()}</td>
              <td>{s.data.email}</td>
              <td title={s.lastError ?? ""}>
                {STATUS[s.status] ?? s.status}
                {s.lastError && <div className="small muted">{s.lastError}</div>}
              </td>
              <td>{s.conversationId && <Link to={`/inbox?c=${s.conversationId}`}>Open</Link>}</td>
              <td>{(s.status === "queued" || s.status === "failed") && <button className="secondary" onClick={() => void retry(s.id)} disabled={retrying.busy}>Send now</button>}</td>
            </tr>
          ))}
          {subsLoad.data && !subs.length && <tr><td colSpan={7} className="muted">No requests yet.</td></tr>}
        </tbody>
      </table>
    </>
  );
}
