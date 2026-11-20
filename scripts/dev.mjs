#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";

const authToken = process.env.STUDIO_AUTH_TOKEN || crypto.randomBytes(24).toString("hex");
const port = process.env.STUDIO_PORT || "4310";

const env = {
  ...process.env,
  STUDIO_AUTH_TOKEN: authToken,
  STUDIO_PORT: port,
};

console.log("[token-studio] Starting TS 7 watch + Local Server + Vite Studio UI...");
console.log("[token-studio] Open: http://127.0.0.1:5173");

const procs = [
  spawn("pnpm", ["exec", "tsc", "-b", "--watch", "packages/protocol", "packages/adapters", "apps/server"], {
    env,
    stdio: "inherit",
  }),
  spawn("node", ["--watch", "apps/server/dist/index.js"], {
    env,
    stdio: "inherit",
  }),
  spawn("pnpm", ["--filter", "@studio/web", "dev"], {
    env,
    stdio: "inherit",
  }),
];

const shutdown = () => {
  for (const p of procs) {
    try {
      p.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
