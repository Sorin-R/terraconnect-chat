import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().optional(),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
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
