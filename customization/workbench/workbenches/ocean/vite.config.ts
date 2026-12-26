import { defineConfig } from "vite";

const target = process.env.OCEAN_DATA_ORIGIN || "http://127.0.0.1:8766";
const proxy = { "/api/workbench/coastal": { target, changeOrigin: true } };

export default defineConfig({
  base: "./",
  server: { proxy },
  preview: { proxy },
  esbuild: { jsx: "automatic" },
});
