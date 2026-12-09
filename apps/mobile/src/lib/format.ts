export function timeLabel(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  if (now.getTime() - d.getTime() < 6 * 86_400_000) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

export function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function dayLabel(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Today";
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}

export function visitorLabel(c: { visitorName?: string | null; visitorEmail?: string | null; visitorId: string }): string {
  return c.visitorName || c.visitorEmail || `Visitor ${c.visitorId.slice(0, 4).toUpperCase()}`;
}

export function initials(name: string): string {
  const parts = name.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
}

export const STATUS_LABEL: Record<string, string> = {
  ai: "AI is answering",
  waiting_human: "Needs a person",
  human: "With a person",
  closed: "Closed",
};

export const colors = {
  brand: "#0b5fff",
  header: "#075e54",
  chatBg: "#efeae2",
  mine: "#d9fdd3",
  ai: "#e7f0ff",
  theirs: "#ffffff",
  text: "#111b21",
  muted: "#667781",
  tickRead: "#53bdeb",
  danger: "#d93025",
  border: "#e9edef",
  badge: "#25d366",
};
