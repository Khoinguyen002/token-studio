import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { WebSocketServer } from "ws";
import {
  closeStudioDatabase,
  migrateLocalWorkspaceToNode,
  openStudioDatabase,
} from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { redactString, redactValue } from "../../dist/logging/redact.js";
import { LogStore } from "../../dist/logging/store.js";
import {
  getNodeGitFileOriginal,
  getNodeGitLog,
  getNodeGitStatus,
  parsePorcelainStatusWithBranch,
} from "../../dist/nodes/git.js";
import { NodeMcpServer } from "../../dist/nodes/mcp-server.js";
import {
  assertSafeNodeId,
  isLikelyBinaryBuffer,
  NodeAbortedError,
  nodePathError,
  NodeTimeoutError,
  resolveNodeScopedPath,
} from "../../dist/nodes/paths.js";
import { SfClient } from "../../dist/nodes/sf-client.js";
import {
  buildAttachmentDisposition,
  inferAttachmentMime,
  shouldForceDownloadAttachment,
} from "../../dist/workspace/security.js";
import { TaskMcpServer } from "../../dist/tasks/mcp-server.js";
import { ScheduleManager } from "../../dist/tasks/schedule-manager.js";
import { BackgroundTaskManager } from "../../dist/tasks/task-manager.js";
import { PathSecurityError } from "../../dist/workspace/fs.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const SF_REPO_DIR =
  process.env.SF_REPO_DIR?.trim() || path.join(REPO_ROOT, "services", "sf");

async function waitUntilAsync(fn, timeoutMs = 10_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw lastErr ?? new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    // ignore
  }
  await new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  proc.stdout?.destroy();
  proc.stderr?.destroy();
}

