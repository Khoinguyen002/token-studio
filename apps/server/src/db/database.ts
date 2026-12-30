import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const CURRENT_SCHEMA_VERSION = 27;

function ensureMuseTurnAnchorsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS muse_turn_anchors (
      studio_turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL,
      studio_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      sent_user_msg_id TEXT,
      muse_turn_id TEXT,
      synced_assistant_ids_json TEXT NOT NULL DEFAULT '[]',
      assistant_fingerprints_json TEXT NOT NULL DEFAULT '{}',
      synced_media_keys_json TEXT NOT NULL DEFAULT '[]',
      synced_media_bytes INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_muse_turn_anchors_session_active
      ON muse_turn_anchors(studio_session_id, active, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_muse_turn_anchors_account_thread
      ON muse_turn_anchors(account_id, thread_id, active, updated_at DESC);
  `);

  const turnCols = db.prepare("PRAGMA table_info(turns)").all() as Array<{ name?: string }>;
  const turnColNames = new Set(turnCols.map((c) => String(c.name ?? "")));
  if (!turnColNames.has("revision")) {
    db.exec("ALTER TABLE turns ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;");
  }
}

function ensureHqTaskAndApprovalTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hq_tasks (
      id TEXT PRIMARY KEY,
      chief_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      chief_turn_id TEXT NOT NULL,
      widget_id TEXT NOT NULL,
      parent_task_id TEXT REFERENCES hq_tasks(id) ON DELETE SET NULL,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      assigned_role TEXT NOT NULL CHECK(assigned_role IN ('lead', 'devops', 'worker')),
      lead_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      worker_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      worker_turn_id TEXT,
      role_path TEXT NOT NULL DEFAULT 'Chief',
      status TEXT NOT NULL,
      headline TEXT NOT NULL DEFAULT '',
      metrics_line TEXT,
      files_changed_json TEXT NOT NULL DEFAULT '[]',
      needs_deploy INTEGER NOT NULL DEFAULT 0 CHECK(needs_deploy IN (0, 1)),
      deploy_scope TEXT,
      commit_sha TEXT,
      pending_post_restart_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_hq_tasks_chief
      ON hq_tasks(chief_session_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_hq_tasks_status
      ON hq_tasks(status, project_id);

    CREATE TABLE IF NOT EXISTS hq_approvals (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES hq_tasks(id) ON DELETE CASCADE,
      chief_session_id TEXT NOT NULL,
      chief_turn_id TEXT NOT NULL,
      widget_id TEXT NOT NULL,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK(kind IN ('deploy', 'restart', 'ops_mutating')),
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
      decision_note TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_hq_approvals_pending
      ON hq_approvals(status, created_at DESC);
  `);

  const turnCols = db.prepare("PRAGMA table_info(turns)").all() as Array<{ name?: string }>;
  const turnColNames = new Set(turnCols.map((c) => String(c.name ?? "")));
  if (!turnColNames.has("hq_reply_ref_json")) {
    db.exec("ALTER TABLE turns ADD COLUMN hq_reply_ref_json TEXT;");
  }
}

