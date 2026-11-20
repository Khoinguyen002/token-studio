import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

function readRuntimeToken(): string {
  if (process.env.STUDIO_AUTH_TOKEN) return process.env.STUDIO_AUTH_TOKEN;
  try {
    return fs
      .readFileSync(path.join(os.homedir(), ".config", "token-studio", "runtime.token"), "utf8")
      .trim();
  } catch {
    return "";
  }
}

const serverPort = process.env.STUDIO_PORT ?? "4310";
const serverTarget = `http://127.0.0.1:${serverPort}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: serverTarget,
        changeOrigin: false,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => {
            const token = readRuntimeToken();
            if (token) proxyReq.setHeader("x-studio-token", token);
          });
        },
      },
      "/ws": {
        target: serverTarget,
        ws: true,
        changeOrigin: false,
        configure: (proxy) => {
          proxy.on("proxyReqWs", (proxyReq) => {
            const token = readRuntimeToken();
            if (token) proxyReq.setHeader("x-studio-token", token);
          });
        },
      },
    },
  },
});
