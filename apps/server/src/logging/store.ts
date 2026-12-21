import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  resolveEffectiveInputTokens,
  type AdapterId,
  type LlmProvider,
  type LlmRequestDetail,
  type LlmRequestSource,
  type LlmRequestStatus,
  type LlmRequestSummary,
  type LlmRequestUsage,
  type LlmStreamMetrics,
  type LogLevel,
  type LogsStatsResponse,
  type LogSubsystem,
  type SessionContextStats,
  type SessionDetail,
  type SystemLogEntry,
  type ToolExecutionRecord,
  type TurnTraceResponse,
} from "@studio/protocol";
import { withTransaction } from "../db/database.js";
import { redactString, redactValue, type RedactContext } from "./redact.js";

const EFFECTIVE_INPUT_SQL = `CASE
  WHEN COALESCE(cached_tokens, 0) > COALESCE(input_tokens, 0)
    THEN COALESCE(input_tokens, 0) + COALESCE(cached_tokens, 0) + COALESCE(cache_write_tokens, 0)
  ELSE COALESCE(input_tokens, 0)
END`;

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const LOGS_SCHEMA_VERSION = 1;
const DEFAULT_RETENTION_DAYS = 14;
const DEFAULT_MAX_BYTES = 300 * 1024 * 1024; // 300 MB total (blobs + logs.db + WAL)
const DEFAULT_MAX_SYSTEM_LOGS = 50_000;
const DEFAULT_MAX_TOOL_EXECS = 20_000;

function tightenPermissions(targetPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    const candidate = `${targetPath}${suffix}`;
    try {
      if (fs.existsSync(candidate)) {
        fs.chmodSync(candidate, 0o600);
      }
    } catch {
      // ignore
    }
  }
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export interface LogStoreOptions {
  logsDir: string;
  redactContext: RedactContext;
  retentionDays?: number;
  maxBytes?: number;
  maxSystemLogs?: number;
  maxToolExecs?: number;
}

export class LogStore {
  readonly logsDir: string;
  readonly dbPath: string;
  readonly blobsDir: string;
  private readonly db: DatabaseSync;
  private readonly redactContext: RedactContext;
  private readonly retentionDays: number;
  private readonly maxBytes: number;
  private readonly maxSystemLogs: number;
  private readonly maxToolExecs: number;
  private readonly pendingWrites = new Set<Promise<void>>();
  private closed = false;