function ensureHqCoreTables(db: DatabaseSync): void {
  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  const sessionColNames = new Set(sessionCols.map((c) => String(c.name ?? "")));
  if (!sessionColNames.has("hq_role")) {
    db.exec(
      "ALTER TABLE sessions ADD COLUMN hq_role TEXT CHECK(hq_role IS NULL OR hq_role IN ('chief', 'lead', 'devops', 'worker'));",
    );
  }
  if (!sessionColNames.has("hq_agent_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN hq_agent_id TEXT;");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_hq_role
      ON sessions(hq_role, project_id, archived);

    CREATE TABLE IF NOT EXISTS hq_agent_profiles (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK(role IN ('chief', 'lead', 'devops')),
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      adapter_id TEXT NOT NULL CHECK(adapter_id <> 'muse'),
      account_id TEXT,
      model TEXT NOT NULL,
      thinking_level TEXT,
      system_prompt_override TEXT,
      approval_policy TEXT NOT NULL DEFAULT 'always_ask',
      compact_token_threshold INTEGER NOT NULL DEFAULT 80000,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hq_project_runbooks (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      deploy_script TEXT,
      runbook_markdown TEXT NOT NULL DEFAULT '',
      require_restart_globs_json TEXT NOT NULL DEFAULT '["apps/server/**","packages/**"]',
      web_only_globs_json TEXT NOT NULL DEFAULT '["apps/web/**"]',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hq_project_locks (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      owner_task_id TEXT NOT NULL,
      owner_session_id TEXT NOT NULL,
      owner_role TEXT NOT NULL CHECK(owner_role IN ('worker', 'devops')),
      reason TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hq_pending_restarts (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      devops_session_id TEXT NOT NULL,
      caller_session_id TEXT,
      sha TEXT NOT NULL,
      scope TEXT NOT NULL,
      verify_commands_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
    );
  `);
}

function ensureMuseAuditTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS muse_audit_state (
      account_id TEXT NOT NULL,
      vm_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'off',
      primary_session_id TEXT,
      baseline_captured_at INTEGER,
      quarantined_at INTEGER,
      quarantine_reason TEXT,
      quarantine_alert_id TEXT,
      last_live_event_at INTEGER,
      last_poll_at INTEGER,
      coverage_lost_since INTEGER,
      coverage_lost_reason TEXT,
      last_error TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, vm_id)
    );
    CREATE TABLE IF NOT EXISTS muse_audit_threads (
      account_id TEXT NOT NULL,
      vm_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER,
      last_updated_at_ms INTEGER,
      last_transcript_revision INTEGER,
      last_max_seq INTEGER,
      last_checked_at INTEGER,
      deleted_at INTEGER,
      studio_session_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, vm_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_muse_audit_threads_checked
      ON muse_audit_threads(account_id, vm_id, deleted_at, last_checked_at);
    CREATE TABLE IF NOT EXISTS muse_audit_messages (
      account_id TEXT NOT NULL,
      vm_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      role TEXT NOT NULL,
      seq INTEGER,
      device_id TEXT,
      prompt_sha256 TEXT,
      occurred_at_ms INTEGER,
      created_at INTEGER NOT NULL,
      deleted_detected_at INTEGER,
      PRIMARY KEY (account_id, vm_id, session_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS muse_audit_outbound_intents (
      intent_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      vm_id TEXT,
      session_id TEXT,
      turn_id TEXT NOT NULL,
      prompt_sha256 TEXT NOT NULL,
      device_id TEXT,
      sent_at INTEGER NOT NULL,
      resolved_message_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_muse_audit_intents_pending
      ON muse_audit_outbound_intents(account_id, status, sent_at);
    CREATE TABLE IF NOT EXISTS muse_audit_alerts (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      vm_id TEXT NOT NULL,
      severity TEXT NOT NULL,
      kind TEXT NOT NULL,
      session_id TEXT,
      message_id TEXT,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      acknowledged_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_muse_audit_alerts_acc
      ON muse_audit_alerts(account_id, vm_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_muse_audit_alerts_unacked
      ON muse_audit_alerts(account_id, acknowledged_at);
  `);
}

function ensureSessionTodosTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_todos (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      source_turn_seq INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_session_todos_session_pos
      ON session_todos(session_id, position, created_at);
  `);
}

const SELF_HISTORY_TOOL_RE =
  /(?:^|:)(?:conversation_(?:search|read_turn)|search_conversations|get_conversation|read_conversation_turn)$/i;

export function extractSearchableToolsText(toolsRaw: unknown): string {
  let tools: Array<{ name?: unknown; input?: unknown; output?: unknown }> = [];
  if (typeof toolsRaw === "string") {
    try {
      const parsed = JSON.parse(toolsRaw) as unknown;
      if (Array.isArray(parsed)) tools = parsed;
    } catch {
      return "";
    }
  } else if (Array.isArray(toolsRaw)) {
    tools = toolsRaw;
  }
  if (tools.length === 0) return "";
  const chunks: string[] = [];
  let total = 0;
  const maxTotal = 200_000;
  for (const tl of tools) {
    if (!tl || typeof tl !== "object") continue;
    const name = typeof tl.name === "string" ? tl.name : "";
    if (name && SELF_HISTORY_TOOL_RE.test(name)) continue;
    const inputText =
      typeof tl.input === "string" ? tl.input : JSON.stringify(tl.input ?? {});
    const outputText = typeof tl.output === "string" ? tl.output : "";
    const part = `${name} ${inputText} ${outputText}`.trim();
    if (!part) continue;
    const remaining = maxTotal - total;
    if (remaining <= 0) break;
    const clipped = part.length > remaining ? part.slice(0, remaining) : part;
    chunks.push(clipped);
    total += clipped.length;
  }
  return chunks.join("\n");
}

function ensureSubagentColumns(db: DatabaseSync): void {
  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  const colNames = new Set(sessionCols.map((c) => String(c.name ?? "")));
  if (!colNames.has("session_type")) {
    db.exec("ALTER TABLE sessions ADD COLUMN session_type TEXT NOT NULL DEFAULT 'main';");
  }
  if (!colNames.has("parent_session_id")) {
    db.exec(
      "ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE;",
    );
  }
  if (!colNames.has("parent_turn_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN parent_turn_id TEXT;");
  }
  if (!colNames.has("subagent_role")) {
    db.exec("ALTER TABLE sessions ADD COLUMN subagent_role TEXT;");
  }
  if (!colNames.has("subagent_closed")) {
    db.exec("ALTER TABLE sessions ADD COLUMN subagent_closed INTEGER NOT NULL DEFAULT 0;");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_parent
      ON sessions(parent_session_id, created_at ASC) WHERE parent_session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_sessions_type
      ON sessions(session_type, archived, last_message_at DESC);
  `);
}

function ensureTurnsFtsTable(db: DatabaseSync): void {
  const existing = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turns_fts'")
    .get() as { name?: string } | undefined;
  if (existing?.name === "turns_fts") {
    return;
  }
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
      session_id UNINDEXED,
      turn_id UNINDEXED,
      seq UNINDEXED,
      prompt,
      text,
      error,
      tools_text
    );
  `);
  const rows = db
    .prepare("SELECT id, session_id, seq, prompt, text, error, tools_json FROM turns")
    .all() as unknown as Array<{
    id: string;
    session_id: string;
    seq: number;
    prompt: string;
    text: string;
    error: string | null;
    tools_json: string;
  }>;
  if (rows.length > 0) {
    const insertStmt = db.prepare(
      "INSERT INTO turns_fts (session_id, turn_id, seq, prompt, text, error, tools_text) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of rows) {
      insertStmt.run(
        String(r.session_id),
        String(r.id),
        Number(r.seq),
        String(r.prompt ?? ""),
        String(r.text ?? ""),
        r.error ? String(r.error) : "",
        extractSearchableToolsText(r.tools_json),
      );
    }
  }
}

function ensureExternalSessionOwnerColumns(db: DatabaseSync): void {
  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  const colNames = new Set(sessionCols.map((c) => String(c.name ?? "")));
  if (!colNames.has("external_session_adapter_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN external_session_adapter_id TEXT;");
  }
  if (!colNames.has("external_session_account_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN external_session_account_id TEXT;");
  }
  // Backfill pre-v19 sessions that already have a native external_session_id so
  // lazy handover knows which provider/account owns that thread.
  db.exec(`
    UPDATE sessions
    SET external_session_adapter_id = adapter_id,
        external_session_account_id = account_id
    WHERE external_session_id IS NOT NULL
      AND external_session_adapter_id IS NULL;
  `);
}

function ensureProjectDefaultModelColumns(db: DatabaseSync): void {
  const projCols = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name?: string }>;
  const colNames = new Set(projCols.map((c) => String(c.name ?? "")));
  if (!colNames.has("default_adapter")) {
    db.exec("ALTER TABLE projects ADD COLUMN default_adapter TEXT;");
  }
  if (!colNames.has("default_thinking_level")) {
    db.exec("ALTER TABLE projects ADD COLUMN default_thinking_level TEXT;");
  }
}

function ensureAccountIdColumns(db: DatabaseSync): void {
  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  if (!new Set(sessionCols.map((c) => String(c.name ?? ""))).has("account_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN account_id TEXT;");
  }
  const turnCols = db.prepare("PRAGMA table_info(turns)").all() as Array<{ name?: string }>;
  if (!new Set(turnCols.map((c) => String(c.name ?? ""))).has("account_id")) {
    db.exec("ALTER TABLE turns ADD COLUMN account_id TEXT;");
  }
}

function ensureTitleLockedColumn(db: DatabaseSync): void {
  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  if (!new Set(sessionCols.map((c) => String(c.name ?? ""))).has("title_locked")) {
    db.exec("ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0;");
  }
}

function ensureThinkingLevelColumns(db: DatabaseSync): void {
  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  if (!new Set(sessionCols.map((c) => String(c.name ?? ""))).has("thinking_level")) {
    db.exec("ALTER TABLE sessions ADD COLUMN thinking_level TEXT;");
  }
  const turnCols = db.prepare("PRAGMA table_info(turns)").all() as Array<{ name?: string }>;
  if (!new Set(turnCols.map((c) => String(c.name ?? ""))).has("thinking_level")) {
    db.exec("ALTER TABLE turns ADD COLUMN thinking_level TEXT;");
  }
}

function ensureSessionCompactionColumns(db: DatabaseSync): void {
  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  const sessionColNames = new Set(sessionCols.map((c) => String(c.name ?? "")));
  if (!sessionColNames.has("compacted_summary")) {
    db.exec("ALTER TABLE sessions ADD COLUMN compacted_summary TEXT;");
  }
  if (!sessionColNames.has("compacted_archive_path")) {
    db.exec("ALTER TABLE sessions ADD COLUMN compacted_archive_path TEXT;");
  }
  if (!sessionColNames.has("compacted_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN compacted_at INTEGER;");
  }
  if (!sessionColNames.has("compacted_up_to_seq")) {
    db.exec("ALTER TABLE sessions ADD COLUMN compacted_up_to_seq INTEGER;");
  }
  if (!sessionColNames.has("handover_kind")) {
    db.exec("ALTER TABLE sessions ADD COLUMN handover_kind TEXT;");
  }
}

function ensureQueuedMessagesTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS queued_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      prompt TEXT NOT NULL,
      attached_context_json TEXT,
      adapter_id TEXT NOT NULL,
      model TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_queued_messages_session
      ON queued_messages(session_id, created_at ASC);
  `);
}

