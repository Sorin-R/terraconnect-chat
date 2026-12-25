// Mirrors packages/shared (the app is built outside the pnpm workspace, so the types are copied here).
export type ConversationStatus = "ai" | "waiting_human" | "human" | "closed";
export type SenderType = "visitor" | "agent" | "ai" | "system";

export const EVENTS = {
  messageSend: "message:send",
  messageNew: "message:new",
  messageRead: "message:read",
  typing: "typing",
  conversationUpdated: "conversation:updated",
  handoff: "handoff",
} as const;

export interface MessageDTO {
  id: string;
  conversationId: string;
  senderType: SenderType;
  senderUserId: string | null;
  body: string;
  createdAt: string;
  readAt: string | null;
  clientId?: string | null;
  /** Local only: still sending, or failed to send. */
  pending?: "sending" | "failed";
  /** Local only: why sending failed. */
  problem?: string;
}

export interface ConversationDTO {
  id: string;
  siteId: string;
  visitorId: string;
  status: ConversationStatus;
  assigneeId: string | null;
  createdAt: string;
  lastMessageAt: string | null;
  lastMessagePreview?: string | null;
  visitorName?: string | null;
  visitorEmail?: string | null;
  siteName?: string;
  handoffSummary?: string | null;
  unreadCount?: number;
}

export interface Me {
  user: { id: string; email: string; name: string };
  workspaces: { id: string; name: string; role: "owner" | "admin" | "agent" }[];
}

export interface NotificationPrefs {
  mode: "all" | "handoffs" | "mine" | "off";
  quietStart: string | null;
  quietEnd: string | null;
  timezone: string;
  devices?: number;
}

export interface ConversationDetails {
  conversation: ConversationDTO;
  assigneeName: string | null;
  visitor: {
    name: string | null;
    email: string | null;
    pageUrl: string | null;
    userAgent: string | null;
    firstSeen: string | null;
    lastSeen: string | null;
    conversations: number;
  };
  leads: { name: string | null; email: string | null; phone: string | null; company: string | null; notes: string | null; createdAt: string }[];
}
