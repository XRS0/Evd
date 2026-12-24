import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "EVD_");
  // Forward the original Host so settings POSTs can verify the browser's Origin.
  const upstream = { target: env.EVD_API_PROXY || "http://127.0.0.1:8082", changeOrigin: false };
  const companion = { target: env.EVD_COMPANION_PROXY || "http://127.0.0.1:8083", changeOrigin: false };
  return {
    plugins: [react(), tailwindcss()],
    resolve: { alias: { "@": path.resolve(__dirname, ".") } },
    server: {
      host: "127.0.0.1",
      proxy: { "/api/devices/": companion, "/api/settings/verified-import": companion, "/api": upstream, "/hls": upstream },
      hmr: process.env.DISABLE_HMR !== "true",
      watch: process.env.DISABLE_HMR === "true" ? null : {},
    },
  };
});