function ensureTurnTriggerColumns(db: DatabaseSync): void {
  const turnCols = db.prepare("PRAGMA table_info(turns)").all() as Array<{ name?: string }>;
  if (!new Set(turnCols.map((c) => String(c.name ?? ""))).has("trigger")) {
    db.exec("ALTER TABLE turns ADD COLUMN trigger TEXT NOT NULL DEFAULT 'user';");
  }
  const qCols = db.prepare("PRAGMA table_info(queued_messages)").all() as Array<{ name?: string }>;
  if (!new Set(qCols.map((c) => String(c.name ?? ""))).has("trigger")) {
    db.exec("ALTER TABLE queued_messages ADD COLUMN trigger TEXT NOT NULL DEFAULT 'user';");
  }
}

function ensureQueuedMessageContextColumns(db: DatabaseSync): void {
  ensureQueuedMessagesTable(db);
  const qCols = db.prepare("PRAGMA table_info(queued_messages)").all() as Array<{ name?: string }>;
  const names = new Set(qCols.map((c) => String(c.name ?? "")));
  if (!names.has("account_id")) {
    db.exec("ALTER TABLE queued_messages ADD COLUMN account_id TEXT;");
  }
  if (!names.has("thinking_level")) {
    db.exec("ALTER TABLE queued_messages ADD COLUMN thinking_level TEXT;");
  }
}

