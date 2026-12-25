import type { ConversationDTO, MessageDTO } from "./types";

/** How many messages the server returns at a time. */
export const PAGE = 50;

const byTime = (a: MessageDTO, b: MessageDTO) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * Adds messages to a chat, or replaces the copies we have. A stored message also replaces the one shown while it was
 * being sent (same clientId). Messages that are not stored yet stay at the end.
 */
export function mergeMessages(have: MessageDTO[], incoming: MessageDTO[]): MessageDTO[] {
  const ids = new Set(incoming.map((m) => m.id));
  const clientIds = new Set(incoming.map((m) => m.clientId).filter(Boolean));
  const all = [...have.filter((m) => !ids.has(m.id) && !(m.clientId && clientIds.has(m.clientId))), ...incoming];
  return [...all.filter((m) => !m.pending).sort(byTime), ...all.filter((m) => m.pending)];
}

/** The open chat after asking for its newest messages again. If a whole page is new, what lies between is missing: start from there. */
export function catchUp(have: MessageDTO[], newest: MessageDTO[], page = PAGE): { messages: MessageDTO[]; gap: boolean } {
  const known = new Set(have.map((m) => m.id));
  const stored = have.some((m) => !m.pending);
  const gap = stored && newest.length >= page && !newest.some((m) => known.has(m.id));
  return { messages: mergeMessages(gap ? have.filter((m) => m.pending) : have, newest), gap };
}

/** The list from the server, except chats that changed here while it was on its way: those are newer. */
export function mergeList(have: Record<string, ConversationDTO>, rows: ConversationDTO[], changed: ReadonlySet<string>): Record<string, ConversationDTO> {
  const next = Object.fromEntries(rows.map((c) => [c.id, c]));
  for (const id of changed) if (have[id]) next[id] = have[id];
  return next;
}

/** Page addresses come from visitors: only open real web pages, never tel:, javascript: or app links. */
export function webLink(url: string | null): string | undefined {
  return url && /^https?:\/\/[^\s]+$/i.test(url) ? url : undefined;
}

export function mailLink(email: string | null): string | undefined {
  return email && /^[^\s@?&]+@[^\s@?&]+$/.test(email) ? `mailto:${email}` : undefined;
}

export function phoneLink(phone: string | null): string | undefined {
  const digits = phone?.replace(/[^\d+]/g, "") ?? "";
  return /^\+?\d{4,}$/.test(digits) ? `tel:${digits}` : undefined;
}
