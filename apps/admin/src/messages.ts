import type { ConversationDTO, MessageDTO } from "@tc/shared";

/** Adds messages to a chat, or replaces the copies we have, in the order they were written. */
export function mergeMessages(have: MessageDTO[], incoming: MessageDTO[]): MessageDTO[] {
  const byId = new Map(have.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** The open chat after asking for its newest messages again. If a whole page is new, what lies between is missing: start from there. */
export function catchUp(have: MessageDTO[], newest: MessageDTO[], page: number): { messages: MessageDTO[]; gap: boolean } {
  const known = new Set(have.map((m) => m.id));
  const gap = have.length > 0 && newest.length >= page && !newest.some((m) => known.has(m.id));
  return { messages: gap ? newest : mergeMessages(have, newest), gap };
}

/** Puts a chat with news on top. One that only changed (closed, renamed) keeps its place. */
export function placeConversation(list: ConversationDTO[], c: ConversationDTO, onTop: boolean): ConversationDTO[] {
  if (!onTop && list.some((x) => x.id === c.id)) return list.map((x) => (x.id === c.id ? c : x));
  return [c, ...list.filter((x) => x.id !== c.id)];
}