function backfillLegacyClaudeExternalAccountId(db: DatabaseSync): void {
  db.exec(`
    UPDATE sessions
    SET external_session_account_id = 'default'
    WHERE external_session_id IS NOT NULL
      AND external_session_account_id IS NULL
      AND (
        external_session_adapter_id = 'claude-code'
        OR (external_session_adapter_id IS NULL AND adapter_id = 'claude-code')
      );
  `);
}

function backfillLegacyCodexExternalAccountId(db: DatabaseSync): void {
  db.exec(`
    UPDATE sessions
    SET external_session_account_id = 'default'
    WHERE external_session_id IS NOT NULL
      AND external_session_account_id IS NULL
      AND (
        external_session_adapter_id = 'codex'
        OR (external_session_adapter_id IS NULL AND adapter_id = 'codex')
      );
  `);
}

function ensureBackgroundTasksTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS background_tasks (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      origin_turn_id TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('command', 'daemon')),
      summary TEXT NOT NULL,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      tty INTEGER NOT NULL DEFAULT 0 CHECK(tty IN (0, 1)),
      pid INTEGER,
      status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'killed', 'orphaned')),
      exit_code INTEGER,
      signal TEXT,
      wake_on_exit INTEGER NOT NULL DEFAULT 1 CHECK(wake_on_exit IN (0, 1)),
      wake_on_pattern TEXT,
      pattern_matched INTEGER NOT NULL DEFAULT 0 CHECK(pattern_matched IN (0, 1)),
      log_path TEXT NOT NULL,
      log_bytes INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_background_tasks_session
      ON background_tasks(session_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_background_tasks_status
      ON background_tasks(status);
  `);
}

function ensureScheduledJobsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_jobs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('timer', 'cron')),
      prompt TEXT NOT NULL,
      cron_expr TEXT,
      fire_at INTEGER,
      cancel_on TEXT NOT NULL DEFAULT 'never',
      is_daemon INTEGER NOT NULL DEFAULT 0 CHECK(is_daemon IN (0, 1)),
      max_iterations INTEGER,
      fired_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK(status IN ('active', 'fired', 'cancelled', 'completed')),
      created_at INTEGER NOT NULL,
      last_fired_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_session
      ON scheduled_jobs(session_id, status, fire_at ASC);
  `);
}

function ensureSessionNodeColumn(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  if (!new Set(cols.map((c) => String(c.name ?? ""))).has("node_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN node_id TEXT;");
  }
}

function tableHasForeignKeyTo(db: DatabaseSync, table: string, targetTable: string): boolean {
  const fks = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table?: string }>;
  return fks.some((fk) => fk.table === targetTable);
}

/**
 * v14: ssh-fleet (`sf hub`) is now the single source of truth for remote nodes.
 * Drop the legacy `remote_nodes` table and rebuild `projects` and `sessions` to
 * remove foreign-key references to `remote_nodes(id)` while preserving all rows
 * and existing `node_id` values. Runs inside the migration transaction with
 * PRAGMA foreign_keys = OFF so child rows (turns, queue, tasks, schedules) stay
 * intact and re-attach to the renamed `sessions` / `projects` tables by name.
 */
