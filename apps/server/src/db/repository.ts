import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  AdapterId,
  AttachedContext,
  HqAgentProfile,
  HqApprovalItem,
  HqApprovalKind,
  HqApprovalPayload,
  HqApprovalPolicy,
  HqApprovalStatus,
  HqDeployScope,
  HqPeekTurnResponse,
  HqPendingRestartRecord,
  HqProjectLock,
  HqReplyRef,
  HqRole,
  HqTaskAssignedRole,
  HqTaskRecord,
  HqTaskStatus,
  PatchHqProfileModelBody,
  PermissionMode,
  ProjectRecord,
  ProjectRunbook,
  QueuedMessage,
  SessionDetail,
  SessionKind,
  SessionSummary,
  SessionTurnsPage,
  SessionType,
  StoredPermissionEvent,
  StoredToolTrace,
  StoredTurn,
  StoredTurnBlock,
  BackgroundTaskKind,
  BackgroundTaskStatus,
  BackgroundTaskSummary,
  ScheduledJobKind,
  ScheduledJobStatus,
  ScheduledJobSummary,
  SessionTodoItem,
  TodoStatus,
  TurnStatus,
  TurnTrigger,
  TurnWidget,
  UpsertHqAgentProfile,
  UpsertProjectRunbook,
  UsageMetrics,
} from "@studio/protocol";
import { upsertTurnWidgetBlock } from "@studio/protocol";
import { extractSearchableToolsText, withTransaction } from "./database.js";
import { getFastGitBranch } from "../workspace/security.js";

interface RawProjectRow {
  id: string;
  name: string;
  path: string;
  node_id?: string | null;
  pinned: number;
  default_adapter?: string | null;
  default_model?: string | null;
  default_thinking_level?: string | null;
  system_prompt?: string | null;
  append_to_global?: number | null;
  created_at: number;
  updated_at: number;
  session_count?: number;
}

interface RawSessionRow {
  id: string;
  kind: SessionKind;
  project_id: string | null;
  project_name?: string | null;
  work_dir: string;
  is_scratch: number;
  node_id?: string | null;
  title: string;
  title_locked?: number;
  adapter_id: AdapterId;
  account_id?: string | null;
  model: string;
  thinking_level?: string | null;
  permission_mode: PermissionMode;
  external_session_id: string | null;
  external_session_adapter_id?: AdapterId | null;
  external_session_account_id?: string | null;
  compacted_summary?: string | null;
  compacted_archive_path?: string | null;
  compacted_at?: number | null;
  compacted_up_to_seq?: number | null;
  handover_kind?: string | null;
  pinned: number;
  archived: number;
  created_at: number;
  updated_at: number;
  last_message_at: number;
  turn_count?: number;
  running_task_count?: number;
  active_schedule_count?: number;
  session_type?: string | null;
  parent_session_id?: string | null;
  parent_turn_id?: string | null;
  subagent_role?: string | null;
  subagent_closed?: number | null;
  subagent_count?: number | null;
  running_subagent_count?: number | null;
  hq_role?: string | null;
  hq_agent_id?: string | null;
}

export interface SubagentSessionRow extends SessionSummary {
  activeTurnId?: string;
  activeTurnStatus?: "queued" | "running";
  lastTurnStatus?: TurnStatus;
  lastTurnPreview?: string;
  lastTurnError?: string;
}

export interface TurnSearchHitRow {
  sessionId: string;
  sessionTitle: string;
  sessionType: SessionType;
  parentSessionId: string | null;
  subagentRole: string | null;
  projectId: string | null;
  projectName?: string;
  nodeId: string | null;
  sessionAdapterId: AdapterId;
  sessionModel: string;
  archived: boolean;
  turnId: string;
  seq: number;
  trigger: TurnTrigger;
  adapterId: AdapterId;
  model: string;
  status: TurnStatus;
  startedAt: number;
  durationMs?: number;
  prompt: string;
  text: string;
  error?: string;
  tools: StoredToolTrace[];
}

interface RawTurnRow {
  id: string;
  session_id: string;
  seq: number;
  trigger?: TurnTrigger;
  prompt: string;
  attached_context_json: string | null;
  adapter_id: AdapterId;
  account_id?: string | null;
  model: string;
  thinking_level?: string | null;
  permission_mode: PermissionMode;
  thinking: string;
  text: string;
  tools_json: string;
  blocks_json?: string | null;
  permissions_json: string;
  usage_json: string | null;
  error: string | null;
  status: TurnStatus;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  revision?: number | null;
  hq_reply_ref_json?: string | null;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`);
}

const SELF_HISTORY_TOOL_RE =
  /(?:^|:)(?:conversation_(?:search|read_turn)|search_conversations|get_conversation|read_conversation_turn)$/i;

export function buildSafeFtsMatchQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 16);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapProjectRow(row: RawProjectRow, activeCounts?: Map<string, number>): ProjectRecord {
  const nodeId = row.node_id ? String(row.node_id) : null;
  // Node projects live on the remote disk; existence was verified via the
  // tunnel at creation time. No cheap way to re-stat them on every list.
  const exists = nodeId ? true : fs.existsSync(row.path);
  const git = !nodeId && exists ? getFastGitBranch(row.path) : { isGitRepo: false };
  return {
    id: String(row.id),
    name: String(row.name),
    path: String(row.path),
    nodeId,
    exists,
    pinned: Boolean(row.pinned),
    defaultAdapter: row.default_adapter ? (String(row.default_adapter) as AdapterId) : null,
    defaultModel: row.default_model ? String(row.default_model) : null,
    defaultThinkingLevel: row.default_thinking_level ? String(row.default_thinking_level) : null,
    systemPrompt: row.system_prompt != null ? String(row.system_prompt) : null,
    appendToGlobalPrompt: row.append_to_global == null ? true : Boolean(row.append_to_global),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    sessionCount: Number(row.session_count ?? 0),
    activeCount: activeCounts?.get(String(row.id)) ?? 0,
    isGitRepo: git.isGitRepo,
    gitBranch: git.gitBranch,
  };
}

function mapSessionRow(row: RawSessionRow): SessionSummary {
  const workDir = String(row.work_dir);
  const nodeId = row.node_id ? String(row.node_id) : null;
  return {
    id: String(row.id),
    kind: row.kind as SessionKind,
    projectId: row.project_id ? String(row.project_id) : null,
    projectName: row.project_name ? String(row.project_name) : undefined,
    workDir,
    workDirExists: nodeId ? true : fs.existsSync(workDir),
    isScratch: Boolean(row.is_scratch),
    nodeId,
    title: String(row.title),
    titleLocked: Boolean(row.title_locked),
    adapterId: row.adapter_id as AdapterId,
    accountId: row.account_id ? String(row.account_id) : undefined,
    model: String(row.model),
    thinkingLevel: row.thinking_level ? String(row.thinking_level) : undefined,
    permissionMode: row.permission_mode as PermissionMode,
    externalSessionId: row.external_session_id ? String(row.external_session_id) : undefined,
    externalSessionAdapterId: row.external_session_adapter_id
      ? (String(row.external_session_adapter_id) as AdapterId)
      : undefined,
    externalSessionAccountId: row.external_session_account_id
      ? String(row.external_session_account_id)
      : undefined,
    compactedAt: row.compacted_at != null ? Number(row.compacted_at) : undefined,
    compactedUpToSeq: row.compacted_up_to_seq != null ? Number(row.compacted_up_to_seq) : undefined,
    hasCompactedSummary: Boolean(row.compacted_summary && String(row.compacted_summary).trim().length > 0),
    handoverKind:
      row.handover_kind === "revert"
        ? "revert"
        : row.handover_kind === "switch"
          ? "switch"
          : row.handover_kind === "compact"
            ? "compact"
            : undefined,
    pinned: Boolean(row.pinned),
    archived: Boolean(row.archived),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastMessageAt: Number(row.last_message_at),
    turnCount: Number(row.turn_count ?? 0),
    runningTaskCount: Number(row.running_task_count ?? 0),
    activeScheduleCount: Number(row.active_schedule_count ?? 0),
    sessionType: row.session_type === "sub" ? "sub" : "main",
    parentSessionId: row.parent_session_id ? String(row.parent_session_id) : null,
    parentTurnId: row.parent_turn_id ? String(row.parent_turn_id) : null,
    subagentRole: row.subagent_role ? String(row.subagent_role) : null,
    subagentClosed: Boolean(row.subagent_closed),
    ...(row.subagent_count != null ? { subagentCount: Number(row.subagent_count) } : {}),
    ...(row.running_subagent_count != null
      ? { runningSubagentCount: Number(row.running_subagent_count) }
      : {}),
    hqRole:
      row.hq_role === "chief" ||
      row.hq_role === "lead" ||
      row.hq_role === "devops" ||
      row.hq_role === "worker"
        ? (row.hq_role as HqRole)
        : null,
    hqAgentId: row.hq_agent_id ? String(row.hq_agent_id) : null,
  };
}

interface RawQueuedMessageRow {
  id: string;
  session_id: string;
  trigger?: TurnTrigger;
  prompt: string;
  attached_context_json: string | null;
  adapter_id: AdapterId;
  account_id?: string | null;
  model: string;
  thinking_level?: string | null;
  permission_mode: PermissionMode;
  created_at: number;
}

function mapQueuedMessageRow(row: RawQueuedMessageRow): QueuedMessage {
  let attachedContext: AttachedContext[] | undefined;
  if (row.attached_context_json) {
    try {
      const parsed = JSON.parse(String(row.attached_context_json)) as AttachedContext[];
      if (Array.isArray(parsed) && parsed.length > 0) attachedContext = parsed;
    } catch {
      attachedContext = undefined;
    }
  }
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    trigger: (row.trigger as TurnTrigger | undefined) ?? "user",
    prompt: String(row.prompt),
    attachedContext,
    adapterId: row.adapter_id as AdapterId,
    ...(row.account_id ? { accountId: String(row.account_id) } : { accountId: null }),
    model: String(row.model),
    ...(row.thinking_level
      ? { thinkingLevel: String(row.thinking_level) }
      : { thinkingLevel: null }),
    permissionMode: row.permission_mode as PermissionMode,
    createdAt: Number(row.created_at),
  };
}

function mapTurnRow(row: RawTurnRow): StoredTurn {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    seq: Number(row.seq),
    trigger: (row.trigger as TurnTrigger | undefined) ?? "user",
    prompt: String(row.prompt),
    attachedContext: safeJsonParse<AttachedContext[] | undefined>(
      row.attached_context_json,
      undefined,
    ),
    adapterId: row.adapter_id as AdapterId,
    accountId: row.account_id ? String(row.account_id) : undefined,
    model: String(row.model),
    thinkingLevel: row.thinking_level ? String(row.thinking_level) : undefined,
    permissionMode: row.permission_mode as PermissionMode,
    thinking: String(row.thinking ?? ""),
    text: String(row.text ?? ""),
    tools: safeJsonParse<StoredToolTrace[]>(row.tools_json, []),
    blocks: safeJsonParse<StoredTurnBlock[]>(row.blocks_json, []),
    permissions: safeJsonParse<StoredPermissionEvent[]>(row.permissions_json, []),
    usage: safeJsonParse<UsageMetrics | undefined>(row.usage_json, undefined),
    error: row.error ? String(row.error) : undefined,
    status: row.status as TurnStatus,
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at != null ? Number(row.finished_at) : undefined,
    durationMs: row.duration_ms != null ? Number(row.duration_ms) : undefined,
    revision: row.revision != null && Number(row.revision) > 0 ? Number(row.revision) : undefined,
    hqReplyRef: safeJsonParse<HqReplyRef | null>(row.hq_reply_ref_json ?? null, null),
  };
}


export interface BackgroundTaskRecord extends BackgroundTaskSummary {
  logPath: string;
}

interface RawBackgroundTaskRow {
  id: string;
  session_id: string;
  origin_turn_id: string | null;
  kind: BackgroundTaskKind;
  summary: string;
  command: string;
  cwd: string;
  tty: number;
  pid: number | null;
  status: BackgroundTaskStatus;
  exit_code: number | null;
  signal: string | null;
  wake_on_exit: number;
  wake_on_pattern: string | null;
  pattern_matched: number;
  log_path: string;
  log_bytes: number;
  started_at: number;
  finished_at: number | null;
}

function mapBackgroundTaskRow(row: RawBackgroundTaskRow): BackgroundTaskRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    originTurnId: row.origin_turn_id ? String(row.origin_turn_id) : undefined,
    kind: row.kind as BackgroundTaskKind,
    summary: String(row.summary),
    command: String(row.command),
    cwd: String(row.cwd),
    tty: Boolean(row.tty),
    pid: row.pid != null ? Number(row.pid) : null,
    status: row.status as BackgroundTaskStatus,
    exitCode: row.exit_code != null ? Number(row.exit_code) : null,
    signal: row.signal != null ? String(row.signal) : null,
    wakeOnExit: Boolean(row.wake_on_exit),
    wakeOnPattern: row.wake_on_pattern != null ? String(row.wake_on_pattern) : null,
    patternMatched: Boolean(row.pattern_matched),
    logPath: String(row.log_path),
    logBytes: Number(row.log_bytes ?? 0),
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at != null ? Number(row.finished_at) : null,
  };
}

export function toBackgroundTaskSummary(rec: BackgroundTaskRecord): BackgroundTaskSummary {
  const { logPath: _ignored, ...summary } = rec;
  return summary;
}

interface RawScheduledJobRow {
  id: string;
  session_id: string;
  kind: ScheduledJobKind;
  prompt: string;
  cron_expr: string | null;
  fire_at: number | null;
  cancel_on: string;
  is_daemon: number;
  max_iterations: number | null;
  fired_count: number;
  status: ScheduledJobStatus;
  created_at: number;
  last_fired_at: number | null;
}

function mapScheduledJobRow(row: RawScheduledJobRow): ScheduledJobSummary {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    kind: row.kind as ScheduledJobKind,
    prompt: String(row.prompt),
    cronExpr: row.cron_expr != null ? String(row.cron_expr) : null,
    fireAt: row.fire_at != null ? Number(row.fire_at) : null,
    cancelOn: String(row.cancel_on ?? "never"),
    isDaemon: Boolean(row.is_daemon),
    maxIterations: row.max_iterations != null ? Number(row.max_iterations) : null,
    firedCount: Number(row.fired_count ?? 0),
    status: row.status as ScheduledJobStatus,
    createdAt: Number(row.created_at),
    lastFiredAt: row.last_fired_at != null ? Number(row.last_fired_at) : null,
  };
}

export class StudioRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // ---- Projects ----

  listProjects(activeCountsByProjectId?: Map<string, number>): ProjectRecord[] {
    const rows = this.db
      .prepare(
        `
        SELECT p.*,
          (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.archived = 0 AND s.session_type = 'main') AS session_count
        FROM projects p
        ORDER BY p.pinned DESC, p.updated_at DESC, p.name ASC
      `,
      )
      .all() as unknown as RawProjectRow[];
    return rows.map((r) => mapProjectRow(r, activeCountsByProjectId));
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db
      .prepare(
        `
        SELECT p.*,
          (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.archived = 0 AND s.session_type = 'main') AS session_count
        FROM projects p
        WHERE p.id = ?
      `,
      )
      .get(id) as unknown as RawProjectRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  getProjectByPath(canonicalPath: string, nodeId: string | null = null): ProjectRecord | null {
    const row = this.db
      .prepare(
        `
        SELECT p.*,
          (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.archived = 0 AND s.session_type = 'main') AS session_count
        FROM projects p
        WHERE p.path = ? AND p.node_id IS ?
      `,
      )
      .get(canonicalPath, nodeId) as unknown as RawProjectRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  createProject(input: { path: string; name?: string; nodeId?: string | null }): ProjectRecord {
    const nodeId = input.nodeId ?? null;
    const existing = this.getProjectByPath(input.path, nodeId);
    if (existing) {
      return existing;
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const name =
      input.name?.trim() || path.basename(input.path) || (nodeId ? "root" : input.path);

    this.db
      .prepare(
        `INSERT INTO projects (id, name, path, node_id, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, name, input.path, nodeId, now, now);

