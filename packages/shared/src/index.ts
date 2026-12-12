import { z } from "zod";

export const ROLES = ["owner", "admin", "agent"] as const;
export type Role = (typeof ROLES)[number];

export const CONVERSATION_STATUSES = ["ai", "waiting_human", "human", "closed"] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export const SENDER_TYPES = ["visitor", "agent", "ai", "system"] as const;
export type SenderType = (typeof SENDER_TYPES)[number];

export const MAX_MESSAGE_LENGTH = 4000;

export const messageBodySchema = z.string().trim().min(1).max(MAX_MESSAGE_LENGTH);

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(200),
});

export const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(10).max(200),
  name: z.string().trim().min(1).max(120),
  workspaceName: z.string().trim().min(1).max(120),
  /** Setup code printed by the installer; needed for the very first account on a fresh install. */
  setupCode: z.string().trim().max(100).optional(),
});

export const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(:\d{1,5})?$/, "Invalid domain");

/** All optional with no defaults, so a partial update never resets other fields. The widget has its own fallbacks. */
export const siteSettingsSchema = z
  .object({
    primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    greeting: z.string().max(500),
    position: z.enum(["right", "left"]),
    title: z.string().max(80),
    /** "dark" suits dark websites (dark panel, light text); "light" is the default. */
    /** "auto" follows the website's own light/dark mode (data-theme, a dark/light class, its background, then the OS). */
    theme: z.enum(["light", "dark", "auto"]),
    /** Name shown on AI replies and used by the AI to introduce itself, e.g. "Pip". */
    assistantName: z.string().trim().max(40),
    /** End the chat after this many minutes without activity (0 = never). Default 5. */
    autoCloseMinutes: z.number().int().min(0).max(1440),
  })
  .partial();
export type SiteSettings = z.infer<typeof siteSettingsSchema>;

export const createSiteSchema = z.object({
  name: z.string().trim().min(1).max(120),
  allowedDomains: z.array(domainSchema).max(50).default([]),
  settings: siteSettingsSchema.default({}),
});

export const updateSiteSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  allowedDomains: z.array(domainSchema).max(50).optional(),
  settings: siteSettingsSchema.optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(10).max(200),
});

export const createMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  name: z.string().trim().min(1).max(120),
  password: z.string().min(10).max(200),
  role: z.enum(["admin", "agent"]),
});

export const updateConversationSchema = z.object({
  status: z.enum(CONVERSATION_STATUSES).optional(),
  assigneeId: z.string().uuid().nullable().optional(),
  excludeFromAnalytics: z.boolean().optional(),
});

export const visitorSessionSchema = z.object({
  visitorToken: z.string().optional(),
  name: z.string().trim().max(120).optional(),
  email: z.string().trim().toLowerCase().email().optional(),
  pageUrl: z.string().url().max(2000).optional(),
});

/** Socket.IO event names shared by server, widget, admin and mobile app. */
export const EVENTS = {
  messageSend: "message:send",
  messageNew: "message:new",
  messageRead: "message:read",
  typing: "typing",
  conversationUpdated: "conversation:updated",
  conversationJoin: "conversation:join",
  conversationLeave: "conversation:leave",
  error: "error",
  /** AI reply streaming to the widget: { streamId, delta } then { streamId, messageId }. */
  aiDelta: "ai:delta",
  aiDone: "ai:done",
  /** Visitor pressed "Talk to a person". */
  requestHuman: "human:request",
  /** Sent to agents when a chat is handed to humans: { conversation, reason, summary }. */
  handoff: "handoff",
  /** Visitor ended the chat from the widget. Server also sends conversation:updated { conversationId, status } to the visitor. */
  conversationEnd: "conversation:end",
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
  rating?: "good" | "bad" | null;
  excludeFromAnalytics?: boolean;
  insights?: ConversationInsights | null;
}

/** What the AI extracted from a finished chat, for analytics. "unknown" when the chat doesn't say. */
export interface ConversationInsights {
  topic: string;
  service: string | null;
  intent: "sales" | "pricing" | "support" | "booking" | "complaint" | "job" | "partnership" | "spam" | "other";
  outcome: "answered" | "lead_captured" | "handed_to_human" | "unresolved" | "abandoned";
  sentiment: "positive" | "neutral" | "negative";
  readiness: "hot" | "warm" | "cold" | "unknown";
  budget: string | null;
  timeline: string | null;
  unansweredQuestion: string | null;
  summary: string;
  language: string | null;
}

export interface SiteDTO {
  id: string;
  workspaceId: string;
  name: string;
  siteKey: string;
  allowedDomains: string[];
  settings: SiteSettings;
  createdAt: string;
}