function migrateDropRemoteNodesTable(db: DatabaseSync): void {
  const projCols = new Set(
    (db.prepare("PRAGMA table_info(projects)").all() as Array<{ name?: string }>).map((c) =>
      String(c.name ?? ""),
    ),
  );
  if (!projCols.has("default_model")) db.exec("ALTER TABLE projects ADD COLUMN default_model TEXT;");
  if (!projCols.has("system_prompt")) db.exec("ALTER TABLE projects ADD COLUMN system_prompt TEXT;");
  if (!projCols.has("append_to_global")) {
    db.exec("ALTER TABLE projects ADD COLUMN append_to_global INTEGER NOT NULL DEFAULT 1;");
  }
  if (!projCols.has("node_id")) db.exec("ALTER TABLE projects ADD COLUMN node_id TEXT;");

  if (tableHasForeignKeyTo(db, "projects", "remote_nodes")) {
    db.exec(`
      CREATE TABLE projects_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        node_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        default_model TEXT,
        system_prompt TEXT,
        append_to_global INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO projects_new (id, name, path, node_id, pinned, created_at, updated_at, default_model, system_prompt, append_to_global)
        SELECT id, name, path, node_id, pinned, created_at, updated_at, default_model, system_prompt, append_to_global FROM projects;
      DROP TABLE projects;
      ALTER TABLE projects_new RENAME TO projects;
      CREATE UNIQUE INDEX idx_projects_vps_path ON projects(path) WHERE node_id IS NULL;
      CREATE UNIQUE INDEX idx_projects_node_path ON projects(node_id, path) WHERE node_id IS NOT NULL;
    `);
  }

  ensureSessionCompactionColumns(db);
  ensureSessionNodeColumn(db);
  if (tableHasForeignKeyTo(db, "sessions", "remote_nodes")) {
    db.exec(`
      CREATE TABLE sessions_new (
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
        node_id TEXT,
        CHECK (
          (kind = 'project' AND project_id IS NOT NULL)
          OR (kind = 'conversation' AND project_id IS NULL)
        )
      );
      INSERT INTO sessions_new (
        id, kind, project_id, work_dir, is_scratch, title, adapter_id, model,
        permission_mode, external_session_id, pinned, archived, created_at,
        updated_at, last_message_at, compacted_summary, compacted_archive_path,
        compacted_at, compacted_up_to_seq, handover_kind, node_id
      )
      SELECT
        id, kind, project_id, work_dir, is_scratch, title, adapter_id, model,
        permission_mode, external_session_id, pinned, archived, created_at,
        updated_at, last_message_at, compacted_summary, compacted_archive_path,
        compacted_at, compacted_up_to_seq, handover_kind, node_id
      FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_new RENAME TO sessions;
      CREATE INDEX IF NOT EXISTS idx_sessions_recent
        ON sessions(archived, pinned DESC, last_message_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_kind
        ON sessions(kind, archived, last_message_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_project
        ON sessions(project_id, archived, last_message_at DESC);
    `);
  }

  db.exec("DROP TABLE IF EXISTS remote_nodes;");
}

/**
 * v12: projects gain node_id. The old table had path UNIQUE globally, which
 * breaks relative node paths (two nodes can both have "app", every node root
 * is ""). Rebuild with partial unique indexes per scope. Runs with FKs OFF so
 * DROP TABLE does not trip sessions.project_id ON DELETE RESTRICT; ids are
 * preserved, so child rows re-attach to the renamed table by name.
 */
function rebuildProjectsTableWithNodeId(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE projects_new (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      node_id TEXT,
      pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      default_model TEXT,
      system_prompt TEXT,
      append_to_global INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO projects_new (id, name, path, node_id, pinned, created_at, updated_at, default_model, system_prompt, append_to_global)
      SELECT id, name, path, NULL, pinned, created_at, updated_at, default_model, system_prompt, append_to_global FROM projects;
    DROP TABLE projects;
    ALTER TABLE projects_new RENAME TO projects;
    CREATE UNIQUE INDEX idx_projects_vps_path ON projects(path) WHERE node_id IS NULL;
    CREATE UNIQUE INDEX idx_projects_node_path ON projects(node_id, path) WHERE node_id IS NOT NULL;
  `);
}

function ensureProjectNodeIdColumn(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name?: string }>;
  if (new Set(cols.map((c) => String(c.name ?? ""))).has("node_id")) return;
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    rebuildProjectsTableWithNodeId(db);
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

function ensureNodeConnectTokenColumns(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info(remote_nodes)").all() as Array<{ name?: string }>;
  const names = new Set(cols.map((c) => String(c.name ?? "")));
  if (!names.has("connect_token")) {
    db.exec("ALTER TABLE remote_nodes ADD COLUMN connect_token TEXT;");
  }
  if (!names.has("connect_token_expires_at")) {
    db.exec("ALTER TABLE remote_nodes ADD COLUMN connect_token_expires_at INTEGER;");
  }
}

function ensureRemoteNodesTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      hostname TEXT,
      platform TEXT,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER
    );
  `);
}

