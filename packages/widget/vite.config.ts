import { defineConfig } from "vite";

// One self-contained file that any website loads with a <script> tag.
export default defineConfig({
  build: {
    lib: { entry: "src/index.ts", name: "TerraconnectChat", formats: ["iife"], fileName: () => "widget.js" },
    target: "es2019",
    minify: true,
    emptyOutDir: true,
  },
});
