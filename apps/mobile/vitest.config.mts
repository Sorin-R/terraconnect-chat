import { defineConfig } from "vitest/config";

// The parts of the app without screens: they run in plain Node.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