function migrateNodeTokensToSha256(db: DatabaseSync): void {
  const rows = db
    .prepare("SELECT id, token FROM remote_nodes WHERE token NOT LIKE 'sha256:%'")
    .all() as unknown as Array<{ id: string; token: string }>;
  const updateStmt = db.prepare("UPDATE remote_nodes SET token = ? WHERE id = ?");
  for (const row of rows) {
    const hashed = `sha256:${crypto.createHash("sha256").update(row.token).digest("hex")}`;
    updateStmt.run(hashed, row.id);
  }
  db.exec(`
    UPDATE remote_nodes
    SET connect_token = NULL, connect_token_expires_at = NULL
    WHERE connect_token IS NOT NULL AND connect_token NOT LIKE 'sha256:%';
    CREATE INDEX IF NOT EXISTS idx_remote_nodes_connect_token
      ON remote_nodes(connect_token) WHERE connect_token IS NOT NULL;
  `);
}

function repairLocalProjectScratchWorkDirs(db: DatabaseSync): void {
  db.exec(`
    UPDATE sessions
    SET work_dir = (SELECT path FROM projects WHERE projects.id = sessions.project_id),
        is_scratch = 0
    WHERE kind = 'project'
      AND project_id IS NOT NULL
      AND node_id IS NULL
      AND is_scratch = 1
      AND EXISTS (
        SELECT 1 FROM projects p
        WHERE p.id = sessions.project_id
          AND p.node_id IS NULL
          AND p.path IS NOT NULL
          AND p.path != ''
      );
  `);
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback error if transaction already closed
    }
    throw err;
  }
}

function tightenFilePermissions(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    const target = `${dbPath}${suffix}`;
    try {
      if (fs.existsSync(target)) {
        fs.chmodSync(target, 0o600);
      }
    } catch {
      // ignore on platforms without POSIX chmod
    }
  }
}

