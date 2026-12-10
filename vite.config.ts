import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "web",
  plugins: [
    react(),
    { name: "md-text", transform(code, id) { if (id.endsWith(".md")) return `export default ${JSON.stringify(code)};`; } },
  ],
  build: { outDir: "../dist", emptyOutDir: true },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8787" } },
  test: { root: ".", include: ["tests/**/*.test.ts"] },
});