  constructor(options: LogStoreOptions) {
    this.logsDir = options.logsDir;
    this.dbPath = path.join(this.logsDir, "logs.db");
    this.blobsDir = path.join(this.logsDir, "blobs");
    this.redactContext = options.redactContext;
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxSystemLogs = options.maxSystemLogs ?? DEFAULT_MAX_SYSTEM_LOGS;
    this.maxToolExecs = options.maxToolExecs ?? DEFAULT_MAX_TOOL_EXECS;

    fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });

    const db = new DatabaseSync(this.dbPath);
    // MUST run auto_vacuum BEFORE creating any tables
    const pageCountRow = db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined;
    if (Number(pageCountRow?.page_count ?? 0) === 0) {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    }
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");

    const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    const currentVer = Number(verRow?.user_version ?? 0);

    if (currentVer < LOGS_SCHEMA_VERSION) {
      withTransaction(db, () => {
        if (currentVer < 1) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS blobs (
              hash TEXT PRIMARY KEY,
              kind TEXT NOT NULL,
              raw_bytes INTEGER NOT NULL,
              gz_bytes INTEGER NOT NULL,
              file_rel_path TEXT NOT NULL,
              created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS system_logs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              ts INTEGER NOT NULL,
              level TEXT NOT NULL CHECK(level IN ('debug', 'info', 'warn', 'error')),
              subsystem TEXT NOT NULL,
              event TEXT NOT NULL,
              trace_id TEXT,
              session_id TEXT,
              turn_id TEXT,
              llm_request_id TEXT,
              tool_call_id TEXT,
              adapter_id TEXT,
              duration_ms INTEGER,
              summary TEXT NOT NULL,
              data_json TEXT,
              blob_hash TEXT
            );

            CREATE TABLE IF NOT EXISTS llm_requests (
              id TEXT PRIMARY KEY,
              trace_id TEXT,
              session_id TEXT,
              turn_id TEXT,
              step_index INTEGER NOT NULL DEFAULT 1,
              adapter_id TEXT,
              source TEXT NOT NULL CHECK(source IN ('wire_proxy', 'adapter_events')),
              provider TEXT NOT NULL CHECK(provider IN ('anthropic', 'openai', 'unknown')),
              provider_id TEXT,
              profile_id TEXT,
              upstream_origin TEXT,
              auth_header_mode TEXT,
              endpoint TEXT NOT NULL,
              requested_model TEXT,
              actual_model TEXT,
              upstream_request_id TEXT,
              http_status INTEGER,
              status TEXT NOT NULL CHECK(status IN ('pending', 'completed', 'aborted', 'error')),
              streaming INTEGER NOT NULL DEFAULT 1,
              started_at INTEGER NOT NULL,
              first_byte_at INTEGER,
              finished_at INTEGER,
              ttft_ms INTEGER,
              duration_ms INTEGER,
              input_tokens INTEGER,
              output_tokens INTEGER,
              cached_tokens INTEGER,
              cache_write_tokens INTEGER,
              context_used_tokens INTEGER,
              context_window_tokens INTEGER,
              tool_call_count INTEGER NOT NULL DEFAULT 0,
              stop_reason TEXT,
              night_discount_active INTEGER NOT NULL DEFAULT 0,
              stream_metrics_json TEXT,
              error TEXT,
              meta_blob_hash TEXT,
              system_hash TEXT,
              tools_hash TEXT,
              message_hashes_json TEXT,
              response_blob_hash TEXT
            );

            CREATE TABLE IF NOT EXISTS tool_executions (
              id TEXT PRIMARY KEY,
              session_id TEXT,
              turn_id TEXT,
              llm_request_id TEXT,
              tool_call_id TEXT NOT NULL,
              tool_name TEXT NOT NULL,
              started_at INTEGER NOT NULL,
              finished_at INTEGER,
              duration_ms INTEGER,
              is_error INTEGER NOT NULL DEFAULT 0,
              permission_decision TEXT,
              input_preview TEXT,
              output_preview TEXT,
              input_blob_hash TEXT,
              output_blob_hash TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_syslogs_ts ON system_logs(ts DESC, id DESC);
            CREATE INDEX IF NOT EXISTS idx_syslogs_session ON system_logs(session_id, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_syslogs_turn ON system_logs(turn_id, ts ASC);
            CREATE INDEX IF NOT EXISTS idx_syslogs_sub_lvl ON system_logs(subsystem, level, ts DESC);

            CREATE INDEX IF NOT EXISTS idx_llm_started ON llm_requests(started_at DESC);
            CREATE INDEX IF NOT EXISTS idx_llm_session ON llm_requests(session_id, started_at DESC);
            CREATE INDEX IF NOT EXISTS idx_llm_turn ON llm_requests(turn_id, step_index ASC);

            CREATE INDEX IF NOT EXISTS idx_tools_turn ON tool_executions(turn_id, started_at ASC);
            CREATE INDEX IF NOT EXISTS idx_tools_call_id ON tool_executions(tool_call_id);
            CREATE INDEX IF NOT EXISTS idx_tools_session ON tool_executions(session_id);
          `);
        }
        db.exec(`PRAGMA user_version = ${LOGS_SCHEMA_VERSION};`);
      });
    }

    // Idempotent guard for incremental columns on existing logs.db files
    const llmCols = db.prepare("PRAGMA table_info(llm_requests)").all() as Array<{ name?: string }>;
    const llmColNames = new Set(llmCols.map((c) => String(c.name ?? "")));
    if (!llmColNames.has("stream_metrics_json")) {
      db.exec("ALTER TABLE llm_requests ADD COLUMN stream_metrics_json TEXT;");
    }
    if (!llmColNames.has("context_used_tokens")) {
      db.exec("ALTER TABLE llm_requests ADD COLUMN context_used_tokens INTEGER;");
    }
    if (!llmColNames.has("context_window_tokens")) {
      db.exec("ALTER TABLE llm_requests ADD COLUMN context_window_tokens INTEGER;");
    }
    if (!llmColNames.has("provider_id")) {
      db.exec("ALTER TABLE llm_requests ADD COLUMN provider_id TEXT;");
    }
    if (!llmColNames.has("profile_id")) {
      db.exec("ALTER TABLE llm_requests ADD COLUMN profile_id TEXT;");
    }
    if (!llmColNames.has("upstream_origin")) {
      db.exec("ALTER TABLE llm_requests ADD COLUMN upstream_origin TEXT;");
    }
    if (!llmColNames.has("auth_header_mode")) {
      db.exec("ALTER TABLE llm_requests ADD COLUMN auth_header_mode TEXT;");
    }

    tightenPermissions(this.dbPath);
    this.db = db;
  }

  recoverInterruptedLogs(): number {
    if (this.closed) return 0;
    const now = Date.now();
    const info = this.db
      .prepare(
        `UPDATE llm_requests
         SET status = 'error',
             error = CASE
               WHEN error IS NOT NULL AND length(error) > 0 THEN error
               ELSE 'Interrupted by server restart'
             END,
             finished_at = COALESCE(finished_at, ?),
             duration_ms = COALESCE(duration_ms, MAX(0, ? - started_at))
         WHERE status = 'pending'`,
      )
      .run(now, now);
    return Number(info.changes ?? 0);
  }

  // ---- Content-addressed Async Blob Storage ----

  /**
   * Computes SHA-256 of redacted JSON synchronously and writes compressed `.json.gz`
   * asynchronously off the hot stream path.
   */
  putBlob(kind: string, value: unknown): string | null {
    if (this.closed || value === undefined || value === null) return null;

    const redacted = redactValue(value, this.redactContext);
    const json = JSON.stringify(redacted);
    const rawBuf = Buffer.from(json, "utf8");
    const hash = crypto.createHash("sha256").update(rawBuf).digest("hex");
    const relPath = `${hash.slice(0, 2)}/${hash}.json.gz`;
    const fullPath = path.join(this.blobsDir, relPath);

    // Dedup check: skip disk write if already indexed
    const existing = this.db
      .prepare(`SELECT hash FROM blobs WHERE hash = ?`)
      .get(hash) as { hash?: string } | undefined;
    if (existing?.hash) {
      return hash;
    }

    const writePromise = (async () => {
      try {
        if (!fs.existsSync(fullPath)) {
          await fs.promises.mkdir(path.dirname(fullPath), { recursive: true, mode: 0o700 });
          const gz = await gzipAsync(rawBuf, { level: 6 });
          const tmpPath = `${fullPath}.${crypto.randomUUID()}.tmp`;
          await fs.promises.writeFile(tmpPath, gz, { mode: 0o600 });
          await fs.promises.rename(tmpPath, fullPath);
          if (!this.closed) {
            this.db
              .prepare(
                `INSERT OR IGNORE INTO blobs (hash, kind, raw_bytes, gz_bytes, file_rel_path, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
              )
              .run(hash, kind, rawBuf.length, gz.length, relPath, Date.now());
          }
        } else if (!this.closed) {
          const stat = await fs.promises.stat(fullPath).catch(() => null);
          this.db
            .prepare(
              `INSERT OR IGNORE INTO blobs (hash, kind, raw_bytes, gz_bytes, file_rel_path, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(hash, kind, rawBuf.length, stat?.size ?? 0, relPath, Date.now());
        }
      } catch {
        // Best-effort blob write; never crash server
      }
    })();

    this.pendingWrites.add(writePromise);
    void writePromise.finally(() => this.pendingWrites.delete(writePromise));
    return hash;
  }

  async readBlob<T = unknown>(hash: string | null | undefined): Promise<T | undefined> {
    if (!hash || this.closed) return undefined;
    const relPath = `${hash.slice(0, 2)}/${hash}.json.gz`;
    const fullPath = path.join(this.blobsDir, relPath);
    try {
      const gz = await fs.promises.readFile(fullPath);
      const raw = await gunzipAsync(gz);
      return JSON.parse(raw.toString("utf8")) as T;
    } catch {
      return undefined;
    }
  }

  // ---- System Logs ----

  insertSystemLog(input: {
    ts?: number;
    level: LogLevel;
    subsystem: LogSubsystem;
    event: string;
    traceId?: string;
    sessionId?: string;
    turnId?: string;
    llmRequestId?: string;
    toolCallId?: string;
    adapterId?: AdapterId;
    durationMs?: number;
    summary: string;
    data?: Record<string, unknown>;
  }): SystemLogEntry | null {
    if (this.closed) return null;

    const ts = input.ts ?? Date.now();
    const safeSummary = redactString(input.summary, this.redactContext).slice(0, 600);
    const safeData = input.data ? redactValue(input.data, this.redactContext) : undefined;
    let dataJson: string | null = null;
    let blobHash: string | null = null;

    if (safeData) {
      const serialized = JSON.stringify(safeData);
      if (serialized.length <= 4096) {
        dataJson = serialized;
      } else {
        dataJson = JSON.stringify({ _truncated: true, bytes: serialized.length });
        blobHash = this.putBlob("system_log", safeData);
      }
    }

    const info = this.db
      .prepare(
        `INSERT INTO system_logs (
           ts, level, subsystem, event,
           trace_id, session_id, turn_id, llm_request_id, tool_call_id, adapter_id,
           duration_ms, summary, data_json, blob_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        input.level,
        input.subsystem,
        input.event,
        input.traceId ?? null,
        input.sessionId ?? null,
        input.turnId ?? null,
        input.llmRequestId ?? null,
        input.toolCallId ?? null,
        input.adapterId ?? null,
        input.durationMs ?? null,
        safeSummary,
        dataJson,
        blobHash,
      );

    return {
      id: Number(info.lastInsertRowid),
      ts,
      level: input.level,
      subsystem: input.subsystem,
      event: input.event,
      traceId: input.traceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      llmRequestId: input.llmRequestId,
      toolCallId: input.toolCallId,
      adapterId: input.adapterId,
      durationMs: input.durationMs,
      summary: safeSummary,
      data: safeData && !blobHash ? safeData : undefined,
      hasBlobPayload: Boolean(blobHash),
    };
  }

  listSystemLogs(filters: {
    subsystem?: string;
    level?: string;
    traceId?: string;
    sessionId?: string;
    turnId?: string;
    llmRequestId?: string;
    toolCallId?: string;
    q?: string;
    beforeId?: number;
    limit?: number;
  } = {}): SystemLogEntry[] {
    if (this.closed) return [];
    const where: string[] = [];
    const params: Array<string | number | null> = [];

    if (filters.subsystem) {
      where.push("subsystem = ?");
      params.push(filters.subsystem);
    }
    if (filters.level) {
      where.push("level = ?");
      params.push(filters.level);
    }
    if (filters.traceId) {
      where.push("trace_id = ?");
      params.push(filters.traceId);
    }
    if (filters.sessionId) {
      where.push("session_id = ?");
      params.push(filters.sessionId);
    }
    if (filters.turnId) {
      where.push("turn_id = ?");
      params.push(filters.turnId);
    }
    if (filters.llmRequestId) {
      where.push("llm_request_id = ?");
      params.push(filters.llmRequestId);
    }
    if (filters.toolCallId) {
      where.push("tool_call_id = ?");
      params.push(filters.toolCallId);
    }
    if (filters.beforeId) {
      where.push("id < ?");
      params.push(filters.beforeId);
    }
    if (filters.q?.trim()) {
      const pattern = `%${escapeLike(filters.q.trim())}%`;
      where.push(
        "(summary LIKE ? ESCAPE '\\' OR event LIKE ? ESCAPE '\\' OR data_json LIKE ? ESCAPE '\\' OR trace_id LIKE ? ESCAPE '\\' OR session_id LIKE ? ESCAPE '\\' OR turn_id LIKE ? ESCAPE '\\' OR llm_request_id LIKE ? ESCAPE '\\' OR tool_call_id LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);

    const rows = this.db
      .prepare(
        `SELECT * FROM system_logs ${whereSql} ORDER BY id DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      level: String(r.level) as LogLevel,
      subsystem: String(r.subsystem) as LogSubsystem,
      event: String(r.event),
      traceId: r.trace_id ? String(r.trace_id) : undefined,
      sessionId: r.session_id ? String(r.session_id) : undefined,
      turnId: r.turn_id ? String(r.turn_id) : undefined,
      llmRequestId: r.llm_request_id ? String(r.llm_request_id) : undefined,
      toolCallId: r.tool_call_id ? String(r.tool_call_id) : undefined,
      adapterId: r.adapter_id ? (String(r.adapter_id) as AdapterId) : undefined,
      durationMs: r.duration_ms != null ? Number(r.duration_ms) : undefined,
      summary: String(r.summary),
      data: safeJsonParse<Record<string, unknown> | undefined>(
        r.data_json ? String(r.data_json) : null,
        undefined,
      ),
      hasBlobPayload: Boolean(r.blob_hash),
    }));
  }

  // ---- LLM Requests ----

  nextStepIndex(turnId?: string): number {
    if (this.closed || !turnId) return 1;
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(step_index), 0) + 1 AS next_step FROM llm_requests WHERE turn_id = ?`)
      .get(turnId) as { next_step?: number } | undefined;
    return Number(row?.next_step ?? 1);
  }

  createLlmRequest(input: {
    id: string;
    traceId?: string;
    sessionId?: string;
    turnId?: string;
    stepIndex: number;
    adapterId?: AdapterId;
    source: LlmRequestSource;
    provider: LlmProvider;
    providerId?: string;
    profileId?: string;
    upstreamOrigin?: string;
    authHeaderMode?: string;
    endpoint: string;
    requestedModel?: string;
    streaming: boolean;
    startedAt: number;
    nightDiscountActive: boolean;
    requestHeaders?: Record<string, string>;
    params?: Record<string, unknown>;
    systemPrompt?: unknown;
    tools?: unknown[];
    messages?: unknown[];
  }): void {
    if (this.closed) return;

    const metaBlobHash = this.putBlob("llm_meta", {
      requestHeaders: input.requestHeaders ?? {},
      params: input.params ?? {},
    });
    const systemHash =
      input.systemPrompt !== undefined ? this.putBlob("llm_system", input.systemPrompt) : null;
    const toolsHash =
      input.tools && input.tools.length > 0 ? this.putBlob("llm_tools", input.tools) : null;

    // O(N) per-message content-addressed deduplication
    let messageHashesJson: string | null = null;
    if (Array.isArray(input.messages)) {
      const hashes = input.messages.map((msg) => this.putBlob("llm_message", msg));
      messageHashesJson = JSON.stringify(hashes);
    }

    this.db
      .prepare(
        `INSERT INTO llm_requests (
           id, trace_id, session_id, turn_id, step_index, adapter_id,
           source, provider, provider_id, profile_id, upstream_origin, auth_header_mode,
           endpoint, requested_model, streaming,
           status, started_at, night_discount_active,
           meta_blob_hash, system_hash, tools_hash, message_hashes_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.traceId ?? null,
        input.sessionId ?? null,
        input.turnId ?? null,
        input.stepIndex,
        input.adapterId ?? null,
        input.source,
        input.provider,
        input.providerId ?? null,
        input.profileId ?? null,
        input.upstreamOrigin ?? null,
        input.authHeaderMode ?? null,
        input.endpoint,
        input.requestedModel ?? null,
        input.streaming ? 1 : 0,
        input.startedAt,
        input.nightDiscountActive ? 1 : 0,
        metaBlobHash,
        systemHash,
        toolsHash,
        messageHashesJson,
      );
  }

  finishLlmRequest(
    id: string,
    patch: {
      actualModel?: string;
      upstreamRequestId?: string;
      httpStatus?: number;
      status: LlmRequestStatus;
      firstByteAt?: number;
      finishedAt: number;
      ttftMs?: number;
      durationMs: number;
      usage?: LlmRequestUsage;
      streamMetrics?: LlmStreamMetrics;
      toolCallCount?: number;
      stopReason?: string;
      error?: string;
      responsePayload?: {
        thinking?: string;
        text?: string;
        toolCalls: Array<{ id?: string; name: string; arguments: unknown }>;
        rawErrorBody?: string;
      };
    },
  ): void {
    if (this.closed) return;

    const responseBlobHash = patch.responsePayload
      ? this.putBlob("llm_response", patch.responsePayload)
      : null;
    const safeError = patch.error
      ? redactString(patch.error, this.redactContext).slice(0, 2000)
      : null;

    this.db
      .prepare(
        `UPDATE llm_requests
         SET actual_model = COALESCE(?, actual_model),
             upstream_request_id = COALESCE(?, upstream_request_id),
             http_status = COALESCE(?, http_status),
             status = ?,
             first_byte_at = COALESCE(?, first_byte_at),
             finished_at = ?,
             ttft_ms = COALESCE(?, ttft_ms),
             duration_ms = ?,
             input_tokens = COALESCE(?, input_tokens),
             output_tokens = COALESCE(?, output_tokens),
             cached_tokens = COALESCE(?, cached_tokens),
             cache_write_tokens = COALESCE(?, cache_write_tokens),
             context_used_tokens = COALESCE(?, context_used_tokens),
             context_window_tokens = COALESCE(?, context_window_tokens),
             stream_metrics_json = COALESCE(?, stream_metrics_json),
             tool_call_count = ?,
             stop_reason = COALESCE(?, stop_reason),
             error = COALESCE(?, error),
             response_blob_hash = COALESCE(?, response_blob_hash)
         WHERE id = ?`,
      )
      .run(
        patch.actualModel ?? null,
        patch.upstreamRequestId ?? null,
        patch.httpStatus ?? null,
        patch.status,
        patch.firstByteAt ?? null,
        patch.finishedAt,
        patch.ttftMs ?? null,
        patch.durationMs,
        patch.usage?.inputTokens ?? null,
        patch.usage?.outputTokens ?? null,
        patch.usage?.cachedTokens ?? null,
        patch.usage?.cacheWriteTokens ?? null,
        patch.usage?.contextUsedTokens ?? null,
        patch.usage?.contextWindowTokens ?? null,
        patch.streamMetrics ? JSON.stringify(patch.streamMetrics) : null,
        patch.toolCallCount ?? 0,
        patch.stopReason ?? null,
        safeError,
        responseBlobHash,
        id,
      );
  }

  private readonly llmWithVpn = `SELECT llm_requests.*,
    (SELECT data_json FROM system_logs
     WHERE turn_id = llm_requests.turn_id AND session_id = llm_requests.session_id
       AND event = 'vpn.egress' ORDER BY ts DESC LIMIT 1) AS vpn_json
    FROM llm_requests`;

  private mapLlmSummary(r: Record<string, unknown>): LlmRequestSummary {
    return {
      id: String(r.id),
      traceId: r.trace_id ? String(r.trace_id) : undefined,
      sessionId: r.session_id ? String(r.session_id) : undefined,
      turnId: r.turn_id ? String(r.turn_id) : undefined,
      stepIndex: Number(r.step_index ?? 1),
      ...(r.vpn_json ? { vpn: safeJsonParse<LlmRequestSummary["vpn"]>(String(r.vpn_json), undefined) } : {}),
      adapterId: r.adapter_id ? (String(r.adapter_id) as AdapterId) : undefined,
      source: String(r.source) as LlmRequestSource,
      provider: String(r.provider) as LlmProvider,
      providerId: r.provider_id ? String(r.provider_id) : undefined,
      profileId: r.profile_id ? String(r.profile_id) : undefined,
      upstreamOrigin: r.upstream_origin ? String(r.upstream_origin) : undefined,
      authHeaderMode: r.auth_header_mode
        ? (String(r.auth_header_mode) as LlmRequestSummary["authHeaderMode"])
        : undefined,
      endpoint: String(r.endpoint),
      requestedModel: r.requested_model ? String(r.requested_model) : undefined,
      actualModel: r.actual_model ? String(r.actual_model) : undefined,
      upstreamRequestId: r.upstream_request_id ? String(r.upstream_request_id) : undefined,
      httpStatus: r.http_status != null ? Number(r.http_status) : undefined,
      status: String(r.status) as LlmRequestStatus,
      streaming: Boolean(r.streaming),
      startedAt: Number(r.started_at),
      firstByteAt: r.first_byte_at != null ? Number(r.first_byte_at) : undefined,
      finishedAt: r.finished_at != null ? Number(r.finished_at) : undefined,
      ttftMs: r.ttft_ms != null ? Number(r.ttft_ms) : undefined,
      durationMs: r.duration_ms != null ? Number(r.duration_ms) : undefined,
      usage: (() => {
        const rawInput = r.input_tokens != null ? Number(r.input_tokens) : undefined;
        const cachedTokens = r.cached_tokens != null ? Number(r.cached_tokens) : undefined;
        const cacheWriteTokens =
          r.cache_write_tokens != null ? Number(r.cache_write_tokens) : undefined;
        return {
          inputTokens:
            rawInput !== undefined
              ? resolveEffectiveInputTokens(rawInput, cachedTokens, cacheWriteTokens)
              : undefined,
          outputTokens: r.output_tokens != null ? Number(r.output_tokens) : undefined,
          cachedTokens,
          cacheWriteTokens,
          contextUsedTokens:
            r.context_used_tokens != null ? Number(r.context_used_tokens) : undefined,
          contextWindowTokens:
            r.context_window_tokens != null ? Number(r.context_window_tokens) : undefined,
        };
      })(),
      streamMetrics: safeJsonParse<LlmStreamMetrics | undefined>(
        r.stream_metrics_json ? String(r.stream_metrics_json) : null,
        undefined,
      ),
      stopReason: r.stop_reason ? String(r.stop_reason) : undefined,
      toolCallCount: Number(r.tool_call_count ?? 0),
      nightDiscountActive: Boolean(r.night_discount_active),
      error: r.error ? String(r.error) : undefined,
    };
  }

  listLlmRequests(filters: {
    sessionId?: string;
    turnId?: string;
    status?: string;
    model?: string;
    limit?: number;
  } = {}): LlmRequestSummary[] {
    if (this.closed) return [];
    const where: string[] = [];
    const params: Array<string | number | null> = [];

    if (filters.sessionId) {
      where.push("session_id = ?");
      params.push(filters.sessionId);
    }
    if (filters.turnId) {
      where.push("turn_id = ?");
      params.push(filters.turnId);
    }
    if (filters.status) {
      where.push("status = ?");
      params.push(filters.status);
    }
    if (filters.model) {
      const pattern = `%${escapeLike(filters.model)}%`;
      where.push("(requested_model LIKE ? ESCAPE '\\' OR actual_model LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
    const order = filters.turnId ? "ORDER BY step_index ASC, started_at ASC" : "ORDER BY started_at DESC";

    const rows = this.db
      .prepare(`${this.llmWithVpn} ${whereSql} ${order} LIMIT ?`)
      .all(...params, limit) as unknown as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapLlmSummary(r));
  }

  getLlmCountsByTurnIds(turnIds: string[]): Record<string, number> {
    if (this.closed || turnIds.length === 0) return {};
    const placeholders = turnIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT turn_id, COUNT(*) AS cnt
         FROM llm_requests
         WHERE turn_id IN (${placeholders})
         GROUP BY turn_id`,
      )
      .all(...turnIds) as unknown as Array<{ turn_id: string; cnt: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[String(r.turn_id)] = Number(r.cnt ?? 0);
    }
    return out;
  }

  async getLlmRequestDetail(id: string): Promise<LlmRequestDetail | null> {
    if (this.closed) return null;
    await this.drainPendingWrites(1000);
    const row = this.db
      .prepare(`${this.llmWithVpn} WHERE id = ?`)
      .get(id) as unknown as Record<string, unknown> | undefined;
    if (!row) return null;

    const summary = this.mapLlmSummary(row);
    const meta = await this.readBlob<{
      requestHeaders?: Record<string, string>;
      params?: Record<string, unknown>;
    }>(row.meta_blob_hash ? String(row.meta_blob_hash) : null);
    const systemPrompt = await this.readBlob(
      row.system_hash ? String(row.system_hash) : null,
    );
    const tools = await this.readBlob<unknown[]>(
      row.tools_hash ? String(row.tools_hash) : null,
    );
    const response = await this.readBlob<LlmRequestDetail["response"]>(
      row.response_blob_hash ? String(row.response_blob_hash) : null,
    );

    const msgHashes = safeJsonParse<Array<string | null>>(
      row.message_hashes_json ? String(row.message_hashes_json) : null,
      [],
    );
    const messages =
      msgHashes.length > 0
        ? await Promise.all(msgHashes.map((h) => this.readBlob(h)))
        : undefined;

    return {
      ...summary,
      requestHeaders: meta?.requestHeaders,
      params: meta?.params,
      systemPrompt,
      tools,
      messages: messages?.filter((m) => m !== undefined),
      response,
    };
  }

  // ---- Tool Executions ----

  getLatestLlmRequestId(turnId: string): string | undefined {
    if (this.closed || !turnId) return undefined;
    const row = this.db
      .prepare(
        `SELECT id FROM llm_requests WHERE turn_id = ? ORDER BY step_index DESC, started_at DESC LIMIT 1`,
      )
      .get(turnId) as { id?: string } | undefined;
    return row?.id;
  }

  recordToolCall(input: {
    sessionId?: string;
    turnId?: string;
    llmRequestId?: string;
    toolCallId: string;
    toolName: string;
    input: unknown;
    startedAt?: number;
  }): void {
    if (this.closed) return;
    const startedAt = input.startedAt ?? Date.now();
    const safeInput = redactValue(input.input, this.redactContext);
    const inputPreview = JSON.stringify(safeInput ?? {}).slice(0, 500);
    const inputBlobHash = this.putBlob("tool_input", safeInput);
    const resolvedLlmReqId =
      input.llmRequestId ?? (input.turnId ? this.getLatestLlmRequestId(input.turnId) : undefined) ?? null;

    if (input.turnId) {
      const clauses = ["tool_call_id = ?", "turn_id = ?"];
      const args: string[] = [input.toolCallId, input.turnId];
      if (input.sessionId) {
        clauses.push("session_id = ?");
        args.push(input.sessionId);
      }
      const existing = this.db
        .prepare(
          `SELECT id FROM tool_executions WHERE ${clauses.join(" AND ")} ORDER BY started_at DESC LIMIT 1`,
        )
        .get(...args) as { id?: string } | undefined;
      if (existing?.id) {
        this.db
          .prepare(
            `UPDATE tool_executions
             SET input_preview = ?,
                 input_blob_hash = ?,
                 llm_request_id = COALESCE(llm_request_id, ?)
             WHERE id = ?`,
          )
          .run(inputPreview, inputBlobHash, resolvedLlmReqId, existing.id);
        return;
      }
    }

    this.db
      .prepare(
        `INSERT INTO tool_executions (
           id, session_id, turn_id, llm_request_id, tool_call_id, tool_name,
           started_at, is_error, input_preview, input_blob_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        input.sessionId ?? null,
        input.turnId ?? null,
        resolvedLlmReqId,
        input.toolCallId,
        input.toolName,
        startedAt,
        inputPreview,
        inputBlobHash,
      );
  }

  recordToolResult(input: {
    sessionId?: string;
    turnId?: string;
    toolCallId: string;
    output: unknown;
    isError?: boolean;
    finishedAt?: number;
    preferFullOverride?: boolean;
  }): void {
    if (this.closed) return;
    const finishedAt = input.finishedAt ?? Date.now();
    const safeOutput = redactValue(input.output, this.redactContext);
    const previewStr =
      typeof safeOutput === "string"
        ? safeOutput.slice(0, 500)
        : JSON.stringify(safeOutput ?? "").slice(0, 500);
    const outputBlobHash = this.putBlob("tool_output", safeOutput);

    const scopeClauses = ["tool_call_id = ?"];
    const scopeArgs: string[] = [input.toolCallId];
    if (input.turnId) {
      scopeClauses.push("turn_id = ?");
      scopeArgs.push(input.turnId);
    }
    if (input.sessionId) {
      scopeClauses.push("session_id = ?");
      scopeArgs.push(input.sessionId);
    }
    // Always scope updates to the turn (or latest matching execution) so reused Codex item_N IDs cannot clobber prior turns.
    const whereSql = input.turnId
      ? scopeClauses.join(" AND ")
      : `id = (SELECT id FROM tool_executions WHERE ${scopeClauses.join(" AND ")} ORDER BY started_at DESC LIMIT 1)`;

    if (input.preferFullOverride) {
      // Called by wire proxy with untruncated tool_result content from next step's messages[]
      this.db
        .prepare(
          `UPDATE tool_executions
           SET output_preview = COALESCE(?, output_preview),
               output_blob_hash = ?,
               finished_at = COALESCE(finished_at, ?)
           WHERE ${whereSql}`,
        )
        .run(previewStr, outputBlobHash, finishedAt, ...scopeArgs);
      return;
    }

    this.db
      .prepare(
        `UPDATE tool_executions
         SET finished_at = ?,
             duration_ms = MAX(0, ? - started_at),
             is_error = ?,
             output_preview = ?,
             output_blob_hash = COALESCE(output_blob_hash, ?)
         WHERE ${whereSql}`,
      )
      .run(
        finishedAt,
        finishedAt,
        input.isError ? 1 : 0,
        previewStr,
        outputBlobHash,
        ...scopeArgs,
      );
  }

  async getTurnTrace(turnId: string): Promise<TurnTraceResponse> {
    await this.drainPendingWrites(1000);
    const llmRequests = this.listLlmRequests({ turnId, limit: 200 });
    const systemLogs = this.listSystemLogs({ turnId, limit: 300 }).reverse();

    const toolRows = this.db
      .prepare(`SELECT * FROM tool_executions WHERE turn_id = ? ORDER BY started_at ASC`)
      .all(turnId) as unknown as Array<Record<string, unknown>>;

    const toolExecutions: ToolExecutionRecord[] = await Promise.all(
      toolRows.map(async (r) => ({
        id: String(r.id),
        sessionId: r.session_id ? String(r.session_id) : undefined,
        turnId: r.turn_id ? String(r.turn_id) : undefined,
        llmRequestId: r.llm_request_id ? String(r.llm_request_id) : undefined,
        toolCallId: String(r.tool_call_id),
        toolName: String(r.tool_name),
        startedAt: Number(r.started_at),
        finishedAt: r.finished_at != null ? Number(r.finished_at) : undefined,
        durationMs: r.duration_ms != null ? Number(r.duration_ms) : undefined,
        isError: Boolean(r.is_error),
        permissionDecision: r.permission_decision ? String(r.permission_decision) : undefined,
        inputPreview: r.input_preview ? String(r.input_preview) : undefined,
        outputPreview: r.output_preview ? String(r.output_preview) : undefined,
        fullInput: await this.readBlob(r.input_blob_hash ? String(r.input_blob_hash) : null),
        fullOutput: await this.readBlob(r.output_blob_hash ? String(r.output_blob_hash) : null),
      })),
    );

    return {
      turnId,
      sessionId: llmRequests[0]?.sessionId ?? systemLogs[0]?.sessionId,
      llmRequests,
      toolExecutions,
      systemLogs,
    };
  }

  // ---- On-demand AGY-style JSONL Export ----

  async exportSessionJsonl(session: SessionDetail): Promise<string> {
    await this.drainPendingWrites(1000);
    const lines: string[] = [];
    let stepIndex = 0;

    lines.push(
      JSON.stringify({
        step_index: stepIndex++,
        source: "SYSTEM",
        type: "SESSION_META",
        status: "DONE",
        created_at: new Date(session.createdAt).toISOString(),
        session_id: session.id,
        kind: session.kind,
        title: session.title,
        work_dir: session.workDir,
        adapter_id: session.adapterId,
        model: session.model,
      }),
    );

    for (const turn of session.turns) {
      lines.push(
        JSON.stringify({
          step_index: stepIndex++,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(turn.startedAt).toISOString(),
          turn_id: turn.id,
          content: redactString(turn.prompt, this.redactContext),
        }),
      );

      const llmReqs = this.listLlmRequests({ turnId: turn.id, limit: 200 });
      for (const req of llmReqs) {
        const detail = await this.getLlmRequestDetail(req.id);
        lines.push(
          JSON.stringify({
            step_index: stepIndex++,
            source: "MODEL",
            type: "LLM_REQUEST",
            status: req.status.toUpperCase(),
            created_at: new Date(req.startedAt).toISOString(),
            turn_id: turn.id,
            llm_request_id: req.id,
            provider: req.provider,
            endpoint: req.endpoint,
            requested_model: req.requestedModel,
            actual_model: req.actualModel,
            http_status: req.httpStatus,
            ttft_ms: req.ttftMs,
            duration_ms: req.durationMs,
            usage: req.usage,
            stop_reason: req.stopReason,
            upstream_request_id: req.upstreamRequestId,
            thinking: detail?.response?.thinking,
            content: detail?.response?.text,
            tool_calls: detail?.response?.toolCalls,
            error: req.error,
          }),
        );
      }

      lines.push(
        JSON.stringify({
          step_index: stepIndex++,
          source: "MODEL",
          type: "TURN_RESULT",
          status: turn.status.toUpperCase(),
          created_at: new Date(turn.finishedAt ?? turn.startedAt).toISOString(),
          turn_id: turn.id,
          duration_ms: turn.durationMs,
          usage: turn.usage,
          content: redactString(turn.text, this.redactContext),
          error: turn.error ? redactString(turn.error, this.redactContext) : undefined,
        }),
      );
    }

    return `${lines.join("\n")}\n`;
  }

  // ---- Cascade Delete, Retention & Bounded Vacuum ----

  deleteSessionLogs(sessionId: string): void {
    if (this.closed) return;
    withTransaction(this.db, () => {
      this.db.prepare(`DELETE FROM system_logs WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM llm_requests WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM tool_executions WHERE session_id = ?`).run(sessionId);
    });
    void this.gcOrphanedBlobs();
  }

  clearAllLogs(): void {
    if (this.closed) return;
    withTransaction(this.db, () => {
      this.db.exec(`DELETE FROM system_logs; DELETE FROM llm_requests; DELETE FROM tool_executions;`);
    });
    void this.gcOrphanedBlobs();
    try {
      this.db.exec("PRAGMA incremental_vacuum(200);");
    } catch {
      // ignore
    }
  }

  private collectReferencedHashes(): Set<string> {
    const refs = new Set<string>();
    const sysRows = this.db
      .prepare(`SELECT blob_hash FROM system_logs WHERE blob_hash IS NOT NULL`)
      .all() as unknown as Array<{ blob_hash: string }>;
    for (const r of sysRows) refs.add(String(r.blob_hash));

    const llmRows = this.db
      .prepare(
        `SELECT meta_blob_hash, system_hash, tools_hash, message_hashes_json, response_blob_hash
         FROM llm_requests`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    for (const r of llmRows) {
      if (r.meta_blob_hash) refs.add(String(r.meta_blob_hash));
      if (r.system_hash) refs.add(String(r.system_hash));
      if (r.tools_hash) refs.add(String(r.tools_hash));
      if (r.response_blob_hash) refs.add(String(r.response_blob_hash));
      if (r.message_hashes_json) {
        for (const h of safeJsonParse<Array<string | null>>(String(r.message_hashes_json), [])) {
          if (h) refs.add(h);
        }
      }
    }

    const toolRows = this.db
      .prepare(
        `SELECT input_blob_hash, output_blob_hash FROM tool_executions
         WHERE input_blob_hash IS NOT NULL OR output_blob_hash IS NOT NULL`,
      )
      .all() as unknown as Array<{ input_blob_hash: string | null; output_blob_hash: string | null }>;
    for (const r of toolRows) {
      if (r.input_blob_hash) refs.add(String(r.input_blob_hash));
      if (r.output_blob_hash) refs.add(String(r.output_blob_hash));
    }
    return refs;
  }

  async gcOrphanedBlobs(): Promise<number> {
    if (this.closed) return 0;
    const refs = this.collectReferencedHashes();
    const allBlobs = this.db
      .prepare(`SELECT hash, file_rel_path FROM blobs`)
      .all() as unknown as Array<{ hash: string; file_rel_path: string }>;

    const toDelete = allBlobs.filter((b) => !refs.has(String(b.hash)));
    if (toDelete.length === 0) return 0;

    withTransaction(this.db, () => {
      const delStmt = this.db.prepare(`DELETE FROM blobs WHERE hash = ?`);
      for (const b of toDelete) {
        delStmt.run(b.hash);
      }
    });

    await Promise.all(
      toDelete.map((b) =>
        fs.promises.unlink(path.join(this.blobsDir, String(b.file_rel_path))).catch(() => undefined),
      ),
    );
    return toDelete.length;
  }

  private getStorageBytes(): { blobBytes: number; dbBytes: number; totalBytes: number } {
    const blobRow = this.db
      .prepare(`SELECT COALESCE(SUM(gz_bytes), 0) AS total FROM blobs`)
      .get() as { total?: number } | undefined;
    const blobBytes = Number(blobRow?.total ?? 0);
    let dbBytes = 0;
    for (const suffix of ["", "-wal"]) {
      try {
        const st = fs.statSync(`${this.dbPath}${suffix}`);
        dbBytes += st.size;
      } catch {
        // file may not exist
      }
    }
    return { blobBytes, dbBytes, totalBytes: blobBytes + dbBytes };
  }

  async prune(options?: {
    retentionDays?: number;
    maxBytes?: number;
    maxSystemLogs?: number;
    maxToolExecs?: number;
  }): Promise<{
    deletedLogs: number;
    deletedLlm: number;
    deletedBlobs: number;
  }> {
    if (this.closed) return { deletedLogs: 0, deletedLlm: 0, deletedBlobs: 0 };
    const days = options?.retentionDays ?? this.retentionDays;
    const maxBytes = options?.maxBytes ?? this.maxBytes;
    const maxSystemLogs = options?.maxSystemLogs ?? this.maxSystemLogs;
    const maxToolExecs = options?.maxToolExecs ?? this.maxToolExecs;
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;

    let deletedLogs = 0;
    let deletedLlm = 0;

    // 1. Age-based retention + row-count caps
    withTransaction(this.db, () => {
      deletedLogs += Number(
        this.db.prepare(`DELETE FROM system_logs WHERE ts < ?`).run(cutoff).changes ?? 0,
      );
      deletedLlm += Number(
        this.db.prepare(`DELETE FROM llm_requests WHERE started_at < ?`).run(cutoff).changes ?? 0,
      );
      this.db.prepare(`DELETE FROM tool_executions WHERE started_at < ?`).run(cutoff);

      const sysCount = Number(
        (this.db.prepare(`SELECT COUNT(*) AS c FROM system_logs`).get() as { c?: number })?.c ?? 0,
      );
      if (sysCount > maxSystemLogs) {
        const overflow = sysCount - maxSystemLogs;
        deletedLogs += Number(
          this.db
            .prepare(
              `DELETE FROM system_logs WHERE id IN (SELECT id FROM system_logs ORDER BY id ASC LIMIT ?)`,
            )
            .run(overflow).changes ?? 0,
        );
      }

      const toolCount = Number(
        (this.db.prepare(`SELECT COUNT(*) AS c FROM tool_executions`).get() as { c?: number })?.c ??
          0,
      );
      if (toolCount > maxToolExecs) {
        const overflow = toolCount - maxToolExecs;
        this.db
          .prepare(
            `DELETE FROM tool_executions WHERE id IN (SELECT id FROM tool_executions ORDER BY started_at ASC LIMIT ?)`,
          )
          .run(overflow);
      }
    });

    let deletedBlobs = await this.gcOrphanedBlobs();

    // 2. Size-cap loop: prune oldest records until total storage (blobs + db + WAL) fits under maxBytes
    const MAX_PRUNE_ROUNDS = 50;
    for (let round = 0; round < MAX_PRUNE_ROUNDS; round += 1) {
      const { totalBytes } = this.getStorageBytes();
      if (totalBytes <= maxBytes) break;

      let removedAny = false;
      withTransaction(this.db, () => {
        const extraLlm = Number(
          this.db
            .prepare(
              `DELETE FROM llm_requests
               WHERE id IN (SELECT id FROM llm_requests ORDER BY started_at ASC LIMIT 50)`,
            )
            .run().changes ?? 0,
        );
        if (extraLlm > 0) {
          deletedLlm += extraLlm;
          removedAny = true;
          return;
        }
        const extraTools = Number(
          this.db
            .prepare(
              `DELETE FROM tool_executions
               WHERE id IN (SELECT id FROM tool_executions ORDER BY started_at ASC LIMIT 50)`,
            )
            .run().changes ?? 0,
        );
        if (extraTools > 0) {
          removedAny = true;
          return;
        }
        const extraLogs = Number(
          this.db
            .prepare(
              `DELETE FROM system_logs
               WHERE id IN (SELECT id FROM system_logs ORDER BY id ASC LIMIT 1000)`,
            )
            .run().changes ?? 0,
        );
        if (extraLogs > 0) {
          deletedLogs += extraLogs;
          removedAny = true;
        }
      });

      if (!removedAny) break;
      deletedBlobs += await this.gcOrphanedBlobs();
    }

    // 3. Reclaim SQLite free pages and truncate WAL file
    try {
      this.db.exec("PRAGMA incremental_vacuum(500);");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore if concurrent reader blocks truncate checkpoint
    }

    return { deletedLogs, deletedLlm, deletedBlobs };
  }

  getSessionContextStats(
    sessionId: string,
    adapterId?: string,
    sinceTs?: number,
  ): SessionContextStats {
    if (this.closed) {
      return {
        sessionId,
        requestCount: 0,
        totalInputTokens: 0,
        totalCachedTokens: 0,
        totalOutputTokens: 0,
        cacheHitRate: null,
        lastInputTokens: 0,
        lastCachedTokens: 0,
        lastContextUsedTokens: null,
        contextWindowTokens: null,
        lastRequestAt: null,
        coldMissCount: 0,
      };
    }

    let filterSql = "";
    const queryParams: Array<string | number> = [sessionId];
    if (adapterId) {
      filterSql += " AND adapter_id = ?";
      queryParams.push(adapterId);
    }
    if (sinceTs !== undefined && Number.isFinite(sinceTs) && sinceTs > 0) {
      filterSql += " AND started_at >= ?";
      queryParams.push(sinceTs);
    }

    const agg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS request_count,
           COALESCE(SUM(${EFFECTIVE_INPUT_SQL}), 0) AS total_input,
           COALESCE(SUM(cached_tokens), 0) AS total_cached,
           COALESCE(SUM(output_tokens), 0) AS total_output,
           COALESCE(SUM(
             CASE
               WHEN (${EFFECTIVE_INPUT_SQL}) >= 20000
                 AND (COALESCE(cached_tokens, 0) * 1.0 / (${EFFECTIVE_INPUT_SQL})) < 0.3
               THEN 1
               ELSE 0
             END
           ), 0) AS cold_miss_count
         FROM llm_requests
         WHERE session_id = ? AND status = 'completed'${filterSql}`,
      )
      .get(...queryParams) as
      | {
          request_count?: number;
          total_input?: number;
          total_cached?: number;
          total_output?: number;
          cold_miss_count?: number;
        }
      | undefined;

    const latest = this.db
      .prepare(
        `SELECT input_tokens, cached_tokens, cache_write_tokens,
                context_used_tokens, context_window_tokens,
                source, tool_call_count, started_at
         FROM llm_requests
         WHERE session_id = ? AND status = 'completed'${filterSql}
           AND (input_tokens IS NOT NULL OR context_used_tokens IS NOT NULL)
         ORDER BY started_at DESC
         LIMIT 1`,
      )
      .get(...queryParams) as
      | {
          input_tokens?: number | null;
          cached_tokens?: number | null;
          cache_write_tokens?: number | null;
          context_used_tokens?: number | null;
          context_window_tokens?: number | null;
          source?: string | null;
          tool_call_count?: number | null;
          started_at?: number;
        }
      | undefined;

    const totalInputTokens = Number(agg?.total_input ?? 0);
    const totalCachedTokens = Number(agg?.total_cached ?? 0);
    const cacheHitRate =
      totalInputTokens > 0 ? Math.round((totalCachedTokens / totalInputTokens) * 1000) / 10 : null;

    let lastContextUsedTokens: number | null = null;
    if (latest?.context_used_tokens != null) {
      lastContextUsedTokens = Number(latest.context_used_tokens);
    } else if (latest) {
      const isMultiStepCumulativeOnly =
        latest.source === "adapter_events" && Number(latest.tool_call_count ?? 0) > 0;
      if (!isMultiStepCumulativeOnly) {
        lastContextUsedTokens = resolveEffectiveInputTokens(
          latest.input_tokens != null ? Number(latest.input_tokens) : undefined,
          latest.cached_tokens != null ? Number(latest.cached_tokens) : undefined,
          latest.cache_write_tokens != null ? Number(latest.cache_write_tokens) : undefined,
        );
      }
    }

    const contextWindowTokens =
      latest?.context_window_tokens != null ? Number(latest.context_window_tokens) : null;

    return {
      sessionId,
      requestCount: Number(agg?.request_count ?? 0),
      totalInputTokens,
      totalCachedTokens,
      totalOutputTokens: Number(agg?.total_output ?? 0),
      cacheHitRate,
      lastInputTokens: lastContextUsedTokens ?? 0,
      lastCachedTokens: Number(latest?.cached_tokens ?? 0),
      lastContextUsedTokens,
      contextWindowTokens,
      lastRequestAt: latest?.started_at != null ? Number(latest.started_at) : null,
      coldMissCount: Number(agg?.cold_miss_count ?? 0),
    };
  }

  getStats(): LogsStatsResponse {
    if (this.closed) {
      return {
        systemLogsCount: 0,
        llmRequestsCount: 0,
        toolExecutionsCount: 0,
        blobsCount: 0,
        totalBlobBytes: 0,
        retentionDays: this.retentionDays,
        maxBytes: this.maxBytes,
        totalInputTokens: 0,
        totalCachedTokens: 0,
        cacheHitRate: null,
        coldMissCount: 0,
        todayInputTokens: 0,
        todayCachedTokens: 0,
        todayCacheHitRate: null,
      };
    }
    const sys = this.db.prepare(`SELECT COUNT(*) AS c FROM system_logs`).get() as { c: number };
    const llm = this.db.prepare(`SELECT COUNT(*) AS c FROM llm_requests`).get() as { c: number };
    const tools = this.db.prepare(`SELECT COUNT(*) AS c FROM tool_executions`).get() as { c: number };
    const blobs = this.db
      .prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(gz_bytes), 0) AS bytes FROM blobs`)
      .get() as { c: number; bytes: number };

    const nowDate = new Date();
    const startOfTodayMs = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate(),
    ).getTime();

    const cacheAgg = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(${EFFECTIVE_INPUT_SQL}), 0) AS total_input,
           COALESCE(SUM(cached_tokens), 0) AS total_cached,
           COALESCE(SUM(
             CASE
               WHEN (${EFFECTIVE_INPUT_SQL}) >= 20000
                 AND (COALESCE(cached_tokens, 0) * 1.0 / (${EFFECTIVE_INPUT_SQL})) < 0.3
               THEN 1
               ELSE 0
             END
           ), 0) AS cold_miss_count,
           COALESCE(SUM(CASE WHEN started_at >= ? THEN (${EFFECTIVE_INPUT_SQL}) ELSE 0 END), 0) AS today_input,
           COALESCE(SUM(CASE WHEN started_at >= ? THEN cached_tokens ELSE 0 END), 0) AS today_cached
         FROM llm_requests
         WHERE status = 'completed'`,
      )
      .get(startOfTodayMs, startOfTodayMs) as
      | {
          total_input?: number;
          total_cached?: number;
          cold_miss_count?: number;
          today_input?: number;
          today_cached?: number;
        }
      | undefined;

    const totalInputTokens = Number(cacheAgg?.total_input ?? 0);
    const totalCachedTokens = Number(cacheAgg?.total_cached ?? 0);
    const todayInputTokens = Number(cacheAgg?.today_input ?? 0);
    const todayCachedTokens = Number(cacheAgg?.today_cached ?? 0);

    return {
      systemLogsCount: Number(sys?.c ?? 0),
      llmRequestsCount: Number(llm?.c ?? 0),
      toolExecutionsCount: Number(tools?.c ?? 0),
      blobsCount: Number(blobs?.c ?? 0),
      totalBlobBytes: Number(blobs?.bytes ?? 0),
      retentionDays: this.retentionDays,
      maxBytes: this.maxBytes,
      totalInputTokens,
      totalCachedTokens,
      cacheHitRate:
        totalInputTokens > 0 ? Math.round((totalCachedTokens / totalInputTokens) * 1000) / 10 : null,
      coldMissCount: Number(cacheAgg?.cold_miss_count ?? 0),
      todayInputTokens,
      todayCachedTokens,
      todayCacheHitRate:
        todayInputTokens > 0 ? Math.round((todayCachedTokens / todayInputTokens) * 1000) / 10 : null,
    };
  }

  async drainPendingWrites(timeoutMs = 1000): Promise<void> {
    if (this.pendingWrites.size === 0) return;
    await Promise.race([
      Promise.allSettled([...this.pendingWrites]),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.drainPendingWrites(1000);
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore
    }
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
