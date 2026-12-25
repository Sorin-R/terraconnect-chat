import { z } from "zod";

export const ROLES = ["owner", "admin", "agent"] as const;
export type Role = (typeof ROLES)[number];

export const CONVERSATION_STATUSES = ["ai", "waiting_human", "human", "closed"] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export const SENDER_TYPES = ["visitor", "agent", "ai", "system"] as const;
export type SenderType = (typeof SENDER_TYPES)[number];

export const MAX_MESSAGE_LENGTH = 4000;

/** NUL characters are dropped: the database can't store them. */
export const messageBodySchema = z
  .string()
  .transform((s) => s.replaceAll("\0", ""))
  .pipe(z.string().trim().min(1).max(MAX_MESSAGE_LENGTH));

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
    /**
     * "dark" suits dark websites (dark panel, light text); "light" is the default.
     * "auto" follows the website's own light/dark mode (data-theme, a dark/light class, its background, then the OS).
     */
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

const MAX_PAGE_URL = 2000;

/**
 * The page a visitor is on, as shown (and linked) to agents: only http and https addresses. A very long address
 * loses its query string. Anything else becomes undefined, because a strange page address must not stop the chat.
 */
export function cleanPageUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    if (url.href.length <= MAX_PAGE_URL) return url.href;
    const short = url.origin + url.pathname;
    return short.length <= MAX_PAGE_URL ? short : url.origin;
  } catch {
    return undefined;
  }
}

export const visitorSessionSchema = z.object({
  visitorToken: z.string().max(2000).optional(),
  name: z.string().trim().max(120).optional(),
  email: z.string().trim().toLowerCase().email().optional(),
  pageUrl: z.unknown().optional().transform(cleanPageUrl),
});

/** Socket.IO event names shared by server, widget, admin and mobile app. */
export const EVENTS = {
  messageSend: "message:send",
  messageNew: "message:new",
  messageRead: "message:read",
  typing: "typing",
  conversationUpdated: "conversation:updated",
  error: "error",
  /** AI reply streaming to the widget: { streamId, delta } then { streamId, messageId } (messageId null: drop what was streamed). */
  aiDelta: "ai:delta",
  aiDone: "ai:done",
  /** Visitor pressed "Talk to a person". */
  requestHuman: "human:request",
  /** Sent to agents when a chat is handed to humans: { conversation, reason, summary }. */
  handoff: "handoff",
  /** Visitor ended the chat from the widget. Server also sends conversation:updated { conversationId, status } to the visitor. */
  conversationEnd: "conversation:end",
  /** A form card changed: { messageId, status }. */
  formStatus: "form:status",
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
  /** Special messages, e.g. the form summary card the visitor confirms. */
  meta?: MessageMeta | null;
}

export type FormCardStatus = "draft" | "queued" | "sent" | "failed" | "cancelled";

/** A summary card under an AI reply: the visitor checks the answers and presses Send request or Edit. */
export interface FormCardMeta {
  kind: "form";
  submissionId: string;
  formName: string;
  status: FormCardStatus;
  rows: { label: string; value: string }[];
  visitorCopy: boolean;
}
export type MessageMeta = FormCardMeta;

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

// ---------- Forms the AI fills in with the visitor (e.g. "Quote request") ----------

/** "conversation" is never asked: the server fills it with a link to the chat in the console. */
export const FORM_FIELD_TYPES = ["text", "email", "phone", "longtext", "choice", "conversation"] as const;

export const formFieldSchema = z.object({
  /** Name sent to EmailJS, e.g. "firstName". Letters, digits and _ only. */
  key: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, "Use letters, digits and _ only"),
  label: z.string().trim().min(1).max(80),
  type: z.enum(FORM_FIELD_TYPES),
  required: z.boolean().default(false),
  options: z.array(z.object({ value: z.string().trim().min(1).max(60), label: z.string().trim().min(1).max(80) })).max(30).default([]),
});
export type FormField = z.infer<typeof formFieldSchema>;

