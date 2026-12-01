import { defineConfig } from "vite";

export default defineConfig({
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
  esbuild: { target: "es2022" },
});
