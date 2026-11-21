import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROD_DIR = "/home/admin/token-studio";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(scriptDir, ".."));

const isProd = repoRoot === PROD_DIR || process.env.TOKEN_STUDIO_PROD === "1";
if (!isProd) {
  process.exit(0);
}

if (process.env.ALLOW_DIRTY_BUILD === "1") {
  console.warn(
    "[guard-prod-build] WARNING: ALLOW_DIRTY_BUILD=1 set; bypassing clean/pushed git check on prod.",
  );
  process.exit(0);
}

function runGit(args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

let statusOut = "";
try {
  statusOut = runGit(["status", "--porcelain"]);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[guard-prod-build] ERROR: Unable to check git status: ${msg}`);
  process.exit(1);
}

if (statusOut.length > 0) {
  const lines = statusOut.split("\n");
  const preview = lines.slice(0, 20).join("\n");
  const more = lines.length > 20 ? `\n... (${lines.length - 20} more)` : "";
  console.error(
    [
      "[guard-prod-build] BLOCKED: Working tree on prod is dirty.",
      "Per AGENTS.md §2, commit and push changes to origin/main BEFORE running build on prod:",
      `${preview}${more}`,
      "(Emergency override only: ALLOW_DIRTY_BUILD=1)",
    ].join("\n"),
  );
  process.exit(1);
}

let headSha = "";
let originMainSha = "";
try {
  headSha = runGit(["rev-parse", "HEAD"]);
  originMainSha = runGit(["rev-parse", "origin/main"]);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(
    `[guard-prod-build] BLOCKED: Unable to resolve HEAD / origin/main (${msg}). Run 'git fetch origin' and ensure HEAD matches origin/main.`,
  );
  process.exit(1);
}

if (headSha !== originMainSha) {
  console.error(
    [
      "[guard-prod-build] BLOCKED: HEAD does not match origin/main on prod.",
      `  HEAD:        ${headSha.slice(0, 7)}`,
      `  origin/main: ${originMainSha.slice(0, 7)}`,
      "Per AGENTS.md §2, push/sync with origin/main BEFORE running build on prod.",
      "(Emergency override only: ALLOW_DIRTY_BUILD=1)",
    ].join("\n"),
  );
  process.exit(1);
}