    return this.getProject(id)!;
  }

  updateProject(
    id: string,
    patch: {
      name?: string;
      pinned?: boolean;
      defaultAdapter?: AdapterId | null;
      defaultModel?: string | null;
      defaultThinkingLevel?: string | null;
      systemPrompt?: string | null;
      appendToGlobalPrompt?: boolean;
    },
  ): ProjectRecord | null {
    const current = this.getProject(id);
    if (!current) return null;
    const now = Date.now();
    const nextDefaultModel =
      patch.defaultModel !== undefined
        ? patch.defaultModel?.trim() || null
        : current.defaultModel;
    const nextDefaultAdapter: AdapterId | null =
      nextDefaultModel === null
        ? null
        : patch.defaultAdapter !== undefined
          ? patch.defaultAdapter ?? null
          : current.defaultAdapter;
    const nextDefaultThinkingLevel =
      nextDefaultModel === null
        ? null
        : patch.defaultThinkingLevel !== undefined
          ? patch.defaultThinkingLevel?.trim() || null
          : current.defaultThinkingLevel;
    const nextSystemPrompt =
      patch.systemPrompt !== undefined ? patch.systemPrompt : current.systemPrompt;
    const nextAppendToGlobal =
      patch.appendToGlobalPrompt !== undefined
        ? patch.appendToGlobalPrompt
        : current.appendToGlobalPrompt;
    this.db
      .prepare(
        `UPDATE projects
         SET name = ?, pinned = ?, default_adapter = ?, default_model = ?, default_thinking_level = ?, system_prompt = ?, append_to_global = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : current.name,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : current.pinned ? 1 : 0,
        nextDefaultAdapter,
        nextDefaultModel,
        nextDefaultThinkingLevel,
        nextSystemPrompt,
        nextAppendToGlobal ? 1 : 0,
        now,
        id,
      );
    return this.getProject(id);
  }

  listProjectSessionIds(projectId: string): string[] {
    const rows = this.db
      .prepare(`SELECT id FROM sessions WHERE project_id = ?`)
      .all(projectId) as unknown as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  listNodeSessionIds(nodeId: string): string[] {
    const rows = this.db
      .prepare(`SELECT id FROM sessions WHERE node_id = ?`)
      .all(nodeId) as unknown as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  deleteProject(id: string, options: { deleteSessions?: boolean } = {}): boolean {
    return withTransaction(this.db, () => {
      const existing = this.db
        .prepare(`SELECT id FROM projects WHERE id = ?`)
        .get(id) as unknown as { id: string } | undefined;
      if (!existing) return false;

      if (options.deleteSessions) {
        this.db
          .prepare(
            `DELETE FROM turns_fts
             WHERE session_id IN (
               SELECT id FROM sessions WHERE project_id = ?
               UNION
               SELECT c.id FROM sessions c
               JOIN sessions p ON p.id = c.parent_session_id
               WHERE p.project_id = ?
             )`,
          )
          .run(id, id);
        this.db.prepare(`DELETE FROM sessions WHERE project_id = ?`).run(id);
      } else {
        // Preserve session history cleanly by converting project sessions to standalone conversations
        const now = Date.now();
        this.db
          .prepare(
            `UPDATE sessions
             SET kind = 'conversation', project_id = NULL, updated_at = ?
             WHERE project_id = ?`,
          )
          .run(now, id);
      }

      const info = this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
      return Number(info.changes ?? 0) > 0;
    });
  }

  // ---- Sessions ----

  listSessions(filters: {
    view?: "recent" | "conversations" | "project" | "all";
    projectId?: string;
    projectIds?: string[];
    search?: string;
    includeArchived?: boolean;
    includeSubagents?: boolean;
    includeHqSystem?: boolean;
    hqRole?: HqRole;
    parentSessionId?: string;
    nodeId?: string;
    adapterId?: AdapterId;
    limit?: number;
    offset?: number;
  } = {}): SessionSummary[] {
    const where: string[] = [];
    const params: Array<string | number | null> = [];

    if (!filters.includeArchived) {
      where.push("s.archived = 0");
    }

    if (filters.parentSessionId) {
      where.push("s.parent_session_id = ?");
      params.push(filters.parentSessionId);
    } else if (!filters.includeSubagents) {
      where.push("s.session_type = 'main'");
    }

    if (filters.hqRole) {
      where.push("s.hq_role = ?");
      params.push(filters.hqRole);
    } else if (!filters.includeHqSystem && !filters.parentSessionId) {
      where.push("(s.hq_role IS NULL OR s.hq_role = 'worker')");
    }

    if (filters.view === "conversations") {
      where.push("s.kind = 'conversation'");
    } else if (filters.view === "project") {
      where.push("s.kind = 'project'");
    }

    if (filters.projectIds && filters.projectIds.length > 0) {
      where.push(`s.project_id IN (${filters.projectIds.map(() => "?").join(", ")})`);
      params.push(...filters.projectIds);
    } else if (filters.projectId) {
      where.push("s.project_id = ?");
      params.push(filters.projectId);
    }

    if (filters.nodeId) {
      where.push("s.node_id = ?");
      params.push(filters.nodeId);
    }

    if (filters.adapterId) {
      where.push("s.adapter_id = ?");
      params.push(filters.adapterId);
    }

    if (filters.search?.trim()) {
      const pattern = `%${escapeLike(filters.search.trim())}%`;
      where.push(
        `(
          s.title LIKE ? ESCAPE '\\'
          OR s.work_dir LIKE ? ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM turns t
            WHERE t.session_id = s.id AND t.prompt LIKE ? ESCAPE '\\'
          )
        )`,
      );
      params.push(pattern, pattern, pattern);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderBy =
      filters.view === "recent"
        ? "ORDER BY s.last_message_at DESC"
        : "ORDER BY s.pinned DESC, s.last_message_at DESC";
    const limit = Math.min(Math.max(filters.limit ?? 200, 1), 500);
    const offset = Math.max(filters.offset ?? 0, 0);

    const rows = this.db
      .prepare(
        `
        SELECT s.*,
          p.name AS project_name,
          (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,
          (SELECT COUNT(*) FROM background_tasks bt WHERE bt.session_id = s.id AND bt.status = 'running') AS running_task_count,
          (SELECT COUNT(*) FROM scheduled_jobs sj WHERE sj.session_id = s.id AND sj.status = 'active') AS active_schedule_count,
          (SELECT COUNT(*) FROM sessions sub WHERE sub.parent_session_id = s.id) AS subagent_count,
          (SELECT COUNT(DISTINCT sub.id) FROM sessions sub JOIN turns st ON st.session_id = sub.id WHERE sub.parent_session_id = s.id AND st.status IN ('queued', 'running')) AS running_subagent_count
        FROM sessions s
        LEFT JOIN projects p ON p.id = s.project_id
        ${whereClause}
        ${orderBy}
        LIMIT ? OFFSET ?
      `,
      )
      .all(...params, limit, offset) as unknown as RawSessionRow[];

    return rows.map(mapSessionRow);
  }

  getSession(id: string): SessionSummary | null {
    const row = this.db
      .prepare(
        `
        SELECT s.*,
          p.name AS project_name,
          (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,
          (SELECT COUNT(*) FROM background_tasks bt WHERE bt.session_id = s.id AND bt.status = 'running') AS running_task_count,
          (SELECT COUNT(*) FROM scheduled_jobs sj WHERE sj.session_id = s.id AND sj.status = 'active') AS active_schedule_count,
          (SELECT COUNT(*) FROM sessions sub WHERE sub.parent_session_id = s.id) AS subagent_count,
          (SELECT COUNT(DISTINCT sub.id) FROM sessions sub JOIN turns st ON st.session_id = sub.id WHERE sub.parent_session_id = s.id AND st.status IN ('queued', 'running')) AS running_subagent_count
        FROM sessions s
        LEFT JOIN projects p ON p.id = s.project_id
        WHERE s.id = ?
      `,
      )
      .get(id) as unknown as RawSessionRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  listSubagents(parentSessionId: string): SubagentSessionRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT s.*,
          p.name AS project_name,
          (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,
          (SELECT COUNT(*) FROM background_tasks bt WHERE bt.session_id = s.id AND bt.status = 'running') AS running_task_count,
          (SELECT COUNT(*) FROM scheduled_jobs sj WHERE sj.session_id = s.id AND sj.status = 'active') AS active_schedule_count
        FROM sessions s
        LEFT JOIN projects p ON p.id = s.project_id
        WHERE s.parent_session_id = ?
        ORDER BY s.created_at ASC
      `,
      )
      .all(parentSessionId) as unknown as RawSessionRow[];

    const baseList = rows.map(mapSessionRow);
    if (baseList.length === 0) return [];

    const placeholders = baseList.map(() => "?").join(", ");
    const turnRows = this.db
      .prepare(
        `
        SELECT t.id, t.session_id, t.status, t.text, t.error
        FROM turns t
        WHERE t.session_id IN (${placeholders})
          AND t.seq = (SELECT MAX(t2.seq) FROM turns t2 WHERE t2.session_id = t.session_id)
      `,
      )
      .all(...baseList.map((s) => s.id)) as unknown as Array<{
      id: string;
      session_id: string;
      status: TurnStatus;
      text: string | null;
      error: string | null;
    }>;

    const latestBySession = new Map<string, (typeof turnRows)[number]>();
    for (const tr of turnRows) {
      latestBySession.set(String(tr.session_id), tr);
    }

    return baseList.map((s) => {
      const latest = latestBySession.get(s.id);
      const activeTurnStatus =
        latest && (latest.status === "queued" || latest.status === "running")
          ? latest.status
          : undefined;
      return {
        ...s,
        ...(activeTurnStatus && latest
          ? { activeTurnId: String(latest.id), activeTurnStatus }
          : {}),
        ...(latest ? { lastTurnStatus: latest.status } : {}),
        ...(latest?.text ? { lastTurnPreview: String(latest.text) } : {}),
        ...(latest?.error ? { lastTurnError: String(latest.error) } : {}),
      };
    });
  }

  getSessionSubagentDepth(sessionId: string): number {
    let depth = 0;
    let currentId: string | null = sessionId;
    const seen = new Set<string>();
    const stmt = this.db.prepare(`SELECT parent_session_id FROM sessions WHERE id = ?`);
    while (currentId && depth < 10 && !seen.has(currentId)) {
      seen.add(currentId);
      const row = stmt.get(currentId) as { parent_session_id?: string | null } | undefined;
      const parentId = row?.parent_session_id ? String(row.parent_session_id) : null;
      if (!parentId) break;
      depth += 1;
      currentId = parentId;
    }
    return depth;
  }

  findSessionsByIdPrefix(
    prefix: string,
    opts?: { includeSubagents?: boolean; includeArchived?: boolean; limit?: number },
  ): SessionSummary[] {
    const trimmed = prefix.trim();
    if (!trimmed) return [];
    const where: string[] = ["s.id LIKE ? ESCAPE '\\'"];
    const params: Array<string | number> = [`${escapeLike(trimmed)}%`];
    if (opts?.includeSubagents === false) {
      where.push("s.session_type = 'main'");
    }
    if (opts?.includeArchived === false) {
      where.push("s.archived = 0");
    }
    const limit = Math.min(Math.max(opts?.limit ?? 10, 1), 50);
    const rows = this.db
      .prepare(
        `
        SELECT s.*,
          p.name AS project_name,
          (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,
          (SELECT COUNT(*) FROM background_tasks bt WHERE bt.session_id = s.id AND bt.status = 'running') AS running_task_count,
          (SELECT COUNT(*) FROM scheduled_jobs sj WHERE sj.session_id = s.id AND sj.status = 'active') AS active_schedule_count,
          (SELECT COUNT(*) FROM sessions sub WHERE sub.parent_session_id = s.id) AS subagent_count
        FROM sessions s
        LEFT JOIN projects p ON p.id = s.project_id
        WHERE ${where.join(" AND ")}
        ORDER BY s.last_message_at DESC
        LIMIT ?
      `,
      )
      .all(...params, limit) as unknown as RawSessionRow[];
    return rows.map(mapSessionRow);
  }

  searchConversationsByMetadata(opts: {
    query: string;
    projectId?: string;
    projectIds?: string[];
    nodeId?: string;
    adapterId?: AdapterId;
    includeSubagents?: boolean;
    includeArchived?: boolean;
    limit?: number;
  }): SessionSummary[] {
    const pattern = `%${escapeLike(opts.query.trim())}%`;
    const where: string[] = [
      `(s.id LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\' OR COALESCE(s.subagent_role, '') LIKE ? ESCAPE '\\' OR COALESCE(p.name, '') LIKE ? ESCAPE '\\')`,
    ];
    const params: Array<string | number> = [pattern, pattern, pattern, pattern];
    if (!opts.includeArchived) where.push("s.archived = 0");
    if (!opts.includeSubagents) where.push("s.session_type = 'main'");
    if (opts.projectIds && opts.projectIds.length > 0) {
      where.push(`s.project_id IN (${opts.projectIds.map(() => "?").join(", ")})`);
      params.push(...opts.projectIds);
    } else if (opts.projectId) {
      where.push("s.project_id = ?");
      params.push(opts.projectId);
    }
    if (opts.nodeId) {
      where.push("s.node_id = ?");
      params.push(opts.nodeId);
    }
    if (opts.adapterId) {
      where.push("s.adapter_id = ?");
      params.push(opts.adapterId);
    }
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const rows = this.db
      .prepare(
        `
        SELECT s.*,
          p.name AS project_name,
          (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,
          (SELECT COUNT(*) FROM background_tasks bt WHERE bt.session_id = s.id AND bt.status = 'running') AS running_task_count,
          (SELECT COUNT(*) FROM scheduled_jobs sj WHERE sj.session_id = s.id AND sj.status = 'active') AS active_schedule_count,
          (SELECT COUNT(*) FROM sessions sub WHERE sub.parent_session_id = s.id) AS subagent_count
        FROM sessions s
        LEFT JOIN projects p ON p.id = s.project_id
        WHERE ${where.join(" AND ")}
        ORDER BY s.last_message_at DESC
        LIMIT ?
      `,
      )
      .all(...params, limit) as unknown as RawSessionRow[];
    return rows.map(mapSessionRow);
  }

  getSessionCompactionState(id: string): {
    summary: string | null;
    archivePath: string | null;
    compactedAt: number | null;
    compactedUpToSeq: number | null;
    handoverKind: "compact" | "revert" | "switch" | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT compacted_summary, compacted_archive_path, compacted_at, compacted_up_to_seq, handover_kind
         FROM sessions
         WHERE id = ?`,
      )
      .get(id) as
      | {
          compacted_summary?: string | null;
          compacted_archive_path?: string | null;
          compacted_at?: number | null;
          compacted_up_to_seq?: number | null;
          handover_kind?: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      summary: row.compacted_summary ? String(row.compacted_summary) : null,
      archivePath: row.compacted_archive_path ? String(row.compacted_archive_path) : null,
      compactedAt: row.compacted_at != null ? Number(row.compacted_at) : null,
      compactedUpToSeq: row.compacted_up_to_seq != null ? Number(row.compacted_up_to_seq) : null,
      handoverKind:
        row.handover_kind === "revert"
          ? "revert"
          : row.handover_kind === "switch"
            ? "switch"
            : row.handover_kind === "compact"
              ? "compact"
              : null,
    };
  }

  getSessionWithTurns(
    id: string,
    options?: { turnLimit?: number },
  ): SessionDetail | null {
    const session = this.getSession(id);
    if (!session) return null;
    const compaction = this.getSessionCompactionState(id);
    const limit = options?.turnLimit;
    if (limit && Number.isFinite(limit) && limit > 0) {
      const clamped = Math.min(Math.max(Math.floor(limit), 1), 200);
      const rows = this.db
        .prepare(`SELECT * FROM turns WHERE session_id = ? ORDER BY seq DESC LIMIT ?`)
        .all(id, clamped + 1) as unknown as RawTurnRow[];
      const hasMoreTurns = rows.length > clamped;
      const sliced = hasMoreTurns ? rows.slice(0, clamped) : rows;
      sliced.reverse();
      return {
        ...session,
        compactedSummary: compaction?.summary ?? undefined,
        compactedArchivePath: compaction?.archivePath ?? undefined,
        turns: sliced.map(mapTurnRow),
        hasMoreTurns,
        totalTurns: session.turnCount,
      };
    }

    const turnRows = this.db
      .prepare(`SELECT * FROM turns WHERE session_id = ? ORDER BY seq ASC`)
      .all(id) as unknown as RawTurnRow[];
    return {
      ...session,
      compactedSummary: compaction?.summary ?? undefined,
      compactedArchivePath: compaction?.archivePath ?? undefined,
      turns: turnRows.map(mapTurnRow),
      hasMoreTurns: false,
      totalTurns: turnRows.length,
    };
  }

  getTurnBySeq(sessionId: string, seq: number): StoredTurn | null {
    const row = this.db
      .prepare(`SELECT * FROM turns WHERE session_id = ? AND seq = ? LIMIT 1`)
      .get(sessionId, seq) as unknown as RawTurnRow | undefined;
    return row ? mapTurnRow(row) : null;
  }

  getTurnById(sessionId: string, turnId: string): StoredTurn | null {
    const row = this.db
      .prepare(`SELECT * FROM turns WHERE session_id = ? AND id = ? LIMIT 1`)
      .get(sessionId, turnId) as unknown as RawTurnRow | undefined;
    return row ? mapTurnRow(row) : null;
  }

  getLatestUserTurn(sessionId: string, upToSeq?: number): StoredTurn | null {
    const row =
      upToSeq !== undefined
        ? (this.db
            .prepare(
              `SELECT * FROM turns WHERE session_id = ? AND trigger = 'user' AND seq <= ? ORDER BY seq DESC LIMIT 1`,
            )
            .get(sessionId, upToSeq) as unknown as RawTurnRow | undefined)
        : (this.db
            .prepare(
              `SELECT * FROM turns WHERE session_id = ? AND trigger = 'user' ORDER BY seq DESC LIMIT 1`,
            )
            .get(sessionId) as unknown as RawTurnRow | undefined);
    return row ? mapTurnRow(row) : null;
  }

  getRecentUserTurns(
    sessionId: string,
    opts?: { limit?: number; upToSeq?: number },
  ): StoredTurn[] {
    const limit = Math.max(1, Math.min(20, Math.floor(opts?.limit ?? 5)));
    const rows =
      opts?.upToSeq !== undefined
        ? (this.db
            .prepare(
              `SELECT * FROM turns WHERE session_id = ? AND trigger = 'user' AND seq <= ? ORDER BY seq DESC LIMIT ?`,
            )
            .all(sessionId, opts.upToSeq, limit) as unknown as RawTurnRow[])
        : (this.db
            .prepare(
              `SELECT * FROM turns WHERE session_id = ? AND trigger = 'user' ORDER BY seq DESC LIMIT ?`,
            )
            .all(sessionId, limit) as unknown as RawTurnRow[]);
    return rows.reverse().map(mapTurnRow);
  }

  countSessionTurns(sessionId: string, excludeTurnId?: string): number {
    const row = excludeTurnId
      ? (this.db
          .prepare(`SELECT COUNT(*) AS c FROM turns WHERE session_id = ? AND id != ?`)
          .get(sessionId, excludeTurnId) as { c?: number } | undefined)
      : (this.db
          .prepare(`SELECT COUNT(*) AS c FROM turns WHERE session_id = ?`)
          .get(sessionId) as { c?: number } | undefined);
    return Number(row?.c ?? 0);
  }

  listTurnSearchBatch(
    sessionId: string,
    opts: { excludeTurnId?: string; limit: number; offset: number },
  ): Array<{
    id: string;
    seq: number;
    adapterId: AdapterId;
    model: string;
    status: TurnStatus;
    startedAt: number;
    prompt: string;
    text: string;
    error?: string;
    attachedContext?: AttachedContext[];
    tools: StoredToolTrace[];
  }> {
    const rows = opts.excludeTurnId
      ? (this.db
          .prepare(
            `SELECT id, seq, adapter_id, model, status, started_at,
                    prompt, text, error, attached_context_json, tools_json
             FROM turns
             WHERE session_id = ? AND id != ?
             ORDER BY seq DESC
             LIMIT ? OFFSET ?`,
          )
          .all(sessionId, opts.excludeTurnId, opts.limit, opts.offset) as unknown as RawTurnRow[])
      : (this.db
          .prepare(
            `SELECT id, seq, adapter_id, model, status, started_at,
                    prompt, text, error, attached_context_json, tools_json
             FROM turns
             WHERE session_id = ?
             ORDER BY seq DESC
             LIMIT ? OFFSET ?`,
          )
          .all(sessionId, opts.limit, opts.offset) as unknown as RawTurnRow[]);
    return rows.map((r) => ({
      id: String(r.id),
      seq: Number(r.seq),
      adapterId: r.adapter_id as AdapterId,
      model: String(r.model),
      status: r.status as TurnStatus,
      startedAt: Number(r.started_at),
      prompt: String(r.prompt ?? ""),
      text: String(r.text ?? ""),
      error: r.error ? String(r.error) : undefined,
      attachedContext: safeJsonParse<AttachedContext[] | undefined>(r.attached_context_json, undefined),
      tools: safeJsonParse<StoredToolTrace[]>(r.tools_json, []),
    }));
  }

  listTurnsBefore(
    sessionId: string,
    beforeSeq: number,
    limit = 15,
  ): SessionTurnsPage {
    const clamped = Math.min(Math.max(Math.floor(limit), 1), 100);
    const rows = this.db
      .prepare(`SELECT * FROM turns WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`)
      .all(sessionId, beforeSeq, clamped + 1) as unknown as RawTurnRow[];
    const hasMore = rows.length > clamped;
    const sliced = hasMore ? rows.slice(0, clamped) : rows;
    sliced.reverse();
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM turns WHERE session_id = ?`)
      .get(sessionId) as { c?: number } | undefined;
    return {
      turns: sliced.map(mapTurnRow),
      hasMore,
      totalTurns: Number(countRow?.c ?? sliced.length),
    };
  }

  listSessionTurnsForArtifacts(sessionId: string): Array<{
    text: string;
    toolsJson: string;
    startedAt: number;
    finishedAt?: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT text, tools_json, started_at, finished_at FROM turns WHERE session_id = ? ORDER BY seq ASC`,
      )
      .all(sessionId) as Array<{
      text?: string | null;
      tools_json?: string | null;
      started_at?: number | null;
      finished_at?: number | null;
    }>;
    return rows.map((r) => ({
      text: typeof r.text === "string" ? r.text : "",
      toolsJson: typeof r.tools_json === "string" ? r.tools_json : "[]",
      startedAt: Number(r.started_at ?? 0),
      finishedAt: r.finished_at != null ? Number(r.finished_at) : undefined,
    }));
  }

  createSession(input: {
    id?: string;
    kind: SessionKind;
    projectId: string | null;
    workDir: string;
    isScratch: boolean;
    title: string;
    adapterId: AdapterId;
    accountId?: string | null;
    model: string;
    thinkingLevel?: string | null;
    permissionMode: PermissionMode;
    nodeId?: string | null;
    externalSessionId?: string | null;
    sessionType?: SessionType;
    parentSessionId?: string | null;
    parentTurnId?: string | null;
    subagentRole?: string | null;
    subagentClosed?: boolean;
    hqRole?: HqRole | null;
    hqAgentId?: string | null;
  }): SessionSummary {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    const sessionType: SessionType = input.sessionType === "sub" ? "sub" : "main";
    const hqRole = input.hqRole ?? null;
    const hqAgentId = input.hqAgentId ?? null;

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sessions (
             id, kind, project_id, work_dir, is_scratch, node_id, title,
             adapter_id, account_id, model, thinking_level, permission_mode,
             external_session_id, external_session_adapter_id, external_session_account_id,
             session_type, parent_session_id, parent_turn_id, subagent_role, subagent_closed,
             hq_role, hq_agent_id,
             pinned, archived, created_at, updated_at, last_message_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.projectId ?? null,
          input.workDir,
          input.isScratch ? 1 : 0,
          input.nodeId ?? null,
          input.title,
          input.adapterId,
          input.accountId ?? null,
          input.model,
          input.thinkingLevel ?? null,
          input.permissionMode,
          input.externalSessionId ?? null,
          input.externalSessionId ? input.adapterId : null,
          input.externalSessionId ? (input.accountId ?? null) : null,
          sessionType,
          input.parentSessionId ?? null,
          input.parentTurnId ?? null,
          input.subagentRole ?? null,
          input.subagentClosed ? 1 : 0,
          hqRole,
          hqAgentId,
          now,
          now,
          now,
        );

      if (input.projectId && sessionType !== "sub" && (!hqRole || hqRole === "worker")) {
        this.db
          .prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`)
          .run(now, input.projectId);
      }
    });

    return this.getSession(id)!;
  }

  updateSession(
    id: string,
    patch: {
      title?: string;
      titleLocked?: boolean;
      pinned?: boolean;
      archived?: boolean;
      adapterId?: AdapterId;
      accountId?: string | null;
      model?: string;
      thinkingLevel?: string | null;
      permissionMode?: PermissionMode;
      externalSessionId?: string | null;
      externalSessionAdapterId?: AdapterId | null;
      externalSessionAccountId?: string | null;
      kind?: SessionKind;
      projectId?: string | null;
      workDir?: string;
      isScratch?: boolean;
      nodeId?: string | null;
      subagentRole?: string | null;
      subagentClosed?: boolean;
      lastMessageAt?: number;
    },
  ): SessionSummary | null {
    const current = this.getSession(id);
    if (!current) return null;

    const now = Date.now();
    const nextKind = patch.kind ?? current.kind;
    const nextProjectId =
      patch.projectId !== undefined ? patch.projectId : current.projectId;
    const nextWorkDir = patch.workDir ?? current.workDir;
    const nextAdapterId = patch.adapterId ?? current.adapterId;

    // Preserve externalSessionId across adapterId preference changes so lazy
    // handover only fires when a turn actually runs on the new provider.
    // Still reset immediately if workDir or nodeId changes.
    const nextNodeId = patch.nodeId !== undefined ? patch.nodeId : (current.nodeId ?? null);
    const resetResume =
      nextWorkDir !== current.workDir ||
      nextNodeId !== (current.nodeId ?? null);
    const nextExternalSessionId =
      patch.externalSessionId !== undefined
        ? patch.externalSessionId
        : resetResume
          ? null
          : (current.externalSessionId ?? null);
    const nextThinkingLevel =
      patch.thinkingLevel !== undefined
        ? patch.thinkingLevel
        : (current.thinkingLevel ?? null);
    const nextAccountId =
      patch.accountId !== undefined
        ? patch.accountId
        : nextAdapterId !== current.adapterId
          ? null
          : (current.accountId ?? null);
    const keepInvalidatedAccountOwner =
      !nextExternalSessionId &&
      patch.externalSessionId === undefined &&
      patch.externalSessionAccountId === undefined &&
      Boolean(current.externalSessionAccountId?.startsWith("__invalidated__:"));
    const nextExternalSessionAdapterId = keepInvalidatedAccountOwner
      ? (current.externalSessionAdapterId ?? null)
      : !nextExternalSessionId
        ? null
        : patch.externalSessionAdapterId !== undefined
          ? patch.externalSessionAdapterId
          : patch.externalSessionId !== undefined
            ? nextAdapterId
            : (current.externalSessionAdapterId ?? null);
    const nextExternalSessionAccountId = keepInvalidatedAccountOwner
      ? (current.externalSessionAccountId ?? null)
      : !nextExternalSessionId
        ? null
        : patch.externalSessionAccountId !== undefined
          ? patch.externalSessionAccountId
          : patch.externalSessionId !== undefined
            ? nextAccountId
            : (current.externalSessionAccountId ?? null);

    this.db
      .prepare(
        `UPDATE sessions
         SET kind = ?,
             project_id = ?,
             work_dir = ?,
             is_scratch = ?,
             node_id = ?,
             title = ?,
             title_locked = ?,
             adapter_id = ?,
             account_id = ?,
             model = ?,
             thinking_level = ?,
             permission_mode = ?,
             external_session_id = ?,
             external_session_adapter_id = ?,
             external_session_account_id = ?,
             subagent_role = ?,
             subagent_closed = ?,
             pinned = ?,
             archived = ?,
             updated_at = ?,
             last_message_at = ?
         WHERE id = ?`,
      )
      .run(
        nextKind,
        nextProjectId ?? null,
        nextWorkDir,
        patch.isScratch !== undefined ? (patch.isScratch ? 1 : 0) : current.isScratch ? 1 : 0,
        nextNodeId,
        patch.title !== undefined ? patch.title : current.title,
        patch.titleLocked !== undefined
          ? patch.titleLocked
            ? 1
            : 0
          : current.titleLocked
            ? 1
            : 0,
        nextAdapterId,
        nextAccountId,
        patch.model ?? current.model,
        nextThinkingLevel,
        patch.permissionMode ?? current.permissionMode,
        nextExternalSessionId ?? null,
        nextExternalSessionAdapterId ?? null,
        nextExternalSessionAccountId ?? null,
        patch.subagentRole !== undefined ? patch.subagentRole : (current.subagentRole ?? null),
        patch.subagentClosed !== undefined
          ? patch.subagentClosed
            ? 1
            : 0
          : current.subagentClosed
            ? 1
            : 0,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : current.pinned ? 1 : 0,
        patch.archived !== undefined ? (patch.archived ? 1 : 0) : current.archived ? 1 : 0,
        now,
        patch.lastMessageAt ?? current.lastMessageAt,
        id,
      );

    return this.getSession(id);
  }

  setSessionCompaction(
    id: string,
    data: {
      summary: string | null;
      archivePath?: string | null;
      compactedAt?: number | null;
      compactedUpToSeq?: number | null;
      resetExternalSessionId?: boolean;
      handoverKind?: "compact" | "revert" | "switch" | null;
    },
  ): SessionSummary | null {
    const current = this.getSession(id);
    if (!current) return null;

    const now = Date.now();
    const sets = ["compacted_summary = ?", "updated_at = ?"];
    const params: Array<string | number | null> = [data.summary, now];

    if (data.archivePath !== undefined) {
      sets.push("compacted_archive_path = ?");
      params.push(data.archivePath);
    }
    if (data.compactedAt !== undefined) {
      sets.push("compacted_at = ?");
      params.push(data.compactedAt);
    }
    if (data.compactedUpToSeq !== undefined) {
      sets.push("compacted_up_to_seq = ?");
      params.push(data.compactedUpToSeq);
    }
    if (data.resetExternalSessionId) {
      sets.push("external_session_id = NULL");
      sets.push("external_session_adapter_id = NULL");
      sets.push("external_session_account_id = NULL");
    }
    if (data.handoverKind !== undefined) {
      sets.push("handover_kind = ?");
      params.push(data.handoverKind);
    }

    params.push(id);
    return withTransaction(this.db, () => {
      this.db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...params);
      if (
        data.resetExternalSessionId ||
        data.handoverKind === "compact" ||
        data.handoverKind === "revert" ||
        data.handoverKind === "switch"
      ) {
        this.deactivateMuseTurnAnchorsForSession(id);
      }
      return this.getSession(id);
    });
  }

  clearPendingCompactedSummary(id: string): void {
    this.db
      .prepare(`UPDATE sessions SET compacted_summary = NULL, handover_kind = NULL, updated_at = ? WHERE id = ?`)
      .run(Date.now(), id);
  }

  /**
   * Invalidates native external sessions owned by `adapterId`/`accountId` (e.g. when a
   * profile's gateway origin changes or the profile is removed). Clears `external_session_id`
   * immediately while tagging `external_session_account_id` with `__invalidated__:<accountId>`
   * so the next turn triggers proactive transcript handover instead of dropping history.
   */
  invalidateExternalSessionsForAccount(adapterId: AdapterId, accountId: string): number {
    return withTransaction(this.db, () => {
      if (adapterId === "muse") {
        this.deactivateMuseTurnAnchorsForAccount(accountId);
      }
      const info = this.db
        .prepare(
          `UPDATE sessions
           SET external_session_id = NULL,
               external_session_adapter_id = ?,
               external_session_account_id = ?,
               updated_at = ?
           WHERE external_session_id IS NOT NULL
             AND (
               external_session_account_id = ?
               OR (external_session_account_id IS NULL AND ? = 'default')
             )
             AND (
               external_session_adapter_id = ?
               OR (external_session_adapter_id IS NULL AND adapter_id = ?)
             )`,
        )
        .run(
          adapterId,
          `__invalidated__:${accountId}`,
          Date.now(),
          accountId,
          accountId,
          adapterId,
          adapterId,
        );
      return Number(info.changes ?? 0);
    });
  }

  deleteSession(id: string): boolean {
    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `DELETE FROM turns_fts
           WHERE session_id = ?
              OR session_id IN (SELECT id FROM sessions WHERE parent_session_id = ?)`,
        )
        .run(id, id);
      const info = this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
      return Number(info.changes ?? 0) > 0;
    });
  }

  private upsertTurnFts(turn: {
    id: string;
    sessionId: string;
    seq: number;
    prompt: string;
    text: string;
    error?: string;
    tools: StoredToolTrace[];
  }): void {
    this.db.prepare(`DELETE FROM turns_fts WHERE turn_id = ?`).run(turn.id);
    this.db
      .prepare(
        `INSERT INTO turns_fts (session_id, turn_id, seq, prompt, text, error, tools_text)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turn.sessionId,
        turn.id,
        turn.seq,
        turn.prompt ?? "",
        turn.text ?? "",
        turn.error ?? "",
        extractSearchableToolsText(turn.tools),
      );
  }

  listRecentAgyAccountIds(sinceMs: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT account_id FROM (
           SELECT account_id FROM sessions
           WHERE adapter_id = 'agy-acp' AND archived = 0 AND last_message_at >= ? AND account_id IS NOT NULL AND account_id != ''
           UNION
           SELECT account_id FROM turns
           WHERE adapter_id = 'agy-acp' AND started_at >= ? AND account_id IS NOT NULL AND account_id != ''
         )`,
      )
      .all(sinceMs, sinceMs) as Array<{ account_id: string }>;
    return rows.map((r) => String(r.account_id));
  }

  // ---- Turns ----

  createTurn(input: {
    id: string;
    sessionId: string;
    trigger?: TurnTrigger;
    /**
     * Whether this turn should also overwrite the session's picker prefs
     * (adapter/account/model/thinking/permission). Defaults to true for backwards
     * compatibility; non-user turns pass false so their snapshot cannot clobber the
     * user's current selection (the turn row itself still stores the snapshot).
     */
    syncSessionPrefs?: boolean;
    prompt: string;
    attachedContext?: AttachedContext[];
    adapterId: AdapterId;
    accountId?: string | null;
    model: string;
    thinkingLevel?: string | null;
    permissionMode: PermissionMode;
    status: TurnStatus;
    startedAt: number;
    hqReplyRef?: HqReplyRef | null;
  }): StoredTurn {
    return withTransaction(this.db, () => {
      const seqRow = this.db
        .prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM turns WHERE session_id = ?`)
        .get(input.sessionId) as unknown as { next_seq: number };
      const seq = Number(seqRow?.next_seq ?? 1);

      this.db
        .prepare(
          `INSERT INTO turns (
             id, session_id, seq, trigger, prompt, attached_context_json,
             adapter_id, account_id, model, thinking_level, permission_mode,
             thinking, text, tools_json, blocks_json, permissions_json,
             usage_json, error, status, started_at, finished_at, duration_ms, hq_reply_ref_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '[]', '[]', '[]', NULL, NULL, ?, ?, NULL, NULL, ?)`,
        )
        .run(
          input.id,
          input.sessionId,
          seq,
          input.trigger ?? "user",
          input.prompt,
          input.attachedContext && input.attachedContext.length > 0
            ? JSON.stringify(input.attachedContext)
            : null,
          input.adapterId,
          input.accountId ?? null,
          input.model,
          input.thinkingLevel ?? null,
          input.permissionMode,
          input.status,
          input.startedAt,
          input.hqReplyRef ? JSON.stringify(input.hqReplyRef) : null,
        );

      if (input.syncSessionPrefs === false) {
        // Non-user turns keep their own snapshot on the turn row and must not
        // overwrite the user's current picker selection on the session.
        this.db
          .prepare(`UPDATE sessions SET updated_at = ?, last_message_at = ? WHERE id = ?`)
          .run(input.startedAt, input.startedAt, input.sessionId);
      } else {
        this.db
          .prepare(
            `UPDATE sessions
             SET adapter_id = ?, account_id = COALESCE(?, account_id), model = ?, thinking_level = COALESCE(?, thinking_level), permission_mode = ?, updated_at = ?, last_message_at = ?
             WHERE id = ?`,
          )
          .run(
            input.adapterId,
            input.accountId ?? null,
            input.model,
            input.thinkingLevel ?? null,
            input.permissionMode,
            input.startedAt,
            input.startedAt,
            input.sessionId,
          );
      }

      const row = this.db
        .prepare(`SELECT * FROM turns WHERE id = ?`)
        .get(input.id) as unknown as RawTurnRow;
      const created = mapTurnRow(row);
      this.upsertTurnFts({
        id: created.id,
        sessionId: created.sessionId,
        seq: created.seq,
        prompt: created.prompt,
        text: created.text,
        error: created.error,
        tools: created.tools,
      });
      return created;
    });
  }

  updateTurnLive(
    turnId: string,
    patch: {
      status?: TurnStatus;
      thinking?: string;
      text?: string;
      tools?: StoredToolTrace[];
      blocks?: StoredTurnBlock[];
      permissions?: StoredPermissionEvent[];
      usage?: UsageMetrics | null;
      error?: string | null;
    },
  ): void {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];

    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.thinking !== undefined) {
      sets.push("thinking = ?");
      params.push(patch.thinking);
    }
    if (patch.text !== undefined) {
      sets.push("text = ?");
      params.push(patch.text);
    }
    if (patch.tools !== undefined) {
      sets.push("tools_json = ?");
      params.push(JSON.stringify(patch.tools));
    }
    if (patch.blocks !== undefined) {
      sets.push("blocks_json = ?");
      params.push(JSON.stringify(patch.blocks));
    }
    if (patch.permissions !== undefined) {
      sets.push("permissions_json = ?");
      params.push(JSON.stringify(patch.permissions));
    }
    if (patch.usage !== undefined) {
      sets.push("usage_json = ?");
      params.push(patch.usage ? JSON.stringify(patch.usage) : null);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      params.push(patch.error ?? null);
    }

    if (sets.length === 0) return;
    params.push(turnId);
    this.db.prepare(`UPDATE turns SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  }

  finishTurn(
    turnId: string,
    patch: {
      thinking: string;
      text: string;
      tools: StoredToolTrace[];
      blocks: StoredTurnBlock[];
      permissions: StoredPermissionEvent[];
      usage?: UsageMetrics;
      error?: string;
      status: TurnStatus;
      finishedAt: number;
      durationMs: number;
    },
  ): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE turns
           SET thinking = ?,
               text = ?,
               tools_json = ?,
               blocks_json = ?,
               permissions_json = ?,
               usage_json = ?,
               error = ?,
               status = ?,
               finished_at = ?,
               duration_ms = ?
           WHERE id = ?`,
        )
        .run(
          patch.thinking ?? "",
          patch.text ?? "",
          JSON.stringify(patch.tools ?? []),
          JSON.stringify(patch.blocks ?? []),
          JSON.stringify(patch.permissions ?? []),
          patch.usage ? JSON.stringify(patch.usage) : null,
          patch.error ?? null,
          patch.status,
          patch.finishedAt,
          patch.durationMs,
          turnId,
        );

      const meta = this.db
        .prepare(`SELECT session_id, seq, prompt FROM turns WHERE id = ?`)
        .get(turnId) as { session_id: string; seq: number; prompt: string } | undefined;
      if (meta) {
        this.upsertTurnFts({
          id: turnId,
          sessionId: String(meta.session_id),
          seq: Number(meta.seq),
          prompt: String(meta.prompt ?? ""),
          text: patch.text ?? "",
          error: patch.error,
          tools: patch.tools ?? [],
        });
      }
    });
  }

  /** Delete a turn and everything after it (revert). Returns the number of removed turns. */
  deleteTurnsFromSeq(sessionId: string, fromSeq: number): number {
    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `DELETE FROM muse_turn_anchors
           WHERE studio_session_id = ?
             AND studio_turn_id IN (SELECT id FROM turns WHERE session_id = ? AND seq >= ?)`,
        )
        .run(sessionId, sessionId, fromSeq);
      this.db
        .prepare(`DELETE FROM turns_fts WHERE session_id = ? AND seq >= ?`)
        .run(sessionId, fromSeq);
      const info = this.db
        .prepare(`DELETE FROM turns WHERE session_id = ? AND seq >= ?`)
        .run(sessionId, fromSeq);
      const last = this.db
        .prepare(
          `SELECT MAX(COALESCE(finished_at, started_at)) AS ts FROM turns WHERE session_id = ?`,
        )
        .get(sessionId) as { ts?: number | null } | undefined;
      const now = Date.now();
      this.db
        .prepare(`UPDATE sessions SET last_message_at = ?, updated_at = ? WHERE id = ?`)
        .run(last?.ts != null ? Number(last.ts) : now, now, sessionId);
      return Number(info.changes ?? 0);
    });
  }

  searchTurnsFts(opts: {
    query: string;
    sessionId?: string;
    excludeTurnId?: string;
    projectId?: string;
    projectIds?: string[];
    nodeId?: string;
    adapterId?: AdapterId;
    includeSubagents?: boolean;
    includeArchived?: boolean;
    limit?: number;
    offset?: number;
  }): TurnSearchHitRow[] {
    const ftsQuery = buildSafeFtsMatchQuery(opts.query);
    if (!ftsQuery) return [];

    const where: string[] = [];
    const params: Array<string | number> = [];

    if (opts.sessionId) {
      where.push("s.id = ?");
      params.push(opts.sessionId);
    }
    if (opts.excludeTurnId) {
      where.push("t.id != ?");
      params.push(opts.excludeTurnId);
    }
    if (!opts.includeArchived) {
      where.push("s.archived = 0");
    }
    if (!opts.includeSubagents && !opts.sessionId) {
      where.push("s.session_type = 'main'");
    }
    if (opts.projectIds && opts.projectIds.length > 0) {
      where.push(`s.project_id IN (${opts.projectIds.map(() => "?").join(", ")})`);
      params.push(...opts.projectIds);
    } else if (opts.projectId) {
      where.push("s.project_id = ?");
      params.push(opts.projectId);
    }
    if (opts.nodeId) {
      where.push("s.node_id = ?");
      params.push(opts.nodeId);
    }
    if (opts.adapterId) {
      where.push("t.adapter_id = ?");
      params.push(opts.adapterId);
    }

    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const offset = Math.max(opts.offset ?? 0, 0);
    const extraWhere = where.length > 0 ? `AND ${where.join(" AND ")}` : "";

    type RawSearchRow = {
      session_id: string;
      session_title: string;
      session_type: string | null;
      parent_session_id: string | null;
      subagent_role: string | null;
      project_id: string | null;
      project_name: string | null;
      node_id: string | null;
      session_adapter_id: AdapterId;
      session_model: string;
      archived: number;
      turn_id: string;
      seq: number;
      trigger: TurnTrigger | null;
      adapter_id: AdapterId;
      model: string;
      status: TurnStatus;
      started_at: number;
      duration_ms: number | null;
      prompt: string;
      text: string;
      error: string | null;
      tools_json: string;
    };

    const mapHit = (r: RawSearchRow): TurnSearchHitRow => ({
      sessionId: String(r.session_id),
      sessionTitle: String(r.session_title),
      sessionType: r.session_type === "sub" ? "sub" : "main",
      parentSessionId: r.parent_session_id ? String(r.parent_session_id) : null,
      subagentRole: r.subagent_role ? String(r.subagent_role) : null,
      projectId: r.project_id ? String(r.project_id) : null,
      projectName: r.project_name ? String(r.project_name) : undefined,
      nodeId: r.node_id ? String(r.node_id) : null,
      sessionAdapterId: r.session_adapter_id,
      sessionModel: String(r.session_model),
      archived: Boolean(r.archived),
      turnId: String(r.turn_id),
      seq: Number(r.seq),
      trigger: (r.trigger as TurnTrigger | null) ?? "user",
      adapterId: r.adapter_id,
      model: String(r.model),
      status: r.status,
      startedAt: Number(r.started_at),
      durationMs: r.duration_ms != null ? Number(r.duration_ms) : undefined,
      prompt: String(r.prompt ?? ""),
      text: String(r.text ?? ""),
      error: r.error ? String(r.error) : undefined,
      tools: safeJsonParse<StoredToolTrace[]>(r.tools_json, []),
    });

    try {
      const rows = this.db
        .prepare(
          `
          SELECT
            s.id AS session_id,
            s.title AS session_title,
            s.session_type AS session_type,
            s.parent_session_id AS parent_session_id,
            s.subagent_role AS subagent_role,
            s.project_id AS project_id,
            p.name AS project_name,
            s.node_id AS node_id,
            s.adapter_id AS session_adapter_id,
            s.model AS session_model,
            s.archived AS archived,
            t.id AS turn_id,
            t.seq AS seq,
            t.trigger AS trigger,
            t.adapter_id AS adapter_id,
            t.model AS model,
            t.status AS status,
            t.started_at AS started_at,
            t.duration_ms AS duration_ms,
            t.prompt AS prompt,
            t.text AS text,
            t.error AS error,
            t.tools_json AS tools_json
          FROM turns_fts
          JOIN turns t ON t.id = turns_fts.turn_id
          JOIN sessions s ON s.id = t.session_id
          LEFT JOIN projects p ON p.id = s.project_id
          WHERE turns_fts MATCH ?
          ${extraWhere}
          ORDER BY t.started_at DESC, t.seq DESC
          LIMIT ? OFFSET ?
        `,
        )
        .all(ftsQuery, ...params, limit, offset) as unknown as RawSearchRow[];
      return rows.map(mapHit);
    } catch {
      const needle = opts.query.trim().toLowerCase();
      const pattern = `%${escapeLike(opts.query.trim())}%`;
      const fetchLimit = Math.min(Math.max((offset + limit) * 3, 60), 500);
      const likeRows = this.db
        .prepare(
          `
          SELECT
            s.id AS session_id,
            s.title AS session_title,
            s.session_type AS session_type,
            s.parent_session_id AS parent_session_id,
            s.subagent_role AS subagent_role,
            s.project_id AS project_id,
            p.name AS project_name,
            s.node_id AS node_id,
            s.adapter_id AS session_adapter_id,
            s.model AS session_model,
            s.archived AS archived,
            t.id AS turn_id,
            t.seq AS seq,
            t.trigger AS trigger,
            t.adapter_id AS adapter_id,
            t.model AS model,
            t.status AS status,
            t.started_at AS started_at,
            t.duration_ms AS duration_ms,
            t.prompt AS prompt,
            t.text AS text,
            t.error AS error,
            t.tools_json AS tools_json
          FROM turns t
          JOIN sessions s ON s.id = t.session_id
          LEFT JOIN projects p ON p.id = s.project_id
          WHERE (
            t.prompt LIKE ? ESCAPE '\\'
            OR t.text LIKE ? ESCAPE '\\'
            OR COALESCE(t.error, '') LIKE ? ESCAPE '\\'
            OR t.tools_json LIKE ? ESCAPE '\\'
          )
          ${extraWhere}
          ORDER BY t.started_at DESC, t.seq DESC
          LIMIT ?
        `,
        )
        .all(pattern, pattern, pattern, pattern, ...params, fetchLimit) as unknown as RawSearchRow[];
      return likeRows
        .map(mapHit)
        .filter((hit) => {
          if (hit.prompt.toLowerCase().includes(needle)) return true;
          if (hit.text.toLowerCase().includes(needle)) return true;
          if (hit.error && hit.error.toLowerCase().includes(needle)) return true;
          for (const tl of hit.tools) {
            if (SELF_HISTORY_TOOL_RE.test(tl.name)) continue;
            const serialized = `${tl.name} ${typeof tl.input === "string" ? tl.input : JSON.stringify(tl.input ?? {})} ${tl.output ?? ""}`;
            if (serialized.toLowerCase().includes(needle)) return true;
          }
          return false;
        })
        .slice(offset, offset + limit);
    }
  }

  // ---- Queued messages ----

  listQueuedMessages(sessionId: string): QueuedMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM queued_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId) as unknown as RawQueuedMessageRow[];
    return rows.map(mapQueuedMessageRow);
  }

  getQueuedMessage(id: string): QueuedMessage | null {
    const row = this.db
      .prepare(`SELECT * FROM queued_messages WHERE id = ?`)
      .get(id) as unknown as RawQueuedMessageRow | undefined;
    return row ? mapQueuedMessageRow(row) : null;
  }

  insertQueuedMessage(input: {
    id: string;
    sessionId: string;
    trigger?: TurnTrigger;
    prompt: string;
    attachedContext?: AttachedContext[];
    adapterId: AdapterId;
    accountId?: string | null;
    model: string;
    thinkingLevel?: string | null;
    permissionMode: PermissionMode;
    createdAt: number;
  }): QueuedMessage {
    this.db
      .prepare(
        `INSERT INTO queued_messages (
           id, session_id, trigger, prompt, attached_context_json,
           adapter_id, account_id, model, thinking_level, permission_mode, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sessionId,
        input.trigger ?? "user",
        input.prompt,
        input.attachedContext && input.attachedContext.length > 0
          ? JSON.stringify(input.attachedContext)
          : null,
        input.adapterId,
        input.accountId ?? null,
        input.model,
        input.thinkingLevel ?? null,
        input.permissionMode,
        input.createdAt,
      );
    return this.getQueuedMessage(input.id)!;
  }

  deleteQueuedMessage(id: string): boolean {
    const info = this.db.prepare(`DELETE FROM queued_messages WHERE id = ?`).run(id);
    return Number(info.changes ?? 0) > 0;
  }

  clearQueuedMessages(sessionId: string): number {
    const info = this.db.prepare(`DELETE FROM queued_messages WHERE session_id = ?`).run(sessionId);
    return Number(info.changes ?? 0);
  }

  /** Atomically fetch + remove a specific queued message (Send now). */
  takeQueuedMessage(id: string): QueuedMessage | null {
    return withTransaction(this.db, () => {
      const msg = this.getQueuedMessage(id);
      if (!msg) return null;
      this.db.prepare(`DELETE FROM queued_messages WHERE id = ?`).run(id);
      return msg;
    });
  }

  /** Atomically pop the oldest queued message of a session (auto-drain). */
  popNextQueuedMessage(sessionId: string): QueuedMessage | null {
    return withTransaction(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT * FROM queued_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1`,
        )
        .get(sessionId) as unknown as RawQueuedMessageRow | undefined;
      if (!row) return null;
      this.db.prepare(`DELETE FROM queued_messages WHERE id = ?`).run(String(row.id));
      return mapQueuedMessageRow(row);
    });
  }

  /** Inspect effective target accounts for queued messages pointing at a given adapter. */
  listQueuedTargetsForAdapter(adapterId: AdapterId): Array<{
    sessionId: string;
    accountId: string | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT q.session_id AS session_id,
                q.trigger AS trigger,
                q.adapter_id AS q_adapter_id,
                q.account_id AS q_account_id,
                s.adapter_id AS s_adapter_id,
                s.account_id AS s_account_id
         FROM queued_messages q
         JOIN sessions s ON s.id = q.session_id
         WHERE ((q.trigger IS NULL OR q.trigger = 'user') AND s.adapter_id = ?)
            OR (q.trigger IS NOT NULL AND q.trigger != 'user' AND q.adapter_id = ?)`,
      )
      .all(adapterId, adapterId) as unknown as Array<{
      session_id: string;
      trigger: string | null;
      q_adapter_id: string;
      q_account_id: string | null;
      s_adapter_id: string;
      s_account_id: string | null;
    }>;
    return rows.map((r) => {
      const isUser = !r.trigger || r.trigger === "user";
      return {
        sessionId: String(r.session_id),
        accountId: isUser ? r.s_account_id : r.q_account_id,
      };
    });
  }

  // ---- Background Tasks ----

  insertBackgroundTask(input: {
    id: string;
    sessionId: string;
    originTurnId?: string;
    kind: BackgroundTaskKind;
    summary: string;
    command: string;
    cwd: string;
    tty: boolean;
    pid?: number | null;
    status?: BackgroundTaskStatus;
    wakeOnExit: boolean;
    wakeOnPattern?: string | null;
    logPath: string;
    startedAt: number;
  }): BackgroundTaskRecord {
    this.db
      .prepare(
        `INSERT INTO background_tasks (
           id, session_id, origin_turn_id, kind, summary, command, cwd, tty, pid,
           status, exit_code, signal, wake_on_exit, wake_on_pattern, pattern_matched,
           log_path, log_bytes, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 0, ?, 0, ?, NULL)`,
      )
      .run(
        input.id,
        input.sessionId,
        input.originTurnId ?? null,
        input.kind,
        input.summary,
        input.command,
        input.cwd,
        input.tty ? 1 : 0,
        input.pid ?? null,
        input.status ?? "running",
        input.wakeOnExit ? 1 : 0,
        input.wakeOnPattern ?? null,
        input.logPath,
        input.startedAt,
      );
    return this.getBackgroundTask(input.id)!;
  }

  updateBackgroundTask(
    id: string,
    patch: {
      pid?: number | null;
      status?: BackgroundTaskStatus;
      exitCode?: number | null;
      signal?: string | null;
      patternMatched?: boolean;
      logBytes?: number;
      finishedAt?: number | null;
    },
  ): BackgroundTaskRecord | null {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.pid !== undefined) {
      sets.push("pid = ?");
      params.push(patch.pid);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.exitCode !== undefined) {
      sets.push("exit_code = ?");
      params.push(patch.exitCode);
    }
    if (patch.signal !== undefined) {
      sets.push("signal = ?");
      params.push(patch.signal);
    }
    if (patch.patternMatched !== undefined) {
      sets.push("pattern_matched = ?");
      params.push(patch.patternMatched ? 1 : 0);
    }
    if (patch.logBytes !== undefined) {
      sets.push("log_bytes = ?");
      params.push(patch.logBytes);
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      params.push(patch.finishedAt);
    }
    if (sets.length > 0) {
      params.push(id);
      this.db.prepare(`UPDATE background_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    }
    return this.getBackgroundTask(id);
  }

  getBackgroundTask(id: string): BackgroundTaskRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM background_tasks WHERE id = ?`)
      .get(id) as unknown as RawBackgroundTaskRow | undefined;
    return row ? mapBackgroundTaskRow(row) : null;
  }

  listBackgroundTasks(sessionId?: string, limit = 50): BackgroundTaskRecord[] {
    const capped = Math.min(Math.max(limit, 1), 200);
    const rows = sessionId
      ? (this.db
          .prepare(
            `SELECT * FROM background_tasks
             WHERE session_id = ?
             ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, started_at DESC
             LIMIT ?`,
          )
          .all(sessionId, capped) as unknown as RawBackgroundTaskRow[])
      : (this.db
          .prepare(
            `SELECT * FROM background_tasks
             ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, started_at DESC
             LIMIT ?`,
          )
          .all(capped) as unknown as RawBackgroundTaskRow[]);
    return rows.map(mapBackgroundTaskRow);
  }

  countRunningTasks(sessionId?: string): number {
    const row = sessionId
      ? (this.db
          .prepare(`SELECT COUNT(*) AS n FROM background_tasks WHERE session_id = ? AND status = 'running'`)
          .get(sessionId) as { n?: number } | undefined)
      : (this.db
          .prepare(`SELECT COUNT(*) AS n FROM background_tasks WHERE status = 'running'`)
          .get() as { n?: number } | undefined);
    return Number(row?.n ?? 0);
  }

  // ---- Scheduled Jobs ----

  insertScheduledJob(input: {
    id: string;
    sessionId: string;
    kind: ScheduledJobKind;
    prompt: string;
    cronExpr?: string | null;
    fireAt?: number | null;
    cancelOn?: string;
    isDaemon?: boolean;
    maxIterations?: number | null;
    createdAt: number;
  }): ScheduledJobSummary {
    this.db
      .prepare(
        `INSERT INTO scheduled_jobs (
           id, session_id, kind, prompt, cron_expr, fire_at,
           cancel_on, is_daemon, max_iterations, fired_count, status,
           created_at, last_fired_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, NULL)`,
      )
      .run(
        input.id,
        input.sessionId,
        input.kind,
        input.prompt,
        input.cronExpr ?? null,
        input.fireAt ?? null,
        input.cancelOn ?? "never",
        input.isDaemon ? 1 : 0,
        input.maxIterations ?? null,
        input.createdAt,
      );
    return this.getScheduledJob(input.id)!;
  }

  updateScheduledJob(
    id: string,
    patch: {
      fireAt?: number | null;
      firedCount?: number;
      status?: ScheduledJobStatus;
      lastFiredAt?: number | null;
    },
  ): ScheduledJobSummary | null {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.fireAt !== undefined) {
      sets.push("fire_at = ?");
      params.push(patch.fireAt);
    }
    if (patch.firedCount !== undefined) {
      sets.push("fired_count = ?");
      params.push(patch.firedCount);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.lastFiredAt !== undefined) {
      sets.push("last_fired_at = ?");
      params.push(patch.lastFiredAt);
    }
    if (sets.length > 0) {
      params.push(id);
      this.db.prepare(`UPDATE scheduled_jobs SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    }
    return this.getScheduledJob(id);
  }

  getScheduledJob(id: string): ScheduledJobSummary | null {
    const row = this.db
      .prepare(`SELECT * FROM scheduled_jobs WHERE id = ?`)
      .get(id) as unknown as RawScheduledJobRow | undefined;
    return row ? mapScheduledJobRow(row) : null;
  }

  listScheduledJobs(sessionId?: string): ScheduledJobSummary[] {
    const rows = sessionId
      ? (this.db
          .prepare(
            `SELECT * FROM scheduled_jobs
             WHERE session_id = ?
             ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC`,
          )
          .all(sessionId) as unknown as RawScheduledJobRow[])
      : (this.db
          .prepare(
            `SELECT * FROM scheduled_jobs
             ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC`,
          )
          .all() as unknown as RawScheduledJobRow[]);
    return rows.map(mapScheduledJobRow);
  }

  listActiveScheduledJobs(): ScheduledJobSummary[] {
    const rows = this.db
      .prepare(`SELECT * FROM scheduled_jobs WHERE status = 'active' ORDER BY created_at ASC`)
      .all() as unknown as RawScheduledJobRow[];
    return rows.map(mapScheduledJobRow);
  }

  // ---- Session Todos ----

  private nextSessionTodoId(usedIds: Set<string>): string {
    let maxNum = 0;
    for (const id of usedIds) {
      const m = /^t(\d+)$/i.exec(id);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > maxNum) maxNum = n;
      }
    }
    let next = maxNum + 1;
    while (usedIds.has(`t${next}`)) next += 1;
    const id = `t${next}`;
    usedIds.add(id);
    return id;
  }

  listSessionTodos(sessionId: string): SessionTodoItem[] {
    const rows = this.db
      .prepare(
        `SELECT session_id, id, content, status, note, position, source_turn_seq, created_at, updated_at
         FROM session_todos
         WHERE session_id = ?
         ORDER BY position ASC, created_at ASC`,
      )
      .all(sessionId) as unknown as Array<{
      id: string;
      content: string;
      status: TodoStatus;
      note: string | null;
      position: number;
      source_turn_seq: number | null;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((row) => ({
      id: String(row.id),
      content: String(row.content),
      status: row.status as TodoStatus,
      ...(row.note ? { note: String(row.note) } : {}),
      position: Number(row.position),
      sourceTurnSeq: row.source_turn_seq === null ? null : Number(row.source_turn_seq),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
  }

  replaceSessionTodos(
    sessionId: string,
    items: Array<{
      id?: string;
      content: string;
      status?: TodoStatus;
      note?: string | null;
      sourceTurnSeq?: number | null;
    }>,
  ): SessionTodoItem[] {
    if (items.length > 100) {
      throw new Error("Todo checklist cannot exceed 100 items per session.");
    }
    return withTransaction(this.db, () => {
      const now = Date.now();
      const existing = this.listSessionTodos(sessionId);
      const existingById = new Map(existing.map((it) => [it.id, it]));
      const usedIds = new Set<string>();
      for (const raw of items) {
        const cleanId = raw.id?.trim();
        if (cleanId) usedIds.add(cleanId);
      }

      const seenInBatch = new Set<string>();
      const normalized: Array<{
        id: string;
        content: string;
        status: TodoStatus;
        note: string | null;
        position: number;
        sourceTurnSeq: number | null;
        createdAt: number;
        updatedAt: number;
      }> = [];

      for (const raw of items) {
        const content = raw.content.trim();
        if (!content) {
          throw new Error("Todo item content cannot be empty.");
        }
        let id = raw.id?.trim() || "";
        if (!id) {
          id = this.nextSessionTodoId(usedIds);
        }
        if (seenInBatch.has(id)) {
          throw new Error(`Duplicate todo item id: ${id}`);
        }
        seenInBatch.add(id);
        const prev = existingById.get(id);
        const nextNote =
          raw.note === null
            ? null
            : raw.note !== undefined
              ? raw.note.trim() || null
              : (prev?.note ?? null);
        normalized.push({
          id,
          content: content.slice(0, 500),
          status: raw.status ?? prev?.status ?? "pending",
          note: nextNote ? nextNote.slice(0, 500) : null,
          position: normalized.length,
          sourceTurnSeq: prev ? (prev.sourceTurnSeq ?? null) : (raw.sourceTurnSeq ?? null),
          createdAt: prev ? prev.createdAt : now,
          updatedAt: now,
        });
      }

      this.db.prepare(`DELETE FROM session_todos WHERE session_id = ?`).run(sessionId);
      const insertStmt = this.db.prepare(
        `INSERT INTO session_todos (
           session_id, id, content, status, note, position, source_turn_seq, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const it of normalized) {
        insertStmt.run(
          sessionId,
          it.id,
          it.content,
          it.status,
          it.note,
          it.position,
          it.sourceTurnSeq,
          it.createdAt,
          it.updatedAt,
        );
      }
      return this.listSessionTodos(sessionId);
    });
  }

  mergeSessionTodos(
    sessionId: string,
    items: Array<{
      id?: string;
      content?: string;
      status?: TodoStatus;
      note?: string | null;
      sourceTurnSeq?: number | null;
    }> = [],
    removeIds: string[] = [],
  ): SessionTodoItem[] {
    return withTransaction(this.db, () => {
      const now = Date.now();
      const removeSet = new Set(removeIds.map((r) => r.trim()).filter(Boolean));
      const list = this.listSessionTodos(sessionId)
        .filter((it) => !removeSet.has(it.id))
        .map((it) => ({ ...it }));
      const byId = new Map(list.map((it) => [it.id, it]));
      const usedIds = new Set(list.map((it) => it.id));

      for (const raw of items) {
        const cleanId = raw.id?.trim() || "";
        const existing = cleanId ? byId.get(cleanId) : undefined;
        if (existing) {
          if (raw.content !== undefined) {
            const trimmed = raw.content.trim();
            if (!trimmed) {
              throw new Error(`Todo item "${existing.id}" content cannot be empty.`);
            }
            existing.content = trimmed.slice(0, 500);
          }
          if (raw.status !== undefined) {
            existing.status = raw.status;
          }
          if (raw.note !== undefined) {
            const trimmedNote = raw.note === null ? "" : raw.note.trim();
            if (trimmedNote) {
              existing.note = trimmedNote.slice(0, 500);
            } else {
              delete existing.note;
            }
          }
          existing.updatedAt = now;
        } else {
          const content = raw.content?.trim() ?? "";
          if (!content) {
            throw new Error(
              cleanId
                ? `New todo item "${cleanId}" requires non-empty content.`
                : "New todo item requires non-empty content.",
            );
          }
          const id = cleanId && !usedIds.has(cleanId) ? cleanId : this.nextSessionTodoId(usedIds);
          usedIds.add(id);
          const trimmedNote = raw.note === null ? "" : (raw.note?.trim() ?? "");
          const created: SessionTodoItem = {
            id,
            content: content.slice(0, 500),
            status: raw.status ?? "pending",
            ...(trimmedNote ? { note: trimmedNote.slice(0, 500) } : {}),
            position: list.length,
            sourceTurnSeq: raw.sourceTurnSeq ?? null,
            createdAt: now,
            updatedAt: now,
          };
          list.push(created);
          byId.set(id, created);
        }
      }

      if (list.length > 100) {
        throw new Error("Todo checklist cannot exceed 100 items per session.");
      }

      this.db.prepare(`DELETE FROM session_todos WHERE session_id = ?`).run(sessionId);
      const insertStmt = this.db.prepare(
        `INSERT INTO session_todos (
           session_id, id, content, status, note, position, source_turn_seq, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      list.forEach((it, idx) => {
        insertStmt.run(
          sessionId,
          it.id,
          it.content,
          it.status,
          it.note ?? null,
          idx,
          it.sourceTurnSeq ?? null,
          it.createdAt,
          it.updatedAt,
        );
      });
      return this.listSessionTodos(sessionId);
    });
  }

  addSessionTodo(
    sessionId: string,
    input: {
      content: string;
      status?: TodoStatus;
      note?: string | null;
      sourceTurnSeq?: number | null;
    },
  ): { item: SessionTodoItem; items: SessionTodoItem[] } {
    return withTransaction(this.db, () => {
      const content = input.content.trim();
      if (!content) {
        throw new Error("Todo item content cannot be empty.");
      }
      const existing = this.listSessionTodos(sessionId);
      if (existing.length >= 100) {
        throw new Error("Todo checklist cannot exceed 100 items per session.");
      }
      const usedIds = new Set(existing.map((it) => it.id));
      const id = this.nextSessionTodoId(usedIds);
      const now = Date.now();
      const note = input.note ? input.note.trim().slice(0, 500) || null : null;
      const position = existing.length;
      this.db
        .prepare(
          `INSERT INTO session_todos (
             session_id, id, content, status, note, position, source_turn_seq, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          id,
          content.slice(0, 500),
          input.status ?? "pending",
          note,
          position,
          input.sourceTurnSeq ?? null,
          now,
          now,
        );
      const items = this.listSessionTodos(sessionId);
      const item = items.find((it) => it.id === id)!;
      return { item, items };
    });
  }

  updateSessionTodo(
    sessionId: string,
    todoId: string,
    patch: {
      content?: string;
      status?: TodoStatus;
      note?: string | null;
      position?: number;
    },
  ): { item: SessionTodoItem | null; items: SessionTodoItem[] } {
    return withTransaction(this.db, () => {
      const list = this.listSessionTodos(sessionId);
      const idx = list.findIndex((it) => it.id === todoId);
      if (idx < 0) {
        return { item: null, items: list };
      }
      const target = { ...list[idx]! };
      if (patch.content !== undefined) {
        const trimmed = patch.content.trim();
        if (!trimmed) {
          throw new Error("Todo item content cannot be empty.");
        }
        target.content = trimmed.slice(0, 500);
      }
      if (patch.status !== undefined) {
        target.status = patch.status;
      }
      if (patch.note !== undefined) {
        const trimmedNote = patch.note === null ? "" : patch.note.trim();
        if (trimmedNote) {
          target.note = trimmedNote.slice(0, 500);
        } else {
          delete target.note;
        }
      }
      target.updatedAt = Date.now();

      const nextList = list.slice();
      if (patch.position !== undefined) {
        nextList.splice(idx, 1);
        const targetPos = Math.max(0, Math.min(nextList.length, Math.floor(patch.position)));
        nextList.splice(targetPos, 0, target);
      } else {
        nextList[idx] = target;
      }

      const updateStmt = this.db.prepare(
        `UPDATE session_todos
         SET content = ?, status = ?, note = ?, position = ?, updated_at = ?
         WHERE session_id = ? AND id = ?`,
      );
      nextList.forEach((it, pos) => {
        updateStmt.run(
          it.content,
          it.status,
          it.note ?? null,
          pos,
          it.id === todoId ? target.updatedAt : it.updatedAt,
          sessionId,
          it.id,
        );
      });
      const items = this.listSessionTodos(sessionId);
      return { item: items.find((it) => it.id === todoId) ?? null, items };
    });
  }

  deleteSessionTodo(
    sessionId: string,
    todoId: string,
  ): { deleted: boolean; items: SessionTodoItem[] } {
    return withTransaction(this.db, () => {
      const info = this.db
        .prepare(`DELETE FROM session_todos WHERE session_id = ? AND id = ?`)
        .run(sessionId, todoId);
      const deleted = Number(info.changes ?? 0) > 0;
      const items = this.listSessionTodos(sessionId);
      if (deleted) {
        const updatePos = this.db.prepare(
          `UPDATE session_todos SET position = ? WHERE session_id = ? AND id = ?`,
        );
        items.forEach((it, idx) => {
          if (it.position !== idx) updatePos.run(idx, sessionId, it.id);
        });
      }
      return { deleted, items: deleted ? this.listSessionTodos(sessionId) : items };
    });
  }

  clearSessionTodos(
    sessionId: string,
    scope: "all" | "completed",
  ): { removed: number; items: SessionTodoItem[] } {
    return withTransaction(this.db, () => {
      const info =
        scope === "completed"
          ? this.db
              .prepare(
                `DELETE FROM session_todos WHERE session_id = ? AND status IN ('done', 'cancelled')`,
              )
              .run(sessionId)
          : this.db.prepare(`DELETE FROM session_todos WHERE session_id = ?`).run(sessionId);
      const removed = Number(info.changes ?? 0);
      const items = this.listSessionTodos(sessionId);
      if (removed > 0 && scope === "completed") {
        const updatePos = this.db.prepare(
          `UPDATE session_todos SET position = ? WHERE session_id = ? AND id = ?`,
        );
        items.forEach((it, idx) => {
          if (it.position !== idx) updatePos.run(idx, sessionId, it.id);
        });
      }
      return { removed, items: removed > 0 ? this.listSessionTodos(sessionId) : items };
    });
  }

  // ---- HQ Core (Profiles, Runbooks, Warm Sessions, Project Write Locks, Pending Restarts) ----

  private mapHqProfileRow(row: Record<string, unknown>): HqAgentProfile {
    return {
      id: String(row.id),
      role: String(row.role) as HqAgentProfile["role"],
      projectId: row.project_id ? String(row.project_id) : null,
      adapterId: String(row.adapter_id) as HqAgentProfile["adapterId"],
      accountId: row.account_id ? String(row.account_id) : null,
      model: String(row.model),
      thinkingLevel: row.thinking_level ? String(row.thinking_level) : null,
      systemPromptOverride:
        row.system_prompt_override != null ? String(row.system_prompt_override) : null,
      approvalPolicy: (row.approval_policy
        ? String(row.approval_policy)
        : "always_ask") as HqAgentProfile["approvalPolicy"],
      compactTokenThreshold: Number(row.compact_token_threshold ?? 80_000),
      updatedAt: Number(row.updated_at),
    };
  }

  listHqAgentProfiles(): HqAgentProfile[] {
    const rows = this.db
      .prepare(`SELECT * FROM hq_agent_profiles ORDER BY role ASC, id ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHqProfileRow(r));
  }

  getHqAgentProfile(id: string): HqAgentProfile | null {
    const row = this.db
      .prepare(`SELECT * FROM hq_agent_profiles WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapHqProfileRow(row) : null;
  }

  upsertHqAgentProfile(input: UpsertHqAgentProfile): HqAgentProfile {
    if ((input.adapterId as string) === "muse") {
      throw new Error("Chief, Lead, and DevOps profiles cannot use muse adapter.");
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO hq_agent_profiles (
           id, role, project_id, adapter_id, account_id, model,
           thinking_level, system_prompt_override, approval_policy,
           compact_token_threshold, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           role = excluded.role,
           project_id = excluded.project_id,
           adapter_id = excluded.adapter_id,
           account_id = excluded.account_id,
           model = excluded.model,
           thinking_level = excluded.thinking_level,
           system_prompt_override = excluded.system_prompt_override,
           approval_policy = excluded.approval_policy,
           compact_token_threshold = excluded.compact_token_threshold,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.role,
        input.projectId ?? null,
        input.adapterId,
        input.accountId ?? null,
        input.model,
        input.thinkingLevel ?? null,
        input.systemPromptOverride ?? null,
        input.approvalPolicy ?? "always_ask",
        input.compactTokenThreshold ?? 80_000,
        now,
      );
    return this.getHqAgentProfile(input.id)!;
  }

  patchHqProfileModel(
    id: string,
    input: PatchHqProfileModelBody,
    fallbackProfile?: {
      approvalPolicy?: HqApprovalPolicy;
      systemPromptOverride?: string | null;
      compactTokenThreshold?: number;
    } | null,
  ): HqAgentProfile {
    if ((input.adapterId as string) === "muse") {
      throw new Error("Chief, Lead, and DevOps profiles cannot use muse adapter.");
    }
    const existing = this.getHqAgentProfile(id);
    const now = Date.now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE hq_agent_profiles
           SET adapter_id = ?, account_id = ?, model = ?, thinking_level = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.adapterId,
          input.accountId ?? null,
          input.model,
          input.thinkingLevel ?? null,
          now,
          id,
        );
      return this.getHqAgentProfile(id)!;
    }
    return this.upsertHqAgentProfile({
      id,
      role: input.role,
      projectId: input.projectId ?? null,
      adapterId: input.adapterId,
      accountId: input.accountId ?? null,
      model: input.model,
      thinkingLevel: input.thinkingLevel ?? null,
      systemPromptOverride: fallbackProfile?.systemPromptOverride ?? null,
      approvalPolicy: fallbackProfile?.approvalPolicy ?? "always_ask",
      compactTokenThreshold: fallbackProfile?.compactTokenThreshold ?? 80_000,
    });
  }

  deleteHqAgentProfile(id: string): boolean {
    const info = this.db.prepare(`DELETE FROM hq_agent_profiles WHERE id = ?`).run(id);
    return Number(info.changes ?? 0) > 0;
  }

  private mapProjectRunbookRow(row: Record<string, unknown>): ProjectRunbook {
    return {
      projectId: String(row.project_id),
      deployScript: row.deploy_script != null ? String(row.deploy_script) : null,
      runbookMarkdown: String(row.runbook_markdown ?? ""),
      requireRestartGlobs: safeJsonParse<string[]>(
        typeof row.require_restart_globs_json === "string"
          ? row.require_restart_globs_json
          : null,
        ["apps/server/**", "packages/**"],
      ),
      webOnlyGlobs: safeJsonParse<string[]>(
        typeof row.web_only_globs_json === "string" ? row.web_only_globs_json : null,
        ["apps/web/**"],
      ),
      updatedAt: Number(row.updated_at),
    };
  }

  getProjectRunbook(projectId: string): ProjectRunbook | null {
    const row = this.db
      .prepare(`SELECT * FROM hq_project_runbooks WHERE project_id = ?`)
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? this.mapProjectRunbookRow(row) : null;
  }

  listProjectRunbooks(): ProjectRunbook[] {
    const rows = this.db
      .prepare(`SELECT * FROM hq_project_runbooks ORDER BY updated_at DESC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProjectRunbookRow(r));
  }

  upsertProjectRunbook(input: UpsertProjectRunbook): ProjectRunbook {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO hq_project_runbooks (
           project_id, deploy_script, runbook_markdown,
           require_restart_globs_json, web_only_globs_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           deploy_script = excluded.deploy_script,
           runbook_markdown = excluded.runbook_markdown,
           require_restart_globs_json = excluded.require_restart_globs_json,
           web_only_globs_json = excluded.web_only_globs_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.projectId,
        input.deployScript ?? null,
        input.runbookMarkdown ?? "",
        JSON.stringify(input.requireRestartGlobs ?? ["apps/server/**", "packages/**"]),
        JSON.stringify(input.webOnlyGlobs ?? ["apps/web/**"]),
        now,
      );
    return this.getProjectRunbook(input.projectId)!;
  }

  findHqSession(opts: {
    hqRole: HqRole;
    hqAgentId: string;
    projectId?: string | null;
  }): SessionSummary | null {
    const row = opts.projectId
      ? (this.db
          .prepare(
            `SELECT s.*, p.name AS project_name,
               (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,
               0 AS running_task_count,
               0 AS active_schedule_count
             FROM sessions s
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE s.archived = 0 AND s.hq_role = ? AND s.hq_agent_id = ? AND s.project_id = ?
             ORDER BY s.last_message_at DESC
             LIMIT 1`,
          )
          .get(opts.hqRole, opts.hqAgentId, opts.projectId) as unknown as RawSessionRow | undefined)
      : (this.db
          .prepare(
            `SELECT s.*, p.name AS project_name,
               (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,
               0 AS running_task_count,
               0 AS active_schedule_count
             FROM sessions s
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE s.archived = 0 AND s.hq_role = ? AND s.hq_agent_id = ? AND s.project_id IS NULL
             ORDER BY s.last_message_at DESC
             LIMIT 1`,
          )
          .get(opts.hqRole, opts.hqAgentId) as unknown as RawSessionRow | undefined);
    return row ? mapSessionRow(row) : null;
  }

  private mapHqLockRow(row: Record<string, unknown>): HqProjectLock {
    return {
      projectId: String(row.project_id),
      ownerTaskId: String(row.owner_task_id),
      ownerSessionId: String(row.owner_session_id),
      ownerRole: String(row.owner_role) as HqProjectLock["ownerRole"],
      reason: String(row.reason),
      acquiredAt: Number(row.acquired_at),
      heartbeatAt: Number(row.heartbeat_at),
      expiresAt: Number(row.expires_at),
    };
  }

  listHqProjectLocks(now = Date.now()): HqProjectLock[] {
    this.db.prepare(`DELETE FROM hq_project_locks WHERE expires_at <= ?`).run(now);
    const rows = this.db
      .prepare(`SELECT * FROM hq_project_locks ORDER BY acquired_at ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHqLockRow(r));
  }

  getHqProjectLock(projectId: string, now = Date.now()): HqProjectLock | null {
    const row = this.db
      .prepare(`SELECT * FROM hq_project_locks WHERE project_id = ?`)
      .get(projectId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const lock = this.mapHqLockRow(row);
    if (lock.expiresAt <= now) {
      this.db
        .prepare(`DELETE FROM hq_project_locks WHERE project_id = ? AND expires_at <= ?`)
        .run(projectId, now);
      return null;
    }
    return lock;
  }

  acquireHqProjectLock(
    lock: HqProjectLock,
    now = Date.now(),
  ): { ok: true; lock: HqProjectLock } | { ok: false; holder: HqProjectLock } {
    return withTransaction(this.db, () => {
      const existingRow = this.db
        .prepare(`SELECT * FROM hq_project_locks WHERE project_id = ?`)
        .get(lock.projectId) as Record<string, unknown> | undefined;
      if (existingRow) {
        const existing = this.mapHqLockRow(existingRow);
        if (existing.expiresAt > now && existing.ownerTaskId !== lock.ownerTaskId) {
          return { ok: false, holder: existing };
        }
      }
      this.db
        .prepare(
          `INSERT INTO hq_project_locks (
             project_id, owner_task_id, owner_session_id, owner_role,
             reason, acquired_at, heartbeat_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             owner_task_id = excluded.owner_task_id,
             owner_session_id = excluded.owner_session_id,
             owner_role = excluded.owner_role,
             reason = excluded.reason,
             acquired_at = excluded.acquired_at,
             heartbeat_at = excluded.heartbeat_at,
             expires_at = excluded.expires_at`,
        )
        .run(
          lock.projectId,
          lock.ownerTaskId,
          lock.ownerSessionId,
          lock.ownerRole,
          lock.reason,
          lock.acquiredAt,
          lock.heartbeatAt,
          lock.expiresAt,
        );
      return { ok: true, lock };
    });
  }

  heartbeatHqProjectLock(
    projectId: string,
    ownerTaskId: string,
    ttlMs: number,
    now = Date.now(),
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE hq_project_locks
         SET heartbeat_at = ?, expires_at = ?
         WHERE project_id = ? AND owner_task_id = ?`,
      )
      .run(now, now + ttlMs, projectId, ownerTaskId);
    return Number(info.changes ?? 0) > 0;
  }

  releaseHqProjectLock(projectId: string, ownerTaskId?: string): boolean {
    const info = ownerTaskId
      ? this.db
          .prepare(`DELETE FROM hq_project_locks WHERE project_id = ? AND owner_task_id = ?`)
          .run(projectId, ownerTaskId)
      : this.db.prepare(`DELETE FROM hq_project_locks WHERE project_id = ?`).run(projectId);
    return Number(info.changes ?? 0) > 0;
  }

  releaseHqProjectLocksBySession(sessionId: string): number {
    const info = this.db
      .prepare(`DELETE FROM hq_project_locks WHERE owner_session_id = ?`)
      .run(sessionId);
    return Number(info.changes ?? 0);
  }

  createPendingRestart(input: Omit<HqPendingRestartRecord, "id" | "createdAt"> & { id?: string }): HqPendingRestartRecord {
    const id = input.id ?? crypto.randomUUID();
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO hq_pending_restarts (
           id, project_id, devops_session_id, caller_session_id,
           sha, scope, verify_commands_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId ?? null,
        input.devopsSessionId,
        input.callerSessionId ?? null,
        input.sha,
        input.scope,
        JSON.stringify(input.verifyCommands ?? []),
        createdAt,
      );
    return {
      id,
      projectId: input.projectId ?? null,
      devopsSessionId: input.devopsSessionId,
      callerSessionId: input.callerSessionId ?? null,
      sha: input.sha,
      scope: input.scope,
      verifyCommands: input.verifyCommands ?? [],
      createdAt,
    };
  }

  listPendingRestarts(): HqPendingRestartRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM hq_pending_restarts ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      projectId: row.project_id ? String(row.project_id) : null,
      devopsSessionId: String(row.devops_session_id),
      callerSessionId: row.caller_session_id ? String(row.caller_session_id) : null,
      sha: String(row.sha),
      scope: String(row.scope),
      verifyCommands: safeJsonParse<string[]>(
        typeof row.verify_commands_json === "string" ? row.verify_commands_json : null,
        [],
      ),
      createdAt: Number(row.created_at),
    }));
  }

  deletePendingRestart(id: string): boolean {
    const info = this.db.prepare(`DELETE FROM hq_pending_restarts WHERE id = ?`).run(id);
    return Number(info.changes ?? 0) > 0;
  }

  // ---- Mảnh 2: Turn widget upsert, Peek turn, HQ Tasks & Approvals ----

  upsertTurnWidget(sessionId: string, turnId: string, widget: TurnWidget): StoredTurn | null {
    return withTransaction(this.db, () => {
      const row = this.db
        .prepare(`SELECT * FROM turns WHERE session_id = ? AND id = ?`)
        .get(sessionId, turnId) as unknown as RawTurnRow | undefined;
      if (!row) return null;
      const existingBlocks = safeJsonParse<StoredTurnBlock[]>(row.blocks_json, []);
      const nextBlocks = upsertTurnWidgetBlock(existingBlocks, widget, Date.now());
      this.db
        .prepare(`UPDATE turns SET blocks_json = ? WHERE session_id = ? AND id = ?`)
        .run(JSON.stringify(nextBlocks), sessionId, turnId);
      const updated = this.db
        .prepare(`SELECT * FROM turns WHERE session_id = ? AND id = ?`)
        .get(sessionId, turnId) as unknown as RawTurnRow;
      return mapTurnRow(updated);
    });
  }

  getTurnForPeek(sessionId: string, turnId: string): HqPeekTurnResponse | null {
    const session = this.getSession(sessionId);
    if (!session) return null;
    const turn = this.getTurnById(sessionId, turnId);
    if (!turn) return null;
    return {
      sessionId: session.id,
      turnId: turn.id,
      projectId: session.projectId,
      ...(session.projectName ? { projectName: session.projectName } : {}),
      nodeId: session.nodeId ?? null,
      sessionTitle: session.title,
      hqRole: session.hqRole ?? null,
      adapterId: turn.adapterId,
      model: turn.model,
      ...(turn.thinkingLevel ? { thinkingLevel: turn.thinkingLevel } : {}),
      turn,
    };
  }

  private mapHqTaskRow(row: Record<string, unknown>): HqTaskRecord {
    return {
      id: String(row.id),
      chiefSessionId: String(row.chief_session_id),
      chiefTurnId: String(row.chief_turn_id),
      widgetId: String(row.widget_id),
      parentTaskId: row.parent_task_id ? String(row.parent_task_id) : null,
      projectId: row.project_id ? String(row.project_id) : null,
      ...(row.project_name ? { projectName: String(row.project_name) } : {}),
      assignedRole: String(row.assigned_role) as HqTaskAssignedRole,
      leadSessionId: row.lead_session_id ? String(row.lead_session_id) : null,
      workerSessionId: row.worker_session_id ? String(row.worker_session_id) : null,
      workerTurnId: row.worker_turn_id ? String(row.worker_turn_id) : null,
      rolePath: String(row.role_path ?? "Chief"),
      status: String(row.status) as HqTaskStatus,
      headline: String(row.headline ?? ""),
      metricsLine: row.metrics_line != null ? String(row.metrics_line) : null,
      filesChanged: safeJsonParse<string[]>(
        typeof row.files_changed_json === "string" ? row.files_changed_json : null,
        [],
      ),
      needsDeploy: Boolean(row.needs_deploy),
      deployScope: row.deploy_scope ? (String(row.deploy_scope) as HqDeployScope) : null,
      commitSha: row.commit_sha ? String(row.commit_sha) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  createHqTask(input: {
    id?: string;
    chiefSessionId: string;
    chiefTurnId: string;
    widgetId?: string;
    parentTaskId?: string | null;
    projectId?: string | null;
    assignedRole: HqTaskAssignedRole;
    leadSessionId?: string | null;
    workerSessionId?: string | null;
    workerTurnId?: string | null;
    rolePath?: string;
    status?: HqTaskStatus;
    headline?: string;
    metricsLine?: string | null;
    filesChanged?: string[];
    needsDeploy?: boolean;
    deployScope?: HqDeployScope | null;
    commitSha?: string | null;
  }): HqTaskRecord {
    const id = input.id ?? crypto.randomUUID();
    const widgetId = input.widgetId ?? `hq-task:${id}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO hq_tasks (
           id, chief_session_id, chief_turn_id, widget_id, parent_task_id, project_id,
           assigned_role, lead_session_id, worker_session_id, worker_turn_id, role_path,
           status, headline, metrics_line, files_changed_json, needs_deploy, deploy_scope,
           commit_sha, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.chiefSessionId,
        input.chiefTurnId,
        widgetId,
        input.parentTaskId ?? null,
        input.projectId ?? null,
        input.assignedRole,
        input.leadSessionId ?? null,
        input.workerSessionId ?? null,
        input.workerTurnId ?? null,
        input.rolePath ?? "Chief",
        input.status ?? "queued",
        input.headline ?? "",
        input.metricsLine ?? null,
        JSON.stringify(input.filesChanged ?? []),
        input.needsDeploy ? 1 : 0,
        input.deployScope ?? null,
        input.commitSha ?? null,
        now,
        now,
      );
    return this.getHqTask(id)!;
  }

  getHqTask(id: string): HqTaskRecord | null {
    const row = this.db
      .prepare(
        `SELECT t.*, p.name AS project_name
         FROM hq_tasks t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapHqTaskRow(row) : null;
  }

  updateHqTask(
    id: string,
    patch: Partial<{
      assignedRole: HqTaskAssignedRole;
      leadSessionId: string | null;
      workerSessionId: string | null;
      workerTurnId: string | null;
      rolePath: string;
      status: HqTaskStatus;
      headline: string;
      metricsLine: string | null;
      filesChanged: string[];
      needsDeploy: boolean;
      deployScope: HqDeployScope | null;
      commitSha: string | null;
    }>,
  ): HqTaskRecord | null {
    const sets: string[] = ["updated_at = ?"];
    const params: Array<string | number | null> = [Date.now()];
    if (patch.assignedRole !== undefined) {
      sets.push("assigned_role = ?");
      params.push(patch.assignedRole);
    }
    if (patch.leadSessionId !== undefined) {
      sets.push("lead_session_id = ?");
      params.push(patch.leadSessionId);
    }
    if (patch.workerSessionId !== undefined) {
      sets.push("worker_session_id = ?");
      params.push(patch.workerSessionId);
    }
    if (patch.workerTurnId !== undefined) {
      sets.push("worker_turn_id = ?");
      params.push(patch.workerTurnId);
    }
    if (patch.rolePath !== undefined) {
      sets.push("role_path = ?");
      params.push(patch.rolePath);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.headline !== undefined) {
      sets.push("headline = ?");
      params.push(patch.headline);
    }
    if (patch.metricsLine !== undefined) {
      sets.push("metrics_line = ?");
      params.push(patch.metricsLine);
    }
    if (patch.filesChanged !== undefined) {
      sets.push("files_changed_json = ?");
      params.push(JSON.stringify(patch.filesChanged));
    }
    if (patch.needsDeploy !== undefined) {
      sets.push("needs_deploy = ?");
      params.push(patch.needsDeploy ? 1 : 0);
    }
    if (patch.deployScope !== undefined) {
      sets.push("deploy_scope = ?");
      params.push(patch.deployScope);
    }
    if (patch.commitSha !== undefined) {
      sets.push("commit_sha = ?");
      params.push(patch.commitSha);
    }
    params.push(id);
    const info = this.db.prepare(`UPDATE hq_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    if (Number(info.changes ?? 0) === 0) return null;
    return this.getHqTask(id);
  }

  listHqTasks(
    filters: {
      chiefSessionId?: string;
      projectId?: string;
      nodeId?: string;
      statuses?: HqTaskStatus[];
      limit?: number;
    } = {},
  ): HqTaskRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filters.chiefSessionId) {
      where.push("t.chief_session_id = ?");
      params.push(filters.chiefSessionId);
    }
    if (filters.projectId) {
      where.push("t.project_id = ?");
      params.push(filters.projectId);
    }
    if (filters.nodeId) {
      where.push("(p.node_id = ? OR (t.project_id IS NULL AND cs.node_id = ?))");
      params.push(filters.nodeId, filters.nodeId);
    }
    if (filters.statuses && filters.statuses.length > 0) {
      where.push(`t.status IN (${filters.statuses.map(() => "?").join(", ")})`);
      params.push(...filters.statuses);
    }
    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 200);
    params.push(limit);
    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT t.*, p.name AS project_name
         FROM hq_tasks t
         LEFT JOIN projects p ON p.id = t.project_id
         LEFT JOIN sessions cs ON cs.id = t.chief_session_id
         ${whereClause}
         ORDER BY t.updated_at DESC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHqTaskRow(r));
  }

  private mapHqApprovalRow(row: Record<string, unknown>): HqApprovalItem {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      chiefSessionId: String(row.chief_session_id),
      chiefTurnId: String(row.chief_turn_id),
      widgetId: String(row.widget_id),
      projectId: row.project_id ? String(row.project_id) : null,
      ...(row.project_name ? { projectName: String(row.project_name) } : {}),
      kind: String(row.kind) as HqApprovalKind,
      summary: String(row.summary),
      payload: safeJsonParse<HqApprovalPayload>(
        typeof row.payload_json === "string" ? row.payload_json : null,
        { files: [], scope: "custom", requiresRestart: false },
      ),
      status: String(row.status) as HqApprovalStatus,
      decisionNote: row.decision_note != null ? String(row.decision_note) : null,
      createdAt: Number(row.created_at),
      resolvedAt: row.resolved_at != null ? Number(row.resolved_at) : null,
    };
  }

  createHqApproval(input: {
    id?: string;
    taskId: string;
    chiefSessionId: string;
    chiefTurnId: string;
    widgetId: string;
    projectId?: string | null;
    kind: HqApprovalKind;
    summary: string;
    payload: HqApprovalPayload;
    status?: HqApprovalStatus;
    decisionNote?: string | null;
    resolvedAt?: number | null;
  }): HqApprovalItem {
    const id = input.id ?? crypto.randomUUID();
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO hq_approvals (
           id, task_id, chief_session_id, chief_turn_id, widget_id, project_id,
           kind, summary, payload_json, status, decision_note, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.chiefSessionId,
        input.chiefTurnId,
        input.widgetId,
        input.projectId ?? null,
        input.kind,
        input.summary,
        JSON.stringify(input.payload),
        input.status ?? "pending",
        input.decisionNote ?? null,
        createdAt,
        input.resolvedAt ?? null,
      );
    return this.getHqApproval(id)!;
  }

  getHqApproval(id: string): HqApprovalItem | null {
    const row = this.db
      .prepare(
        `SELECT a.*, p.name AS project_name
         FROM hq_approvals a
         LEFT JOIN projects p ON p.id = a.project_id
         WHERE a.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapHqApprovalRow(row) : null;
  }

  listHqApprovals(
    filters: {
      status?: HqApprovalStatus;
      chiefSessionId?: string;
      taskId?: string;
      nodeId?: string;
      limit?: number;
    } = {},
  ): HqApprovalItem[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filters.status) {
      where.push("a.status = ?");
      params.push(filters.status);
    }
    if (filters.chiefSessionId) {
      where.push("a.chief_session_id = ?");
      params.push(filters.chiefSessionId);
    }
    if (filters.taskId) {
      where.push("a.task_id = ?");
      params.push(filters.taskId);
    }
    if (filters.nodeId) {
      where.push("(p.node_id = ? OR (a.project_id IS NULL AND cs.node_id = ?))");
      params.push(filters.nodeId, filters.nodeId);
    }
    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 200);
    params.push(limit);
    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT a.*, p.name AS project_name
         FROM hq_approvals a
         LEFT JOIN projects p ON p.id = a.project_id
         LEFT JOIN sessions cs ON cs.id = a.chief_session_id
         ${whereClause}
         ORDER BY a.created_at DESC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHqApprovalRow(r));
  }

  resolveHqApproval(
    id: string,
    decision: { status: "approved" | "rejected" | "expired"; decisionNote?: string | null },
  ): { ok: true; approval: HqApprovalItem } | { ok: false; current: HqApprovalItem | null } {
    return withTransaction(this.db, () => {
      const current = this.getHqApproval(id);
      if (!current) return { ok: false, current: null };
      if (current.status !== "pending") return { ok: false, current };
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE hq_approvals
           SET status = ?, decision_note = ?, resolved_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(decision.status, decision.decisionNote ?? null, now, id);
      return { ok: true, approval: this.getHqApproval(id)! };
    });
  }

  private mapMuseTurnAnchorRow(row: Record<string, unknown>): MuseTurnAnchorRecord {
    return {
      studioTurnId: String(row.studio_turn_id),
      accountId: String(row.account_id),
      studioSessionId: String(row.studio_session_id),
      threadId: String(row.thread_id),
      sentUserMsgId: row.sent_user_msg_id ? String(row.sent_user_msg_id) : null,
      museTurnId: row.muse_turn_id ? String(row.muse_turn_id) : null,
      syncedAssistantIds: safeJsonParse<string[]>(row.synced_assistant_ids_json as string | null, []),
      assistantFingerprints: safeJsonParse<Record<string, string>>(
        row.assistant_fingerprints_json as string | null,
        {},
      ),
      syncedMediaKeys: safeJsonParse<string[]>(row.synced_media_keys_json as string | null, []),
      syncedMediaBytes: Number(row.synced_media_bytes ?? 0),
      revision: Number(row.revision ?? 0),
      active: Number(row.active ?? 0) === 1,
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  upsertMuseTurnAnchor(input: {
    studioTurnId: string;
    accountId: string;
    studioSessionId: string;
    threadId: string;
    sentUserMsgId?: string | null;
    museTurnId?: string | null;
    syncedAssistantIds?: string[];
    assistantFingerprints?: Record<string, string>;
    syncedMediaKeys?: string[];
    syncedMediaBytes?: number;
    active?: boolean;
    updatedAt?: number;
  }): MuseTurnAnchorRecord | null {
    return withTransaction(this.db, () => {
      const turn = this.db
        .prepare(`SELECT id, session_id, status, adapter_id, revision FROM turns WHERE id = ?`)
        .get(input.studioTurnId) as
        | { id: string; session_id: string; status: string; adapter_id: string; revision?: number | null }
        | undefined;
      if (
        !turn ||
        String(turn.session_id) !== input.studioSessionId ||
        String(turn.status) !== "completed" ||
        String(turn.adapter_id) !== "muse"
      ) {
        return null;
      }
      const sess = this.db
        .prepare(
          `SELECT id, external_session_id, external_session_adapter_id, external_session_account_id
           FROM sessions WHERE id = ?`,
        )
        .get(input.studioSessionId) as
        | {
            id: string;
            external_session_id: string | null;
            external_session_adapter_id: string | null;
            external_session_account_id: string | null;
          }
        | undefined;
      if (
        !sess ||
        sess.external_session_id !== input.threadId ||
        sess.external_session_adapter_id !== "muse" ||
        !(
          sess.external_session_account_id === input.accountId ||
          (sess.external_session_account_id == null && input.accountId === "default")
        )
      ) {
        return null;
      }

      const now = input.updatedAt ?? Date.now();
      const activeFlag = input.active === false ? 0 : 1;
      if (activeFlag === 1) {
        this.db
          .prepare(
            `UPDATE muse_turn_anchors
             SET active = 0, updated_at = ?
             WHERE studio_session_id = ? AND studio_turn_id <> ? AND active = 1`,
          )
          .run(now, input.studioSessionId, input.studioTurnId);
      }

      const existing = this.db
        .prepare(`SELECT * FROM muse_turn_anchors WHERE studio_turn_id = ?`)
        .get(input.studioTurnId) as Record<string, unknown> | undefined;

      const syncedIds = Array.from(new Set(input.syncedAssistantIds ?? []));
      const fps = input.assistantFingerprints ?? {};
      const mediaKeys = Array.from(new Set(input.syncedMediaKeys ?? []));
      const mediaBytes = Math.max(0, Math.trunc(input.syncedMediaBytes ?? 0));
      const baseRevision = Math.max(
        Number(existing?.revision ?? 0),
        Number(turn.revision ?? 0),
      );

      this.db
        .prepare(
          `INSERT INTO muse_turn_anchors (
             studio_turn_id, account_id, studio_session_id, thread_id,
             sent_user_msg_id, muse_turn_id,
             synced_assistant_ids_json, assistant_fingerprints_json,
             synced_media_keys_json, synced_media_bytes,
             revision, active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(studio_turn_id) DO UPDATE SET
             account_id = excluded.account_id,
             studio_session_id = excluded.studio_session_id,
             thread_id = excluded.thread_id,
             sent_user_msg_id = COALESCE(excluded.sent_user_msg_id, muse_turn_anchors.sent_user_msg_id),
             muse_turn_id = COALESCE(excluded.muse_turn_id, muse_turn_anchors.muse_turn_id),
             synced_assistant_ids_json = excluded.synced_assistant_ids_json,
             assistant_fingerprints_json = excluded.assistant_fingerprints_json,
             synced_media_keys_json = excluded.synced_media_keys_json,
             synced_media_bytes = MAX(muse_turn_anchors.synced_media_bytes, excluded.synced_media_bytes),
             revision = MAX(muse_turn_anchors.revision, excluded.revision),
             active = excluded.active,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.studioTurnId,
          input.accountId,
          input.studioSessionId,
          input.threadId,
          input.sentUserMsgId ?? null,
          input.museTurnId ?? null,
          JSON.stringify(syncedIds),
          JSON.stringify(fps),
          JSON.stringify(mediaKeys),
          mediaBytes,
          baseRevision,
          activeFlag,
          existing ? Number(existing.created_at ?? now) : now,
          now,
        );

      const saved = this.db
        .prepare(`SELECT * FROM muse_turn_anchors WHERE studio_turn_id = ?`)
        .get(input.studioTurnId) as Record<string, unknown> | undefined;
      return saved ? this.mapMuseTurnAnchorRow(saved) : null;
    });
  }

  getActiveMuseTurnAnchor(studioTurnId: string): MuseTurnAnchorRecord | null {
    const row = this.db
      .prepare(
        `SELECT a.*
         FROM muse_turn_anchors a
         INNER JOIN turns t ON t.id = a.studio_turn_id
         INNER JOIN sessions s ON s.id = a.studio_session_id
         WHERE a.studio_turn_id = ?
           AND a.active = 1
           AND t.status = 'completed'
           AND t.adapter_id = 'muse'
           AND s.external_session_id = a.thread_id
           AND s.external_session_adapter_id = 'muse'
           AND (
             s.external_session_account_id = a.account_id
             OR (s.external_session_account_id IS NULL AND a.account_id = 'default')
           )`,
      )
      .get(studioTurnId) as Record<string, unknown> | undefined;
    return row ? this.mapMuseTurnAnchorRow(row) : null;
  }

  getActiveMuseTurnAnchorForSession(opts: {
    accountId: string;
    threadId: string;
    studioSessionId?: string;
  }): MuseTurnAnchorRecord | null {
    const where: string[] = [
      "a.active = 1",
      "a.account_id = ?",
      "a.thread_id = ?",
      "t.status = 'completed'",
      "t.adapter_id = 'muse'",
      "s.external_session_id = a.thread_id",
      "s.external_session_adapter_id = 'muse'",
      "(s.external_session_account_id = a.account_id OR (s.external_session_account_id IS NULL AND a.account_id = 'default'))",
    ];
    const params: Array<string> = [opts.accountId, opts.threadId];
    if (opts.studioSessionId) {
      where.push("a.studio_session_id = ?");
      params.push(opts.studioSessionId);
    }
    const row = this.db
      .prepare(
        `SELECT a.*
         FROM muse_turn_anchors a
         INNER JOIN turns t ON t.id = a.studio_turn_id
         INNER JOIN sessions s ON s.id = a.studio_session_id
         WHERE ${where.join(" AND ")}
         ORDER BY t.seq DESC, a.updated_at DESC
         LIMIT 1`,
      )
      .get(...params) as Record<string, unknown> | undefined;
    return row ? this.mapMuseTurnAnchorRow(row) : null;
  }

  deactivateMuseTurnAnchorsForSession(studioSessionId: string): number {
    const info = this.db
      .prepare(`UPDATE muse_turn_anchors SET active = 0, updated_at = ? WHERE studio_session_id = ? AND active = 1`)
      .run(Date.now(), studioSessionId);
    return Number(info.changes ?? 0);
  }

  deactivateMuseTurnAnchorsForAccount(accountId: string): number {
    const info = this.db
      .prepare(`UPDATE muse_turn_anchors SET active = 0, updated_at = ? WHERE account_id = ? AND active = 1`)
      .run(Date.now(), accountId);
    return Number(info.changes ?? 0);
  }

  appendLateMuseTurnContent(input: AppendLateMuseTurnContentInput): AppendLateMuseTurnContentResult {
    const maxMediaCount = input.maxMediaCount ?? 8;
    const maxMediaBytes = input.maxMediaBytes ?? 50 * 1024 * 1024;
    const now = input.updatedAt ?? Date.now();
    const allMediaKeys = (input.mediaItems ?? []).map((m) => m.key);

    return withTransaction(this.db, () => {
      const anchorRow = this.db
        .prepare(`SELECT * FROM muse_turn_anchors WHERE studio_turn_id = ? AND active = 1`)
        .get(input.studioTurnId) as Record<string, unknown> | undefined;
      const turnRow = this.db
        .prepare(`SELECT * FROM turns WHERE id = ?`)
        .get(input.studioTurnId) as unknown as RawTurnRow | undefined;
      const sessRow = this.db
        .prepare(
          `SELECT id, external_session_id, external_session_adapter_id, external_session_account_id
           FROM sessions WHERE id = ?`,
        )
        .get(input.studioSessionId) as
        | {
            id: string;
            external_session_id: string | null;
            external_session_adapter_id: string | null;
            external_session_account_id: string | null;
          }
        | undefined;

      if (
        !anchorRow ||
        !turnRow ||
        !sessRow ||
        String(anchorRow.account_id) !== input.accountId ||
        String(anchorRow.studio_session_id) !== input.studioSessionId ||
        String(anchorRow.thread_id) !== input.threadId ||
        String(turnRow.session_id) !== input.studioSessionId ||
        String(turnRow.status) !== "completed" ||
        String(turnRow.adapter_id) !== "muse" ||
        sessRow.external_session_id !== input.threadId ||
        sessRow.external_session_adapter_id !== "muse" ||
        !(
          sessRow.external_session_account_id === input.accountId ||
          (sessRow.external_session_account_id == null && input.accountId === "default")
        )
      ) {
        return {
          changed: false,
          revision: anchorRow ? Number(anchorRow.revision ?? 0) : 0,
          turn: null,
          anchor: null,
          acceptedMediaKeys: [],
          rejectedMediaKeys: allMediaKeys,
          reason: "ownership_mismatch",
        };
      }

      const blocks = safeJsonParse<StoredTurnBlock[]>(turnRow.blocks_json, []).slice();
      if (blocks.length === 0 && String(turnRow.text ?? "").trim().length > 0) {
        blocks.push({
          id: String(turnRow.id),
          type: "text",
          text: String(turnRow.text),
          startedAt: Number(turnRow.started_at),
          finishedAt: Number(turnRow.finished_at ?? turnRow.started_at),
        });
      }

      const syncedIdsList = safeJsonParse<string[]>(
        anchorRow.synced_assistant_ids_json as string | null,
        [],
      );
      const syncedIds = new Set(syncedIdsList);
      const fingerprints: Record<string, string> = {
        ...safeJsonParse<Record<string, string>>(
          anchorRow.assistant_fingerprints_json as string | null,
          {},
        ),
      };
      const syncedMediaList = safeJsonParse<string[]>(
        anchorRow.synced_media_keys_json as string | null,
        [],
      );
      const syncedMedia = new Set(syncedMediaList);
      let syncedMediaBytes = Math.max(0, Number(anchorRow.synced_media_bytes ?? 0));

      let changed = false;
      let metadataChanged = false;
      const acceptedMediaKeys: string[] = [];
      const rejectedMediaKeys: string[] = [];

      for (const item of input.assistants) {
        const cleanText = item.text.trim();
        if (!cleanText || !item.id) continue;
        const prevFp = fingerprints[item.id];
        if (prevFp === item.fingerprint) {
          continue;
        }
        const blockId = `muse:${item.id}`;
        const existingIdx = blocks.findIndex((b) => b.type === "text" && b.id === blockId);
        if (existingIdx >= 0) {
          const existing = blocks[existingIdx]!;
          if (existing.type === "text" && existing.text !== cleanText) {
            blocks[existingIdx] = {
              ...existing,
              text: cleanText,
              finishedAt: now,
            };
            changed = true;
          }
          fingerprints[item.id] = item.fingerprint;
          syncedIds.add(item.id);
          metadataChanged = true;
        } else if (syncedIds.has(item.id)) {
          // Initial turn bubble already included in the turnId block; only expand in place on strict prefix match.
          const initIdx = blocks.findIndex(
            (b) =>
              b.type === "text" &&
              b.id === String(turnRow.id) &&
              cleanText.startsWith(b.text) &&
              cleanText.length > b.text.length,
          );
          if (initIdx >= 0) {
            const initBlock = blocks[initIdx]!;
            if (initBlock.type === "text") {
              blocks[initIdx] = {
                ...initBlock,
                text: cleanText,
                finishedAt: now,
              };
              changed = true;
            }
          }
          fingerprints[item.id] = item.fingerprint;
          metadataChanged = true;
        } else {
          blocks.push({
            id: blockId,
            type: "text",
            text: cleanText,
            startedAt: item.createdAt ?? now,
            finishedAt: now,
          });
          syncedIds.add(item.id);
          fingerprints[item.id] = item.fingerprint;
          changed = true;
          metadataChanged = true;
        }
      }

      for (const m of input.mediaItems ?? []) {
        const md = m.markdown.trim();
        const bytes = Math.max(0, Math.trunc(m.bytes));
        if (!m.key || !md || syncedMedia.has(m.key)) {
          rejectedMediaKeys.push(m.key);
          continue;
        }
        if (syncedMedia.size >= maxMediaCount || syncedMediaBytes + bytes > maxMediaBytes) {
          rejectedMediaKeys.push(m.key);
          continue;
        }
        const keyHash = crypto.createHash("sha256").update(m.key).digest("hex").slice(0, 12);
        blocks.push({
          id: `muse-media:${keyHash}`,
          type: "text",
          text: md,
          startedAt: now,
          finishedAt: now,
        });
        syncedMedia.add(m.key);
        syncedMediaBytes += bytes;
        acceptedMediaKeys.push(m.key);
        changed = true;
        metadataChanged = true;
      }

      const currentRevision = Math.max(
        Number(turnRow.revision ?? 0),
        Number(anchorRow.revision ?? 0),
      );
      if (!changed) {
        if (metadataChanged || (input.museTurnId && !anchorRow.muse_turn_id)) {
          this.db
            .prepare(
              `UPDATE muse_turn_anchors
               SET synced_assistant_ids_json = ?,
                   assistant_fingerprints_json = ?,
                   muse_turn_id = COALESCE(muse_turn_id, ?),
                   updated_at = ?
               WHERE studio_turn_id = ?`,
            )
            .run(
              JSON.stringify(Array.from(syncedIds)),
              JSON.stringify(fingerprints),
              input.museTurnId ?? null,
              now,
              input.studioTurnId,
            );
        }
        return {
          changed: false,
          revision: currentRevision,
          turn: mapTurnRow(turnRow),
          anchor: this.getActiveMuseTurnAnchor(input.studioTurnId),
          acceptedMediaKeys,
          rejectedMediaKeys,
          reason: "no_change",
        };
      }

      const nextText = blocks
        .filter((b): b is Extract<StoredTurnBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join("\n\n");
      const nextRevision = currentRevision + 1;

      this.db
        .prepare(
          `UPDATE turns
           SET text = ?, blocks_json = ?, revision = ?
           WHERE id = ?`,
        )
        .run(nextText, JSON.stringify(blocks), nextRevision, input.studioTurnId);

      this.db
        .prepare(
          `UPDATE muse_turn_anchors
           SET synced_assistant_ids_json = ?,
               assistant_fingerprints_json = ?,
               synced_media_keys_json = ?,
               synced_media_bytes = ?,
               muse_turn_id = COALESCE(muse_turn_id, ?),
               revision = ?,
               updated_at = ?
           WHERE studio_turn_id = ?`,
        )
        .run(
          JSON.stringify(Array.from(syncedIds)),
          JSON.stringify(fingerprints),
          JSON.stringify(Array.from(syncedMedia)),
          syncedMediaBytes,
          input.museTurnId ?? null,
          nextRevision,
          now,
          input.studioTurnId,
        );

      this.db
        .prepare(
          `UPDATE sessions
           SET last_message_at = MAX(last_message_at, ?), updated_at = ?
           WHERE id = ?`,
        )
        .run(now, now, input.studioSessionId);

      this.upsertTurnFts({
        id: String(turnRow.id),
        sessionId: String(turnRow.session_id),
        seq: Number(turnRow.seq),
        prompt: String(turnRow.prompt ?? ""),
        text: nextText,
        error: turnRow.error ? String(turnRow.error) : undefined,
        tools: safeJsonParse<StoredToolTrace[]>(turnRow.tools_json, []),
      });

      const updatedTurnRow = this.db
        .prepare(`SELECT * FROM turns WHERE id = ?`)
        .get(input.studioTurnId) as unknown as RawTurnRow;
      const updatedAnchorRow = this.db
        .prepare(`SELECT * FROM muse_turn_anchors WHERE studio_turn_id = ?`)
        .get(input.studioTurnId) as Record<string, unknown>;

      return {
        changed: true,
        revision: nextRevision,
        turn: mapTurnRow(updatedTurnRow),
        anchor: this.mapMuseTurnAnchorRow(updatedAnchorRow),
        acceptedMediaKeys,
        rejectedMediaKeys,
      };
    });
  }
}

export interface MuseTurnAnchorRecord {
  studioTurnId: string;
  accountId: string;
  studioSessionId: string;
  threadId: string;
  sentUserMsgId: string | null;
  museTurnId: string | null;
  syncedAssistantIds: string[];
  assistantFingerprints: Record<string, string>;
  syncedMediaKeys: string[];
  syncedMediaBytes: number;
  revision: number;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AppendLateMuseTurnContentInput {
  accountId: string;
  studioSessionId: string;
  studioTurnId: string;
  threadId: string;
  museTurnId?: string | null;
  assistants: Array<{ id: string; text: string; fingerprint: string; createdAt?: number }>;
  mediaItems?: Array<{ key: string; bytes: number; markdown: string }>;
  maxMediaCount?: number;
  maxMediaBytes?: number;
  updatedAt?: number;
}

export interface AppendLateMuseTurnContentResult {
  changed: boolean;
  revision: number;
  turn: StoredTurn | null;
  anchor: MuseTurnAnchorRecord | null;
  acceptedMediaKeys: string[];
  rejectedMediaKeys: string[];
  reason?: string;
}
