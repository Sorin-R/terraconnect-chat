import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().optional(),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  /** Master key for API keys stored in the database. Changing it makes saved keys unreadable. */
  ENCRYPTION_KEY: z.string().min(32, "ENCRYPTION_KEY must be at least 32 characters"),
  /** Comma-separated origins allowed to call the agent/admin API (admin console, mobile dev). */
  ADMIN_ORIGINS: z.string().default("http://localhost:5173"),
  /** Allow anyone to register a new workspace. The first registration is always allowed. */
  ALLOW_SIGNUP: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /** Let the widget run on localhost regardless of a site's allowed domains (development only). */
  WIDGET_ALLOW_LOCALHOST: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  PUBLIC_URL: z.string().default("http://localhost:4000"),
  /** EmailJS REST API base, for forms the AI sends (tests point this at a mock). */
  EMAILJS_API_URL: z.string().url().default("https://api.emailjs.com"),
  /** Path to the built widget.js served at /widget.js. */
  WIDGET_FILE: z.string().optional(),
  /** Optional Expo access token (only needed if "enhanced push security" is on in the Expo account). */
  EXPO_ACCESS_TOKEN: z.string().optional(),
  /** One-time code the installer prints; required to create the first (owner) account. Unset = no code needed. */
  SETUP_CODE: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(8).optional()),
  /** Server's local time zone: used for the AI's date and the 02:00 nightly backup. */
  TIMEZONE: z.string().default("Europe/London"),
  /** Where database backups are written (a Docker volume in production). */
  BACKUP_DIR: z.string().default("./backups"),
  /** Days to keep automatic nightly backups. Manual backups are kept until deleted. */
  BACKUP_KEEP_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** Tests only: let the crawler fetch localhost pages. */
  CRAWL_ALLOW_PRIVATE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${issues}`);
  }
  return parsed.data;
}