export function openStudioDatabase(dbPath: string): DatabaseSync {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  // node:sqlite enables FK constraints by default; force them OFF during
  // migrations (v12 rebuilds the projects table past sessions' RESTRICT),
  // then re-enable right after the migration block below.
  db.exec("PRAGMA foreign_keys = OFF;");

  tightenFilePermissions(dbPath);

  const versionRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const currentVersion = Number(versionRow?.user_version ?? 0);

  if (currentVersion < CURRENT_SCHEMA_VERSION) {
    withTransaction(db, () => {
      if (currentVersion < 1) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE IF NOT EXISTS sessions (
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
            CHECK (
              (kind = 'project' AND project_id IS NOT NULL)
              OR (kind = 'conversation' AND project_id IS NULL)
            )
          );

          CREATE TABLE IF NOT EXISTS turns (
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
            status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'aborted', 'error')),
            started_at INTEGER NOT NULL,
            finished_at INTEGER,
            duration_ms INTEGER,
            UNIQUE(session_id, seq)
          );

          CREATE INDEX IF NOT EXISTS idx_sessions_recent
            ON sessions(archived, pinned DESC, last_message_at DESC);

          CREATE INDEX IF NOT EXISTS idx_sessions_kind
            ON sessions(kind, archived, last_message_at DESC);

          CREATE INDEX IF NOT EXISTS idx_sessions_project
            ON sessions(project_id, archived, last_message_at DESC);

          CREATE INDEX IF NOT EXISTS idx_turns_session_seq
            ON turns(session_id, seq ASC);
        `);
      }

      if (currentVersion < 2) {
        const cols = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name?: string }>;
        const colNames = new Set(cols.map((c) => String(c.name ?? "")));
        if (!colNames.has("default_model")) {
          db.exec("ALTER TABLE projects ADD COLUMN default_model TEXT;");
        }
        if (!colNames.has("system_prompt")) {
          db.exec("ALTER TABLE projects ADD COLUMN system_prompt TEXT;");
        }
      }

      if (currentVersion < 4) {
        const turnCols = db.prepare("PRAGMA table_info(turns)").all() as Array<{ name?: string }>;
        const turnColNames = new Set(turnCols.map((c) => String(c.name ?? "")));
        if (!turnColNames.has("blocks_json")) {
          db.exec("ALTER TABLE turns ADD COLUMN blocks_json TEXT NOT NULL DEFAULT '[]';");
        }
      }

      if (currentVersion < 5) {
        ensureSessionCompactionColumns(db);
      }

      if (currentVersion < 6) {
        const projCols = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name?: string }>;
        const projColNames = new Set(projCols.map((c) => String(c.name ?? "")));
        if (!projColNames.has("append_to_global")) {
          db.exec("ALTER TABLE projects ADD COLUMN append_to_global INTEGER NOT NULL DEFAULT 1;");
        }
      }

      if (currentVersion < 7) {
        ensureQueuedMessagesTable(db);
        ensureSessionCompactionColumns(db);
      }

      if (currentVersion < 8) {
        ensureTurnTriggerColumns(db);
        ensureBackgroundTasksTable(db);
        ensureScheduledJobsTable(db);
      }

      if (currentVersion < 9) {
        ensureRemoteNodesTable(db);
      }

      if (currentVersion < 10) {
        ensureSessionNodeColumn(db);
      }

      if (currentVersion < 11) {
        ensureNodeConnectTokenColumns(db);
      }

      if (currentVersion < 12) {
        rebuildProjectsTableWithNodeId(db);
      }

      if (currentVersion < 13) {
        migrateNodeTokensToSha256(db);
        repairLocalProjectScratchWorkDirs(db);
      }

      if (currentVersion < 14) {
        migrateDropRemoteNodesTable(db);
      }

      if (currentVersion < 15) {
        ensureThinkingLevelColumns(db);
      }

      if (currentVersion < 16) {
        ensureTitleLockedColumn(db);
      }

      if (currentVersion < 17) {
        ensureAccountIdColumns(db);
      }

      if (currentVersion < 18) {
        ensureProjectDefaultModelColumns(db);
      }

      if (currentVersion < 19) {
        ensureExternalSessionOwnerColumns(db);
      }

      if (currentVersion < 20) {
        ensureSubagentColumns(db);
        ensureTurnsFtsTable(db);
      }

      if (currentVersion < 21) {
        ensureQueuedMessageContextColumns(db);
        backfillLegacyClaudeExternalAccountId(db);
      }

      if (currentVersion < 22) {
        backfillLegacyCodexExternalAccountId(db);
      }

      if (currentVersion < 23) {
        ensureSessionTodosTable(db);
      }

      if (currentVersion < 24) {
        ensureMuseAuditTables(db);
      }

      if (currentVersion < 25) {
        ensureHqCoreTables(db);
      }

      if (currentVersion < 26) {
        ensureHqTaskAndApprovalTables(db);
      }

      if (currentVersion < 27) {
        ensureMuseTurnAnchorsTable(db);
      }

      db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
    });
  }

  db.exec("PRAGMA foreign_keys = ON;");

  // Idempotent guard: ensure incremental columns exist even if user_version
  // was advanced during hot-reload between partial edits.
  const turnCols = db.prepare("PRAGMA table_info(turns)").all() as Array<{ name?: string }>;
  const turnColNames = new Set(turnCols.map((c) => String(c.name ?? "")));
  if (!turnColNames.has("blocks_json")) {
    db.exec("ALTER TABLE turns ADD COLUMN blocks_json TEXT NOT NULL DEFAULT '[]';");
  }
  ensureSessionCompactionColumns(db);
  ensureQueuedMessagesTable(db);
  ensureTurnTriggerColumns(db);
  ensureQueuedMessageContextColumns(db);
  ensureBackgroundTasksTable(db);
  ensureScheduledJobsTable(db);
  ensureSessionNodeColumn(db);
  ensureProjectNodeIdColumn(db);
  ensureThinkingLevelColumns(db);
  ensureTitleLockedColumn(db);
  ensureAccountIdColumns(db);
  ensureProjectDefaultModelColumns(db);
  ensureExternalSessionOwnerColumns(db);
  ensureSubagentColumns(db);
  ensureTurnsFtsTable(db);
  ensureSessionTodosTable(db);
  ensureMuseAuditTables(db);
  ensureHqCoreTables(db);
  ensureHqTaskAndApprovalTables(db);
  ensureMuseTurnAnchorsTable(db);
  repairLocalProjectScratchWorkDirs(db);

  const projCols = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name?: string }>;
  if (!new Set(projCols.map((c) => String(c.name ?? ""))).has("append_to_global")) {
    db.exec("ALTER TABLE projects ADD COLUMN append_to_global INTEGER NOT NULL DEFAULT 1;");
  }

  tightenFilePermissions(dbPath);
  return db;
}

export function recoverStaleHqLocks(db: DatabaseSync): number {
  const info = db.prepare("DELETE FROM hq_project_locks").run();
  return Number(info.changes ?? 0);
}

export function recoverOrphanedBackgroundTasks(db: DatabaseSync): number {
  const now = Date.now();
  const stmt = db.prepare(`
    UPDATE background_tasks
    SET status = 'orphaned',
        finished_at = COALESCE(finished_at, ?)
    WHERE status = 'running'
  `);
  const info = stmt.run(now);
  return Number(info.changes ?? 0);
}

export function recoverInterruptedTurns(db: DatabaseSync): number {
  const now = Date.now();
  return withTransaction(db, () => {
    const interrupted = db
      .prepare(
        `SELECT id, session_id, seq, prompt, text, error, tools_json
         FROM turns
         WHERE status IN ('queued', 'running')`,
      )
      .all() as unknown as Array<{
      id: string;
      session_id: string;
      seq: number;
      prompt: string | null;
      text: string | null;
      error: string | null;
      tools_json: string | null;
    }>;
    if (interrupted.length === 0) return 0;

    const info = db
      .prepare(
        `UPDATE turns
         SET status = 'error',
             error = CASE
               WHEN error IS NOT NULL AND length(error) > 0 THEN error
               ELSE 'Interrupted by server restart'
             END,
             finished_at = COALESCE(finished_at, ?),
             duration_ms = COALESCE(duration_ms, MAX(0, ? - started_at))
         WHERE status IN ('queued', 'running')`,
      )
      .run(now, now);

    const hasFts = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turns_fts'`)
      .get() as { name?: string } | undefined;
    if (hasFts?.name === "turns_fts") {
      const delFts = db.prepare(`DELETE FROM turns_fts WHERE turn_id = ?`);
      const insFts = db.prepare(
        `INSERT INTO turns_fts (session_id, turn_id, seq, prompt, text, error, tools_text)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of interrupted) {
        const nextErr =
          r.error && r.error.length > 0 ? String(r.error) : "Interrupted by server restart";
        delFts.run(String(r.id));
        insFts.run(
          String(r.session_id),
          String(r.id),
          Number(r.seq),
          String(r.prompt ?? ""),
          String(r.text ?? ""),
          nextErr,
          extractSearchableToolsText(r.tools_json),
        );
      }
    }
    return Number(info.changes ?? 0);
  });
}

export interface LocalToNodeMigrationResult {
  projectsMigrated: number;
  projectsMerged: number;
  sessionsMigrated: number;
  skippedProjects: Array<{ id: string; path: string; reason: string }>;
}

/**
 * Migrate legacy local VPS workspace projects & sessions (`node_id IS NULL`)
 * onto a target sf node (`targetNodeId`), stripping `localFsRoot` so project
 * paths become relative to the node root and sessions become scratch-backed.
 * Idempotent: running again when no `node_id IS NULL` rows remain is a no-op.
 */
export function migrateLocalWorkspaceToNode(
  db: DatabaseSync,
  opts: { targetNodeId: string; localFsRoot: string; conversationsRoot: string },
): LocalToNodeMigrationResult {
  const targetNodeId = opts.targetNodeId.trim();
  if (!targetNodeId) {
    throw new Error("targetNodeId is required for local-to-node migration");
  }
  const localFsRoot = opts.localFsRoot.trim().replace(/\/+$/, "");
  if (!localFsRoot) {
    throw new Error("localFsRoot is required for local-to-node migration");
  }

  return withTransaction(db, () => {
    const now = Date.now();
    let projectsMigrated = 0;
    let projectsMerged = 0;
    let sessionsMigrated = 0;
    const skippedProjects: Array<{ id: string; path: string; reason: string }> = [];

    const localProjects = db
      .prepare("SELECT id, name, path FROM projects WHERE node_id IS NULL")
      .all() as unknown as Array<{ id: string; name: string; path: string }>;

    const findDupStmt = db.prepare(
      "SELECT id FROM projects WHERE node_id = ? AND path = ?",
    );
    const repointSessionsStmt = db.prepare(
      "UPDATE sessions SET project_id = ?, updated_at = ? WHERE project_id = ?",
    );
    const deleteProjectStmt = db.prepare("DELETE FROM projects WHERE id = ?");
    const updateProjectStmt = db.prepare(
      "UPDATE projects SET node_id = ?, path = ?, updated_at = ? WHERE id = ?",
    );

    for (const row of localProjects) {
      const id = String(row.id);
      const rawPath = String(row.path).replace(/\/+$/, "");
      let relPath: string | null = null;
      if (rawPath === localFsRoot) {
        relPath = "";
      } else if (rawPath.startsWith(`${localFsRoot}/`)) {
        relPath = rawPath.slice(localFsRoot.length + 1);
      }

      if (relPath === null) {
        skippedProjects.push({ id, path: rawPath, reason: "outside localFsRoot" });
        continue;
      }

      const existing = findDupStmt.get(targetNodeId, relPath) as
        | { id: string }
        | undefined;
      if (existing && existing.id !== id) {
        repointSessionsStmt.run(existing.id, now, id);
        deleteProjectStmt.run(id);
        projectsMerged += 1;
      } else {
        updateProjectStmt.run(targetNodeId, relPath, now, id);
        projectsMigrated += 1;
      }
    }

    const localSessions = db
      .prepare(
        `
        SELECT s.id, s.project_id, p.node_id AS project_node_id
        FROM sessions s
        LEFT JOIN projects p ON p.id = s.project_id
        WHERE s.node_id IS NULL
      `,
      )
      .all() as unknown as Array<{
        id: string;
        project_id: string | null;
        project_node_id: string | null;
      }>;

    const updateSessionStmt = db.prepare(
      "UPDATE sessions SET node_id = ?, work_dir = ?, is_scratch = 1, updated_at = ? WHERE id = ?",
    );

    for (const s of localSessions) {
      const sid = String(s.id);
      if (s.project_id && s.project_node_id !== targetNodeId) {
        continue;
      }
      const scratchDir = path.join(opts.conversationsRoot, sid);
      updateSessionStmt.run(targetNodeId, scratchDir, now, sid);
      sessionsMigrated += 1;
    }

    return { projectsMigrated, projectsMerged, sessionsMigrated, skippedProjects };
  });
}

export function closeStudioDatabase(db: DatabaseSync): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // ignore checkpoint error during forced shutdown
  }
  try {
    db.close();
  } catch {
    // ignore
  }
}
