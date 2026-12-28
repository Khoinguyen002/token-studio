#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const DEFAULT_DB_PATH = process.env.STUDIO_DB_PATH?.trim() || "/var/lib/token-studio/studio.db";
const DEFAULT_HEALTH_URL = "http://127.0.0.1:4310/";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(scriptDir, ".."));

function printHelp() {
  console.log(
    [
      "Usage: node scripts/deploy.mjs [options]",
      "",
      "Options:",
      "  --files <csv>       Comma-separated relative file paths to stage, commit, and deploy (required unless --verify-only).",
      "  --msg <message>     Conventional commit message (required unless --verify-only).",
      "  --dry-run           Inspect git/scope/active turns and print planned JSON without mutating anything.",
      "  --skip-restart      Skip systemctl --user restart even if scope requires restart.",
      "  --force-restart     Allow restart even when queued/running turns exist in studio.db.",
      "  --verify-only       Run only verification checks (git HEAD, services, HTTP 200, journal, bundle).",
      "  --help              Show this help message.",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  const opts = {
    files: [],
    msg: "",
    dryRun: false,
    skipRestart: false,
    forceRestart: false,
    verifyOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--skip-restart") {
      opts.skipRestart = true;
    } else if (arg === "--force-restart") {
      opts.forceRestart = true;
    } else if (arg === "--verify-only") {
      opts.verifyOnly = true;
    } else if (arg === "--files") {
      const next = argv[++i];
      if (!next) throw new Error("--files requires a comma-separated list of paths.");
      opts.files = next
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--files=")) {
      opts.files = arg
        .slice("--files=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--msg") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--msg requires a commit message.");
      opts.msg = next.trim();
    } else if (arg.startsWith("--msg=")) {
      opts.msg = arg.slice("--msg=".length).trim();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function normalizeRelFile(raw) {
  let s = raw.replace(/\\/g, "/").trim();
  while (s.startsWith("./")) s = s.slice(2);
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.includes("\0")) {
    throw new Error(`Invalid relative file path: "${raw}"`);
  }
  const parts = s.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`Unsafe relative file path: "${raw}"`);
  }
  return parts.join("/");
}

function runCmd(cmd, args, { allowFail = false, timeout = 180_000 } = {}) {
  try {
    const out = execFileSync(cmd, args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
    return { ok: true, status: 0, stdout: out.trimEnd(), stderr: "" };
  } catch (err) {
    const status = typeof err?.status === "number" ? err.status : 1;
    const stdout = typeof err?.stdout === "string" ? err.stdout.trimEnd() : "";
    const stderr = typeof err?.stderr === "string" ? err.stderr.trimEnd() : "";
    if (!allowFail) {
      const detail = stderr || stdout || (err instanceof Error ? err.message : String(err));
      throw new Error(`Command failed (${cmd} ${args.join(" ")}): ${detail}`);
    }
    return { ok: false, status, stdout, stderr };
  }
}

function parseGitStatusZ(raw) {
  if (!raw) return [];
  const entries = raw.split("\0").filter((item) => item.length > 0);
  const paths = [];
  for (let i = 0; i < entries.length; i += 1) {
    const rec = entries[i];
    if (rec.length < 4) continue;
    const status = rec.slice(0, 2);
    const filePath = rec.slice(3);
    paths.push({ status, path: filePath.replace(/\\/g, "/") });
    if (status.includes("R") || status.includes("C")) {
      // Next NUL token is the original source path for renames/copies.
      const orig = entries[i + 1];
      if (orig !== undefined) {
        paths.push({ status, path: orig.replace(/\\/g, "/") });
        i += 1;
      }
    }
  }
  return paths;
}

export function detectScope(files) {
  if (files.length === 0) return "none";
  if (files.some((f) => f.startsWith("services/sf/"))) return "sf_binary";
  if (
    files.some(
      (f) =>
        f.startsWith("apps/server/") ||
        f.startsWith("packages/") ||
        f === "package.json" ||
        f === "pnpm-lock.yaml" ||
        f === "pnpm-workspace.yaml" ||
        f.startsWith("tsconfig"),
    )
  ) {
    return "server_restart";
  }
  if (files.every((f) => f.startsWith("apps/web/"))) return "web_only";
  if (files.every((f) => f.startsWith("docs/") || f.endsWith(".md"))) return "docs_only";
  return "server_restart";
}

function readActiveTurns() {
  if (!fs.existsSync(DEFAULT_DB_PATH)) {
    return { available: false, count: 0, turns: [] };
  }
  let db;
  try {
    db = new DatabaseSync(DEFAULT_DB_PATH, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT t.id, t.session_id, t.seq, t.status FROM turns t WHERE t.status IN (?, ?)",
      )
      .all("queued", "running");
    return { available: true, count: rows.length, turns: rows };
  } catch (err) {
    return {
      available: false,
      count: 0,
      turns: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

function extractEntryScript(html) {
  const m = /assets\/(index-[A-Za-z0-9_-]+\.js)/.exec(html ?? "");
  return m ? m[1] : null;
}

function runVerifyChecks() {
  const servicesRes = runCmd(
    "systemctl",
    ["--user", "is-active", "token-studio", "infisical-agent"],
    { allowFail: true, timeout: 15_000 },
  );
  const serviceLines = (servicesRes.stdout || servicesRes.stderr)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const services = {
    tokenStudio: serviceLines[0] ?? "unknown",
    infisicalAgent: serviceLines[1] ?? "unknown",
    ok: servicesRes.ok && serviceLines[0] === "active" && serviceLines[1] === "active",
  };

  const httpRes = runCmd(
    "curl",
    ["-s", "-o", "/dev/null", "-w", "%{http_code}", DEFAULT_HEALTH_URL],
    { allowFail: true, timeout: 15_000 },
  );
  const httpCode = Number(httpRes.stdout.trim()) || 0;

  const journalRes = runCmd(
    "journalctl",
    ["--user", "-u", "token-studio", "-n", "15", "--no-pager"],
    { allowFail: true, timeout: 15_000 },
  );
  const journalTail = (journalRes.stdout || "").split(/\r?\n/).slice(-5).join("\n");
  let serverListening = journalTail.includes("Server listening");
  if (!serverListening) {
    const grepRes = runCmd(
      "journalctl",
      ["--user", "-u", "token-studio", "-g", "Server listening", "-n", "1", "--no-pager"],
      { allowFail: true, timeout: 15_000 },
    );
    serverListening = grepRes.ok && grepRes.stdout.includes("Server listening");
  }

  let distBundle = null;
  let liveBundle = null;
  let bundleMatched = null;
  const distIndexPath = path.join(repoRoot, "apps", "web", "dist", "index.html");
  if (fs.existsSync(distIndexPath)) {
    distBundle = extractEntryScript(fs.readFileSync(distIndexPath, "utf8"));
    const bodyRes = runCmd("curl", ["-fsS", DEFAULT_HEALTH_URL], {
      allowFail: true,
      timeout: 15_000,
    });
    if (bodyRes.ok) {
      liveBundle = extractEntryScript(bodyRes.stdout);
      bundleMatched = Boolean(distBundle && liveBundle && distBundle === liveBundle);
    }
  }

  return {
    ok: services.ok && httpCode === 200 && serverListening && bundleMatched !== false,
    services,
    httpCode,
    serverListening,
    distBundle,
    liveBundle,
    bundleMatched,
    journalTail,
  };
}

function emitJson(payload, exitCode = 0) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(exitCode);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.verifyOnly) {
    const headSha = runCmd("git", ["rev-parse", "HEAD"], { allowFail: true }).stdout;
    const originMainSha = runCmd("git", ["rev-parse", "origin/main"], { allowFail: true }).stdout;
    const statusEntries = parseGitStatusZ(
      runCmd("git", ["status", "--porcelain", "-z", "-uall"], { allowFail: true }).stdout,
    );
    const verify = runVerifyChecks();
    emitJson(
      {
        ok: verify.ok,
        verifyOnly: true,
        sha: headSha || null,
        originMainSha: originMainSha || null,
        headMatchesOrigin: Boolean(headSha && originMainSha && headSha === originMainSha),
        dirtyCount: statusEntries.length,
        verify,
      },
      verify.ok ? 0 : 1,
    );
  }

  if (opts.files.length === 0) {
    throw new Error("--files is required (comma-separated relative file paths).");
  }
  if (!opts.msg) {
    throw new Error("--msg is required (non-empty commit message).");
  }
  if (/[\r\n]/.test(opts.msg)) {
    throw new Error("--msg must be a single-line commit message.");
  }

  const normalizedFiles = [...new Set(opts.files.map(normalizeRelFile))];
  const allowedSet = new Set(normalizedFiles);

  if (!opts.dryRun) {
    runCmd("git", ["fetch", "-q", "origin"], { timeout: 30_000 });
  }
  const headSha = runCmd("git", ["rev-parse", "HEAD"]).stdout;
  const originMainSha = runCmd("git", ["rev-parse", "origin/main"], { allowFail: true }).stdout;
  const headMatchesOrigin = Boolean(originMainSha && headSha === originMainSha);

  const rawStatus = runCmd("git", ["status", "--porcelain", "-z", "-uall"]).stdout;
  const dirtyEntries = parseGitStatusZ(rawStatus);
  const unexpectedDirtyFiles = [
    ...new Set(dirtyEntries.map((e) => e.path).filter((p) => !allowedSet.has(p))),
  ];

  const scope = detectScope(normalizedFiles);
  const requiresRestart = scope === "server_restart" || scope === "sf_binary";
  const activeTurns = readActiveTurns();

  if (opts.dryRun) {
    const steps = [];
    if (scope === "web_only") {
      steps.push("pnpm --filter @studio/web typecheck");
    } else if (scope === "sf_binary") {
      steps.push("pnpm test:sf");
    } else if (scope !== "docs_only") {
      steps.push("pnpm typecheck");
    }
    steps.push(`git add -- ${normalizedFiles.join(" ")}`);
    steps.push(`git commit -m ${JSON.stringify(opts.msg)} -- ${normalizedFiles.join(" ")}`);
    steps.push("git push origin main");
    if (scope === "web_only") {
      steps.push("pnpm --filter @studio/web build");
    } else if (scope === "server_restart") {
      steps.push("pnpm build");
    } else if (scope === "sf_binary") {
      steps.push("pnpm build:sf /home/admin/.config/ssh-fleet/hub-data/releases");
    }
    if (requiresRestart && !opts.skipRestart) {
      steps.push("systemctl --user restart token-studio (if allowed)");
    }
    steps.push("verify (services, HTTP 200, journal, bundle)");

    const ok = unexpectedDirtyFiles.length === 0 && headMatchesOrigin;
    emitJson({
      ok,
      dryRun: true,
      scope,
      files: normalizedFiles,
      commitMessage: opts.msg,
      requiresRestart,
      skipRestart: opts.skipRestart,
      headSha,
      originMainSha: originMainSha || null,
      headMatchesOrigin,
      dirtyCount: dirtyEntries.length,
      unexpectedDirtyFiles,
      activeTurnsCount: activeTurns.count,
      steps,
    });
  }

  if (!headMatchesOrigin) {
    emitJson(
      {
        ok: false,
        error: `HEAD (${headSha.slice(0, 7)}) does not match origin/main (${(originMainSha || "unknown").slice(0, 7)}).`,
        headSha,
        originMainSha: originMainSha || null,
        scope,
      },
      2,
    );
  }

  if (unexpectedDirtyFiles.length > 0) {
    emitJson(
      {
        ok: false,
        error: "Working tree has dirty/untracked files outside --files scope.",
        unexpectedDirtyFiles,
        files: normalizedFiles,
        scope,
      },
      2,
    );
  }

  if (scope === "web_only") {
    runCmd("pnpm", ["--filter", "@studio/web", "typecheck"], { timeout: 180_000 });
  } else if (scope === "sf_binary") {
    runCmd("pnpm", ["test:sf"], { timeout: 180_000 });
  } else if (scope !== "docs_only") {
    runCmd("pnpm", ["typecheck"], { timeout: 240_000 });
  }

  runCmd("git", ["add", "--", ...normalizedFiles], { timeout: 30_000 });
  runCmd("git", ["commit", "-m", opts.msg, "--", ...normalizedFiles], { timeout: 30_000 });
  runCmd("git", ["push", "origin", "main"], { timeout: 60_000 });

  const newSha = runCmd("git", ["rev-parse", "HEAD"]).stdout;

  if (scope === "web_only") {
    runCmd("pnpm", ["--filter", "@studio/web", "build"], { timeout: 180_000 });
  } else if (scope === "server_restart") {
    runCmd("pnpm", ["build"], { timeout: 240_000 });
  } else if (scope === "sf_binary") {
    runCmd("pnpm", ["build:sf", "/home/admin/.config/ssh-fleet/hub-data/releases"], {
      timeout: 240_000,
    });
  }

  let restarted = false;
  let restartBlockedByActiveTurns = false;
  let activeTurnsAfterBuild = readActiveTurns();

  if (requiresRestart && !opts.skipRestart) {
    if (scope === "sf_binary") {
      // Go binary restart disconnects ssh-fleet tunnels; always leave manual confirmation.
      restartBlockedByActiveTurns = false;
    } else if (activeTurnsAfterBuild.count > 0 && !opts.forceRestart) {
      restartBlockedByActiveTurns = true;
    } else {
      runCmd("systemctl", ["--user", "restart", "token-studio"], { timeout: 30_000 });
      restarted = true;
    }
  }

  const verify = runVerifyChecks();
  const postDirtyEntries = parseGitStatusZ(
    runCmd("git", ["status", "--porcelain", "-z", "-uall"], { allowFail: true }).stdout,
  );

  emitJson(
    {
      ok: verify.ok && !restartBlockedByActiveTurns,
      sha: newSha,
      scope,
      requiresRestart,
      restarted,
      restartBlockedByActiveTurns,
      activeTurnsCount: activeTurnsAfterBuild.count,
      dirtyCount: postDirtyEntries.length,
      verify,
    },
    verify.ok && !restartBlockedByActiveTurns ? 0 : 1,
  );
}

try {
  const isDirectRun =
    process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  if (isDirectRun) {
    main();
  }
} catch (err) {
  emitJson(
    {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    },
    1,
  );
}
