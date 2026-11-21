import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const CURRENT_SCHEMA_VERSION = 7;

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
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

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

      db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
    });
  }

  // Idempotent guard: ensure incremental columns exist even if user_version
  // was advanced during hot-reload between partial edits.
  const turnCols = db.prepare("PRAGMA table_info(turns)").all() as Array<{ name?: string }>;
  const turnColNames = new Set(turnCols.map((c) => String(c.name ?? "")));
  if (!turnColNames.has("blocks_json")) {
    db.exec("ALTER TABLE turns ADD COLUMN blocks_json TEXT NOT NULL DEFAULT '[]';");
  }
  ensureSessionCompactionColumns(db);
  ensureQueuedMessagesTable(db);

  const projCols = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name?: string }>;
  if (!new Set(projCols.map((c) => String(c.name ?? ""))).has("append_to_global")) {
    db.exec("ALTER TABLE projects ADD COLUMN append_to_global INTEGER NOT NULL DEFAULT 1;");
  }

  tightenFilePermissions(dbPath);
  return db;
}

export function recoverInterruptedTurns(db: DatabaseSync): number {
  const now = Date.now();
  const stmt = db.prepare(`
    UPDATE turns
    SET status = 'error',
        error = CASE
          WHEN error IS NOT NULL AND length(error) > 0 THEN error
          ELSE 'Interrupted by server restart'
        END,
        finished_at = COALESCE(finished_at, ?),
        duration_ms = COALESCE(duration_ms, MAX(0, ? - started_at))
    WHERE status IN ('queued', 'running')
  `);
  const info = stmt.run(now, now);
  return Number(info.changes ?? 0);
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
