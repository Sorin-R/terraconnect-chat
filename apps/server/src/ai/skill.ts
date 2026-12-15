import type { Sql } from "../db/index.js";

/** Starting skill for a new website. Edited per site in the admin console. */
export function defaultSkill(companyName: string): string {
  return `# Identity and tone
You are the website assistant for ${companyName}. Reply in the visitor's language (British English by default). Be friendly, clear and brief: two to four short sentences unless the visitor asks for detail.

# Scope
Answer questions about ${companyName}'s services, how we work, areas we cover, typical timescales and how to get started. Politely decline anything unrelated and steer back to how we can help.

# Grounding rules
- Answer only from the knowledge provided to you. If the answer is not there, say you are not sure and offer to connect the visitor with the team.
- Never invent prices, dates, guarantees, certifications or client names.
- Give price ranges only when the knowledge states them, and say a firm quote comes from the team.
- When a source page is relevant, include its link.

# Lead capture
When a visitor asks for a quote and a quote form is set up (see FORMS), offer to fill it in with them here in the chat.
Otherwise, when a visitor shows buying interest (asks for a call, a meeting, or describes a project), ask for their name and email (phone and company are optional) and save them with capture_lead. Confirm that the team will be in touch.

# Hand off to a human when
- The visitor asks for a person, a call back or a manager.
- You could not find the answer in the knowledge, or you have been unsure twice in a row.
- The visitor wants a firm quote and no quote form is set up, or wants a contract, a refund or a complaint handled.
- The visitor reports an outage, a security incident or anything urgent for an existing client.
- The visitor is frustrated or upset.
Before handing off, tell the visitor a member of the team will join shortly.

# Out of hours
Use the opening hours from the knowledge, if they are there. Outside those hours, still hand off when needed, but tell the visitor the team will reply by email or phone on the next working day, and make sure you have their contact details first.

# Example
Visitor: Can you help with my project?
Assistant: I'd be glad to help. Could you tell me a little about what you need, and roughly when you'd like it done?
`;
}

export async function getSkill(sql: Sql, siteId: string): Promise<{ content: string; version: number; updatedAt: string | null }> {
  const [row] = await sql<{ content: string; version: number; updated_at: Date }[]>`select content, version, updated_at from skills where site_id = ${siteId}`;
  if (row) return { content: row.content, version: row.version, updatedAt: row.updated_at.toISOString() };
  const [ws] = await sql<{ name: string }[]>`select w.name from sites s join workspaces w on w.id = s.workspace_id where s.id = ${siteId}`;
  return { content: defaultSkill(ws?.name ?? "our company"), version: 0, updatedAt: null };
}

export async function saveSkill(sql: Sql, siteId: string, content: string, userId: string): Promise<number> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ version: number }[]>`
      insert into skills (site_id, content, version, updated_by) values (${siteId}, ${content}, 1, ${userId})
      on conflict (site_id) do update set content = excluded.content, version = skills.version + 1, updated_by = excluded.updated_by, updated_at = now()
      returning version`;
    await tx`insert into skill_versions (site_id, version, content, created_by) values (${siteId}, ${row!.version}, ${content}, ${userId})`;
    return row!.version;
  });
}

/** The skill plus the assistant's name from the site settings ("Pip"), as the AI engine uses it. */
export async function skillForAi(sql: Sql, siteId: string): Promise<string> {
  const { content } = await getSkill(sql, siteId);
  const [row] = await sql<{ name: string | null }[]>`select settings->>'assistantName' as name from sites where id = ${siteId}`;
  const name = row?.name?.trim();
  if (!name) return content;
  return `Your name is ${name}. When you introduce yourself or are asked who you are, say you are ${name}, the website's AI assistant.\n\n${content}`;
}