export const siteFormSchema = z.object({
  name: z.string().trim().min(1).max(60),
  enabled: z.boolean().default(true),
  instructions: z.string().trim().max(1000).default(""),
  fields: z.array(formFieldSchema).min(1).max(25),
  /** emailjs: EmailJS REST API. terraforms: POST to a Terra Forms endpoint (Terra Desk). none: only saved in the console. */
  delivery: z.enum(["emailjs", "terraforms", "none"]).default("none"),
  /** Terra Forms endpoint, e.g. https://desk.example.com/f/<form id>. */
  endpointUrl: z.union([z.literal(""), z.string().trim().url().max(500).startsWith("https://", "Use an https:// address")]).default(""),
  emailjs: z
    .object({
      serviceId: z.string().trim().max(60).default(""),
      templateId: z.string().trim().max(60).default(""),
      publicKey: z.string().trim().max(60).default(""),
      /** Optional second template that emails the visitor a copy (its "To Email" must be {{to_email}}). */
      copyTemplateId: z.string().trim().max(60).default(""),
    })
    .default({ serviceId: "", templateId: "", publicKey: "", copyTemplateId: "" }),
  /** New Terra Forms key (tf_...); leave out to keep the saved one, "" to remove it. */
  terraFormsKey: z.string().trim().max(200).optional(),
  /** New EmailJS private key; leave out to keep the saved one, "" to remove it. */
  emailjsPrivateKey: z.string().trim().max(200).optional(),
  formType: z.string().trim().min(1).max(80).default("Request (via chat)"),
});
export type SiteFormInput = z.infer<typeof siteFormSchema>;

export interface SiteFormDTO extends Omit<SiteFormInput, "emailjsPrivateKey" | "terraFormsKey"> {
  id: string;
  siteId: string;
  privateKeyLast4: string | null;
  terraKeyLast4: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FormSubmissionDTO {
  id: string;
  formId: string | null;
  formName: string;
  siteId: string;
  conversationId: string | null;
  data: Record<string, string>;
  visitorCopy: boolean;
  status: FormCardStatus;
  attempts: number;
  lastError: string | null;
  pageUrl: string | null;
  createdAt: string;
  sentAt: string | null;
}

/** A typical quote request form, as a starting point for a "Quote request" form. */
export const QUOTE_FORM_PRESET: SiteFormInput = {
  name: "Quote request",
  enabled: true,
  instructions:
    "Offer this when the visitor asks for a quote, a price for their project, or wants to start a project. Ask for the project details, then name and email; the rest only if the visitor is happy to share.",
  fields: [
    { key: "firstName", label: "First name", type: "text", required: true, options: [] },
    { key: "lastName", label: "Last name", type: "text", required: true, options: [] },
    { key: "email", label: "Email", type: "email", required: true, options: [] },
    { key: "phone", label: "Phone", type: "phone", required: false, options: [] },
    { key: "company", label: "Company", type: "text", required: false, options: [] },
    {
      key: "service",
      label: "Service needed",
      type: "choice",
      required: false,
      options: [
        { value: "ai-chatbots", label: "AI chatbots" },
        { value: "web-development", label: "Web development" },
        { value: "app-development", label: "App development" },
        { value: "backend-systems", label: "Backend systems" },
        { value: "ai-integration", label: "AI integration" },
        { value: "consultation", label: "Consultation" },
        { value: "other", label: "Other" },
      ],
    },
    {
      key: "budget",
      label: "Budget",
      type: "choice",
      required: false,
      options: [
        { value: "under-5k", label: "Under £5k" },
        { value: "5k-15k", label: "£5k to £15k" },
        { value: "15k-40k", label: "£15k to £40k" },
        { value: "40k-100k", label: "£40k to £100k" },
        { value: "over-100k", label: "Over £100k" },
      ],
    },
    {
      key: "timeline",
      label: "Timeline",
      type: "choice",
      required: false,
      options: [
        { value: "asap", label: "As soon as possible" },
        { value: "1-month", label: "Within 1 month" },
        { value: "2-3-months", label: "2 to 3 months" },
        { value: "3-6-months", label: "3 to 6 months" },
        { value: "6-months-plus", label: "6 months or more" },
        { value: "flexible", label: "Flexible" },
      ],
    },
    { key: "message", label: "Project details", type: "longtext", required: true, options: [] },
  ],
  delivery: "none",
  endpointUrl: "",
  emailjs: { serviceId: "", templateId: "", publicKey: "", copyTemplateId: "" },
  formType: "Quote request (via chat)",
};