test("DB migration v13 -> v14 drops remote_nodes, removes node FK constraints, and preserves data", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-nodes-mig14-"));
  try {
    const dbPath = path.join(tmp, "mig13.db");
    const db13 = new DatabaseSync(dbPath);
    db13.exec(`
      CREATE TABLE remote_nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        connect_token TEXT,
        connect_token_expires_at INTEGER,
        hostname TEXT,
        platform TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        node_id TEXT REFERENCES remote_nodes(id) ON DELETE CASCADE,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        default_model TEXT,
        system_prompt TEXT,
        append_to_global INTEGER NOT NULL DEFAULT 1
      );
      CREATE UNIQUE INDEX idx_projects_vps_path ON projects(path) WHERE node_id IS NULL;
      CREATE UNIQUE INDEX idx_projects_node_path ON projects(node_id, path) WHERE node_id IS NOT NULL;
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('project', 'conversation')),
        project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
        work_dir TEXT NOT NULL,
        is_scratch INTEGER NOT NULL DEFAULT 0 CHECK(is_scratch IN (0, 1)),
        title TEXT NOT NULL,
        adapter_id TEXT NOT NULL DEFAULT 'codex',
        model TEXT NOT NULL DEFAULT 'qwen4-max-preview',
        permission_mode TEXT NOT NULL DEFAULT 'acceptEdits',
        external_session_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_message_at INTEGER NOT NULL,
        compacted_summary TEXT,
        compacted_archive_path TEXT,
        compacted_at INTEGER,
        compacted_up_to_seq INTEGER,
        handover_kind TEXT,
        node_id TEXT REFERENCES remote_nodes(id) ON DELETE SET NULL,
        CHECK ((kind = 'project' AND project_id IS NOT NULL) OR (kind = 'conversation' AND project_id IS NULL))
      );
      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        prompt TEXT NOT NULL,
        attached_context_json TEXT,
        adapter_id TEXT NOT NULL,
        model TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        thinking TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        tools_json TEXT NOT NULL DEFAULT '[]',
        blocks_json TEXT NOT NULL DEFAULT '[]',
        permissions_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT,
        error TEXT,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        duration_ms INTEGER,
        trigger TEXT NOT NULL DEFAULT 'user',
        UNIQUE(session_id, seq)
      );
      INSERT INTO remote_nodes (id, name, token, created_at)
        VALUES ('n-legacy', 'MyPC', 'sha256:abc', 1000);
      INSERT INTO projects (id, name, path, node_id, created_at, updated_at)
        VALUES
          ('p-local', 'LocalProj', '/tmp/local-proj', NULL, 1000, 1000),
          ('p-remote', 'RemoteProj', 'apps/remote', 'n-legacy', 1000, 1000);
      INSERT INTO sessions (id, kind, project_id, work_dir, is_scratch, title, created_at, updated_at, last_message_at, node_id)
        VALUES
          ('s-local', 'project', 'p-local', '/tmp/local-proj', 0, 'LocalChat', 1000, 1000, 1000, NULL),
          ('s-remote', 'project', 'p-remote', '/tmp/remote-scratch', 1, 'RemoteChat', 1000, 1000, 1000, 'n-legacy');
      INSERT INTO turns (id, session_id, seq, prompt, adapter_id, model, permission_mode, status, started_at)
        VALUES ('t-remote-1', 's-remote', 1, 'hello', 'codex', 'm', 'acceptEdits', 'completed', 1000);
      PRAGMA user_version = 13;
    `);
    db13.close();

    const db14 = openStudioDatabase(dbPath);
    try {
      const ver = db14.prepare("PRAGMA user_version").get();
      assert.ok(ver.user_version >= 14, `Expected schema version >= 14, got ${ver.user_version}`);

      const legacyTbl = db14
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_nodes'")
        .get();
      assert.equal(legacyTbl, undefined);

      const fkErrors = db14.prepare("PRAGMA foreign_key_check").all();
      assert.deepEqual(fkErrors, []);

      const projFks = db14.prepare("PRAGMA foreign_key_list(projects)").all();
      const sessFks = db14.prepare("PRAGMA foreign_key_list(sessions)").all();
      assert.equal(projFks.some((fk) => fk.table === "remote_nodes"), false);
      assert.equal(sessFks.some((fk) => fk.table === "remote_nodes"), false);
      assert.equal(sessFks.some((fk) => fk.table === "projects"), true);

      const remProj = db14.prepare("SELECT path, node_id FROM projects WHERE id = 'p-remote'").get();
      assert.deepEqual({ ...remProj }, { path: "apps/remote", node_id: "n-legacy" });
      const remSess = db14.prepare("SELECT project_id, node_id FROM sessions WHERE id = 's-remote'").get();
      assert.deepEqual({ ...remSess }, { project_id: "p-remote", node_id: "n-legacy" });
      const turn = db14.prepare("SELECT id, session_id FROM turns WHERE id = 't-remote-1'").get();
      assert.deepEqual({ ...turn }, { id: "t-remote-1", session_id: "s-remote" });

      // Inserting rows with arbitrary ssh-fleet node IDs succeeds under PRAGMA foreign_keys = ON
      db14
        .prepare(
          "INSERT INTO projects (id, name, path, node_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("p-new", "NewSF", "work/app", "sf-node-99", 2000, 2000);
      db14
        .prepare(
          "INSERT INTO sessions (id, kind, project_id, work_dir, is_scratch, title, created_at, updated_at, last_message_at, node_id) VALUES (?, 'project', ?, ?, 1, ?, 2000, 2000, 2000, ?)",
        )
        .run("s-new", "p-new", "/tmp/scratch-new", "NewChat", "sf-node-99");
      assert.deepEqual(db14.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      closeStudioDatabase(db14);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("redactString and redactValue redact ssh-fleet tokens, legacy tokens, and keyring passwords", () => {
  const sample = [
    "hub=sf_0123456789abcdefabcd",
    "node=sfn_1122334455667788wxyz",
    "join=sfj_aabbccddeeff9988.secretpart",
    "wake=sfw_9988776655443322zxcv",
    "legacy=knode_legacy1234567890abcd",
    "legacyc=knc_connect1234567890abcd",
  ].join(" ");
  const out = redactString(sample);
  assert.doesNotMatch(out, /0123456789abcdefabcd/);
  assert.doesNotMatch(out, /1122334455667788/);
  assert.doesNotMatch(out, /aabbccddeeff/);
  assert.doesNotMatch(out, /998877665544/);
  assert.doesNotMatch(out, /legacy1234567890/);
  assert.doesNotMatch(out, /connect1234567890/);
  assert.match(out, /sf_…abcd/);
  assert.match(out, /sfn_…wxyz/);
  assert.match(out, /sfj_…9988/);
  assert.match(out, /sfw_…zxcv/);

  const redactedObj = redactValue({
    keyringPassword: "super-secret-login-pw",
    password: "another-password",
    sf_hub_token: "sf_secretvalue_12345678",
    nested: {
      note: "token sf_inlinevalue_99887766",
    },
  });
  assert.notEqual(redactedObj.keyringPassword, "super-secret-login-pw");
  assert.notEqual(redactedObj.password, "another-password");
  assert.notEqual(redactedObj.sf_hub_token, "sf_secretvalue_12345678");
  assert.doesNotMatch(redactedObj.nested.note, /inlinevalue/);
});

test("node path jail, node ID checks, and binary heuristic", () => {
  assert.equal(assertSafeNodeId("my-workstation_01.local"), true);
  assert.equal(assertSafeNodeId("../evil"), false);
  assert.equal(assertSafeNodeId("bad/id"), false);
  assert.equal(assertSafeNodeId(""), false);
  assert.equal(assertSafeNodeId(".."), false);

  assert.ok(nodePathError(".", false));
  assert.ok(nodePathError("./", false));
  assert.ok(nodePathError("..", true));
  assert.ok(nodePathError("a/../b", false));
  assert.ok(nodePathError("a\0b", false));
  assert.ok(nodePathError("/etc/passwd", false));
  assert.ok(nodePathError("\\Windows", false));
  assert.ok(nodePathError("C:relative", false));
  assert.ok(nodePathError("D:/../evil", false));
  assert.ok(nodePathError("D:", false));
  assert.ok(nodePathError("D:/", false));
  assert.equal(nodePathError(".", true), null);
  assert.equal(nodePathError("D:", true), null);
  assert.equal(nodePathError("d:/Projects/app.ts", false), null);
  assert.equal(nodePathError("D:\\Projects\\app.ts", false), null);

  assert.deepEqual(resolveNodeScopedPath("apps/web", "src/App.tsx", false), {
    ok: true,
    nodePath: "apps/web/src/App.tsx",
    displayPath: "src/App.tsx",
  });
  assert.deepEqual(resolveNodeScopedPath("apps/web", "", true), {
    ok: true,
    nodePath: "apps/web",
    displayPath: "",
  });
  assert.equal(resolveNodeScopedPath("apps/web", ".", false).ok, false);
  // Windows drive-rooted project and root-scoped paths
  assert.deepEqual(resolveNodeScopedPath("d:\\Projects\\demo\\", "src/index.ts", false), {
    ok: true,
    nodePath: "D:/Projects/demo/src/index.ts",
    displayPath: "src/index.ts",
  });
  assert.deepEqual(resolveNodeScopedPath("d:", "", true), {
    ok: true,
    nodePath: "D:",
    displayPath: "",
  });
  assert.deepEqual(resolveNodeScopedPath("", "d:\\Projects\\app.ts", false), {
    ok: true,
    nodePath: "D:/Projects/app.ts",
    displayPath: "D:/Projects/app.ts",
  });
  // Scoped project must reject drive-prefixed sub-paths to prevent escaping project scope
  assert.equal(resolveNodeScopedPath("D:/Projects/demo", "C:/Windows/win.ini", false).ok, false);
  assert.equal(resolveNodeScopedPath("apps/web", "D:/secret.txt", false).ok, false);

  // /tmp is rejected by default (web API jail), allowed only when opts.allowTmp is enabled (NodeMcpServer)
  assert.ok(nodePathError("/tmp/cdp.mjs", false));
  assert.equal(resolveNodeScopedPath("token-studio", "/tmp/cdp.mjs", false).ok, false);
  assert.equal(nodePathError("/tmp/cdp.mjs", false, { allowTmp: true }), null);
  assert.equal(nodePathError("/tmp", true, { allowTmp: true }), null);
  assert.ok(nodePathError("/tmp", false, { allowTmp: true }));
  assert.ok(nodePathError("/tmp/../etc/passwd", false, { allowTmp: true }));
  assert.ok(nodePathError("/etc/passwd", false, { allowTmp: true }));
  assert.deepEqual(resolveNodeScopedPath("token-studio", "/tmp/cdp.mjs", false, { allowTmp: true }), {
    ok: true,
    nodePath: "/tmp/cdp.mjs",
    displayPath: "/tmp/cdp.mjs",
  });
  assert.deepEqual(resolveNodeScopedPath("", "/private/tmp//sub/./a.png", false, { allowTmp: true }), {
    ok: true,
    nodePath: "/tmp/sub/a.png",
    displayPath: "/tmp/sub/a.png",
  });
  assert.equal(resolveNodeScopedPath("", "/tmp/../etc/passwd", false, { allowTmp: true }).ok, false);
  assert.equal(resolveNodeScopedPath("token-studio", "/etc/passwd", false, { allowTmp: true }).ok, false);
  assert.deepEqual(
    resolveNodeScopedPath("token-studio", "/home/admin/token-studio/apps/web/a.ts", false, { allowTmp: true }),
    {
      ok: true,
      nodePath: "token-studio/apps/web/a.ts",
      displayPath: "apps/web/a.ts",
    },
  );
  assert.deepEqual(
    resolveNodeScopedPath("token-studio", "/home/admin/token-studio/", true, { allowTmp: true }),
    {
      ok: true,
      nodePath: "token-studio",
      displayPath: "",
    },
  );
  assert.equal(
    resolveNodeScopedPath("token-studio", "/home/admin/token-studio-other/a.ts", false, { allowTmp: true }).ok,
    false,
  );

  assert.equal(isLikelyBinaryBuffer(Buffer.from("hello world\n")), false);
  assert.equal(isLikelyBinaryBuffer(Buffer.from([0x41, 0x00, 0x42])), true);
});

test("Real E2E: SfClient + NodeMcpServer over live sf hub + sf agent", async (t) => {
  if (!fs.existsSync(path.join(SF_REPO_DIR, "cmd", "sf", "main.go"))) {
    t.skip(`services/sf not found at ${SF_REPO_DIR}`);
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sf-e2e-"));
  const sfBin = path.join(tmp, "sf");
  const tmpReleases = path.join(tmp, "releases");
  const hubDataDir = path.join(tmp, "hub-data");
  const agentHome = path.join(tmp, "agent-home");
  const agentRoot = path.join(tmp, "workspace");
  const outsideFile = path.join(tmp, "secret-outside.txt");
  fs.mkdirSync(tmpReleases, { recursive: true });
  fs.mkdirSync(hubDataDir, { recursive: true });
  fs.mkdirSync(agentHome, { recursive: true });
  fs.mkdirSync(path.join(agentRoot, "apps"), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, "node_modules", "ignored-pkg"), { recursive: true });
  fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE\n");
  fs.writeFileSync(path.join(agentRoot, "README.md"), "# Test Root\nline two\nline three\n");
  fs.writeFileSync(path.join(agentRoot, "apps", "index.ts"), "export const hello = 'World';\nexport const two = 2;\n");
  fs.writeFileSync(path.join(agentRoot, "node_modules", "ignored-pkg", "skip.js"), "ignored");
  fs.writeFileSync(
    path.join(agentRoot, "apps", "binary.dat"),
    Buffer.from([0x00, 0x01, 0x02, 0x65, 0x78, 0x70, 0x6f, 0x72, 0x74]),
  );
  const e2ePngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  fs.writeFileSync(path.join(agentRoot, "apps", "logo.png"), e2ePngBytes);
  fs.symlinkSync(outsideFile, path.join(agentRoot, "apps", "escape-link.txt"));

  const goPath = `${path.join(os.homedir(), ".local", "go", "bin")}:${process.env.PATH ?? ""}`;
  execFileSync("go", ["build", "-o", sfBin, "./cmd/sf"], {
    cwd: SF_REPO_DIR,
    env: { ...process.env, PATH: goPath },
    stdio: "pipe",
  });

  const hostAsset = `sf-${os.platform() === "darwin" ? "darwin" : "linux"}-${os.arch() === "arm64" ? "arm64" : "amd64"}`;
  const assetBytes = fs.readFileSync(sfBin);
  const assetSha = crypto.createHash("sha256").update(assetBytes).digest("hex");
  fs.writeFileSync(path.join(tmpReleases, hostAsset), assetBytes);
  fs.writeFileSync(path.join(tmpReleases, "SHA256SUMS.txt"), `${assetSha}  ${hostAsset}\n`);
  fs.writeFileSync(path.join(tmpReleases, "VERSION"), "v1.0.0-e2e\n");

  const hubPort = await getFreePort();
  const hubToken = `sf_${crypto.randomBytes(16).toString("hex")}`;
  const hubUrl = `http://127.0.0.1:${hubPort}`;
  const agentConfigPath = path.join(agentHome, "sf-config.json");

  let hubProc = null;
  let agentProc = null;
  let sf = null;
  let sfWithCf = null;
  let mcpHttpServer = null;
  let taskMcpHttpServer = null;
  let taskManager = null;
  let taskDb = null;

  try {
    hubProc = spawn(
      sfBin,
      [
        "hub",
        "--listen",
        `127.0.0.1:${hubPort}`,
        "--token",
        hubToken,
        "--data-dir",
        hubDataDir,
        "--releases-dir",
        tmpReleases,
        "--public-url",
        "https://sf.test.local",
        "--auto-update=false",
      ],
      {
        env: { ...process.env, HOME: agentHome, SF_AUTO_UPDATE: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    sf = new SfClient({ url: hubUrl, token: hubToken });

    await waitUntilAsync(async () => {
      const info = await sf.getHubInfo();
      return info.reachable;
    }, 10_000, 100);

    const hubInfo = await sf.getHubInfo();
    assert.equal(hubInfo.configured, true);
    assert.equal(hubInfo.reachable, true);
    assert.equal(hubInfo.publicUrl, "https://sf.test.local");
    assert.equal(hubInfo.releasesAvailable, true);

    agentProc = spawn(
      sfBin,
      [
        "agent",
        "--hub",
        hubUrl,
        "--token",
        hubToken,
        "--node-id",
        "e2e-pc",
        "--name",
        "e2e-pc",
        "--fs-root",
        agentRoot,
        "--auto-update=false",
      ],
      {
        env: { ...process.env, HOME: agentHome, SF_CONFIG: agentConfigPath, SF_AUTO_UPDATE: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const onlineNode = await waitUntilAsync(async () => {
      const { nodes } = await sf.listNodes();
      return nodes.find((n) => n.id === "e2e-pc" && n.online) ?? null;
    }, 10_000, 100);
    assert.equal(onlineNode.id, "e2e-pc");
    assert.equal(onlineNode.online, true);

    // Join token minting via SfClient (zero public URLs, hub-hosted /dl/*)
    const jt = await sf.createJoinToken();
    assert.ok(jt.token.startsWith("sfj_"));
    assert.equal(jt.hubUrl, "https://sf.test.local");
    assert.equal(jt.hubUrlIsLoopback, false);
    assert.equal(jt.cfCredentialsEmbedded, false);
    for (const cmd of [jt.bashCommand, jt.windowsCommand]) {
      assert.match(cmd, /https:\/\/sf\.test\.local/);
      assert.doesNotMatch(cmd, /github\.com|githubusercontent\.com/i);
      assert.match(cmd, /SF_CF_CLIENT_ID/);
      assert.match(cmd, /SF_CF_CLIENT_SECRET/);
      assert.match(cmd, /<CF_CLIENT_ID>/);
      assert.match(cmd, /<CF_CLIENT_SECRET>/);
      assert.match(cmd, /Authorization/);
      assert.match(cmd, /sfj_/);
    }
    assert.match(jt.bashCommand, /\/dl\/install\.sh/);
    assert.match(jt.windowsCommand, /\/dl\/install\.ps1/);

    // When SfClient has SF_CF_CLIENT_ID & SF_CF_CLIENT_SECRET configured, embed them escaped.
    assert.equal(hubInfo.cfCredentialsConfigured, false);
    sfWithCf = new SfClient({
      url: hubUrl,
      token: hubToken,
      cfClientId: "abc123.access",
      cfClientSecret: "sec$ret\"val",
    });
    const hubInfoWithCf = await sfWithCf.getHubInfo();
    assert.equal(hubInfoWithCf.cfCredentialsConfigured, true);
    const jtEmbedded = await sfWithCf.createJoinToken();
    assert.equal(jtEmbedded.cfCredentialsEmbedded, true);
    assert.ok(jtEmbedded.bashCommand.includes('SF_CF_CLIENT_ID="abc123.access"'));
    assert.ok(jtEmbedded.bashCommand.includes('SF_CF_CLIENT_SECRET="sec\\$ret\\"val"'));
    assert.ok(jtEmbedded.windowsCommand.includes('$env:SF_CF_CLIENT_ID="abc123.access"'));
    assert.ok(jtEmbedded.windowsCommand.includes('$env:SF_CF_CLIENT_SECRET="sec`$ret`"val"'));
    assert.doesNotMatch(jtEmbedded.bashCommand, /<CF_CLIENT_ID>|<CF_CLIENT_SECRET>/);
    assert.doesNotMatch(jtEmbedded.windowsCommand, /<CF_CLIENT_ID>|<CF_CLIENT_SECRET>/);

    // Authenticated /dl/* endpoints & non-consuming join token verification
    const unauthSh = await fetch(`${hubUrl}/dl/install.sh`);
    assert.equal(unauthSh.status, 401);
    const unauthSums = await fetch(`${hubUrl}/dl/SHA256SUMS.txt`);
    assert.equal(unauthSums.status, 401);

    const jtHeaders = { Authorization: `Bearer ${jt.token}` };
    const dlSh = await fetch(`${hubUrl}/dl/install.sh`, { headers: jtHeaders });
    assert.equal(dlSh.status, 200);
    assert.equal(dlSh.headers.get("cache-control"), "no-store");
    const shBody = await dlSh.text();
    assert.doesNotMatch(shBody, /github\.com|githubusercontent\.com/i);
    assert.match(shBody, /\/dl\//);

    const dlPs1 = await fetch(`${hubUrl}/dl/install.ps1`, { headers: jtHeaders });
    assert.equal(dlPs1.status, 200);
    const ps1Buf = Buffer.from(await dlPs1.arrayBuffer());
    assert.notEqual(ps1Buf[0], 0xef, "install.ps1 must not contain UTF-8 BOM");
    const ps1Body = ps1Buf.toString("utf8");
    assert.match(ps1Body, /^[\x00-\x7F]*$/, "install.ps1 must be pure ASCII");
    assert.doesNotMatch(ps1Body, /github\.com|githubusercontent\.com/i);
    assert.match(ps1Body, /\/dl\//);

    const dlVer = await fetch(`${hubUrl}/dl/version`, { headers: jtHeaders });
    assert.equal(dlVer.status, 200);
    assert.deepEqual(await dlVer.json(), { ok: true, version: "v1.0.0-e2e" });

    const dlSums = await fetch(`${hubUrl}/dl/SHA256SUMS.txt`, { headers: jtHeaders });
    assert.equal(dlSums.status, 200);
    assert.ok((await dlSums.text()).includes(`${assetSha}  ${hostAsset}`));

    const dlBin = await fetch(`${hubUrl}/dl/${hostAsset}`, { headers: jtHeaders });
    assert.equal(dlBin.status, 200);
    const dlBinSha = crypto.createHash("sha256").update(Buffer.from(await dlBin.arrayBuffer())).digest("hex");
    assert.equal(dlBinSha, assetSha);

    const dlMissing = await fetch(`${hubUrl}/dl/foo`, { headers: jtHeaders });
    assert.equal(dlMissing.status, 404);

    // Fetch from /dl/* did not consume jt.token -> /api/v1/join/exchange succeeds once, fails on replay
    const exOk = await fetch(`${hubUrl}/api/v1/join/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ join_token: jt.token, node_id: "e2e-joined" }),
    });
    assert.equal(exOk.status, 200);
    const exData = await exOk.json();
    assert.equal(exData.ok, true);
    assert.match(exData.node_token, /^sfn_e2e-joined\./);

    const exReplay = await fetch(`${hubUrl}/api/v1/join/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ join_token: jt.token, node_id: "e2e-joined-2" }),
    });
    assert.equal(exReplay.status, 401);

    // Rename node
    const renamed = await sf.renameNode("e2e-pc", "Workstation Pro");
    assert.equal(renamed.name, "Workstation Pro");

    // Wake Relay CRUD & Node WoL binding
    const relayCreated = await sf.createWakeRelay("Home ESP32");
    assert.ok(relayCreated.token.startsWith(`${relayCreated.relay.id}.`));
    assert.equal(relayCreated.wsUrl, "wss://sf.test.local/hub/ws/wake");
    const relaysList = await sf.listWakeRelays();
    assert.equal(relaysList.length, 1);
    assert.equal(relaysList[0].id, relayCreated.relay.id);

    const relayRotated = await sf.rotateWakeRelay(relayCreated.relay.id);
    assert.ok(relayRotated.token.startsWith(`${relayCreated.relay.id}.`));
    assert.notEqual(relayRotated.token, relayCreated.token);

    if (onlineNode.isVps) {
      await assert.rejects(
        () =>
          sf.updateNodeWol("e2e-pc", {
            mac: "aa:bb:cc:dd:ee:ff",
            broadcastIp: "192.168.1.255",
            port: 9,
            wakeRelayId: relayCreated.relay.id,
          }),
        /Wake-on-LAN cannot be bound to a VPS/i,
      );
    } else {
      const boundNode = await sf.updateNodeWol("e2e-pc", {
        mac: "aa:bb:cc:dd:ee:ff",
        broadcastIp: "192.168.1.255",
        port: 9,
        wakeRelayId: relayCreated.relay.id,
      });
      assert.equal(boundNode.wol?.mac, "aa:bb:cc:dd:ee:ff");
      assert.equal(boundNode.wol?.wakeRelayId, relayCreated.relay.id);

      const unboundNode = await sf.updateNodeWol("e2e-pc", null);
      assert.equal(unboundNode.wol, null);
    }
    await sf.deleteWakeRelay(relayCreated.relay.id);
    assert.deepEqual(await sf.listWakeRelays(), []);

    // NodeMcpServer over HTTP JSON-RPC
    let mcpPort = 0;
    const e2eAttachRoot = path.join(path.dirname(agentHome), "e2e-attachments");
    const nodeMcp = new NodeMcpServer({
      portProvider: () => mcpPort,
      sf,
      attachmentsDirResolver: (sessionId) => {
        const dir = path.join(e2eAttachRoot, sessionId);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
      },
    });
    const mcpApp = new Hono();
    mcpApp.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
    mcpHttpServer = http.createServer(getRequestListener(mcpApp.fetch));
    await new Promise((resolve) => mcpHttpServer.listen(0, "127.0.0.1", resolve));
    mcpPort = mcpHttpServer.address().port;

    const editEvents = [];
    const editToken = nodeMcp.registerTurnToken({
      editTrace: (stage, data) => editEvents.push({ stage, ...data }),
      sessionId: "sess-1",
      turnId: "turn-1",
      nodeId: "e2e-pc",
      nodeName: "Workstation Pro",
      projectPath: "",
      permissionMode: "acceptEdits",
    });

    const callMcp = async (bearer, method, params = {}) => {
      const res = await fetch(editToken.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    const callTool = async (bearer, name, args) => {
      const rpc = await callMcp(bearer, "tools/call", { name, arguments: args });
      const contentText = rpc.result?.content?.[0]?.text ?? "";
      return {
        isError: Boolean(rpc.result?.isError),
        text: contentText,
        data: rpc.result?.isError ? null : JSON.parse(contentText),
      };
    };

    const listedTools = await callMcp(editToken.bearerToken, "tools/list");
    assert.equal(listedTools.result.tools.length, 17);
    assert.deepEqual(
      listedTools.result.tools.map(t => t.name).filter(name => name.startsWith("node_git_")).sort(),
      ["node_git_diff", "node_git_log", "node_git_status"],
    );
    const schema = name => listedTools.result.tools.find(t => t.name === name).inputSchema;
    assert.deepEqual(schema("node_edit").required, ["path", "oldString", "newString"]);
    assert.equal(schema("node_edit").properties.edits, undefined);
    assert.deepEqual(schema("node_edit_batch").required, ["path", "edits"]);
    assert.equal(schema("node_edit_batch").properties.edits.maxItems, 50);
    const invalid = await callTool(editToken.bearerToken, "node_edit_batch", { edits: [true, null] });
    assert.match(invalid.text, /path:.*edits\[0\].*boolean.*edits\[1\].*null/);
    assert.deepEqual(editEvents.map(e => e.stage), ["ingress", "validation", "result"]);
    assert.equal(new Set(editEvents.map(e => e.editId)).size, 1);
    assert.equal(editEvents[2].outcome, "invalid_args");
    assert.deepEqual(editEvents[0].operations.map(o => o.type), ["boolean", "null"]);
    const { editShape, traceEdit } = await import("../../dist/nodes/edit-diagnostics.js");
    const repeated = { path: "secret-path", edits: [{ newString: "private", oldString: "source" }] };
    const shape = editShape(repeated);
    assert.equal(shape.fingerprint, editShape({ edits: [{ oldString: "source", newString: "private" }], path: repeated.path }).fingerprint);
    assert.notEqual(shape.fingerprint, editShape({ ...repeated, path: "other" }).fingerprint);
    assert.doesNotMatch(JSON.stringify(shape), /secret-path|private|source/);
    assert.doesNotThrow(() => traceEdit(() => { throw Error("log unavailable"); }, "ingress", {}, repeated));
    for (const bad of [
      { edits: [] }, { edits: Array(51).fill(true) }, { oldString: "a", newString: "b" },
      { edits: [{ target: "a", replacement: "b", oldString: "a" }] },
      { edits: [{ oldText: "a" }] },
    ]) {
      const res = await callTool(editToken.bearerToken, "node_edit_batch", { path: "secret-path", ...bad });
      assert.match(res.text, /Invalid args/);
    }
    const snakeBad = await callTool(editToken.bearerToken, "node_edit_batch", {
      path: "secret-path",
      edits: [{ old_string: "private", "/secret/key": "private" }],
    });
    assert.match(snakeBad.text, /Invalid args.*old_string/);
    assert.doesNotMatch(JSON.stringify(editEvents), /secret-path|private|\/secret\/key/);

    // node_list & node_tree
    const listRootRes = await callTool(editToken.bearerToken, "node_list", {});
    assert.equal(listRootRes.isError, false);
    assert.ok(listRootRes.data.entries.some((e) => e.name === "apps" && e.type === "directory"));

    const listRes = await callTool(editToken.bearerToken, "node_list", { path: "apps" });
    assert.equal(listRes.isError, false);
    assert.ok(listRes.data.entries.some((e) => e.name === "index.ts" && e.path === "apps/index.ts"));

    const treeRes = await callTool(editToken.bearerToken, "node_tree", {});
    assert.equal(treeRes.isError, false);
    assert.ok(treeRes.data.entries.some((e) => e.path === "apps/index.ts"));
    assert.equal(treeRes.data.entries.some((e) => e.path.includes("skip.js")), false);

    // node_glob & node_grep
    assert.match(schema("node_grep").properties.pattern.description, /regex=false/);
    assert.match(schema("node_grep").properties.regex.description, /default true/);

    const globRes = await callTool(editToken.bearerToken, "node_glob", { pattern: "**/*.ts" });
    assert.equal(globRes.isError, false);
    assert.deepEqual(globRes.data.matches, ["apps/index.ts"]);

    const grepRes = await callTool(editToken.bearerToken, "node_grep", {
      pattern: "World",
      caseSensitive: true,
    });
    assert.equal(grepRes.isError, false);
    assert.equal(grepRes.data.regex, true);
    assert.equal(grepRes.data.matches.length, 1);
    assert.equal(grepRes.data.matches[0].path, "apps/index.ts");

    const grepRegexDefault = await callTool(editToken.bearerToken, "node_grep", {
      pattern: "World|three",
    });
    assert.equal(grepRegexDefault.isError, false);
    assert.equal(grepRegexDefault.data.regex, true);
    assert.equal(grepRegexDefault.data.matches.length, 2);
    assert.deepEqual(
      grepRegexDefault.data.matches.map((m) => m.path).sort(),
      ["README.md", "apps/index.ts"],
    );

    const grepLiteralExplicit = await callTool(editToken.bearerToken, "node_grep", {
      pattern: "World|three",
      regex: false,
    });
    assert.equal(grepLiteralExplicit.isError, false);
    assert.equal(grepLiteralExplicit.data.regex, false);
    assert.equal(grepLiteralExplicit.data.matches.length, 0);

    const grepFallbackLiteral = await callTool(editToken.bearerToken, "node_grep", {
      pattern: "World(",
    });
    assert.equal(grepFallbackLiteral.isError, false);
    assert.equal(grepFallbackLiteral.data.regex, false);
    assert.equal(grepFallbackLiteral.data.matches.length, 0);

    const grepExplicitInvalidRegex = await callTool(editToken.bearerToken, "node_grep", {
      pattern: "World(",
      regex: true,
    });
    assert.equal(grepExplicitInvalidRegex.isError, true);
    assert.match(grepExplicitInvalidRegex.text, /invalid regex/i);

    // node_read slicing + sha256 + binary reject + symlink escape reject
    const readSlice = await callTool(editToken.bearerToken, "node_read", {
      path: "README.md",
      startLine: 2,
      endLine: 3,
    });
    assert.equal(readSlice.isError, false);
    assert.equal(readSlice.data.content, "2: line two\n3: line three");

    const binRead = await callTool(editToken.bearerToken, "node_read", { path: "apps/binary.dat" });
    assert.equal(binRead.isError, true);

    // node_read on PNG rejects with node_read_image hint; node_read_image pulls real PNG bytes over live sf agent
    const pngViaTextRead = await callTool(editToken.bearerToken, "node_read", { path: "apps/logo.png" });
    assert.equal(pngViaTextRead.isError, true);
    assert.match(pngViaTextRead.text, /Use node_read_image/);

    const e2eImgRpc = await callMcp(editToken.bearerToken, "tools/call", {
      name: "node_read_image",
      arguments: { path: "apps/logo.png", caption: "E2E Logo" },
    });
    assert.equal(e2eImgRpc.result.isError, false);
    assert.equal(e2eImgRpc.result.content.length, 2);
    assert.equal(e2eImgRpc.result.content[1].type, "image");
    assert.equal(e2eImgRpc.result.content[1].mimeType, "image/png");
    assert.equal(e2eImgRpc.result.content[1].data, e2ePngBytes.toString("base64"));
    const e2eImgMeta = JSON.parse(e2eImgRpc.result.content[0].text);
    assert.match(e2eImgMeta.markdown, /^!\[E2E Logo\]\(\/api\/sessions\/sess-1\/attachments\//);
    const savedE2ePath = path.join(e2eAttachRoot, "sess-1", e2eImgMeta.url.split("/").pop());
    assert.equal(Buffer.compare(fs.readFileSync(savedE2ePath), e2ePngBytes), 0);

    // node_push_attachment pushes that session attachment back onto the live sf node and returns absPath
    const e2ePushRes = await callTool(editToken.bearerToken, "node_push_attachment", {
      attachment: e2eImgMeta.url.split("/").pop(),
      destPath: "apps/pushed-logo.png",
    });
    assert.equal(e2ePushRes.isError, false);
    assert.equal(e2ePushRes.data.ok, true);
    assert.equal(e2ePushRes.data.path, "apps/pushed-logo.png");
    assert.equal(e2ePushRes.data.size, e2ePngBytes.length);
    assert.ok(e2ePushRes.data.absPath);
    assert.equal(Buffer.compare(fs.readFileSync(e2ePushRes.data.absPath), e2ePngBytes), 0);

    const escapeRead = await callTool(editToken.bearerToken, "node_read", {
      path: "apps/escape-link.txt",
    });
    assert.equal(escapeRead.isError, true);

    // node_write + node_edit (conflict then success + diff stats + multi-edit + line scope)
    const writeRes = await callTool(editToken.bearerToken, "node_write", {
      path: "apps/new-file.ts",
      content: "const v = 1;\n",
    });
    assert.equal(writeRes.isError, false);
    assert.equal(writeRes.data.created, true);
    assert.equal(writeRes.data.diff.added, 1);
    assert.equal(writeRes.data.diff.removed, 0);

    const readNew = await callTool(editToken.bearerToken, "node_read", { path: "apps/new-file.ts" });
    assert.equal(readNew.isError, false);

    const conflictEdit = await callTool(editToken.bearerToken, "node_edit", {
      path: "apps/new-file.ts",
      oldString: "v = 1",
      newString: "v = 2",
      expectedHash: "deadbeef",
    });
    assert.equal(conflictEdit.isError, true);
    assert.match(conflictEdit.text, /Conflict/);

    const okEdit = await callTool(editToken.bearerToken, "node_edit", {
      path: "apps/new-file.ts",
      oldString: "v = 1",
      newString: "v = 2",
      expectedHash: readNew.data.hash,
    });
    assert.equal(okEdit.isError, false);
    assert.equal(okEdit.data.diff.added, 1);
    assert.equal(okEdit.data.diff.removed, 1);
    assert.equal(okEdit.data.diff.startLine, 1);
    assert.equal(
      fs.readFileSync(path.join(agentRoot, "apps", "new-file.ts"), "utf8"),
      "const v = 2;\n",
    );

    const noopEdit = await callTool(editToken.bearerToken, "node_edit", {
      path: "apps/new-file.ts",
      oldString: "v = 2",
      newString: "v = 2",
    });
    assert.equal(noopEdit.isError, true);
    assert.match(noopEdit.text, /identical/);

    const batchPath = "apps/new-file.ts";
    const failBatch = await callTool(editToken.bearerToken, "node_edit_batch", {
      path: batchPath, edits: [{ oldString: "v = 2", newString: "v = 3" }, { oldString: "missing", newString: "q" }],
    });
    assert.equal(failBatch.isError, true);
    assert.equal(fs.readFileSync(path.join(agentRoot, batchPath), "utf8"), "const v = 2;\n");
    const aliased = await callTool(editToken.bearerToken, "node_edit_batch", {
      path: batchPath, expectedHash: okEdit.data.hash,
      edits: [{ target: "v = 2", replacement: "v = 3" }, { oldText: "v = 3", newText: "v = 4" }],
    });
    assert.equal(aliased.isError, false);
    assert.equal(fs.readFileSync(path.join(agentRoot, batchPath), "utf8"), "const v = 4;\n");
    assert.equal(editEvents.at(-2).normalized.length, 2);
    assert.equal(editEvents.at(-1).outcome, "success");
    assert.doesNotMatch(JSON.stringify(editEvents), /new-file\.ts|v = 4/);

    // Overwrite via node_write reports created=false and line diff
    const overwriteRes = await callTool(editToken.bearerToken, "node_write", {
      path: "apps/new-file.ts",
      content: "const a = 1;\nconst x = 10;\nconst b = 2;\nconst x = 10;\n",
    });
    assert.equal(overwriteRes.isError, false);
    assert.equal(overwriteRes.data.created, false);
    assert.equal(overwriteRes.data.diff.added, 4);
    assert.equal(overwriteRes.data.diff.removed, 1);

    // Scoped startLine/endLine + atomic edits[]
    const batchEdit = await callTool(editToken.bearerToken, "node_edit", {
      path: "apps/new-file.ts",
      edits: [
        { oldString: "const x = 10;", newString: "const x = 20;\nconst y = 30;", startLine: 3, endLine: 4 },
        { oldString: "const a = 1;", newString: "const a = 99;" },
      ],
    });
    assert.equal(batchEdit.isError, false);
    assert.equal(batchEdit.data.replacements, 2);
    assert.equal(batchEdit.data.diff.added, 3);
    assert.equal(batchEdit.data.diff.removed, 2);
    assert.equal(batchEdit.data.diff.hunks.length, 2);
    assert.equal(batchEdit.data.diff.hunks[0].startLine, 4);
    assert.equal(
      fs.readFileSync(path.join(agentRoot, "apps", "new-file.ts"), "utf8"),
      "const a = 99;\nconst x = 10;\nconst b = 2;\nconst x = 20;\nconst y = 30;\n",
    );

    // Sliced node_read returns exact line slice + full-file hash usable in node_edit
    const sliceRead = await callTool(editToken.bearerToken, "node_read", {
      path: "apps/new-file.ts",
      startLine: 2,
      endLine: 4,
    });
    assert.equal(sliceRead.isError, false);
    const fullReadCheck = await callTool(editToken.bearerToken, "node_read", {
      path: "apps/new-file.ts",
    });
    assert.equal(sliceRead.data.hash, fullReadCheck.data.hash);
    assert.equal(sliceRead.data.totalLines, fullReadCheck.data.totalLines);
    assert.equal(sliceRead.data.content, "2: const x = 10;\n3: const b = 2;\n4: const x = 20;");
    assert.match(fullReadCheck.data.content, /^1: const a = 99;\n2: const x = 10;/);

    const slicedHashEdit = await callTool(editToken.bearerToken, "node_edit", {
      path: "apps/new-file.ts",
      oldString: "const b = 2;",
      newString: "const b = 22;",
      expectedHash: sliceRead.data.hash,
    });
    assert.equal(slicedHashEdit.isError, false);
    assert.equal(slicedHashEdit.data.replacements, 1);

    // node_mkdir & node_delete
    const mkRes = await callTool(editToken.bearerToken, "node_mkdir", { path: "apps/sub/dir" });
    assert.equal(mkRes.isError, false);
    assert.equal(fs.existsSync(path.join(agentRoot, "apps", "sub", "dir")), true);
    const delRes = await callTool(editToken.bearerToken, "node_delete", { path: "apps/sub" });
    assert.equal(delRes.isError, false);
    assert.equal(fs.existsSync(path.join(agentRoot, "apps", "sub")), false);

    // node_exec with scoped cwd
    const execRes = await callTool(editToken.bearerToken, "node_exec", {
      command: "pwd && ls index.ts",
      cwd: "apps",
    });
    assert.equal(execRes.isError, false);
    assert.equal(execRes.data.exitCode, 0);
    assert.match(execRes.data.output, /apps/);
    assert.match(execRes.data.output, /index\.ts/);

    // Plan mode guard
    const planToken = nodeMcp.registerTurnToken({
      sessionId: "sess-1",
      turnId: "turn-plan",
      nodeId: "e2e-pc",
      nodeName: "Workstation Pro",
      projectPath: "",
      permissionMode: "plan",
    });
    const planTools = await callMcp(planToken.bearerToken, "tools/list");
    assert.equal(planTools.result.tools.length, 10);
    const planToolNames = planTools.result.tools.map((t) => t.name);
    assert.ok(planToolNames.includes("node_git_status"));
    assert.ok(planToolNames.includes("node_git_diff"));
    assert.ok(planToolNames.includes("node_git_log"));
    assert.ok(!planToolNames.includes("node_exec"));
    const planWrite = await callTool(planToken.bearerToken, "node_write", {
      path: "apps/blocked.txt",
      content: "nope",
    });
    assert.equal(planWrite.isError, true);
    assert.match(planWrite.text, /plan mode/);
    nodeMcp.disposeAll();

    // Exec AbortSignal cancels running process cleanly
    const abortCtrl = new AbortController();
    const t0 = Date.now();
    const execP = sf.exec("e2e-pc", "sleep 10", "", 15_000, abortCtrl.signal);
    setTimeout(() => abortCtrl.abort(), 150);
    await assert.rejects(execP, (err) => err instanceof NodeAbortedError);
    assert.ok(Date.now() - t0 < 4000, "aborted exec should settle promptly");

    // Interactive shell stream (/tunnel/client-shell) with dir scoping
    const shellWs = await sf.openShellStream("e2e-pc", { cols: 80, rows: 24, dir: "apps" });
    const shellOutput = await new Promise((resolve, reject) => {
      const chunks = [];
      const timer = setTimeout(() => {
        try {
          shellWs.terminate();
        } catch {
          // ignore
        }
        reject(new Error("Timed out waiting for interactive shell output"));
      }, 6000);
      shellWs.on("message", (raw) => {
        chunks.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
      });
      shellWs.on("close", () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      shellWs.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      shellWs.send(Buffer.from("pwd && echo __SHELL_OK__\nexit\n", "utf8"), { binary: true });
    });
    assert.match(shellOutput, /apps/);
    assert.match(shellOutput, /__SHELL_OK__/);

    // Remote Git UI E2E (git-status, git-log, git-diff, non-git dir, traversal guard)
    const gitRepoDir = path.join(agentRoot, "git-repo");
    fs.mkdirSync(gitRepoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: gitRepoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitRepoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(gitRepoDir, "hello.txt"), "hello v1\n", "utf8");
    execFileSync("git", ["add", "hello.txt"], { cwd: gitRepoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: initial commit"], { cwd: gitRepoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(gitRepoDir, "hello.txt"), "hello v2\n", "utf8");
    fs.writeFileSync(path.join(gitRepoDir, "new.txt"), "untracked\n", "utf8");

    const nonGitStatus = await getNodeGitStatus(sf, "e2e-pc", "apps");
    assert.equal(nonGitStatus.isGitRepo, false);
    assert.deepEqual(nonGitStatus.entries, []);

    const gitStatus = await getNodeGitStatus(sf, "e2e-pc", "git-repo");
    assert.equal(gitStatus.isGitRepo, true);
    assert.ok(gitStatus.branch && gitStatus.branch.length > 0);
    assert.ok(gitStatus.entries.some((e) => e.path === "hello.txt" && e.status.includes("M")));
    assert.ok(gitStatus.entries.some((e) => e.path === "new.txt" && e.status === "??"));

    const gitLog = await getNodeGitLog(sf, "e2e-pc", "git-repo", 20);
    assert.equal(gitLog.isGitRepo, true);
    assert.equal(gitLog.commits.length, 1);
    assert.equal(gitLog.commits[0].subject, "feat: initial commit");
    assert.equal(gitLog.commits[0].authorName, "Test User");

    const gitDiff = await getNodeGitFileOriginal(sf, "e2e-pc", "git-repo", "hello.txt");
    assert.equal(gitDiff.original, "hello v1\n");
    assert.match(gitDiff.diff, /-hello v1/);
    assert.match(gitDiff.diff, /\+hello v2/);

    await assert.rejects(
      getNodeGitFileOriginal(sf, "e2e-pc", "git-repo", "../secret.txt"),
      (err) => err instanceof PathSecurityError,
    );

    // Remote Background Task + TaskMcpServer over SfClient.openExecStream
    const taskStateDir = path.join(tmp, "tasks-state");
    fs.mkdirSync(taskStateDir, { recursive: true });
    taskDb = openStudioDatabase(path.join(tmp, "tasks.db"));
    const taskRepo = new StudioRepository(taskDb);
    const taskProj = taskRepo.createProject({ path: "git-repo", name: "GitRepo", nodeId: "e2e-pc" });
    const scratchDir = path.join(tmp, "scratch-sess");
    fs.mkdirSync(scratchDir, { recursive: true });
    const taskSess = taskRepo.createSession({
      id: "sess-remote-task",
      kind: "project",
      projectId: taskProj.id,
      workDir: scratchDir,
      isScratch: true,
      nodeId: "e2e-pc",
      title: "Remote Task E2E",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
    });

    const finishedEvents = [];
    taskManager = new BackgroundTaskManager({
      repo: taskRepo,
      tasksRoot: taskStateDir,
      sfClient: sf,
      callbacks: {
        onTaskFinished: (summary, tail) => finishedEvents.push({ summary, tail }),
      },
    });
    const scheduleManager = new ScheduleManager({ repo: taskRepo });
    let taskMcpPort = 0;
    const taskMcp = new TaskMcpServer({
      portProvider: () => taskMcpPort,
      taskManager,
      scheduleManager,
    });
    const taskMcpApp = new Hono();
    taskMcpApp.all("/internal/mcp", (c) => taskMcp.handleRequest(c));
    taskMcpHttpServer = http.createServer(getRequestListener(taskMcpApp.fetch));
    await new Promise((resolve) => taskMcpHttpServer.listen(0, "127.0.0.1", resolve));
    taskMcpPort = taskMcpHttpServer.address().port;

    const taskToken = taskMcp.registerTurnToken({
      sessionId: taskSess.id,
      turnId: "turn-task-1",
      workDir: scratchDir,
      permissionMode: "acceptEdits",
      nodeId: "e2e-pc",
      nodeProjectPath: "git-repo",
    });

    const callTaskTool = async (name, args) => {
      const res = await fetch(taskToken.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${taskToken.bearerToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      assert.equal(res.status, 200);
      const rpc = await res.json();
      const text = rpc.result?.content?.[0]?.text ?? "";
      return {
        isError: Boolean(rpc.result?.isError),
        text,
        data: rpc.result?.isError ? null : JSON.parse(text),
      };
    };

    const bgStart = await callTaskTool("run_background_command", {
      command: "pwd && echo READY && read line && echo GOT:$line",
      summary: "Remote interactive echo",
      wakeOnPattern: "READY",
      waitMsBeforeAsync: 5000,
    });
    assert.equal(bgStart.isError, false);
    assert.equal(bgStart.data.backgrounded, true);
    assert.equal(bgStart.data.patternMatched, true);

    const stdinRes = await callTaskTool("manage_task", {
      action: "send_input",
      taskId: bgStart.data.taskId,
      input: "pure-hub-ok\n",
    });
    assert.equal(stdinRes.isError, false);

    await waitUntilAsync(() => finishedEvents.length === 1, 8000);
    assert.equal(finishedEvents[0].summary.status, "completed");
    assert.equal(finishedEvents[0].summary.exitCode, 0);

    const statusRes = await callTaskTool("manage_task", {
      action: "status",
      taskId: bgStart.data.taskId,
    });
    assert.equal(statusRes.isError, false);
    assert.match(statusRes.data.output, /git-repo/);
    assert.match(statusRes.data.output, /GOT:pure-hub-ok/);

    // Remote task kill (ExecFrameCancel)
    const sleepTask = await callTaskTool("run_background_command", {
      command: "sleep 30",
      summary: "Sleep daemon",
      isDaemon: true,
      waitMsBeforeAsync: 500,
    });
    assert.equal(sleepTask.isError, false);
    assert.equal(sleepTask.data.backgrounded, true);

    const killRes = await callTaskTool("manage_task", {
      action: "kill",
      taskId: sleepTask.data.taskId,
    });
    assert.equal(killRes.isError, false);
    assert.equal(killRes.data.task.status, "killed");

    scheduleManager.shutdownAll();
    taskMcp.disposeAll();

    // Delete node
    await sf.deleteNode("e2e-pc");
    const afterDelete = await sf.listNodes();
    assert.equal(afterDelete.nodes.some((n) => n.id === "e2e-pc"), false);
  } finally {
    await taskManager?.shutdownAll(500);
    if (taskDb) closeStudioDatabase(taskDb);
    sf?.dispose();
    sfWithCf?.dispose();
    await stopChild(agentProc);
    await stopChild(hubProc);
    if (mcpHttpServer) {
      mcpHttpServer.closeAllConnections?.();
      await new Promise((resolve) => mcpHttpServer.close(() => resolve()));
    }
    if (taskMcpHttpServer) {
      taskMcpHttpServer.closeAllConnections?.();
      await new Promise((resolve) => taskMcpHttpServer.close(() => resolve()));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("LogStore.recordToolResult scopes reused toolCallId (item_0) by turnId without clobbering prior turns", async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-logstore-"));
  const store = new LogStore({ logsDir, redactContext: { getExactSecrets: () => [] } });
  try {
    store.recordToolCall({
      sessionId: "sess-1",
      turnId: "turn-1",
      toolCallId: "item_0",
      toolName: "studio_node:node_exec",
      input: { command: "echo one" },
      startedAt: 1000,
    });
    store.recordToolResult({
      sessionId: "sess-1",
      turnId: "turn-1",
      toolCallId: "item_0",
      output: "turn1-ok",
      finishedAt: 1500,
    });

    store.recordToolCall({
      sessionId: "sess-1",
      turnId: "turn-2",
      toolCallId: "item_0",
      toolName: "studio_node:node_exec",
      input: { command: "echo two" },
      startedAt: 50_000,
    });
    store.recordToolResult({
      sessionId: "sess-1",
      turnId: "turn-2",
      toolCallId: "item_0",
      output: "turn2-ok",
      finishedAt: 50_250,
    });
    store.recordToolResult({
      sessionId: "sess-1",
      turnId: "turn-2",
      toolCallId: "item_0",
      output: "turn2-full",
      preferFullOverride: true,
    });

    store.recordToolCall({
      sessionId: "sess-1",
      turnId: "turn-3",
      toolCallId: "item_0",
      toolName: "studio_node:node_exec",
      input: { command: "echo three" },
      startedAt: 60_000,
    });
    // Repeated recordToolCall for the same (turnId, toolCallId) updates input without inserting a duplicate row
    store.recordToolCall({
      sessionId: "sess-1",
      turnId: "turn-3",
      toolCallId: "item_0",
      toolName: "studio_node:node_exec",
      input: { command: "echo three updated" },
      startedAt: 60_050,
    });
    store.recordToolResult({
      toolCallId: "item_0",
      output: "turn3-latest",
      finishedAt: 60_100,
    });

    await store.drainPendingWrites();
    await store.close();

    const ro = new DatabaseSync(store.dbPath, { readOnly: true });
    const rows = ro
      .prepare(
        "SELECT turn_id, duration_ms, input_preview, output_preview FROM tool_executions WHERE session_id = ? ORDER BY started_at ASC",
      )
      .all("sess-1");
    ro.close();

    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((r) => ({
        turn_id: r.turn_id,
        duration_ms: Number(r.duration_ms),
        output_preview: r.output_preview,
      })),
      [
        { turn_id: "turn-1", duration_ms: 500, output_preview: "turn1-ok" },
        { turn_id: "turn-2", duration_ms: 250, output_preview: "turn2-full" },
        { turn_id: "turn-3", duration_ms: 100, output_preview: "turn3-latest" },
      ],
    );
    assert.match(rows[2].input_preview, /echo three updated/);
  } finally {
    await store.close();
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test("TaskMcpServer & NodeMcpServer tools/list advertise exact node OS & shell", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-mcp-schema-"));
  const db = openStudioDatabase(path.join(tmp, "studio.db"));
  const repo = new StudioRepository(db);
  const sf = new SfClient({ url: "http://127.0.0.1:9", token: "dummy" });
  const tm = new BackgroundTaskManager({ repo, tasksRoot: path.join(tmp, "tasks"), sfClient: sf });
  const sm = new ScheduleManager({ repo });
  const taskMcp = new TaskMcpServer({ portProvider: () => 4310, taskManager: tm, scheduleManager: sm });
  const nodeMcp = new NodeMcpServer({ portProvider: () => 4310, sf });
  const app = new Hono();
  app.all("/internal/mcp", (c) => taskMcp.handleRequest(c));
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;

  try {
    const fetchTools = async (pathname, bearer) => {
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      return data.result.tools;
    };

    const winTask = taskMcp.registerTurnToken({
      sessionId: "s-win",
      turnId: "t-win",
      workDir: tmp,
      permissionMode: "acceptEdits",
      nodeId: "desktop-1",
      nodeName: "DESKTOP-WIN",
      nodePlatform: "windows/amd64",
      nodeProjectPath: "apps/demo",
    });
    const winTaskTools = await fetchTools("/internal/mcp", winTask.bearerToken);
    const winRun = winTaskTools.find((t) => t.name === "run_background_command");
    assert.match(winRun.description, /DESKTOP-WIN.*windows\/amd64/);
    assert.match(winRun.description, /powershell\.exe/);
    assert.match(winRun.inputSchema.properties.command.description, /PowerShell command.*DESKTOP-WIN/);
    assert.match(winRun.inputSchema.properties.cwd.description, /apps\/demo/);

    const winNode = nodeMcp.registerTurnToken({
      sessionId: "s-win",
      turnId: "t-win",
      nodeId: "desktop-1",
      nodeName: "DESKTOP-WIN",
      nodePlatform: "windows/amd64",
      permissionMode: "acceptEdits",
    });
    const winNodeTools = await fetchTools("/internal/node-mcp", winNode.bearerToken);
    const winExec = winNodeTools.find((t) => t.name === "node_exec");
    assert.match(winExec.description, /DESKTOP-WIN.*powershell\.exe/);
    assert.match(winExec.description, /UTF-8/);
    const winRead = winNodeTools.find((t) => t.name === "node_read");
    const winGrep = winNodeTools.find((t) => t.name === "node_grep");
    const winEdit = winNodeTools.find((t) => t.name === "node_edit");
    const winReadImg = winNodeTools.find((t) => t.name === "node_read_image");
    assert.match(winRead.description, /D:\/Projects/);
    assert.match(winGrep.description, /D:\/Projects/);
    assert.match(winEdit.description, /node_edit_batch/);
    assert.ok(winReadImg);

    const linuxTask = taskMcp.registerTurnToken({
      sessionId: "s-lin",
      turnId: "t-lin",
      workDir: tmp,
      permissionMode: "acceptEdits",
      nodeId: "vps-1",
      nodeName: "VPS-Ubuntu",
      nodePlatform: "linux/amd64",
    });
    const linuxTaskTools = await fetchTools("/internal/mcp", linuxTask.bearerToken);
    const linuxRun = linuxTaskTools.find((t) => t.name === "run_background_command");
    assert.match(linuxRun.description, /VPS-Ubuntu.*linux\/amd64.*via bash/);
    assert.match(linuxRun.inputSchema.properties.command.description, /Bash command.*VPS-Ubuntu/);
  } finally {
    taskMcp.disposeAll();
    nodeMcp.disposeAll();
    sf.dispose();
    sm.shutdownAll();
    await tm.shutdownAll(500);
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    closeStudioDatabase(db);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("migrateLocalWorkspaceToNode migrates local projects/sessions to nodeId idempotently", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-purehub-mig-"));
  const convRoot = path.join(tmp, "conversations");
  fs.mkdirSync(convRoot, { recursive: true });
  const db = openStudioDatabase(path.join(tmp, "studio.db"));
  try {
    const repo = new StudioRepository(db);
    const p1 = repo.createProject({ path: "/home/admin/token-studio", name: "token-studio" });
    const p2 = repo.createProject({ path: "/home/admin/realx/prod/BDS", name: "BDS" });
    const pDupLocal = repo.createProject({ path: "/home/admin/thali-auto", name: "thali-local" });
    const pDupRemote = repo.createProject({
      path: "thali-auto",
      name: "thali-auto",
      nodeId: "vps-1",
    });
    const pOutside = repo.createProject({ path: "/opt/outside", name: "outside" });

    repo.createSession({
      id: "s-proj-1",
      kind: "project",
      projectId: p1.id,
      workDir: p1.path,
      isScratch: false,
      title: "P1 chat",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
    });
    repo.createSession({
      id: "s-proj-2",
      kind: "project",
      projectId: p2.id,
      workDir: p2.path,
      isScratch: false,
      title: "P2 chat",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
    });
    repo.createSession({
      id: "s-dup",
      kind: "project",
      projectId: pDupLocal.id,
      workDir: pDupLocal.path,
      isScratch: false,
      title: "Dup chat",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
    });
    repo.createSession({
      id: "s-outside",
      kind: "project",
      projectId: pOutside.id,
      workDir: pOutside.path,
      isScratch: false,
      title: "Outside chat",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
    });
    repo.createSession({
      id: "s-conv",
      kind: "conversation",
      projectId: null,
      workDir: "/tmp/local-conv",
      isScratch: false,
      title: "Local conv",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
    });

    const res1 = migrateLocalWorkspaceToNode(db, {
      targetNodeId: "vps-1",
      localFsRoot: "/home/admin",
      conversationsRoot: convRoot,
    });
    assert.equal(res1.projectsMigrated, 2);
    assert.equal(res1.projectsMerged, 1);
    assert.equal(res1.sessionsMigrated, 4);
    assert.equal(res1.skippedProjects.length, 1);
    assert.equal(res1.skippedProjects[0].id, pOutside.id);

    const migP1 = repo.getProject(p1.id);
    assert.equal(migP1?.nodeId, "vps-1");
    assert.equal(migP1?.path, "token-studio");
    const migP2 = repo.getProject(p2.id);
    assert.equal(migP2?.nodeId, "vps-1");
    assert.equal(migP2?.path, "realx/prod/BDS");
    assert.equal(repo.getProject(pDupLocal.id), null);

    const sDup = repo.getSession("s-dup");
    assert.equal(sDup?.projectId, pDupRemote.id);
    assert.equal(sDup?.nodeId, "vps-1");
    assert.equal(sDup?.isScratch, true);
    assert.equal(sDup?.workDir, path.join(convRoot, "s-dup"));
    assert.equal(sDup?.workDirExists, true);

    const sConv = repo.getSession("s-conv");
    assert.equal(sConv?.nodeId, "vps-1");
    assert.equal(sConv?.workDir, path.join(convRoot, "s-conv"));

    const sOut = repo.getSession("s-outside");
    assert.equal(sOut?.nodeId, null);

    // Second run is idempotent for everything already migrated
    const res2 = migrateLocalWorkspaceToNode(db, {
      targetNodeId: "vps-1",
      localFsRoot: "/home/admin",
      conversationsRoot: convRoot,
    });
    assert.equal(res2.projectsMigrated, 0);
    assert.equal(res2.projectsMerged, 0);
    assert.equal(res2.sessionsMigrated, 0);
    assert.equal(res2.skippedProjects.length, 1);
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("redactValue resolves getExactSecrets once per root call across nested structures", () => {
  let calls = 0;
  const ctx = {
    getExactSecrets: () => {
      calls += 1;
      return [{ value: "my-ultra-secret-value", mask: "[MASKED_SECRET]" }];
    },
  };

  const payload = {
    a: "prefix my-ultra-secret-value suffix",
    b: ["one", "two my-ultra-secret-value", { c: "three my-ultra-secret-value" }],
    d: { e: { f: "clean string", g: "another my-ultra-secret-value" } },
  };
  const redacted = redactValue(payload, ctx);
  assert.equal(calls, 1);
  assert.equal(redacted.a, "prefix [MASKED_SECRET] suffix");
  assert.equal(redacted.b[1], "two [MASKED_SECRET]");
  assert.equal(redacted.b[2].c, "three [MASKED_SECRET]");
  assert.equal(redacted.d.e.g, "another [MASKED_SECRET]");
});

test("parsePorcelainStatusWithBranch parses branch headers, CRLF, renames, and staged status", () => {
  const normal = parsePorcelainStatusWithBranch(
    "## main...origin/main [ahead 2]\r\nM  src/a.ts\r\n M src/b.ts\r\nR  old.ts -> new.ts\r\n?? untracked.txt\r\n",
  );
  assert.equal(normal.branch, "main");
  assert.equal(normal.entries.length, 4);
  assert.deepEqual(normal.entries[0], { path: "src/a.ts", status: "M", staged: true });
  assert.deepEqual(normal.entries[1], { path: "src/b.ts", status: "M", staged: false });
  assert.deepEqual(normal.entries[2], { path: "new.ts", status: "R", staged: true });
  assert.deepEqual(normal.entries[3], { path: "untracked.txt", status: "??", staged: false });

  const unborn = parsePorcelainStatusWithBranch("## No commits yet on feat/init\n?? README.md\n");
  assert.equal(unborn.branch, "feat/init");
  assert.equal(unborn.entries.length, 1);

  const detached = parsePorcelainStatusWithBranch("## HEAD (no branch)\n");
  assert.equal(detached.branch, "HEAD");
  assert.equal(detached.entries.length, 0);
});


test("NodeMcpServer node_read_image persists attachment, checks magic bytes, and respects vision flags", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-node-img-"));
  const attachmentsRoot = path.join(tmp, "attachments");
  const validPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const validJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const svgFake = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>", "utf8");

  const files = new Map([
    ["screens/shot.png", validPng],
    ["screens/photo.bin", validJpg],
    ["screens/evil.png", svgFake],
  ]);

  let lastReadAllowBinary = null;
  const fakeSf = {
    async fsRequest(_nodeId, req) {
      if (req.op === "read") {
        lastReadAllowBinary = Boolean(req.allow_binary);
        const b = files.get(req.path);
        if (!b) return { id: "1", ok: false, error: `ENOENT: ${req.path}` };
        return { id: "1", ok: true, content_b64: b.toString("base64"), size: b.length, mtime_ms: 1 };
      }
      return { id: "1", ok: false, error: "unsupported" };
    },
  };

  let mcpPort = 0;
  const nodeMcp = new NodeMcpServer({
    portProvider: () => mcpPort,
    sf: fakeSf,
    attachmentsDirResolver: (sessionId) => {
      const dir = path.join(attachmentsRoot, sessionId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    },
  });
  const app = new Hono();
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  mcpPort = srv.address().port;

  try {
    const callMcp = async (bearer, method, params) => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/internal/node-mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };
    const callTool = async (bearer, name, args) => {
      const rpc = await callMcp(bearer, "tools/call", { name, arguments: args });
      return rpc.result;
    };

    const tokVision = nodeMcp.registerTurnToken({
      sessionId: "sess-img",
      turnId: "t1",
      nodeId: "n1",
      nodeName: "PC",
      permissionMode: "acceptEdits",
      modelSupportsVision: true,
    });

    // 1. Valid PNG returns text metadata + MCP image block and writes attachment
    const pngRes = await callTool(tokVision.bearerToken, "node_read_image", {
      path: "screens/shot.png",
      caption: "Login [v2]\nScreen",
    });
    assert.equal(pngRes.isError, false);
    assert.equal(lastReadAllowBinary, true);
    assert.equal(pngRes.content.length, 2);
    assert.equal(pngRes.content[0].type, "text");
    assert.equal(pngRes.content[1].type, "image");
    assert.equal(pngRes.content[1].mimeType, "image/png");
    assert.equal(pngRes.content[1].data, validPng.toString("base64"));
    const meta = JSON.parse(pngRes.content[0].text);
    assert.equal(meta.mimeType, "image/png");
    assert.equal(meta.visionIncluded, true);
    assert.match(meta.url, /^\/api\/sessions\/sess-img\/attachments\/[0-9a-f]{8}-shot\.png$/);
    assert.equal(meta.markdown, `![Login v2 Screen](${meta.url})`);
    const storedFile = path.join(attachmentsRoot, "sess-img", meta.url.split("/").pop());
    assert.equal(Buffer.compare(fs.readFileSync(storedFile), validPng), 0);

    // 2. JPEG magic bytes with misleading .bin extension appends .jpg for safe MIME serving
    const jpgRes = await callTool(tokVision.bearerToken, "node_read_image", {
      path: "screens/photo.bin",
      includeImage: false,
    });
    assert.equal(jpgRes.isError, false);
    assert.equal(jpgRes.content.length, 1);
    const jpgMeta = JSON.parse(jpgRes.content[0].text);
    assert.equal(jpgMeta.mimeType, "image/jpeg");
    assert.equal(jpgMeta.visionIncluded, false);
    assert.match(jpgMeta.url, /\.jpg$/);

    // 3. Rejects non-image / SVG disguised as PNG
    const svgRes = await callTool(tokVision.bearerToken, "node_read_image", { path: "screens/evil.png" });
    assert.equal(svgRes.isError, true);
    assert.match(svgRes.content[0].text, /Unsupported or invalid image file/);

    // 4. node_read on .png hints node_read_image
    const readPngErr = await callTool(tokVision.bearerToken, "node_read", { path: "screens/shot.png" });
    assert.equal(readPngErr.isError, true);
    assert.match(readPngErr.content[0].text, /Use node_read_image/);

    // 5. Non-vision model suppresses inline MCP image block even when includeImage not set
    const tokNoVision = nodeMcp.registerTurnToken({
      sessionId: "sess-img",
      turnId: "t2",
      nodeId: "n1",
      nodeName: "PC",
      permissionMode: "plan",
      modelSupportsVision: false,
    });
    const noVisRes = await callTool(tokNoVision.bearerToken, "node_read_image", { path: "screens/shot.png" });
    assert.equal(noVisRes.isError, false);
    assert.equal(noVisRes.content.length, 1);
    assert.equal(JSON.parse(noVisRes.content[0].text).visionIncluded, false);
  } finally {
    nodeMcp.disposeAll();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("NodeMcpServer node_push_attachment lists, pushes binary <=10MB, hints legacy sf, and enforces security", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-node-push-"));
  const attachmentsRoot = path.join(tmp, "attachments");
  const sessionDir = path.join(attachmentsRoot, "sess-push");
  const outsideFile = path.join(tmp, "secret.txt");
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(outsideFile, "top-secret", "utf8");

  const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02, 0xff]);
  const big5Mb = Buffer.alloc(5 * 1024 * 1024, 0xab);
  big5Mb[0] = 0x00;
  const over10Mb = Buffer.alloc(10 * 1024 * 1024 + 1, 0xcd);

  const storedOld = "11111111-banve.pdf";
  const storedNew = "22222222-banve.pdf";
  const storedBig = "33333333-big.bin";
  const storedHuge = "44444444-huge.bin";
  fs.writeFileSync(path.join(sessionDir, storedOld), Buffer.from("older"));
  fs.utimesSync(path.join(sessionDir, storedOld), new Date(1000), new Date(1000));
  fs.writeFileSync(path.join(sessionDir, storedNew), pdfBytes);
  fs.utimesSync(path.join(sessionDir, storedNew), new Date(2000), new Date(2000));
  fs.writeFileSync(path.join(sessionDir, storedBig), big5Mb);
  fs.utimesSync(path.join(sessionDir, storedBig), new Date(3000), new Date(3000));
  fs.writeFileSync(path.join(sessionDir, storedHuge), over10Mb);
  fs.utimesSync(path.join(sessionDir, storedHuge), new Date(4000), new Date(4000));
  try {
    fs.symlinkSync(outsideFile, path.join(sessionDir, "55555555-leak.txt"));
  } catch {
    // ignore if symlinks unavailable
  }

  let rejectLargeAsLegacy = false;
  const writes = [];
  const fakeSf = {
    async fsRequest(_nodeId, req) {
      if (req.op !== "write") return { id: "1", ok: false, error: "unsupported" };
      const buf = Buffer.from(req.content_b64 ?? "", "base64");
      if (rejectLargeAsLegacy && buf.length > 4 * 1024 * 1024) {
        return { id: "1", ok: false, error: "content exceeds 4194304 bytes limit" };
      }
      writes.push({ path: req.path, includeDiff: req.include_diff, bytes: buf });
      return {
        id: "1",
        ok: true,
        size: buf.length,
        sha256: crypto.createHash("sha256").update(buf).digest("hex"),
        abs_path: req.path.startsWith("/") ? req.path : `C:/Work/${req.path}`,
      };
    },
  };

  let mcpPort = 0;
  const nodeMcp = new NodeMcpServer({
    portProvider: () => mcpPort,
    sf: fakeSf,
    attachmentsDirResolver: (sessionId) => path.join(attachmentsRoot, sessionId),
  });
  const app = new Hono();
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  mcpPort = srv.address().port;

  try {
    const callMcp = async (bearer, method, params) => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/internal/node-mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };
    const callTool = async (bearer, name, args) => {
      const rpc = await callMcp(bearer, "tools/call", { name, arguments: args });
      return rpc.result;
    };

    const tokLinux = nodeMcp.registerTurnToken({
      sessionId: "sess-push",
      turnId: "t1",
      nodeId: "n-linux",
      nodeName: "LinuxBox",
      nodePlatform: "linux/amd64",
      projectPath: "repo",
      permissionMode: "acceptEdits",
    });

    // 1. Listing via list:true and empty args returns newest-first and excludes escaping symlinks
    const listRes = await callTool(tokLinux.bearerToken, "node_push_attachment", { list: true });
    assert.equal(listRes.isError, false);
    const listData = JSON.parse(listRes.content[0].text);
    assert.equal(listData.count, 4);
    assert.deepEqual(
      listData.attachments.map((x) => x.storedName),
      [storedHuge, storedBig, storedNew, storedOld],
    );
    const emptyRes = await callTool(tokLinux.bearerToken, "node_push_attachment", {});
    assert.equal(emptyRes.isError, false);
    assert.equal(JSON.parse(emptyRes.content[0].text).count, 4);

    // 2. Push by original filename picks newest match (storedNew) and defaults to /tmp/studio-attachments/...
    const pushByName = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: "banve.pdf",
    });
    assert.equal(pushByName.isError, false);
    const pushNameMeta = JSON.parse(pushByName.content[0].text);
    assert.equal(pushNameMeta.attachment, storedNew);
    assert.equal(pushNameMeta.path, "/tmp/studio-attachments/banve.pdf");
    assert.equal(pushNameMeta.absPath, "/tmp/studio-attachments/banve.pdf");
    assert.equal(Buffer.compare(writes[0].bytes, pdfBytes), 0);
    assert.equal(writes[0].includeDiff, undefined);

    // 3. Push older one explicitly by storedName
    const pushByStored = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: storedOld,
      destPath: "/tmp/custom.pdf",
    });
    assert.equal(pushByStored.isError, false);
    assert.equal(JSON.parse(pushByStored.content[0].text).attachment, storedOld);
    assert.equal(writes[1].path, "/tmp/custom.pdf");

    // 4. Push 5 MiB binary succeeds and returns absPath; legacy sf error includes v1.5.3 upgrade hint
    const push5Mb = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: "big.bin",
    });
    assert.equal(push5Mb.isError, false);
    assert.equal(JSON.parse(push5Mb.content[0].text).size, big5Mb.length);
    assert.equal(Buffer.compare(writes[2].bytes, big5Mb), 0);

    rejectLargeAsLegacy = true;
    const legacyFail = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: "big.bin",
    });
    assert.equal(legacyFail.isError, true);
    assert.match(legacyFail.content[0].text, /older than v1\.5\.3/);
    rejectLargeAsLegacy = false;

    // 5. Windows node defaults to .studio-attachments/<name> inside project scope
    const tokWin = nodeMcp.registerTurnToken({
      sessionId: "sess-push",
      turnId: "t2",
      nodeId: "n-win",
      nodeName: "WinBox",
      nodePlatform: "windows/amd64",
      projectPath: "D:/Projects/demo",
      permissionMode: "acceptEdits",
    });
    const winPush = await callTool(tokWin.bearerToken, "node_push_attachment", {
      attachment: storedNew,
    });
    assert.equal(winPush.isError, false);
    const winMeta = JSON.parse(winPush.content[0].text);
    assert.equal(winMeta.path, ".studio-attachments/banve.pdf");
    assert.equal(writes[3].path, "D:/Projects/demo/.studio-attachments/banve.pdf");

    // 6. Rejects >10 MiB, missing attachments, path traversal, escaping symlink, and plan mode
    const overErr = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: "huge.bin",
    });
    assert.equal(overErr.isError, true);
    assert.match(overErr.content[0].text, /10 MB/);

    const missingErr = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: "nope.pdf",
    });
    assert.equal(missingErr.isError, true);
    assert.match(missingErr.content[0].text, /Available:/);

    const travAttach = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: "../secret.txt",
    });
    assert.equal(travAttach.isError, true);

    const travDest = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: "banve.pdf",
      destPath: "../outside.pdf",
    });
    assert.equal(travDest.isError, true);

    const leakErr = await callTool(tokLinux.bearerToken, "node_push_attachment", {
      attachment: "leak.txt",
    });
    assert.equal(leakErr.isError, true);

    const tokPlan = nodeMcp.registerTurnToken({
      sessionId: "sess-push",
      turnId: "t3",
      nodeId: "n-linux",
      nodeName: "LinuxBox",
      permissionMode: "plan",
    });
    const planTools = await callMcp(tokPlan.bearerToken, "tools/list");
    assert.equal(planTools.result.tools.some((t) => t.name === "node_push_attachment"), false);
    const planRes = await callTool(tokPlan.bearerToken, "node_push_attachment", {
      attachment: "banve.pdf",
    });
    assert.equal(planRes.isError, true);
    assert.match(planRes.content[0].text, /plan mode/);
  } finally {
    nodeMcp.disposeAll();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function encodeBinaryFrame(type, objOrBuf) {
  const payload = Buffer.isBuffer(objOrBuf)
    ? objOrBuf
    : Buffer.from(JSON.stringify(objOrBuf), "utf8");
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = type;
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}

test("SfClient pools FS WebSocket per node, isolates aborts, and retries stale read-only calls", async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let fsConnections = 0;
  const activeSockets = new Set();

  wss.on("connection", (ws, req) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/tunnel/client-fs") {
      fsConnections += 1;
      activeSockets.add(ws);
      ws.on("close", () => activeSockets.delete(ws));
      let buf = Buffer.alloc(0);
      ws.on("message", (raw) => {
        buf = Buffer.concat([buf, Buffer.isBuffer(raw) ? raw : Buffer.from(raw)]);
        while (buf.length >= 5) {
          const len = buf.readUInt32BE(1);
          if (buf.length < 5 + len) break;
          const payload = buf.subarray(5, 5 + len);
          buf = buf.subarray(5 + len);
          const msg = JSON.parse(payload.toString("utf8"));
          const delayMs = msg.path === "slow.txt" ? 120 : msg.path === "sibling.txt" ? 40 : 5;
          setTimeout(() => {
            if (ws.readyState === ws.OPEN) {
              ws.send(encodeBinaryFrame(0x11, { id: msg.id, ok: true, content_b64: Buffer.from(msg.path ?? "").toString("base64") }));
            }
          }, delayMs).unref();
        }
      });
    }
  });

  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const sf = new SfClient({ url: `http://127.0.0.1:${port}`, token: "tok" });

  try {
    // 1. Sequential + parallel calls reuse a single pooled WebSocket
    const r1 = await sf.fsRequest("n1", { op: "read", path: "one.txt" });
    assert.equal(r1.ok, true);
    const parallel = await Promise.all([
      sf.fsRequest("n1", { op: "read", path: "two.txt" }),
      sf.fsRequest("n1", { op: "read", path: "three.txt" }),
      sf.fsRequest("n1", { op: "read", path: "four.txt" }),
    ]);
    assert.equal(parallel.length, 3);
    assert.equal(fsConnections, 1);

    // 2. Per-request abort rejects only that caller while sibling finishes on the same WebSocket
    const abortCtrl = new AbortController();
    const abortedP = sf.fsRequest("n1", { op: "read", path: "slow.txt" }, 5000, abortCtrl.signal);
    const siblingP = sf.fsRequest("n1", { op: "read", path: "sibling.txt" }, 5000);
    setTimeout(() => abortCtrl.abort(), 15).unref();

    await assert.rejects(abortedP, (err) => err instanceof NodeAbortedError);
    const siblingRes = await siblingP;
    assert.equal(Buffer.from(siblingRes.content_b64, "base64").toString("utf8"), "sibling.txt");
    assert.equal(fsConnections, 1);

    // 3. Stale closed pooled socket triggers single transparent retry for read-only op
    for (const sock of activeSockets) sock.terminate();
    await new Promise((r) => setTimeout(r, 30));
    const recovered = await sf.fsRequest("n1", { op: "read", path: "recovered.txt" }, 5000);
    assert.equal(Buffer.from(recovered.content_b64, "base64").toString("utf8"), "recovered.txt");
    assert.equal(fsConnections, 2);
  } finally {
    sf.dispose();
    for (const sock of activeSockets) sock.terminate();
    wss.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test("NodeMcpServer single-RPC write/edit and fallback on legacy agent", async () => {
  const opsCalled = [];
  let legacyMode = false;
  let stored = "hello world\n";
  const fakeSf = {
    async fsRequest(_nodeId, req) {
      opsCalled.push(req.op);
      if (req.op === "edit") {
        if (legacyMode) {
          return { id: req.id, ok: false, error: "unknown fs op: edit" };
        }
        stored = "hello single-rpc\n";
        return {
          id: req.id,
          ok: true,
          sha256: crypto.createHash("sha256").update(stored).digest("hex"),
          size: stored.length,
          replacements: 1,
          diff: { added: 1, removed: 1, start_line: 1, end_line: 1, hunks: [{ start_line: 1, end_line: 1, added: 1, removed: 1 }] },
        };
      }
      if (req.op === "read") {
        return {
          id: req.id,
          ok: true,
          content_b64: Buffer.from(stored, "utf8").toString("base64"),
          size: stored.length,
          mtime_ms: 1,
        };
      }
      if (req.op === "write") {
        const text = Buffer.from(req.content_b64 ?? "", "base64").toString("utf8");
        stored = text;
        if (!legacyMode && req.include_diff) {
          return {
            id: req.id,
            ok: true,
            created: false,
            sha256: crypto.createHash("sha256").update(text).digest("hex"),
            size: text.length,
            mtime_ms: 2,
            diff: { added: 1, removed: 1, start_line: 1, end_line: 1 },
          };
        }
        return { id: req.id, ok: true, size: text.length, mtime_ms: 2 };
      }
      return { id: req.id, ok: false, error: "unexpected" };
    },
  };

  let mcpPort = 0;
  const nodeMcp = new NodeMcpServer({ portProvider: () => mcpPort, sf: fakeSf });
  const app = new Hono();
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  mcpPort = srv.address().port;

  try {
    const callTool = async (bearer, name, args) => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/internal/node-mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const r = (await res.json()).result;
      return { isError: Boolean(r.isError), data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
    };

    const tokModern = nodeMcp.registerTurnToken({
      sessionId: "s-opt",
      turnId: "t1",
      nodeId: "node-modern",
      nodeName: "Modern",
      permissionMode: "acceptEdits",
    });

    // 1. Modern write uses 1 RPC (no pre-read)
    opsCalled.length = 0;
    const wModern = await callTool(tokModern.bearerToken, "node_write", { path: "a.txt", content: "v2\n" });
    assert.equal(wModern.isError, false);
    assert.deepEqual(opsCalled, ["write"]);
    assert.equal(wModern.data.created, false);
    assert.equal(wModern.data.diff.added, 1);

    // 2. Modern edit uses 1 RPC ("edit")
    opsCalled.length = 0;
    const eModern = await callTool(tokModern.bearerToken, "node_edit", {
      path: "a.txt",
      oldString: "v2",
      newString: "single-rpc",
    });
    assert.equal(eModern.isError, false);
    assert.deepEqual(opsCalled, ["edit"]);
    assert.equal(eModern.data.replacements, 1);

    // 3. Legacy fallback caches unsupported nodeId after first "unknown fs op: edit"
    legacyMode = true;
    stored = "alpha\nbeta\n";
    const tokLegacy = nodeMcp.registerTurnToken({
      sessionId: "s-leg",
      turnId: "t2",
      nodeId: "node-legacy",
      nodeName: "Legacy",
      permissionMode: "acceptEdits",
    });

    opsCalled.length = 0;
    const eLegacy1 = await callTool(tokLegacy.bearerToken, "node_edit", {
      path: "a.txt",
      oldString: "alpha",
      newString: "ALPHA",
    });
    assert.equal(eLegacy1.isError, false);
    assert.deepEqual(opsCalled, ["edit", "read", "write"]);

    opsCalled.length = 0;
    const eLegacy2 = await callTool(tokLegacy.bearerToken, "node_edit", {
      path: "a.txt",
      oldString: "beta",
      newString: "BETA",
    });
    assert.equal(eLegacy2.isError, false);
    assert.deepEqual(opsCalled, ["read", "write"]);

    opsCalled.length = 0;
    const wLegacy = await callTool(tokLegacy.bearerToken, "node_write", {
      path: "b.txt",
      content: "line1\nline2\n",
    });
    assert.equal(wLegacy.isError, false);
    assert.deepEqual(opsCalled, ["write"]);
    assert.equal(wLegacy.data.diff.added, 2);
  } finally {
    nodeMcp.disposeAll();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
  }
});

test("NodeMcpServer edit diagnostics, relaxed schema, alias validation, and node_exec sizing", async () => {
  const { editShape } = await import("../../dist/nodes/edit-diagnostics.js");
  const shaped = editShape({
    path: "secret-path",
    edits: [{ old_string: "secret-val", "/secret/path": "secret-val" }],
  });
  assert.deepEqual(shaped.operations[0]?.unknownFields, { old_string: "string" });
  assert.equal(shaped.operations[0]?.unknownCount, 2);
  assert.doesNotMatch(JSON.stringify(shaped), /secret-path|secret-val|\/secret\/path/);

  const fakeSf = {
    async fsRequest(_nodeId, req) {
      if (req.op === "edit") {
        return {
          id: req.id,
          ok: true,
          sha256: crypto.createHash("sha256").update("ok").digest("hex"),
          size: 2,
          replacements: req.edits?.length ?? 1,
          diff: { added: 1, removed: 1, start_line: 1, end_line: 1, hunks: [] },
        };
      }
      return { id: req.id, ok: false, error: "unexpected" };
    },
  };

  let mcpPort = 0;
  const nodeMcp = new NodeMcpServer({ portProvider: () => mcpPort, sf: fakeSf });
  const app = new Hono();
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  mcpPort = srv.address().port;

  try {
    const callMcp = async (bearer, method, params = {}) => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/internal/node-mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };
    const callTool = async (bearer, name, args) => {
      const params = args === undefined ? { name } : { name, arguments: args };
      const r = (await callMcp(bearer, "tools/call", params)).result;
      return { isError: Boolean(r.isError), text: r.content[0].text };
    };

    const traceEvents = [];
    const tok = nodeMcp.registerTurnToken({
      editTrace: (stage, data) => traceEvents.push({ stage, ...data }),
      sessionId: "s-diag",
      turnId: "t-diag",
      nodeId: "node-diag",
      nodeName: "Diag",
      permissionMode: "acceptEdits",
    });

    // 1. tools/list schemas omit additionalProperties on node_edit & node_edit_batch
    const listed = await callMcp(tok.bearerToken, "tools/list");
    const editSchema = listed.result.tools.find((t) => t.name === "node_edit").inputSchema;
    const batchSchema = listed.result.tools.find((t) => t.name === "node_edit_batch").inputSchema;
    assert.equal(editSchema.additionalProperties, undefined);
    assert.equal(batchSchema.additionalProperties, undefined);
    assert.equal(batchSchema.properties.edits.items.additionalProperties, undefined);

    // 2. Omitted arguments vs {} produce matching fingerprints
    await callTool(tok.bearerToken, "node_edit", undefined);
    await callTool(tok.bearerToken, "node_edit", {});
    const ingressEmpty = traceEvents.filter((e) => e.stage === "ingress");
    assert.equal(ingressEmpty.length, 2);
    assert.equal(ingressEmpty[0].fingerprint, ingressEmpty[1].fingerprint);

    // 3. Benign extra field passes on node_edit & node_edit_batch and logs unknownFields on ingress
    traceEvents.length = 0;
    const extraSingle = await callTool(tok.bearerToken, "node_edit", {
      path: "a.ts",
      oldString: "a",
      newString: "b",
      explanation: "fix typo",
    });
    assert.equal(extraSingle.isError, false);
    assert.deepEqual(traceEvents.find((e) => e.stage === "ingress").root.unknownFields, {
      explanation: "string",
    });
    assert.equal(typeof traceEvents.find((e) => e.stage === "result").elapsedMs, "number");
    assert.equal(traceEvents.find((e) => e.stage === "result").outcome, "success");

    const extraBatch = await callTool(tok.bearerToken, "node_edit_batch", {
      path: "a.ts",
      edits: [{ oldString: "a", newString: "b", explanation: "fix typo" }],
    });
    assert.equal(extraBatch.isError, false);
    assert.deepEqual(traceEvents.filter((e) => e.stage === "ingress").at(-1).operations[0].unknownFields, {
      explanation: "string",
    });

    // 4. edits: null routing on node_edit
    const singleWithNullEdits = await callTool(tok.bearerToken, "node_edit", {
      path: "a.ts",
      oldString: "a",
      newString: "b",
      edits: null,
    });
    assert.equal(singleWithNullEdits.isError, false);
    const onlyNullEdits = await callTool(tok.bearerToken, "node_edit", {
      path: "a.ts",
      edits: null,
    });
    assert.equal(onlyNullEdits.isError, true);
    assert.match(onlyNullEdits.text, /edits:/);

    // 5. Snake_case wrong key names fail with unrecognized keys hint and validation unknownKeys
    traceEvents.length = 0;
    const wrongKeys = await callTool(tok.bearerToken, "node_edit_batch", {
      path: "a.ts",
      edits: [{ old_string: "a", new_string: "b" }],
    });
    assert.equal(wrongKeys.isError, true);
    assert.match(wrongKeys.text, /\(unrecognized keys: .*old_string.*\).*Example:/);
    assert.match(wrongKeys.text, /new_string/);
    assert.deepEqual(traceEvents.find((e) => e.stage === "validation").unknownKeys, [
      "new_string",
      "old_string",
    ]);
    assert.equal(traceEvents.find((e) => e.stage === "result").outcome, "invalid_args");

    // 6. Batch tool with top-level oldString/newString gives clear move hint
    const topLevelBatch = await callTool(tok.bearerToken, "node_edit_batch", {
      path: "a.ts",
      oldString: "a",
      newString: "b",
    });
    assert.equal(topLevelBatch.isError, true);
    assert.match(topLevelBatch.text, /edits: move all operation fields inside edits\[\]/);

    // 7. Incomplete alias yields one alias error without duplicate missing oldString/newString errors
    traceEvents.length = 0;
    const incompleteAlias = await callTool(tok.bearerToken, "node_edit_batch", {
      path: "a.ts",
      edits: [{ target: "a" }],
    });
    assert.equal(incompleteAlias.isError, true);
    assert.match(incompleteAlias.text, /edits\[0\]: use one complete oldString\/newString pair/);
    assert.doesNotMatch(incompleteAlias.text, /edits\[0\]\.(oldString|newString):/);
    assert.equal(traceEvents.find((e) => e.stage === "validation").issues.length, 1);

    // 8. Oversized node_exec command surfaces 20000 char limit instead of "command required"
    const oversizedExec = await callTool(tok.bearerToken, "node_exec", {
      command: "x".repeat(20_001),
    });
    assert.equal(oversizedExec.isError, true);
    assert.match(oversizedExec.text, /20000/);
    assert.doesNotMatch(oversizedExec.text, /command required/);
  } finally {
    nodeMcp.disposeAll();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
  }
});

test("SfClient.openExecStream drains buffered exit frame and surfaces wsCode on unexpected close", async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let mode = "exit-and-close";

  wss.on("connection", (ws) => {
    ws.on("message", () => {
      if (mode === "exit-and-close") {
        const combined = Buffer.concat([
          encodeBinaryFrame(0x03, Buffer.from("out-ok\n", "utf8")),
          encodeBinaryFrame(0x05, Buffer.from(JSON.stringify({ code: 0 }), "utf8")),
        ]);
        ws.send(combined);
        ws.close(1000, "done");
      } else if (mode === "drop-no-exit") {
        ws.send(encodeBinaryFrame(0x03, Buffer.from("partial\n", "utf8")));
        ws.close(1011, "upstream drop");
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const sf = new SfClient({ url: `http://127.0.0.1:${port}`, token: "tok" });

  try {
    // 1. Clean exit frame resolves exitCode=0 with stdout
    const res1 = await new Promise((resolve) => {
      let stdout = "";
      void sf.openExecStream("n1", {
        command: "echo ok",
        onStdout: (c) => { stdout += c.toString("utf8"); },
        onExit: (code, error) => resolve({ code, error, stdout }),
      });
    });
    assert.equal(res1.code, 0);
    assert.equal(res1.error, undefined);
    assert.equal(res1.stdout, "out-ok\n");

    // 2. Unexpected close surfaces wsCode & reason
    mode = "drop-no-exit";
    const res2 = await new Promise((resolve) => {
      void sf.openExecStream("n1", {
        command: "echo partial",
        onExit: (code, error) => resolve({ code, error }),
      });
    });
    assert.equal(res2.code, 1);
    assert.match(res2.error, /Remote exec stream disconnected unexpectedly \(wsCode=1011, reason=upstream drop\)/);
  } finally {
    sf.dispose();
    wss.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test("SfClient evicts silent/zombie FS channel on timeout, recovers read-only calls, and preserves healthy channels", async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let fsConnections = 0;
  const blackholeConnections = new Set();
  const sockets = [];

  wss.on("connection", (ws, req) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/tunnel/client-fs") return;

    const connIdx = ++fsConnections;
    const entry = { connIdx, ws, closed: false };
    sockets.push(entry);
    ws.on("close", () => {
      entry.closed = true;
    });

    let buf = Buffer.alloc(0);
    ws.on("message", (raw) => {
      buf = Buffer.concat([buf, Buffer.isBuffer(raw) ? raw : Buffer.from(raw)]);
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        const payload = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        const msg = JSON.parse(payload.toString("utf8"));
        if (blackholeConnections.has(connIdx)) {
          // Simulate half-open proxy blackhole: WS stays OPEN and auto-pongs, never sends FS_FRAME_RESPONSE.
          continue;
        }
        const delayMs = msg.path === "slow.txt" ? 260 : msg.path === "sibling.txt" ? 15 : 5;
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              encodeBinaryFrame(0x11, {
                id: msg.id,
                ok: true,
                content_b64: Buffer.from(msg.path ?? msg.op ?? "").toString("base64"),
              }),
            );
          }
        }, delayMs).unref();
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const sf = new SfClient({ url: `http://127.0.0.1:${port}`, token: "tok" });

  try {
    // 1. Warm up pooled channel #1
    const warm = await sf.fsRequest("n1", { op: "read", path: "warm.txt" }, 1000);
    assert.equal(warm.ok, true);
    assert.equal(fsConnections, 1);

    // 2. Blackhole reused channel #1 -> silent timeout evicts it and transparent retry succeeds on #2
    blackholeConnections.add(1);
    const rec1 = await sf.fsRequest("n1", { op: "read", path: "recover1.txt" }, 120);
    assert.equal(Buffer.from(rec1.content_b64, "base64").toString("utf8"), "recover1.txt");
    assert.equal(fsConnections, 2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets[0].closed, true);

    // 3. Concurrent read-only requests on blackhole channel #2: both recover quickly on #3
    blackholeConnections.add(2);
    const tStart = Date.now();
    const [fastRes, sibReadRes] = await Promise.all([
      sf.fsRequest("n1", { op: "read", path: "fast.txt" }, 120),
      sf.fsRequest("n1", { op: "read", path: "sibling-read.txt" }, 5000),
    ]);
    assert.equal(Buffer.from(fastRes.content_b64, "base64").toString("utf8"), "fast.txt");
    assert.equal(Buffer.from(sibReadRes.content_b64, "base64").toString("utf8"), "sibling-read.txt");
    assert.ok(Date.now() - tStart < 1500, "sibling read should evict & recover without waiting 5s");
    assert.equal(fsConnections, 3);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets[1].closed, true);

    // 4. Mutating edit on blackhole channel #3 rejects with NodeTimeoutError (no duplicate retry),
    //    yet still evicts #3 so the very next read opens #4 and succeeds.
    blackholeConnections.add(3);
    await assert.rejects(
      sf.fsRequest(
        "n1",
        { op: "edit", path: "file.txt", edits: [{ old_string: "a", new_string: "b" }] },
        120,
      ),
      (err) => err instanceof NodeTimeoutError,
    );
    assert.equal(fsConnections, 3);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets[2].closed, true);

    const afterEdit = await sf.fsRequest("n1", { op: "read", path: "after-edit.txt" }, 1000);
    assert.equal(Buffer.from(afterEdit.content_b64, "base64").toString("utf8"), "after-edit.txt");
    assert.equal(fsConnections, 4);

    // 5. Slow call timing out on healthy channel #4 while sibling succeeds must NOT evict #4
    const slowP = sf.fsRequest("n1", { op: "read", path: "slow.txt" }, 100);
    const healthySibP = sf.fsRequest("n1", { op: "read", path: "sibling.txt" }, 1000);
    const healthySib = await healthySibP;
    assert.equal(Buffer.from(healthySib.content_b64, "base64").toString("utf8"), "sibling.txt");
    await assert.rejects(slowP, (err) => err instanceof NodeTimeoutError);
    assert.equal(fsConnections, 4);
    assert.equal(sockets[3].closed, false);

    // Allow slow.txt server timer to settle before closing
    await new Promise((r) => setTimeout(r, 200));
  } finally {
    sf.dispose();
    for (const entry of sockets) entry.ws.terminate();
    wss.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test("SfClient extends FS read while chunks trickle, evicts stalled partial frames, and keeps post-open budget intact", async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let fsConnections = 0;
  const sockets = [];
  const timers = new Set();

  const schedule = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    timers.add(t);
    return t;
  };

  wss.on("connection", (ws, req) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/tunnel/client-fs") return;

    const nodeId = u.searchParams.get("node_id");
    const connIdx = ++fsConnections;
    const entry = { connIdx, nodeId, ws, closed: false };
    sockets.push(entry);
    ws.on("close", () => {
      entry.closed = true;
    });

    let buf = Buffer.alloc(0);
    ws.on("message", (raw) => {
      buf = Buffer.concat([buf, Buffer.isBuffer(raw) ? raw : Buffer.from(raw)]);
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        const payload = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        const msg = JSON.parse(payload.toString("utf8"));

        if (msg.path === "trickle.png") {
          const bigB64 = Buffer.alloc(6 * 1024, "a").toString("base64");
          const frame = encodeBinaryFrame(0x11, {
            id: msg.id,
            ok: true,
            content_b64: bigB64,
          });
          const numChunks = 8;
          const chunkSize = Math.ceil(frame.length / numChunks);
          for (let i = 0; i < numChunks; i++) {
            const part = frame.subarray(i * chunkSize, (i + 1) * chunkSize);
            schedule(() => {
              if (ws.readyState === ws.OPEN) {
                ws.send(part, { binary: true });
              }
            }, i * 45);
          }
          continue;
        }

        if (msg.path === "stall-partial.png") {
          const bigB64 = Buffer.alloc(6 * 1024, "b").toString("base64");
          const frame = encodeBinaryFrame(0x11, {
            id: msg.id,
            ok: true,
            content_b64: bigB64,
          });
          // Send only header + first slice so FrameBuffer holds an incomplete frame, then stall.
          if (ws.readyState === ws.OPEN) {
            ws.send(frame.subarray(0, 512), { binary: true });
          }
          continue;
        }

        const delayMs = msg.path === "slow-open.txt" ? 70 : 5;
        schedule(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              encodeBinaryFrame(0x11, {
                id: msg.id,
                ok: true,
                content_b64: Buffer.from(msg.path ?? msg.op ?? "").toString("base64"),
              }),
            );
          }
        }, delayMs);
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const upgradeDelayMs = u.searchParams.get("node_id") === "n3-slow-open" ? 100 : 0;
    if (upgradeDelayMs > 0) {
      schedule(() => {
        if (!socket.destroyed) {
          wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
        }
      }, upgradeDelayMs);
    } else {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const sf = new SfClient({ url: `http://127.0.0.1:${port}`, token: "tok" });

  try {
    // 1. Active chunked large response (~315ms total over 8 chunks) outlives timeoutMs=140ms without evicting.
    const trickle = await sf.fsRequest("n1-trickle", { op: "read", path: "trickle.png" }, 140);
    assert.equal(trickle.ok, true);
    assert.equal(Buffer.from(trickle.content_b64, "base64").length, 6 * 1024);
    assert.equal(fsConnections, 1);

    // 2. Stalled partial frame on fresh channel times out ~120ms after last chunk, evicts WS, and next call recovers.
    const tStallStart = Date.now();
    await assert.rejects(
      sf.fsRequest("n2-stall", { op: "read", path: "stall-partial.png" }, 120),
      (err) => err instanceof NodeTimeoutError,
    );
    const stallElapsed = Date.now() - tStallStart;
    assert.ok(stallElapsed >= 100 && stallElapsed < 1000, `expected ~120ms stall timeout, got ${stallElapsed}ms`);
    assert.equal(fsConnections, 2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets[1].closed, true);

    const recovered = await sf.fsRequest("n2-stall", { op: "read", path: "after-stall.txt" }, 1000);
    assert.equal(Buffer.from(recovered.content_b64, "base64").toString("utf8"), "after-stall.txt");
    assert.equal(fsConnections, 3);

    // 3. Slow WS upgrade handshake (100ms) + read response (70ms) = 170ms > timeoutMs=120ms still succeeds.
    const slowOpen = await sf.fsRequest("n3-slow-open", { op: "read", path: "slow-open.txt" }, 120);
    assert.equal(Buffer.from(slowOpen.content_b64, "base64").toString("utf8"), "slow-open.txt");
    assert.equal(fsConnections, 4);
  } finally {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    sf.dispose();
    for (const entry of sockets) entry.ws.terminate();
    wss.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test("NodeMcpServer node_pull_attachment pulls files <=10MB, works in plan mode, hints legacy sf, and enforces safe download headers", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-node-pull-"));
  const attachmentsRoot = path.join(tmp, "attachments");
  const htmlBytes = Buffer.from("<!doctype html><html><body><h1>Baseline MDM</h1></body></html>", "utf8");
  const bin5Mb = Buffer.alloc(5 * 1024 * 1024, 0xcd);
  bin5Mb[0] = 0x50;
  bin5Mb[1] = 0x4b; // PK zip header
  bin5Mb[2] = 0x03;
  bin5Mb[3] = 0x04;
  bin5Mb[4] = 0x00;
  const over10Mb = Buffer.alloc(10 * 1024 * 1024 + 1, 0xef);

  let readMode = "normal";
  const readCalls = [];
  const fakeSf = {
    async fsRequest(_nodeId, req) {
      readCalls.push({ op: req.op, path: req.path, allowBinary: req.allow_binary });
      if (req.op !== "read") return { id: "1", ok: false, error: "unsupported" };
      if (readMode === "legacy-binary") {
        return { id: "1", ok: false, error: "refusing to read binary file" };
      }
      if (readMode === "legacy-4mb") {
        return { id: "1", ok: false, error: "file exceeds 4194304 bytes limit" };
      }
      if (req.path === "reports/Baseline_FRM-MDM_Dashboard.html") {
        return {
          id: "1",
          ok: true,
          size: htmlBytes.length,
          sha256: crypto.createHash("sha256").update(htmlBytes).digest("hex"),
          content_b64: htmlBytes.toString("base64"),
        };
      }
      if (req.path === "reports/big.zip") {
        return {
          id: "1",
          ok: true,
          size: bin5Mb.length,
          content_b64: bin5Mb.toString("base64"),
        };
      }
      if (req.path === "reports/huge.zip") {
        return {
          id: "1",
          ok: true,
          size: over10Mb.length,
          content_b64: over10Mb.toString("base64"),
        };
      }
      return { id: "1", ok: false, error: "no such file" };
    },
  };

  let mcpPort = 0;
  const nodeMcp = new NodeMcpServer({
    portProvider: () => mcpPort,
    sf: fakeSf,
    attachmentsDirResolver: (sessionId) => {
      const dir = path.join(attachmentsRoot, sessionId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    },
  });
  const app = new Hono();
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  mcpPort = srv.address().port;

  try {
    const callMcp = async (bearer, method, params) => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/internal/node-mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };
    const callTool = async (bearer, name, args) => {
      const rpc = await callMcp(bearer, "tools/call", { name, arguments: args });
      return rpc.result;
    };

    const tok = nodeMcp.registerTurnToken({
      sessionId: "sess-pull",
      turnId: "t1",
      nodeId: "n-win",
      nodeName: "WinBox",
      nodePlatform: "windows/amd64",
      projectPath: "",
      permissionMode: "acceptEdits",
    });

    // 1. Pull HTML file -> stored on Hub and returns markdown link
    const htmlRes = await callTool(tok.bearerToken, "node_pull_attachment", {
      path: "reports/Baseline_FRM-MDM_Dashboard.html",
    });
    assert.equal(htmlRes.isError, false);
    assert.equal(readCalls[0].allowBinary, true);
    const htmlMeta = JSON.parse(htmlRes.content[0].text);
    assert.equal(htmlMeta.ok, true);
    assert.equal(htmlMeta.mimeType, "text/html; charset=utf-8");
    assert.equal(htmlMeta.size, htmlBytes.length);
    assert.match(
      htmlMeta.url,
      /^\/api\/sessions\/sess-pull\/attachments\/[0-9a-f]{8}-Baseline_FRM-MDM_Dashboard\.html$/,
    );
    assert.equal(htmlMeta.markdown, `[Baseline_FRM-MDM_Dashboard.html](${htmlMeta.url})`);
    const diskHtml = path.join(attachmentsRoot, "sess-pull", htmlMeta.storedName);
    assert.equal(Buffer.compare(fs.readFileSync(diskHtml), htmlBytes), 0);

    // 2. Pull 5 MiB binary with custom name traversal + unsafe label chars -> sanitized
    const binRes = await callTool(tok.bearerToken, "node_pull_attachment", {
      path: "reports/big.zip",
      name: "../evil/out.zip",
      label: "Archive [5MB]\nReady (zip)",
    });
    assert.equal(binRes.isError, false);
    const binMeta = JSON.parse(binRes.content[0].text);
    assert.equal(binMeta.name, "out.zip");
    assert.equal(binMeta.size, bin5Mb.length);
    assert.equal(binMeta.mimeType, "application/zip");
    assert.equal(binMeta.markdown, `[Archive 5MB Ready zip](${binMeta.url})`);
    assert.equal(
      Buffer.compare(fs.readFileSync(path.join(attachmentsRoot, "sess-pull", binMeta.storedName)), bin5Mb),
      0,
    );

    // 3. Works in plan mode (read-only on node)
    const tokPlan = nodeMcp.registerTurnToken({
      sessionId: "sess-pull",
      turnId: "t2",
      nodeId: "n-win",
      nodeName: "WinBox",
      permissionMode: "plan",
    });
    const planTools = await callMcp(tokPlan.bearerToken, "tools/list");
    assert.equal(planTools.result.tools.some((t) => t.name === "node_pull_attachment"), true);
    const planPull = await callTool(tokPlan.bearerToken, "node_pull_attachment", {
      path: "reports/Baseline_FRM-MDM_Dashboard.html",
    });
    assert.equal(planPull.isError, false);

    // 4. Legacy sf <= v1.5.3 4 MiB cap error hint
    readMode = "legacy-4mb";
    const leg4Err = await callTool(tok.bearerToken, "node_pull_attachment", {
      path: "reports/big.zip",
    });
    assert.equal(leg4Err.isError, true);
    assert.match(leg4Err.content[0].text, /older than v1\.5\.4/);

    // 5. Legacy sf < v1.4.5 binary error hint
    readMode = "legacy-binary";
    const legBinErr = await callTool(tok.bearerToken, "node_pull_attachment", {
      path: "reports/big.zip",
    });
    assert.equal(legBinErr.isError, true);
    assert.match(legBinErr.content[0].text, /older than v1\.4\.5/);
    readMode = "normal";

    // 6. >10 MB payload rejected
    const overErr = await callTool(tok.bearerToken, "node_pull_attachment", {
      path: "reports/huge.zip",
    });
    assert.equal(overErr.isError, true);
    assert.match(overErr.content[0].text, /10 MB/);

    // 7. Path traversal rejected
    const travErr = await callTool(tok.bearerToken, "node_pull_attachment", {
      path: "../secret.html",
    });
    assert.equal(travErr.isError, true);

    // 8. node_read on non-image binary .zip hints node_pull_attachment
    const readZipErr = await callTool(tok.bearerToken, "node_read", {
      path: "reports/big.zip",
    });
    assert.equal(readZipErr.isError, true);
    assert.match(readZipErr.content[0].text, /node_pull_attachment/);

    // 9. Safe download headers & MIME helpers
    assert.equal(inferAttachmentMime("Dashboard.html"), "text/html; charset=utf-8");
    assert.equal(inferAttachmentMime("report.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal(shouldForceDownloadAttachment("a1b2c3d4-Dashboard.html"), true);
    assert.equal(shouldForceDownloadAttachment("page.htm"), true);
    assert.equal(shouldForceDownloadAttachment("feed.xml"), true);
    assert.equal(shouldForceDownloadAttachment("app.js"), true);
    assert.equal(shouldForceDownloadAttachment("shot.png"), false);
    assert.equal(shouldForceDownloadAttachment("doc.pdf"), false);
    assert.equal(shouldForceDownloadAttachment("notes.txt"), false);
    assert.equal(
      buildAttachmentDisposition("a1b2c3d4-Dashboard.html"),
      `attachment; filename="Dashboard.html"; filename*=UTF-8''Dashboard.html`,
    );
  } finally {
    nodeMcp.disposeAll();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("NodeMcpServer exposes read-only git status, diff, and log in plan mode with strict ref/path validation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-node-git-mcp-"));
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });

  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "ignore" });

  const longLinesV1 = Array.from({ length: 30 }, (_, i) => `export const line${i} = "alpha-${i}";`).join("\n") + "\n";
  fs.writeFileSync(path.join(repoDir, "src/a.ts"), longLinesV1, "utf8");
  fs.writeFileSync(path.join(repoDir, "src/b.ts"), "export const b = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "chore: commit 1"], { cwd: repoDir, stdio: "ignore" });

  fs.writeFileSync(path.join(repoDir, "src/b.ts"), "export const b = 2;\n", "utf8");
  execFileSync("git", ["add", "src/b.ts"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "feat: commit 2"], { cwd: repoDir, stdio: "ignore" });

  // Staged change on src/b.ts, unstaged change on src/a.ts, plus untracked file
  fs.writeFileSync(path.join(repoDir, "src/b.ts"), "export const b = 3;\n", "utf8");
  execFileSync("git", ["add", "src/b.ts"], { cwd: repoDir, stdio: "ignore" });
  const longLinesV2 = Array.from({ length: 30 }, (_, i) => `export const line${i} = "beta-${i}";`).join("\n") + "\n";
  fs.writeFileSync(path.join(repoDir, "src/a.ts"), longLinesV2, "utf8");
  fs.writeFileSync(path.join(repoDir, "notes.txt"), "scratch\n", "utf8");

  const execCommands = [];
  const fakeSf = {
    async fsRequest() {
      return { id: "1", ok: false, error: "unused" };
    },
    async getNode() {
      return { id: "n-git", os: "linux", platform: "linux/amd64" };
    },
    async exec(_nodeId, command, dir) {
      execCommands.push({ command, dir });
      const targetCwd = dir ? path.join(tmp, dir) : tmp;
      try {
        const stdout = execFileSync("bash", ["-c", command], {
          cwd: targetCwd,
          encoding: "utf8",
        });
        return { exitCode: 0, output: stdout };
      } catch (err) {
        const e = /** @type {any} */ (err);
        return {
          exitCode: typeof e.status === "number" ? e.status : 1,
          output: `${e.stdout ?? ""}${e.stderr ?? ""}`,
        };
      }
    },
  };

  let mcpPort = 0;
  const nodeMcp = new NodeMcpServer({
    portProvider: () => mcpPort,
    sf: fakeSf,
  });
  const app = new Hono();
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  mcpPort = srv.address().port;

  try {
    const callMcp = async (bearer, method, params) => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/internal/node-mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };
    const callTool = async (bearer, name, args) => {
      const rpc = await callMcp(bearer, "tools/call", { name, arguments: args });
      return rpc.result;
    };

    const planTok = nodeMcp.registerTurnToken({
      sessionId: "sess-git-plan",
      turnId: "t-git-1",
      nodeId: "n-git",
      nodeName: "GitBox",
      nodePlatform: "linux/amd64",
      projectPath: "repo",
      permissionMode: "plan",
    });

    // 1. node_git_status works in plan mode
    const statusRes = await callTool(planTok.bearerToken, "node_git_status", {});
    assert.equal(statusRes.isError, false);
    const statusData = JSON.parse(statusRes.content[0].text);
    assert.equal(statusData.isGitRepo, true);
    assert.equal(statusData.counts.total, 3);
    assert.equal(statusData.counts.staged, 1);
    assert.equal(statusData.counts.untracked, 1);

    // 2. node_git_diff unstaged, staged, ref, paths, statOnly, pagination
    const unstagedRes = await callTool(planTok.bearerToken, "node_git_diff", {
      maxChars: 500,
      offset: 0,
    });
    assert.equal(unstagedRes.isError, false);
    const unstaged = JSON.parse(unstagedRes.content[0].text);
    assert.equal(unstaged.isGitRepo, true);
    assert.ok(unstaged.totalChars > 500);
    assert.equal(unstaged.truncated, true);
    assert.equal(unstaged.nextOffset, 500);
    assert.match(unstaged.diff, /alpha-0/);

    let combinedDiff = unstaged.diff;
    let cursor = unstaged.nextOffset;
    while (cursor !== null) {
      const nextRes = await callTool(planTok.bearerToken, "node_git_diff", {
        maxChars: 500,
        offset: cursor,
      });
      assert.equal(nextRes.isError, false);
      const nextPage = JSON.parse(nextRes.content[0].text);
      combinedDiff += nextPage.diff;
      cursor = nextPage.nextOffset;
    }
    assert.equal(combinedDiff.length, unstaged.totalChars);
    assert.match(combinedDiff, /beta-0/);

    const stagedRes = await callTool(planTok.bearerToken, "node_git_diff", { staged: true });
    assert.equal(stagedRes.isError, false);
    const stagedData = JSON.parse(stagedRes.content[0].text);
    assert.match(stagedData.diff, /\+export const b = 3;/);

    const refStatRes = await callTool(planTok.bearerToken, "node_git_diff", {
      ref: "HEAD~1",
      paths: ["src/b.ts"],
      statOnly: true,
    });
    assert.equal(refStatRes.isError, false);
    const refStat = JSON.parse(refStatRes.content[0].text);
    assert.match(refStat.diff, /src\/b\.ts/);

    // 3. node_git_log works in plan mode and filters by path
    const logRes = await callTool(planTok.bearerToken, "node_git_log", {
      limit: 10,
      path: "src/b.ts",
    });
    assert.equal(logRes.isError, false);
    const logData = JSON.parse(logRes.content[0].text);
    assert.equal(logData.isGitRepo, true);
    assert.equal(logData.commits.length, 2);
    assert.equal(logData.commits[0].subject, "feat: commit 2");

    const root = nodeMcp.registerTurnToken({
      sessionId: "sess-git-root", turnId: "t-git-root", nodeId: "n-git",
      nodeName: "GitBox", nodePlatform: "linux/amd64", projectPath: "", permissionMode: "plan",
    });
    const listed = await callMcp(root.bearerToken, "tools/list", {});
    for (const [name, args, expected] of [
      ["node_git_status", {}, statusRes],
      ["node_git_diff", { staged: true }, stagedRes],
      ["node_git_log", { path: "src/b.ts", limit: 10 }, logRes],
    ]) {
      const tool = listed.result.tools.find((t) => t.name === name);
      assert.equal(tool.inputSchema.properties.cwd.type, "string");
      const nested = await callTool(root.bearerToken, name, { cwd: "repo", ...args });
      assert.deepEqual(JSON.parse(nested.content[0].text), JSON.parse(expected.content[0].text));
      const before = execCommands.length;
      for (const cwd of ["../repo", "/tmp/repo"]) {
        assert.equal((await callTool(planTok.bearerToken, name, { cwd })).isError, true);
      }
      assert.equal(execCommands.length, before);
    }

    // 4. Rejects malicious refs/paths and still disables node_exec
    const execBeforeBad = execCommands.length;
    for (const badRef of ["--exec=id", "-p", "HEAD/..", "HEAD$(id)"]) {
      const errRes = await callTool(planTok.bearerToken, "node_git_diff", { ref: badRef });
      assert.equal(errRes.isError, true);
    }
    for (const badPath of ["../secret.ts", "/etc/passwd"]) {
      const errRes = await callTool(planTok.bearerToken, "node_git_diff", { paths: [badPath] });
      assert.equal(errRes.isError, true);
    }
    assert.equal(execCommands.length, execBeforeBad, "invalid refs/paths must fail before exec");

    const blockedExec = await callTool(planTok.bearerToken, "node_exec", { command: "git diff" });
    assert.equal(blockedExec.isError, true);
    assert.match(blockedExec.content[0].text, /plan mode/);
  } finally {
    nodeMcp.disposeAll();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("NodeMcpServer node_grep defaults to RE2 regex and falls back to literal on invalid omitted regex", async () => {
  const sampleLines = [
    { path: "apps/index.ts", line: 1, text: "export const hello = 'World';" },
    { path: "README.md", line: 3, text: "line three fn(arg)" },
  ];
  const recordedReqs = [];
  const fakeSf = {
    async fsRequest(_nodeId, req) {
      recordedReqs.push({ ...req });
      if (req.op !== "grep") {
        return { id: "1", ok: false, error: `unsupported op: ${req.op}` };
      }
      if (req.path === "missing") {
        return { id: "1", ok: false, error: "no such file or directory" };
      }
      if (req.regex) {
        let rx;
        try {
          rx = new RegExp(req.pattern, req.case_sensitive ? "" : "i");
        } catch (err) {
          return {
            id: "1",
            ok: false,
            error: `invalid regex: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        return {
          id: "1",
          ok: true,
          grep: sampleLines.filter((entry) => rx.test(entry.text)),
          truncated: false,
        };
      }
      const needle = req.case_sensitive ? req.pattern : req.pattern.toLowerCase();
      return {
        id: "1",
        ok: true,
        grep: sampleLines.filter((entry) => {
          const hay = req.case_sensitive ? entry.text : entry.text.toLowerCase();
          return hay.includes(needle);
        }),
        truncated: false,
      };
    },
    async getNode() {
      return { id: "n-grep", os: "linux", platform: "linux/amd64" };
    },
    async exec() {
      return { exitCode: 1, output: "unused" };
    },
  };

  let mcpPort = 0;
  const nodeMcp = new NodeMcpServer({
    portProvider: () => mcpPort,
    sf: fakeSf,
  });
  const app = new Hono();
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  mcpPort = srv.address().port;

  try {
    const callMcp = async (bearer, method, params) => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/internal/node-mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };
    const callTool = async (bearer, name, args) => {
      const rpc = await callMcp(bearer, "tools/call", { name, arguments: args });
      const text = rpc.result?.content?.[0]?.text ?? "";
      return {
        isError: Boolean(rpc.result?.isError),
        text,
        data: rpc.result?.isError ? null : JSON.parse(text),
      };
    };

    const tok = nodeMcp.registerTurnToken({
      sessionId: "sess-grep",
      turnId: "t-grep-1",
      nodeId: "n-grep",
      nodeName: "GrepBox",
      nodePlatform: "linux/amd64",
      projectPath: "",
      permissionMode: "plan",
    });

    // 1. tools/list advertises regex default true and regex=false for literal
    const listed = await callMcp(tok.bearerToken, "tools/list");
    const grepSchema = listed.result.tools.find((t) => t.name === "node_grep").inputSchema;
    assert.match(grepSchema.properties.pattern.description, /regex=false/);
    assert.match(grepSchema.properties.regex.description, /default true/);

    // 2. Default RE2 regex alternation when regex is omitted
    const defaultRegexRes = await callTool(tok.bearerToken, "node_grep", {
      pattern: "World|three",
    });
    assert.equal(defaultRegexRes.isError, false);
    assert.equal(defaultRegexRes.data.regex, true);
    assert.equal(defaultRegexRes.data.matches.length, 2);
    assert.equal(recordedReqs[recordedReqs.length - 1].regex, true);

    // 3. Explicit regex: false uses literal substring match
    const explicitLiteralRes = await callTool(tok.bearerToken, "node_grep", {
      pattern: "World|three",
      regex: false,
    });
    assert.equal(explicitLiteralRes.isError, false);
    assert.equal(explicitLiteralRes.data.regex, false);
    assert.equal(explicitLiteralRes.data.matches.length, 0);
    assert.equal(recordedReqs[recordedReqs.length - 1].regex, false);

    // 4. Invalid regex falls back to literal when regex is omitted
    const beforeFallback = recordedReqs.length;
    const fallbackRes = await callTool(tok.bearerToken, "node_grep", {
      pattern: "fn(",
    });
    assert.equal(recordedReqs.length - beforeFallback, 2);
    assert.equal(recordedReqs[beforeFallback].regex, true);
    assert.equal(recordedReqs[beforeFallback + 1].regex, false);
    assert.equal(fallbackRes.isError, false);
    assert.equal(fallbackRes.data.regex, false);
    assert.equal(fallbackRes.data.matches.length, 1);
    assert.equal(fallbackRes.data.matches[0].path, "README.md");

    // 5. Explicit regex: true returns error without literal fallback
    const beforeExplicitErr = recordedReqs.length;
    const explicitErrRes = await callTool(tok.bearerToken, "node_grep", {
      pattern: "fn(",
      regex: true,
    });
    assert.equal(recordedReqs.length - beforeExplicitErr, 1);
    assert.equal(recordedReqs[beforeExplicitErr].regex, true);
    assert.equal(explicitErrRes.isError, true);
    assert.match(explicitErrRes.text, /invalid regex/i);

    // 6. Non-regex error when regex is omitted does NOT retry
    const beforeNonRegexErr = recordedReqs.length;
    const nonRegexErrRes = await callTool(tok.bearerToken, "node_grep", {
      pattern: "World",
      path: "missing",
    });
    assert.equal(recordedReqs.length - beforeNonRegexErr, 1);
    assert.equal(nonRegexErrRes.isError, true);
    assert.match(nonRegexErrRes.text, /no such file/i);
  } finally {
    nodeMcp.disposeAll();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
  }
});

test("NodeMcpServer node_list defaults omitted path to scope root", async () => {
  const recorded = [];
  const fakeSf = {
    getNode: () => ({ id: "n-list", name: "ListBox", platform: "linux/amd64", online: true }),
    fsRequest: async (_nodeId, req) => {
      recorded.push(req);
      return { ok: true, entries: [{ name: "apps", type: "directory", size: 0, mtime_ms: 1 }] };
    },
    exec: async () => ({ exitCode: 1, output: "unused" }),
  };
  let mcpPort = 0;
  const nodeMcp = new NodeMcpServer({ portProvider: () => mcpPort, sf: fakeSf });
  const app = new Hono();
  app.all("/internal/node-mcp", (c) => nodeMcp.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  mcpPort = srv.address().port;
  try {
    const tok = nodeMcp.registerTurnToken({
      sessionId: "sess-list",
      turnId: "t-list-1",
      nodeId: "n-list",
      nodeName: "ListBox",
      nodePlatform: "linux/amd64",
      projectPath: "proj",
      permissionMode: "plan",
    });
    const call = async (method, params) => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/internal/node-mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok.bearerToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };
    const listed = await call("tools/list");
    const listSchema = listed.result.tools.find((t) => t.name === "node_list").inputSchema;
    assert.equal(listSchema.required, undefined);
    const res = await call("tools/call", { name: "node_list", arguments: {} });
    assert.equal(Boolean(res.result?.isError), false);
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.entries[0].name, "apps");
    assert.equal(recorded[0].op, "list");
    assert.equal(recorded[0].path, "proj");
  } finally {
    nodeMcp.disposeAll();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
  }
});
