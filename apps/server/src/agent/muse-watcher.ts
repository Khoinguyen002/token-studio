import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  MuseAuditAlert,
  MuseAuditAlertKind,
  MuseAuditSeverity,
  MuseAuditSummary,
  MuseWatchStatus,
  StudioEvent,
} from "@studio/protocol";
import type { LoggerBus } from "../logging/bus.js";
import type { MuseAccountStore } from "./muse-store.js";

export interface MuseAuditSessionItem {
  sessionId: string;
  isPrimary: boolean;
  isThread: boolean;
  archived: boolean;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  unreadCount: number | null;
  status: string | null;
}

export interface MuseAuditHistoryEvent {
  seq: number | null;
  eventName: string;
  role: string | null;
  messageId: string | null;
  occurredAtMs: number | null;
  deviceId: string | null;
  clientDeviceId: string | null;
  contentSha256: string | null;
  hasKstudioHeader: boolean;
  status: string | null;
}

export interface MuseAuditSessionsResult {
  ok: boolean;
  vmId?: string | null;
  sessions?: MuseAuditSessionItem[];
  error?: string | null;
  httpStatus?: number | null;
}

export interface MuseAuditHistoryResult {
  ok: boolean;
  vmId?: string | null;
  sessionId?: string | null;
  transcriptRevision?: number | null;
  hasMore?: boolean;
  events?: MuseAuditHistoryEvent[];
  error?: string | null;
  httpStatus?: number | null;
}

export interface MuseWatcherEventPayload {
  connGen?: number;
  watchGen?: number;
  event: string;
  sessionId?: string | null;
  change?: string | null;
  hasSession?: boolean;
  archived?: boolean | null;
  isPrimary?: boolean | null;
  isThread?: boolean | null;
  updatedAtMs?: number | null;
  unreadCount?: number | null;
  messageId?: string | null;
  seq?: number | null;
  tsMs?: number | null;
}

export interface MuseWatcherHandlers {
  onReady?: (info: { vmId: string | null; primarySessionId: string | null; connGen?: number; watchGen?: number }) => void;
  onEvent?: (ev: MuseWatcherEventPayload) => void;
  onOverflow?: (info: { connGen?: number; watchGen?: number; dropped?: number }) => void;
  onDisconnected?: (info: { connGen?: number; watchGen?: number; reason?: string | null; isAuthError?: boolean }) => void;
}

export interface MuseWatcherTransportLike {
  isConnected(): boolean;
  setWatcherHandlers?(handlers: MuseWatcherHandlers | null): void;
  watchStart?(opts?: { forceReconnect?: boolean; watchGen?: number }): Promise<{
    ok: boolean;
    vmId?: string | null;
    primarySessionId?: string | null;
    connGen?: number;
    watchGen?: number;
    error?: string | null;
    isAuthError?: boolean;
  }>;
  watchStop?(opts?: { watchGen?: number }): Promise<{ ok: boolean }>;
  auditSessions?(): Promise<MuseAuditSessionsResult>;
  auditHistory?(threadId: string | null, limit?: number): Promise<MuseAuditHistoryResult>;
}

const ALLOWED_DETAIL_KEYS = new Set([
  "deviceIdPrefix",
  "deviceMismatch",
  "seq",
  "occurredAtMs",
  "hasKstudioHeader",
  "change",
  "archived",
  "transcriptRevision",
  "previousRevision",
  "trigger",
  "missingCount",
  "reason",
  "dropped",
  "hasMore",
  "status",
  "isPrimary",
  "isThread",
  "updatedAtMs",
  "previousUpdatedAtMs",
  "unreadCount",
  "httpStatus",
]);

function sanitizeAlertDetails(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOWED_DETAIL_KEYS.has(k)) continue;
    if (v === null || typeof v === "boolean" || typeof v === "number") {
      if (typeof v === "number" && !Number.isFinite(v)) continue;
      out[k] = v;
    } else if (typeof v === "string") {
      out[k] = v.slice(0, 240);
    }
  }
  return out;
}

export function hashMusePrompt(raw: string): string {
  const normalized = (raw ?? "").replace(/^[\s\uFEFF]+|[\s\uFEFF]+$/g, "");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function isAuthErrorText(err?: string | null): boolean {
  if (!err) return false;
  return /autherror|cookie.*hết hạn|cookies?\s+expired|checkpoint|đăng xuất|signed.?out|\b401\b|\b403\b/i.test(
    err,
  );
}

function isAuthError(err?: string | null, httpStatus?: number | null): boolean {
  if (httpStatus === 401 || httpStatus === 403) return true;
  return isAuthErrorText(err);
}

function isNotFoundError(err?: string | null, httpStatus?: number | null): boolean {
  if (httpStatus === 404) return true;
  if (!err) return false;
  return /status=404|session not found|\b404\b/i.test(err);
}

export function makeDefaultOffWatchSummary(enabled = false): MuseAuditSummary {
  return {
    enabled,
    vmId: null,
    status: enabled ? "initializing" : "off",
    quarantined: false,
    quarantinedAt: null,
    quarantineReason: null,
    unackedAlertCount: 0,
    unackedCriticalCount: 0,
    coverageLostSince: null,
    coverageLostReason: null,
    lastLiveEventAt: null,
    lastPollAt: null,
    lastError: null,
  };
}

interface AuditStateRow {
  account_id: string;
  vm_id: string;
  status: string;
  primary_session_id: string | null;
  baseline_captured_at: number | null;
  quarantined_at: number | null;
  quarantine_reason: string | null;
  quarantine_alert_id: string | null;
  last_live_event_at: number | null;
  last_poll_at: number | null;
  coverage_lost_since: number | null;
  coverage_lost_reason: string | null;
  last_error: string | null;
  updated_at: number;
}

export interface AuditThreadRow {
  account_id: string;
  vm_id: string;
  session_id: string;
  origin: string;
  is_primary: number;
  archived: number;
  created_at_ms: number | null;
  last_updated_at_ms: number | null;
  last_transcript_revision: number | null;
  last_max_seq: number | null;
  last_checked_at: number | null;
  deleted_at: number | null;
  studio_session_id: string | null;
  created_at: number;
  updated_at: number;
}

interface AlertDbRow {
  id: string;
  account_id: string;
  vm_id: string;
  severity: string;
  kind: string;
  session_id: string | null;
  message_id: string | null;
  details_json: string;
  created_at: number;
  acknowledged_at: number | null;
}

function rowToAlert(row: AlertDbRow): MuseAuditAlert {
  let details: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.details_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      details = sanitizeAlertDetails(parsed as Record<string, unknown>);
    }
  } catch {
    details = {};
  }
  const severity: MuseAuditSeverity =
    row.severity === "critical" || row.severity === "suspect" || row.severity === "coverage_lost"
      ? row.severity
      : "suspect";
  return {
    id: row.id,
    accountId: row.account_id,
    vmId: row.vm_id,
    severity,
    kind: row.kind as MuseAuditAlertKind,
    sessionId: row.session_id,
    messageId: row.message_id,
    details,
    createdAt: row.created_at,
    acknowledgedAt: row.acknowledged_at,
  };
}

export class MuseAuditStore {
  constructor(private readonly db: DatabaseSync) {}

  getState(accountId: string, vmId: string): AuditStateRow | null {
    const row = this.db
      .prepare("SELECT * FROM muse_audit_state WHERE account_id = ? AND vm_id = ?")
      .get(accountId, vmId) as unknown as AuditStateRow | undefined;
    return row ?? null;
  }

  getLatestStateForAccount(accountId: string, preferredVmId?: string | null): AuditStateRow | null {
    const cleanPreferred = preferredVmId?.trim();
    const row = cleanPreferred
      ? (this.db
          .prepare(
            `SELECT * FROM muse_audit_state
             WHERE account_id = ?
             ORDER BY (CASE WHEN quarantined_at IS NOT NULL THEN 0 ELSE 1 END),
                      (CASE WHEN vm_id = ? THEN 0 ELSE 1 END),
                      updated_at DESC,
                      vm_id ASC
             LIMIT 1`,
          )
          .get(accountId, cleanPreferred) as unknown as AuditStateRow | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM muse_audit_state
             WHERE account_id = ?
             ORDER BY (CASE WHEN quarantined_at IS NOT NULL THEN 0 ELSE 1 END),
                      updated_at DESC,
                      vm_id ASC
             LIMIT 1`,
          )
          .get(accountId) as unknown as AuditStateRow | undefined);
    return row ?? null;
  }

  isAccountQuarantined(accountId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS q FROM muse_audit_state WHERE account_id = ? AND quarantined_at IS NOT NULL LIMIT 1",
      )
      .get(accountId) as { q: number } | undefined;
    return Boolean(row);
  }

  upsertState(
    accountId: string,
    vmId: string,
    patch: {
      status?: MuseWatchStatus;
      primarySessionId?: string | null;
      baselineCapturedAt?: number | null;
      quarantinedAt?: number | null;
      quarantineReason?: string | null;
      quarantineAlertId?: string | null;
      lastLiveEventAt?: number | null;
      lastPollAt?: number | null;
      coverageLostSince?: number | null;
      coverageLostReason?: string | null;
      lastError?: string | null;
    },
  ): AuditStateRow {
    const now = Date.now();
    const existing = this.getState(accountId, vmId);
    const next: AuditStateRow = {
      account_id: accountId,
      vm_id: vmId,
      status: patch.status ?? existing?.status ?? "initializing",
      primary_session_id:
        patch.primarySessionId !== undefined
          ? patch.primarySessionId
          : (existing?.primary_session_id ?? null),
      baseline_captured_at:
        patch.baselineCapturedAt !== undefined
          ? patch.baselineCapturedAt
          : (existing?.baseline_captured_at ?? null),
      quarantined_at:
        patch.quarantinedAt !== undefined ? patch.quarantinedAt : (existing?.quarantined_at ?? null),
      quarantine_reason:
        patch.quarantineReason !== undefined
          ? patch.quarantineReason
          : (existing?.quarantine_reason ?? null),
      quarantine_alert_id:
        patch.quarantineAlertId !== undefined
          ? patch.quarantineAlertId
          : (existing?.quarantine_alert_id ?? null),
      last_live_event_at:
        patch.lastLiveEventAt !== undefined
          ? patch.lastLiveEventAt
          : (existing?.last_live_event_at ?? null),
      last_poll_at:
        patch.lastPollAt !== undefined ? patch.lastPollAt : (existing?.last_poll_at ?? null),
      coverage_lost_since:
        patch.coverageLostSince !== undefined
          ? patch.coverageLostSince
          : (existing?.coverage_lost_since ?? null),
      coverage_lost_reason:
        patch.coverageLostReason !== undefined
          ? patch.coverageLostReason
          : (existing?.coverage_lost_reason ?? null),
      last_error: patch.lastError !== undefined ? patch.lastError : (existing?.last_error ?? null),
      updated_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO muse_audit_state (
          account_id, vm_id, status, primary_session_id, baseline_captured_at,
          quarantined_at, quarantine_reason, quarantine_alert_id,
          last_live_event_at, last_poll_at, coverage_lost_since, coverage_lost_reason,
          last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, vm_id) DO UPDATE SET
          status = excluded.status,
          primary_session_id = excluded.primary_session_id,
          baseline_captured_at = excluded.baseline_captured_at,
          quarantined_at = excluded.quarantined_at,
          quarantine_reason = excluded.quarantine_reason,
          quarantine_alert_id = excluded.quarantine_alert_id,
          last_live_event_at = excluded.last_live_event_at,
          last_poll_at = excluded.last_poll_at,
          coverage_lost_since = excluded.coverage_lost_since,
          coverage_lost_reason = excluded.coverage_lost_reason,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at`,
      )
      .run(
        next.account_id,
        next.vm_id,
        next.status,
        next.primary_session_id,
        next.baseline_captured_at,
        next.quarantined_at,
        next.quarantine_reason,
        next.quarantine_alert_id,
        next.last_live_event_at,
        next.last_poll_at,
        next.coverage_lost_since,
        next.coverage_lost_reason,
        next.last_error,
        next.updated_at,
      );
    return next;
  }

  getThread(accountId: string, vmId: string, sessionId: string): AuditThreadRow | null {
    const row = this.db
      .prepare(
        "SELECT * FROM muse_audit_threads WHERE account_id = ? AND vm_id = ? AND session_id = ?",
      )
      .get(accountId, vmId, sessionId) as unknown as AuditThreadRow | undefined;
    return row ?? null;
  }

  listThreads(accountId: string, vmId: string): AuditThreadRow[] {
    return this.db
      .prepare("SELECT * FROM muse_audit_threads WHERE account_id = ? AND vm_id = ?")
      .all(accountId, vmId) as unknown as AuditThreadRow[];
  }

  listOldestCheckedThreads(accountId: string, vmId: string, limit: number): AuditThreadRow[] {
    return this.db
      .prepare(
        `SELECT * FROM muse_audit_threads
         WHERE account_id = ? AND vm_id = ? AND deleted_at IS NULL AND archived = 0 AND is_primary = 0
         ORDER BY COALESCE(last_checked_at, 0) ASC, updated_at ASC
         LIMIT ?`,
      )
      .all(accountId, vmId, Math.max(0, limit)) as unknown as AuditThreadRow[];
  }

  upsertThread(input: {
    accountId: string;
    vmId: string;
    sessionId: string;
    origin?: "baseline" | "kstudio" | "foreign";
    isPrimary?: boolean;
    archived?: boolean;
    createdAtMs?: number | null;
    lastUpdatedAtMs?: number | null;
    lastTranscriptRevision?: number | null;
    lastMaxSeq?: number | null;
    lastCheckedAt?: number | null;
    deletedAt?: number | null;
    studioSessionId?: string | null;
  }): AuditThreadRow {
    const now = Date.now();
    const existing = this.getThread(input.accountId, input.vmId, input.sessionId);
    const origin =
      existing?.origin === "kstudio" || existing?.origin === "baseline"
        ? existing.origin
        : (input.origin ?? existing?.origin ?? "baseline");
    const row: AuditThreadRow = {
      account_id: input.accountId,
      vm_id: input.vmId,
      session_id: input.sessionId,
      origin,
      is_primary:
        input.isPrimary !== undefined ? (input.isPrimary ? 1 : 0) : (existing?.is_primary ?? 0),
      archived:
        input.archived !== undefined ? (input.archived ? 1 : 0) : (existing?.archived ?? 0),
      created_at_ms:
        input.createdAtMs !== undefined ? input.createdAtMs : (existing?.created_at_ms ?? null),
      last_updated_at_ms:
        input.lastUpdatedAtMs !== undefined
          ? Math.max(existing?.last_updated_at_ms ?? 0, input.lastUpdatedAtMs ?? 0) ||
            input.lastUpdatedAtMs
          : (existing?.last_updated_at_ms ?? null),
      last_transcript_revision:
        input.lastTranscriptRevision !== undefined
          ? input.lastTranscriptRevision
          : (existing?.last_transcript_revision ?? null),
      last_max_seq:
        input.lastMaxSeq !== undefined
          ? Math.max(existing?.last_max_seq ?? 0, input.lastMaxSeq ?? 0) || input.lastMaxSeq
          : (existing?.last_max_seq ?? null),
      last_checked_at:
        input.lastCheckedAt !== undefined ? input.lastCheckedAt : (existing?.last_checked_at ?? null),
      deleted_at: input.deletedAt !== undefined ? input.deletedAt : (existing?.deleted_at ?? null),
      studio_session_id:
        input.studioSessionId !== undefined
          ? input.studioSessionId
          : (existing?.studio_session_id ?? null),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO muse_audit_threads (
          account_id, vm_id, session_id, origin, is_primary, archived,
          created_at_ms, last_updated_at_ms, last_transcript_revision, last_max_seq,
          last_checked_at, deleted_at, studio_session_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, vm_id, session_id) DO UPDATE SET
          origin = excluded.origin,
          is_primary = excluded.is_primary,
          archived = excluded.archived,
          created_at_ms = excluded.created_at_ms,
          last_updated_at_ms = excluded.last_updated_at_ms,
          last_transcript_revision = excluded.last_transcript_revision,
          last_max_seq = excluded.last_max_seq,
          last_checked_at = excluded.last_checked_at,
          deleted_at = excluded.deleted_at,
          studio_session_id = excluded.studio_session_id,
          updated_at = excluded.updated_at`,
      )
      .run(
        row.account_id,
        row.vm_id,
        row.session_id,
        row.origin,
        row.is_primary,
        row.archived,
        row.created_at_ms,
        row.last_updated_at_ms,
        row.last_transcript_revision,
        row.last_max_seq,
        row.last_checked_at,
        row.deleted_at,
        row.studio_session_id,
        row.created_at,
        row.updated_at,
      );
    return row;
  }

  markThreadDeleted(accountId: string, vmId: string, sessionId: string, at = Date.now()): void {
    this.db
      .prepare(
        `UPDATE muse_audit_threads
         SET deleted_at = COALESCE(deleted_at, ?), updated_at = ?
         WHERE account_id = ? AND vm_id = ? AND session_id = ?`,
      )
      .run(at, at, accountId, vmId, sessionId);
  }

  hasMessage(accountId: string, vmId: string, sessionId: string, messageId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM muse_audit_messages
         WHERE account_id = ? AND vm_id = ? AND session_id = ? AND message_id = ?`,
      )
      .get(accountId, vmId, sessionId, messageId) as { ok: number } | undefined;
    return Boolean(row);
  }

  listKnownMessageIds(accountId: string, vmId: string, sessionId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT message_id FROM muse_audit_messages
         WHERE account_id = ? AND vm_id = ? AND session_id = ?
           AND role = 'user' AND deleted_detected_at IS NULL`,
      )
      .all(accountId, vmId, sessionId) as unknown as Array<{ message_id: string }>;
    return rows.map((r) => r.message_id);
  }

  upsertMessage(input: {
    accountId: string;
    vmId: string;
    sessionId: string;
    messageId: string;
    origin: "baseline" | "kstudio" | "foreign";
    role: string;
    seq?: number | null;
    deviceId?: string | null;
    promptSha256?: string | null;
    occurredAtMs?: number | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO muse_audit_messages (
          account_id, vm_id, session_id, message_id, origin, role,
          seq, device_id, prompt_sha256, occurred_at_ms, created_at, deleted_detected_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(account_id, vm_id, session_id, message_id) DO UPDATE SET
          seq = COALESCE(excluded.seq, muse_audit_messages.seq),
          device_id = COALESCE(excluded.device_id, muse_audit_messages.device_id),
          prompt_sha256 = COALESCE(excluded.prompt_sha256, muse_audit_messages.prompt_sha256),
          occurred_at_ms = COALESCE(excluded.occurred_at_ms, muse_audit_messages.occurred_at_ms)`,
      )
      .run(
        input.accountId,
        input.vmId,
        input.sessionId,
        input.messageId,
        input.origin,
        input.role,
        input.seq ?? null,
        input.deviceId ?? null,
        input.promptSha256 ?? null,
        input.occurredAtMs ?? null,
        now,
      );
  }

  markMessageDeleted(
    accountId: string,
    vmId: string,
    sessionId: string,
    messageId: string,
    at = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE muse_audit_messages
         SET deleted_detected_at = COALESCE(deleted_detected_at, ?)
         WHERE account_id = ? AND vm_id = ? AND session_id = ? AND message_id = ?`,
      )
      .run(at, accountId, vmId, sessionId, messageId);
  }

  recordOutboundIntent(input: {
    intentId?: string;
    accountId: string;
    vmId?: string | null;
    sessionId?: string | null;
    turnId: string;
    promptSha256: string;
    deviceId: string;
    sentAt?: number;
  }): string {
    const intentId = input.intentId ?? randomUUID();
    const now = input.sentAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO muse_audit_outbound_intents (
          intent_id, account_id, vm_id, session_id, turn_id, prompt_sha256,
          device_id, sent_at, resolved_message_id, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', ?)`,
      )
      .run(
        intentId,
        input.accountId,
        input.vmId ?? null,
        input.sessionId ?? null,
        input.turnId,
        input.promptSha256,
        input.deviceId,
        now,
        now,
      );
    return intentId;
  }

  matchOutboundIntent(input: {
    accountId: string;
    sessionId: string;
    promptSha256: string | null;
    deviceId: string | null;
    ourNodeId: string;
    messageId: string;
    windowMs?: number;
  }): boolean {
    if (!input.promptSha256 || !input.deviceId || input.deviceId !== input.ourNodeId) {
      return false;
    }
    const cutoff = Date.now() - (input.windowMs ?? 120_000);
    const row = this.db
      .prepare(
        `SELECT intent_id FROM muse_audit_outbound_intents
         WHERE account_id = ?
           AND status = 'pending'
           AND (session_id IS NULL OR session_id = ?)
           AND prompt_sha256 = ?
           AND device_id = ?
           AND sent_at >= ?
         ORDER BY sent_at DESC
         LIMIT 1`,
      )
      .get(
        input.accountId,
        input.sessionId,
        input.promptSha256,
        input.ourNodeId,
        cutoff,
      ) as { intent_id: string } | undefined;
    if (!row) return false;
    this.db
      .prepare(
        `UPDATE muse_audit_outbound_intents
         SET status = 'matched', resolved_message_id = ?, session_id = COALESCE(session_id, ?), updated_at = ?
         WHERE intent_id = ?`,
      )
      .run(input.messageId, input.sessionId, Date.now(), row.intent_id);
    return true;
  }

  touchOutboundIntent(input: {
    intentId: string;
    sessionId?: string | null;
    vmId?: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE muse_audit_outbound_intents
         SET sent_at = ?,
             updated_at = ?,
             session_id = COALESCE(session_id, ?),
             vm_id = COALESCE(vm_id, ?)
         WHERE intent_id = ? AND status = 'pending'`,
      )
      .run(now, now, input.sessionId ?? null, input.vmId ?? null, input.intentId);
  }

  resolveOutboundIntentByTurn(input: {
    intentId?: string | null;
    accountId: string;
    turnId: string;
    vmId?: string | null;
    sessionId?: string | null;
    messageId?: string | null;
    status: "matched" | "unresolved";
  }): void {
    const now = Date.now();
    if (input.intentId) {
      this.db
        .prepare(
          `UPDATE muse_audit_outbound_intents
           SET status = ?, vm_id = COALESCE(?, vm_id), session_id = COALESCE(?, session_id),
               resolved_message_id = COALESCE(?, resolved_message_id), updated_at = ?
           WHERE intent_id = ?`,
        )
        .run(
          input.status,
          input.vmId ?? null,
          input.sessionId ?? null,
          input.messageId ?? null,
          now,
          input.intentId,
        );
      return;
    }
    this.db
      .prepare(
        `UPDATE muse_audit_outbound_intents
         SET status = ?, vm_id = COALESCE(?, vm_id), session_id = COALESCE(?, session_id),
             resolved_message_id = COALESCE(?, resolved_message_id), updated_at = ?
         WHERE account_id = ? AND turn_id = ? AND status = 'pending'`,
      )
      .run(
        input.status,
        input.vmId ?? null,
        input.sessionId ?? null,
        input.messageId ?? null,
        now,
        input.accountId,
        input.turnId,
      );
  }

  insertAlert(input: {
    accountId: string;
    vmId: string;
    severity: MuseAuditSeverity;
    kind: MuseAuditAlertKind;
    sessionId?: string | null;
    messageId?: string | null;
    details?: Record<string, unknown>;
  }): MuseAuditAlert {
    const id = `malt_${randomUUID()}`;
    const now = Date.now();
    const safeDetails = sanitizeAlertDetails(input.details);
    this.db
      .prepare(
        `INSERT INTO muse_audit_alerts (
          id, account_id, vm_id, severity, kind, session_id, message_id,
          details_json, created_at, acknowledged_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        input.accountId,
        input.vmId,
        input.severity,
        input.kind,
        input.sessionId ?? null,
        input.messageId ?? null,
        JSON.stringify(safeDetails),
        now,
      );
    return {
      id,
      accountId: input.accountId,
      vmId: input.vmId,
      severity: input.severity,
      kind: input.kind,
      sessionId: input.sessionId ?? null,
      messageId: input.messageId ?? null,
      details: safeDetails,
      createdAt: now,
      acknowledgedAt: null,
    };
  }

  listAlerts(accountId: string, limit = 50): MuseAuditAlert[] {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM muse_audit_alerts
         WHERE account_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(accountId, capped) as unknown as AlertDbRow[];
    return rows.map(rowToAlert);
  }

  countUnackedAlerts(accountId: string): { total: number; critical: number } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END) AS critical
         FROM muse_audit_alerts
         WHERE account_id = ? AND acknowledged_at IS NULL`,
      )
      .get(accountId) as { total: number; critical: number | null } | undefined;
    return {
      total: Number(row?.total ?? 0),
      critical: Number(row?.critical ?? 0),
    };
  }

  ackAlerts(accountId: string, opts: { all?: boolean; alertIds?: string[] }): number {
    const now = Date.now();
    if (opts.all) {
      const info = this.db
        .prepare(
          `UPDATE muse_audit_alerts
           SET acknowledged_at = COALESCE(acknowledged_at, ?)
           WHERE account_id = ? AND acknowledged_at IS NULL`,
        )
        .run(now, accountId);
      return Number(info.changes ?? 0);
    }
    const ids = (opts.alertIds ?? []).filter(Boolean);
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(",");
    const info = this.db
      .prepare(
        `UPDATE muse_audit_alerts
         SET acknowledged_at = COALESCE(acknowledged_at, ?)
         WHERE account_id = ? AND id IN (${placeholders}) AND acknowledged_at IS NULL`,
      )
      .run(now, accountId, ...ids);
    return Number(info.changes ?? 0);
  }

  ackCoverageAlertsByIds(accountId: string, vmId: string, alertIds: string[]): number {
    if (alertIds.length === 0) return 0;
    const now = Date.now();
    const placeholders = alertIds.map(() => "?").join(", ");
    const info = this.db
      .prepare(
        `UPDATE muse_audit_alerts
         SET acknowledged_at = COALESCE(acknowledged_at, ?)
         WHERE account_id = ?
           AND vm_id = ?
           AND kind = 'coverage_lost'
           AND acknowledged_at IS NULL
           AND id IN (${placeholders})`,
      )
      .run(now, accountId, vmId, ...alertIds);
    return Number(info.changes ?? 0);
  }

  clearQuarantine(accountId: string, nextStatus: MuseWatchStatus): number {
    const now = Date.now();
    const info = this.db
      .prepare(
        `UPDATE muse_audit_state
         SET quarantined_at = NULL,
             quarantine_reason = NULL,
             quarantine_alert_id = NULL,
             status = ?,
             updated_at = ?
         WHERE account_id = ?`,
      )
      .run(nextStatus, now, accountId);
    return Number(info.changes ?? 0);
  }

  clearBaseline(accountId: string, vmId?: string | null): void {
    const now = Date.now();
    if (vmId) {
      this.db
        .prepare("DELETE FROM muse_audit_messages WHERE account_id = ? AND vm_id = ?")
        .run(accountId, vmId);
      this.db
        .prepare("DELETE FROM muse_audit_threads WHERE account_id = ? AND vm_id = ?")
        .run(accountId, vmId);
      this.db
        .prepare(
          `UPDATE muse_audit_state
           SET baseline_captured_at = NULL, status = 'initializing', updated_at = ?
           WHERE account_id = ? AND vm_id = ?`,
        )
        .run(now, accountId, vmId);
      return;
    }
    this.db.prepare("DELETE FROM muse_audit_messages WHERE account_id = ?").run(accountId);
    this.db.prepare("DELETE FROM muse_audit_threads WHERE account_id = ?").run(accountId);
    this.db
      .prepare(
        "UPDATE muse_audit_state SET baseline_captured_at = NULL, status = 'initializing', updated_at = ? WHERE account_id = ?",
      )
      .run(now, accountId);
  }

  purgeAccount(accountId: string): void {
    this.db.prepare("DELETE FROM muse_audit_outbound_intents WHERE account_id = ?").run(accountId);
    this.db.prepare("DELETE FROM muse_audit_messages WHERE account_id = ?").run(accountId);
    this.db.prepare("DELETE FROM muse_audit_threads WHERE account_id = ?").run(accountId);
    this.db.prepare("DELETE FROM muse_audit_alerts WHERE account_id = ?").run(accountId);
    this.db.prepare("DELETE FROM muse_audit_state WHERE account_id = ?").run(accountId);
  }
}

interface AccountWatchLoop {
  accountId: string;
  gen: number;
  stopped: boolean;
  vmId: string | null;
  primarySessionId: string | null;
  transport: MuseWatcherTransportLike | null;
  nodeId: string;
  pollTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  coverageTimer: ReturnType<typeof setTimeout> | null;
  startTimer: ReturnType<typeof setTimeout> | null;
  coalesceTimers: Map<string, ReturnType<typeof setTimeout>>;
  pendingUpdates: Map<string, MuseWatcherEventPayload>;
  backoffIdx: number;
  outageStartedAt: number | null;
  outageAlerted: boolean;
  pendingForceReconnect: boolean;
  watchGen: number;
  outageGen: number;
  currentOutageAlertIds: string[];
  currentOutageIsAuth: boolean;
  currentOutageVmId: string | null;
  lastRecoveredOutage: {
    outageGen: number;
    alertIds: string[];
    vmId: string;
    durationMs: number;
    isAuth: boolean;
  } | null;
  startupGraceUntil: number;
  baselineRunning: boolean;
  pollRunning: boolean;
  inFlightNewThreadCount: number;
  recentKstudioThreads: Set<string>;
}

const BACKOFF_STEPS_MS = [1_000, 3_000, 10_000, 30_000, 60_000];
const MAX_BACKOFF_MS = 300_000;
const COALESCE_DELAY_MS = 300;
const MAX_BASELINE_THREADS = 50;
const DEFAULT_TRANSIENT_AUTO_ACK_MAX_MS = 180_000;
const UNKNOWN_VM_ID = "__unknown__";

function isStreamResetOrTransportError(reason?: string | null): boolean {
  if (!reason) return false;
  return /reset\s+\d|response body error|gateway_closed|timed out|closed|eof|broken pipe/i.test(
    reason,
  );
}

export interface MuseIntrusionWatcherOptions {
  db: DatabaseSync;
  store: MuseAccountStore;
  loggerBus?: LoggerBus;
  broadcastEvent?: (ev: StudioEvent) => void;
  getTransport: (accountId: string) => MuseWatcherTransportLike | null;
  ensureTransportForWatch: (accountId: string) => {
    transport: MuseWatcherTransportLike;
    nodeId: string;
  } | null;
  getAccountLabel: (accountId: string) => string;
  onCriticalQuarantine: (accountId: string, alert: MuseAuditAlert) => void;
  pollIntervalMs?: number;
  pollJitterMs?: number;
  coverageLostGraceMs?: number;
  startupGraceMs?: number;
  transientAutoAckMaxMs?: number;
  roundRobinPerPoll?: number;
  reconnectBackoffMs?: number[];
}

export class MuseIntrusionWatcher {
  readonly auditStore: MuseAuditStore;
  private readonly store: MuseAccountStore;
  private readonly loggerBus?: LoggerBus;
  private readonly broadcastEvent?: (ev: StudioEvent) => void;
  private readonly getTransport: MuseIntrusionWatcherOptions["getTransport"];
  private readonly ensureTransportForWatch: MuseIntrusionWatcherOptions["ensureTransportForWatch"];
  private readonly getAccountLabel: MuseIntrusionWatcherOptions["getAccountLabel"];
  private readonly onCriticalQuarantine: MuseIntrusionWatcherOptions["onCriticalQuarantine"];
  private readonly pollIntervalMs: number;
  private readonly pollJitterMs: number;
  private readonly coverageLostGraceMs: number;
  private readonly startupGraceMs: number;
  private readonly transientAutoAckMaxMs: number;
  private readonly roundRobinPerPoll: number;
  private readonly reconnectBackoffMs: number[];

  private readonly loops = new Map<string, AccountWatchLoop>();
  private readonly globalInFlightNewThreads = new Map<string, number>();
  private readonly watchGenByAccount = new Map<string, number>();
  private readonly memoryQuarantined = new Set<string>();
  private nextGen = 1;
  private shuttingDown = false;

  private nextWatchGen(accountId: string): number {
    const next = (this.watchGenByAccount.get(accountId) ?? 0) + 1;
    this.watchGenByAccount.set(accountId, next);
    return next;
  }

  constructor(opts: MuseIntrusionWatcherOptions) {
    this.auditStore = new MuseAuditStore(opts.db);
    this.store = opts.store;
    this.loggerBus = opts.loggerBus;
    this.broadcastEvent = opts.broadcastEvent;
    this.getTransport = opts.getTransport;
    this.ensureTransportForWatch = opts.ensureTransportForWatch;
    this.getAccountLabel = opts.getAccountLabel;
    this.onCriticalQuarantine = opts.onCriticalQuarantine;
    this.pollIntervalMs = opts.pollIntervalMs ?? 90_000;
    this.pollJitterMs = opts.pollJitterMs ?? 15_000;
    this.coverageLostGraceMs = opts.coverageLostGraceMs ?? 30_000;
    this.startupGraceMs = opts.startupGraceMs ?? 10_000;
    this.transientAutoAckMaxMs = opts.transientAutoAckMaxMs ?? DEFAULT_TRANSIENT_AUTO_ACK_MAX_MS;
    this.roundRobinPerPoll = opts.roundRobinPerPoll ?? 3;
    this.reconnectBackoffMs =
      opts.reconnectBackoffMs && opts.reconnectBackoffMs.length > 0
        ? opts.reconnectBackoffMs
        : BACKOFF_STEPS_MS;
  }

  isQuarantined(accountId: string): boolean {
    if (this.memoryQuarantined.has(accountId)) return true;
    try {
      return this.auditStore.isAccountQuarantined(accountId);
    } catch {
      // Fail-closed if audit DB cannot be read
      return true;
    }
  }

  getSummary(accountId: string, enabled?: boolean): MuseAuditSummary {
    const acc = this.store.getAccount(accountId);
    const isChromeCdp = (acc?.transport ?? "python-worker") === "chrome-cdp";
    const isEnabled =
      enabled !== undefined
        ? enabled
        : isChromeCdp
          ? Boolean(acc?.cdpUrl?.trim())
          : Boolean(acc?.intrusionWatchEnabled);
    let state: AuditStateRow | null = null;
    let counts = { total: 0, critical: 0 };
    try {
      state = this.auditStore.getLatestStateForAccount(
        accountId,
        isChromeCdp ? "chrome-cdp" : undefined,
      );
      counts = this.auditStore.countUnackedAlerts(accountId);
    } catch {
      if (this.memoryQuarantined.has(accountId)) {
        return {
          ...makeDefaultOffWatchSummary(isEnabled),
          status: "quarantined",
          quarantined: true,
          quarantineReason: "Phát hiện hoạt động bất thường (chưa lưu được audit DB).",
        };
      }
      return makeDefaultOffWatchSummary(isEnabled);
    }
    const memQuarantined = this.memoryQuarantined.has(accountId);
    if (!state) {
      return {
        ...makeDefaultOffWatchSummary(isEnabled),
        status: memQuarantined ? "quarantined" : makeDefaultOffWatchSummary(isEnabled).status,
        quarantined: memQuarantined,
        quarantineReason: memQuarantined
          ? "Phát hiện hoạt động bất thường (chưa lưu được audit DB)."
          : null,
        unackedAlertCount: counts.total,
        unackedCriticalCount: counts.critical,
      };
    }
    const quarantined = memQuarantined || state.quarantined_at !== null;
    const status: MuseWatchStatus = quarantined
      ? "quarantined"
      : !isEnabled
        ? "off"
        : (state.status as MuseWatchStatus);
    return {
      enabled: isEnabled,
      vmId: state.vm_id === UNKNOWN_VM_ID ? null : state.vm_id,
      status:
        status === "off" ||
        status === "initializing" ||
        status === "watching" ||
        status === "coverage_lost" ||
        status === "quarantined"
          ? status
          : isEnabled
            ? "initializing"
            : "off",
      quarantined,
      quarantinedAt: state.quarantined_at,
      quarantineReason: state.quarantine_reason,
      unackedAlertCount: counts.total,
      unackedCriticalCount: counts.critical,
      coverageLostSince: state.coverage_lost_since,
      coverageLostReason: state.coverage_lost_reason,
      lastLiveEventAt: state.last_live_event_at,
      lastPollAt: state.last_poll_at,
      lastError: state.last_error,
    };
  }

  listAlerts(accountId: string, limit = 50): MuseAuditAlert[] {
    return this.auditStore.listAlerts(accountId, limit);
  }

  ackAlerts(accountId: string, opts: { all?: boolean; alertIds?: string[] }): number {
    const changed = this.auditStore.ackAlerts(accountId, opts);
    this.emitStatus(accountId);
    return changed;
  }

  private emitStatus(accountId: string): void {
    if (!this.broadcastEvent) return;
    try {
      this.broadcastEvent({
        type: "muse_watch_status",
        accountId,
        watch: this.getSummary(accountId),
      });
    } catch {
      // ignore broadcast error
    }
  }

  private emitAlert(accountId: string, alert: MuseAuditAlert, quarantined: boolean): void {
    if (!this.broadcastEvent) return;
    try {
      this.broadcastEvent({
        type: "muse_audit_alert",
        accountId,
        accountLabel: this.getAccountLabel(accountId),
        alert,
        quarantined,
      });
    } catch {
      // ignore broadcast error
    }
    this.emitStatus(accountId);
  }

  startAllEnabled(staggerMs = 2_500): void {
    if (this.shuttingDown) return;
    let delay = 0;
    for (const acc of this.store.listAccounts()) {
      if ((acc.transport ?? "python-worker") === "chrome-cdp") continue;
      if (!acc.intrusionWatchEnabled) continue;
      if (!this.store.getAuthConfig(acc.id)?.cookie) continue;
      const prevState = this.auditStore.getLatestStateForAccount(acc.id);
      if (
        prevState &&
        (prevState.status === "coverage_lost" || prevState.status === "quarantined") &&
        isAuthError(prevState.coverage_lost_reason || prevState.last_error)
      ) {
        this.loggerBus?.warn(
          "http",
          "muse.audit.auth_paused",
          `Bỏ qua tự khởi động watcher cho tài khoản ${acc.id} do lỗi xác thực trước đó. Cập nhật cookie mới để tiếp tục giám sát.`,
          { data: { accountId: acc.id, vmIdPrefix: prevState.vm_id.slice(0, 8) } },
        );
        continue;
      }
      const startDelay = delay;
      delay += staggerMs;
      this.syncAccountWatch(acc.id, startDelay);
    }
  }

  syncAccountWatch(accountId: string, initialDelayMs = 0): void {
    if (this.shuttingDown) return;
    const acc = this.store.getAccount(accountId);
    if (acc && (acc.transport ?? "python-worker") === "chrome-cdp") {
      this.stopAccount(accountId);
      this.emitStatus(accountId);
      return;
    }
    const auth = this.store.getAuthConfig(accountId);
    if (!acc || !acc.intrusionWatchEnabled || !auth?.cookie) {
      this.stopAccount(accountId);
      const existingState = this.auditStore.getLatestStateForAccount(accountId);
      if (existingState && existingState.quarantined_at === null && existingState.status !== "off") {
        this.auditStore.upsertState(accountId, existingState.vm_id, {
          status: "off",
          coverageLostSince: null,
          coverageLostReason: null,
        });
      }
      this.emitStatus(accountId);
      return;
    }

    const existing = this.loops.get(accountId);
    if (existing && !existing.stopped) {
      return;
    }

    const loop: AccountWatchLoop = {
      accountId,
      gen: this.nextGen++,
      stopped: false,
      vmId: this.auditStore.getLatestStateForAccount(accountId)?.vm_id ?? null,
      primarySessionId:
        this.auditStore.getLatestStateForAccount(accountId)?.primary_session_id ?? null,
      transport: null,
      nodeId: auth.nodeId,
      pollTimer: null,
      reconnectTimer: null,
      coverageTimer: null,
      startTimer: null,
      coalesceTimers: new Map(),
      pendingUpdates: new Map(),
      backoffIdx: 0,
      outageStartedAt: null,
      outageAlerted: false,
      pendingForceReconnect: false,
      watchGen: this.watchGenByAccount.get(accountId) ?? 0,
      outageGen: 0,
      currentOutageAlertIds: [],
      currentOutageIsAuth: false,
      currentOutageVmId: null,
      lastRecoveredOutage: null,
      startupGraceUntil: Date.now() + this.startupGraceMs,
      baselineRunning: false,
      pollRunning: false,
      inFlightNewThreadCount: this.globalInFlightNewThreads.get(accountId) ?? 0,
      recentKstudioThreads: new Set(),
    };
    this.loops.set(accountId, loop);

    if (initialDelayMs > 0) {
      loop.startTimer = setTimeout(() => {
        loop.startTimer = null;
        if (!loop.stopped) void this.connectLoop(loop);
      }, initialDelayMs);
      loop.startTimer.unref?.();
    } else {
      void this.connectLoop(loop);
    }
  }

  stopAccount(accountId: string): void {
    const loop = this.loops.get(accountId);
    if (!loop) return;
    this.loops.delete(accountId);
    loop.stopped = true;
    if (loop.startTimer) clearTimeout(loop.startTimer);
    if (loop.pollTimer) clearTimeout(loop.pollTimer);
    if (loop.reconnectTimer) clearTimeout(loop.reconnectTimer);
    if (loop.coverageTimer) clearTimeout(loop.coverageTimer);
    loop.startTimer = null;
    loop.pollTimer = null;
    loop.reconnectTimer = null;
    loop.coverageTimer = null;
    for (const t of loop.coalesceTimers.values()) clearTimeout(t);
    loop.coalesceTimers.clear();
    loop.pendingUpdates.clear();
    if (loop.transport) {
      try {
        loop.transport.setWatcherHandlers?.(null);
      } catch {
        // ignore
      }
      try {
        const stopGen = this.nextWatchGen(accountId);
        loop.watchGen = stopGen;
        void loop.transport.watchStop?.({ watchGen: stopGen });
      } catch {
        // ignore
      }
      loop.transport = null;
    }
  }

  stopAll(): void {
    this.shuttingDown = true;
    for (const accountId of [...this.loops.keys()]) {
      this.stopAccount(accountId);
    }
  }

  private isLoopActive(loop: AccountWatchLoop): boolean {
    return !this.shuttingDown && !loop.stopped && this.loops.get(loop.accountId)?.gen === loop.gen;
  }

  private async connectLoop(loop: AccountWatchLoop): Promise<void> {
    if (!this.isLoopActive(loop)) return;
    const handle = this.ensureTransportForWatch(loop.accountId);
    if (!handle) {
      this.handleOutage(loop, "Không khởi tạo được transport Muse cho watcher.", false);
      return;
    }
    const transport = handle.transport;
    loop.transport = transport;
    loop.nodeId = handle.nodeId;

    if (!transport.watchStart || !transport.auditSessions || !transport.auditHistory) {
      this.handleOutage(loop, "Transport Muse hiện tại không hỗ trợ watcher.", false);
      return;
    }

    const myWatchGen = this.nextWatchGen(loop.accountId);
    loop.watchGen = myWatchGen;
    transport.setWatcherHandlers?.({
      onReady: (info) => {
        if (!this.isLoopActive(loop)) return;
        if (typeof info.watchGen === "number" && info.watchGen !== loop.watchGen) return;
        if (info.vmId) loop.vmId = info.vmId;
        if (info.primarySessionId) loop.primarySessionId = info.primarySessionId;
      },
      onEvent: (ev) => {
        if (!this.isLoopActive(loop)) return;
        if (typeof ev.watchGen === "number" && ev.watchGen !== loop.watchGen) return;
        this.handleLiveEvent(loop, ev);
      },
      onOverflow: (info) => {
        if (!this.isLoopActive(loop)) return;
        if (typeof info.watchGen === "number" && info.watchGen !== loop.watchGen) return;
        loop.pendingForceReconnect = true;
        loop.lastRecoveredOutage = null;
        if (loop.outageStartedAt === null) {
          loop.outageStartedAt = Date.now();
          loop.outageGen += 1;
          loop.currentOutageAlertIds = [];
          loop.currentOutageIsAuth = false;
          loop.currentOutageVmId = loop.vmId || UNKNOWN_VM_ID;
        } else {
          loop.outageGen += 1;
        }
        this.raiseCoverageAlert(
          loop,
          "queue_overflow",
          "Hàng đợi sự kiện watcher bị tràn — có thể bỏ sót event.",
          { dropped: info.dropped ?? 1 },
        );
        this.scheduleReconnect(loop, true);
      },
      onDisconnected: (info) => {
        if (!this.isLoopActive(loop)) return;
        if (typeof info.watchGen === "number" && info.watchGen !== loop.watchGen) return;
        const authErr = Boolean(info.isAuthError) || isAuthError(info.reason);
        if (authErr || isStreamResetOrTransportError(info.reason)) {
          loop.pendingForceReconnect = true;
        }
        if (Date.now() < loop.startupGraceUntil && !authErr) {
          this.scheduleReconnect(loop, false);
          return;
        }
        this.handleOutage(
          loop,
          info.reason || "Mất kết nối stream giám sát Muse.",
          authErr,
        );
      },
    });

    try {
      const forceReconnect = loop.pendingForceReconnect;
      loop.pendingForceReconnect = false;
      const res = await transport.watchStart(
        forceReconnect ? { forceReconnect: true, watchGen: myWatchGen } : { watchGen: myWatchGen },
      );
      if (!this.isLoopActive(loop) || loop.watchGen !== myWatchGen) return;
      if (!res.ok) {
        this.handleOutage(
          loop,
          res.error || "Không mở được chat.subscribe watcher.",
          Boolean(res.isAuthError) || isAuthError(res.error),
        );
        return;
      }

      const vmId = res.vmId?.trim() || loop.vmId || UNKNOWN_VM_ID;
      loop.vmId = vmId;
      if (res.primarySessionId) loop.primarySessionId = res.primarySessionId;
      const hadOutage = loop.outageStartedAt !== null;
      if (hadOutage && loop.outageStartedAt !== null) {
        const durationMs = Math.max(0, Date.now() - loop.outageStartedAt);
        loop.lastRecoveredOutage = {
          outageGen: loop.outageGen,
          alertIds: [...loop.currentOutageAlertIds],
          vmId: loop.currentOutageVmId ?? vmId,
          durationMs,
          isAuth: loop.currentOutageIsAuth,
        };
      }
      loop.backoffIdx = 0;
      loop.outageStartedAt = null;
      loop.outageAlerted = false;
      loop.currentOutageAlertIds = [];
      loop.currentOutageIsAuth = false;
      loop.currentOutageVmId = null;
      if (loop.coverageTimer) {
        clearTimeout(loop.coverageTimer);
        loop.coverageTimer = null;
      }

      const state = this.auditStore.getState(loop.accountId, vmId);
      const isQuarantined = state?.quarantined_at !== null && state?.quarantined_at !== undefined;
      if (!state?.baseline_captured_at) {
        this.auditStore.upsertState(loop.accountId, vmId, {
          status: isQuarantined ? "quarantined" : "initializing",
          primarySessionId: loop.primarySessionId,
          coverageLostSince: null,
          coverageLostReason: null,
          lastError: null,
        });
        this.emitStatus(loop.accountId);
        await this.captureBaseline(loop, vmId);
      } else {
        if (hadOutage || !state.last_poll_at) {
          this.auditStore.upsertState(loop.accountId, vmId, {
            primarySessionId: loop.primarySessionId,
          });
          this.emitStatus(loop.accountId);
          await this.runPollCycle(loop);
        } else {
          this.auditStore.upsertState(loop.accountId, vmId, {
            status: isQuarantined ? "quarantined" : "watching",
            primarySessionId: loop.primarySessionId,
            coverageLostSince: null,
            coverageLostReason: null,
            lastError: null,
          });
          this.emitStatus(loop.accountId);
        }
      }

      this.scheduleNextPoll(loop);
    } catch (err) {
      if (!this.isLoopActive(loop) || loop.watchGen !== myWatchGen) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.handleOutage(loop, msg, isAuthError(msg));
    }
  }

  private handleOutage(loop: AccountWatchLoop, reason: string, isAuthError: boolean): void {
    const vmId = loop.vmId || UNKNOWN_VM_ID;
    const now = Date.now();
    loop.lastRecoveredOutage = null;
    if (loop.outageStartedAt === null) {
      loop.outageStartedAt = now;
      loop.outageGen += 1;
      loop.currentOutageAlertIds = [];
      loop.currentOutageIsAuth = isAuthError;
      loop.currentOutageVmId = vmId;
    } else if (isAuthError) {
      loop.currentOutageIsAuth = true;
    }
    if (isAuthError || isStreamResetOrTransportError(reason) || loop.backoffIdx >= 1) {
      loop.pendingForceReconnect = true;
    }
    this.auditStore.upsertState(loop.accountId, vmId, {
      lastError: reason.slice(0, 240),
    });

    if (isAuthError) {
      this.raiseCoverageAlert(loop, "coverage_lost", reason, { reason: reason.slice(0, 200) });
      this.loggerBus?.warn(
        "http",
        "muse.audit.auth_paused",
        `Tạm dừng tự động kết nối lại watcher do lỗi xác thực (${reason.slice(0, 120)}). Cập nhật cookie mới để tiếp tục giám sát.`,
        { data: { accountId: loop.accountId, vmIdPrefix: vmId.slice(0, 8) } },
      );
      this.stopAccount(loop.accountId);
      return;
    }

    const elapsed = now - loop.outageStartedAt;
    if (elapsed >= this.coverageLostGraceMs) {
      this.raiseCoverageAlert(loop, "coverage_lost", reason, { reason: reason.slice(0, 200) });
    } else if (!loop.coverageTimer && !loop.outageAlerted) {
      const timerOutageGen = loop.outageGen;
      const waitMs = Math.max(50, this.coverageLostGraceMs - elapsed);
      loop.coverageTimer = setTimeout(() => {
        loop.coverageTimer = null;
        if (
          !this.isLoopActive(loop) ||
          loop.outageStartedAt === null ||
          loop.outageGen !== timerOutageGen
        ) {
          return;
        }
        this.raiseCoverageAlert(loop, "coverage_lost", reason, { reason: reason.slice(0, 200) });
      }, waitMs);
      loop.coverageTimer.unref?.();
    }

    this.scheduleReconnect(loop, false);
  }

  private raiseCoverageAlert(
    loop: AccountWatchLoop,
    kind: "coverage_lost" | "queue_overflow",
    reason: string,
    details: Record<string, unknown>,
  ): void {
    const vmId = loop.vmId || UNKNOWN_VM_ID;
    const state = this.auditStore.getState(loop.accountId, vmId);
    const quarantined = state?.quarantined_at !== null && state?.quarantined_at !== undefined;
    const now = Date.now();
    this.auditStore.upsertState(loop.accountId, vmId, {
      status: quarantined ? "quarantined" : "coverage_lost",
      coverageLostSince: state?.coverage_lost_since ?? now,
      coverageLostReason: reason.slice(0, 240),
      lastError: reason.slice(0, 240),
    });
    if (loop.outageAlerted && kind === "coverage_lost") {
      this.emitStatus(loop.accountId);
      return;
    }
    if (kind === "coverage_lost") loop.outageAlerted = true;
    const alert = this.auditStore.insertAlert({
      accountId: loop.accountId,
      vmId,
      severity: "coverage_lost",
      kind,
      details,
    });
    if (kind === "coverage_lost") {
      loop.currentOutageAlertIds.push(alert.id);
    }
    this.loggerBus?.warn("http", `muse.audit.${kind}`, reason, {
      data: { accountId: loop.accountId, vmIdPrefix: vmId.slice(0, 8) },
    });
    this.emitAlert(loop.accountId, alert, quarantined);
  }

  private scheduleReconnect(loop: AccountWatchLoop, immediateReset: boolean): void {
    if (!this.isLoopActive(loop)) return;
    if (loop.reconnectTimer) {
      clearTimeout(loop.reconnectTimer);
      loop.reconnectTimer = null;
    }
    const base = immediateReset
      ? this.reconnectBackoffMs[0]!
      : this.reconnectBackoffMs[Math.min(loop.backoffIdx, this.reconnectBackoffMs.length - 1)]!;
    loop.backoffIdx = Math.min(loop.backoffIdx + 1, this.reconnectBackoffMs.length);
    const jitter = 0.8 + Math.random() * 0.4;
    const delay = Math.min(MAX_BACKOFF_MS, Math.round(base * jitter));
    loop.reconnectTimer = setTimeout(() => {
      loop.reconnectTimer = null;
      if (!this.isLoopActive(loop)) return;
      void this.connectLoop(loop);
    }, delay);
    loop.reconnectTimer.unref?.();
  }

  private scheduleNextPoll(loop: AccountWatchLoop): void {
    if (!this.isLoopActive(loop)) return;
    if (loop.pollTimer) clearTimeout(loop.pollTimer);
    const jitter = Math.round((Math.random() * 2 - 1) * this.pollJitterMs);
    const delay = Math.max(500, this.pollIntervalMs + jitter);
    loop.pollTimer = setTimeout(() => {
      loop.pollTimer = null;
      if (!this.isLoopActive(loop)) return;
      void this.runPollCycle(loop).finally(() => {
        if (this.isLoopActive(loop)) this.scheduleNextPoll(loop);
      });
    }, delay);
    loop.pollTimer.unref?.();
  }

  private handleCriticalAlert(
    accountId: string,
    vmId: string,
    kind: MuseAuditAlertKind,
    reason: string,
    opts: { sessionId?: string | null; messageId?: string | null; details?: Record<string, unknown> },
  ): MuseAuditAlert {
    const now = Date.now();
    // C2: Quarantine in memory and revoke leases SYNCHRONOUSLY BEFORE any DB write!
    this.memoryQuarantined.add(accountId);
    const sanitizedReason = String(reason || "")
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .trim()
      .slice(0, 240);
    const fallbackAlert: MuseAuditAlert = {
      id: `mem-${randomUUID()}`,
      accountId,
      vmId,
      severity: "critical",
      kind,
      sessionId: opts.sessionId ?? null,
      messageId: opts.messageId ?? null,
      details: sanitizeAlertDetails(opts.details),
      createdAt: now,
      acknowledgedAt: null,
    };
    try {
      this.onCriticalQuarantine(accountId, fallbackAlert);
    } catch {
      // ensure persistence & broadcast still run
    }
    let alert: MuseAuditAlert = fallbackAlert;
    try {
      alert = this.auditStore.insertAlert({
        accountId,
        vmId,
        severity: "critical",
        kind,
        sessionId: opts.sessionId ?? null,
        messageId: opts.messageId ?? null,
        details: opts.details,
      });
      this.auditStore.upsertState(accountId, vmId, {
        status: "quarantined",
        quarantinedAt: now,
        quarantineReason: sanitizedReason,
        quarantineAlertId: alert.id,
      });
    } catch (err) {
      this.loggerBus?.warn(
        "http",
        "muse.audit.persist_failed",
        `Failed to persist critical audit alert for account "${accountId}" — account remains quarantined in memory.`,
        {
          data: {
            accountId,
            kind,
            error: err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140),
          },
        },
      );
    }
    this.loggerBus?.warn("http", `muse.audit.${kind}`, sanitizedReason, {
      data: {
        accountId,
        vmIdPrefix: vmId.slice(0, 8),
        sessionId: opts.sessionId ?? undefined,
      },
    });
    this.emitAlert(accountId, alert, true);
    return alert;
  }

  private handleSuspectAlert(
    accountId: string,
    vmId: string,
    kind: MuseAuditAlertKind,
    reason: string,
    opts: { sessionId?: string | null; messageId?: string | null; details?: Record<string, unknown> },
  ): MuseAuditAlert {
    const alert = this.auditStore.insertAlert({
      accountId,
      vmId,
      severity: "suspect",
      kind,
      sessionId: opts.sessionId ?? null,
      messageId: opts.messageId ?? null,
      details: opts.details,
    });
    const state = this.auditStore.getState(accountId, vmId);
    const quarantined =
      this.memoryQuarantined.has(accountId) ||
      (state?.quarantined_at !== null && state?.quarantined_at !== undefined);
    this.loggerBus?.warn("http", `muse.audit.${kind}`, reason, {
      data: {
        accountId,
        vmIdPrefix: vmId.slice(0, 8),
        sessionId: opts.sessionId ?? undefined,
      },
    });
    this.emitAlert(accountId, alert, quarantined);
    return alert;
  }

  reportExternalIntrusion(input: {
    accountId: string;
    vmId?: string;
    severity: "critical" | "suspect";
    kind: MuseAuditAlertKind;
    reason: string;
    sessionId?: string | null;
    messageId?: string | null;
    details?: Record<string, unknown>;
  }): MuseAuditAlert {
    const vmId = input.vmId?.trim() || "chrome-cdp";
    const opts = {
      sessionId: input.sessionId ?? null,
      messageId: input.messageId ?? null,
      details: input.details,
    };
    if (input.severity === "critical") {
      return this.handleCriticalAlert(input.accountId, vmId, input.kind, input.reason, opts);
    }
    return this.handleSuspectAlert(input.accountId, vmId, input.kind, input.reason, opts);
  }

  updateExternalWatchStatus(
    accountId: string,
    status: "initializing" | "watching" | "coverage_lost" | "off",
    opts?: { vmId?: string; reason?: string | null; lastEventAt?: number },
  ): void {
    // M4: Always target consistent VM namespace ("chrome-cdp") — never reuse legacy Python vm_id
    const vmId = opts?.vmId?.trim() || "chrome-cdp";
    const quarantined = this.isQuarantined(accountId);
    let existing: AuditStateRow | null = null;
    try {
      existing = this.auditStore.getState(accountId, vmId);
    } catch {
      this.emitStatus(accountId);
      return;
    }
    if (quarantined) {
      if (opts?.lastEventAt !== undefined) {
        try {
          this.auditStore.upsertState(accountId, vmId, {
            lastLiveEventAt: opts.lastEventAt,
          });
        } catch {
          // ignore DB error while quarantined
        }
      }
      this.emitStatus(accountId);
      return;
    }
    const now = Date.now();
    // M9: Strip control chars & cap length before DB/UI storage
    const safeReason =
      status === "coverage_lost"
        ? (opts?.reason?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || "Chrome CDP mất kết nối").slice(0, 200)
        : null;
    try {
      this.auditStore.upsertState(accountId, vmId, {
        status,
        coverageLostSince:
          status === "coverage_lost" ? (existing?.coverage_lost_since ?? now) : null,
        coverageLostReason: safeReason,
        lastLiveEventAt:
          opts?.lastEventAt !== undefined
            ? opts.lastEventAt
            : status === "watching"
              ? now
              : (existing?.last_live_event_at ?? null),
        lastError: safeReason,
      });
    } catch (err) {
      this.loggerBus?.warn(
        "system",
        "muse.audit.status_persist_failed",
        `Failed to persist external watch status (${status}) for account "${accountId}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emitStatus(accountId);
  }

  async captureBaseline(loop: AccountWatchLoop, vmId: string): Promise<boolean> {
    if (loop.baselineRunning || !loop.transport?.auditSessions || !loop.transport?.auditHistory) {
      return false;
    }
    const startOutageGen = loop.outageGen;
    const startWatchGen = loop.watchGen;
    let anyHistoryFetchFailed = false;
    loop.baselineRunning = true;
    try {
      const sessRes = await loop.transport.auditSessions();
      if (!this.isLoopActive(loop)) return false;
      if (!sessRes.ok || !sessRes.sessions) {
        this.handleOutage(
          loop,
          sessRes.error || "Không lấy được baseline sessions.list.",
          isAuthError(sessRes.error, sessRes.httpStatus),
        );
        return false;
      }
      const effectiveVm = sessRes.vmId?.trim() || vmId;
      loop.vmId = effectiveVm;
      const sessions = sessRes.sessions;
      const primary = sessions.find((s) => s.isPrimary);
      if (primary) loop.primarySessionId = primary.sessionId;

      for (const s of sessions) {
        this.auditStore.upsertThread({
          accountId: loop.accountId,
          vmId: effectiveVm,
          sessionId: s.sessionId,
          origin: "baseline",
          isPrimary: s.isPrimary,
          archived: s.archived,
          createdAtMs: s.createdAtMs,
          lastUpdatedAtMs: s.updatedAtMs,
        });
      }

      const ordered = [...sessions].sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        return (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
      });
      for (const s of ordered.slice(0, MAX_BASELINE_THREADS)) {
        if (!this.isLoopActive(loop)) return false;
        const hRes = await loop.transport.auditHistory(s.sessionId, 20);
        if (!hRes.ok || !hRes.events) {
          if (isAuthError(hRes.error, hRes.httpStatus)) {
            this.handleOutage(
              loop,
              hRes.error || "Lỗi xác thực khi quét lịch sử baseline.",
              true,
            );
            return false;
          }
          anyHistoryFetchFailed = true;
          continue;
        }
        let maxSeq = 0;
        for (const ev of hRes.events) {
          if (typeof ev.seq === "number" && ev.seq > maxSeq) maxSeq = ev.seq;
          if (ev.eventName === "message.user" && ev.messageId) {
            this.auditStore.upsertMessage({
              accountId: loop.accountId,
              vmId: effectiveVm,
              sessionId: s.sessionId,
              messageId: ev.messageId,
              origin: "baseline",
              role: ev.role ?? "user",
              seq: ev.seq,
              deviceId: ev.deviceId ?? ev.clientDeviceId ?? null,
              promptSha256: ev.contentSha256,
              occurredAtMs: ev.occurredAtMs,
            });
          }
        }
        this.auditStore.upsertThread({
          accountId: loop.accountId,
          vmId: effectiveVm,
          sessionId: s.sessionId,
          origin: "baseline",
          isPrimary: s.isPrimary,
          archived: s.archived,
          createdAtMs: s.createdAtMs,
          lastUpdatedAtMs: s.updatedAtMs,
          lastTranscriptRevision: hRes.transcriptRevision ?? null,
          lastMaxSeq: maxSeq || null,
          lastCheckedAt: Date.now(),
        });
      }

      if (
        !this.isLoopActive(loop) ||
        loop.outageGen !== startOutageGen ||
        loop.outageStartedAt !== null ||
        loop.watchGen !== startWatchGen
      ) {
        return false;
      }
      const now = Date.now();
      const state = this.auditStore.getState(loop.accountId, effectiveVm);
      const isQuarantined = state?.quarantined_at !== null && state?.quarantined_at !== undefined;
      if (anyHistoryFetchFailed) {
        this.auditStore.upsertState(loop.accountId, effectiveVm, {
          status: isQuarantined ? "quarantined" : "coverage_lost",
          primarySessionId: loop.primarySessionId,
          lastPollAt: now,
          coverageLostSince: state?.coverage_lost_since ?? now,
          coverageLostReason:
            state?.coverage_lost_reason ?? "Baseline chưa tải đủ lịch sử tất cả hội thoại.",
          lastError: "Baseline chưa tải đủ lịch sử tất cả hội thoại.",
        });
        this.emitStatus(loop.accountId);
        return false;
      }
      this.auditStore.upsertState(loop.accountId, effectiveVm, {
        status: isQuarantined ? "quarantined" : "watching",
        primarySessionId: loop.primarySessionId,
        baselineCapturedAt: now,
        lastPollAt: now,
        coverageLostSince: null,
        coverageLostReason: null,
        lastError: null,
      });
      this.emitStatus(loop.accountId);
      return true;
    } finally {
      loop.baselineRunning = false;
    }
  }

  private handleLiveEvent(loop: AccountWatchLoop, ev: MuseWatcherEventPayload): void {
    const vmId = loop.vmId || UNKNOWN_VM_ID;
    const now = Date.now();
    this.auditStore.upsertState(loop.accountId, vmId, { lastLiveEventAt: now });

    const sid = ev.sessionId?.trim();
    if (!sid) return;

    if (ev.event === "main_chat_activity") {
      if (loop.primarySessionId && sid !== loop.primarySessionId) return;
      const existing = loop.coalesceTimers.get(sid);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        loop.coalesceTimers.delete(sid);
        if (!this.isLoopActive(loop) || !loop.vmId) return;
        void this.reconcileThreadHistory(
          loop.accountId,
          loop.vmId,
          sid,
          "live",
          loop.transport,
          loop.nodeId,
        );
      }, COALESCE_DELAY_MS);
      timer.unref?.();
      loop.coalesceTimers.set(sid, timer);
      return;
    }

    if (ev.event !== "sessions.updated") return;
    loop.pendingUpdates.set(sid, ev);
    const prevTimer = loop.coalesceTimers.get(sid);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      loop.coalesceTimers.delete(sid);
      const payload = loop.pendingUpdates.get(sid);
      loop.pendingUpdates.delete(sid);
      if (!payload || !this.isLoopActive(loop)) return;
      void this.processSessionUpdated(loop, sid, payload);
    }, COALESCE_DELAY_MS);
    timer.unref?.();
    loop.coalesceTimers.set(sid, timer);
  }

  private async processSessionUpdated(
    loop: AccountWatchLoop,
    sessionId: string,
    ev: MuseWatcherEventPayload,
  ): Promise<void> {
    const vmId = loop.vmId;
    if (!vmId || vmId === UNKNOWN_VM_ID) return;
    const thread = this.auditStore.getThread(loop.accountId, vmId, sessionId);

    // session.delete emits sessions.updated without "session" object (hasSession === false)
    if (ev.hasSession === false) {
      if (thread && !thread.deleted_at) {
        this.auditStore.markThreadDeleted(loop.accountId, vmId, sessionId);
        if (thread.origin === "baseline" || thread.origin === "kstudio") {
          this.handleCriticalAlert(
            loop.accountId,
            vmId,
            "thread_deleted",
            `Phát hiện hội thoại ${sessionId.slice(0, 10)} bị xóa trên tài khoản Muse.`,
            {
              sessionId,
              details: {
                change: ev.change ?? "deleted",
                seq: ev.seq ?? null,
                updatedAtMs: ev.updatedAtMs ?? null,
              },
            },
          );
        }
      }
      return;
    }

    // Unknown thread created externally (or race while K Studio session.start is in flight)
    if (!thread) {
      const pendingCount = this.globalInFlightNewThreads.get(loop.accountId) ?? 0;
      if (pendingCount > 0 || loop.recentKstudioThreads.has(sessionId)) {
        await new Promise((r) => setTimeout(r, 400));
        if (!this.isLoopActive(loop)) return;
        const recheck = this.auditStore.getThread(loop.accountId, vmId, sessionId);
        if (recheck) {
          if (
            ev.updatedAtMs &&
            (!recheck.last_updated_at_ms || ev.updatedAtMs > recheck.last_updated_at_ms)
          ) {
            await this.reconcileThreadHistory(
              loop.accountId,
              vmId,
              sessionId,
              "live",
              loop.transport,
              loop.nodeId,
            );
          }
          return;
        }
        if (loop.transport?.auditHistory) {
          const h = await loop.transport.auditHistory(sessionId, 10);
          const hasForeignMsg = (h.events ?? []).some(
            (m) =>
              m.eventName === "message.user" &&
              Boolean(m.messageId) &&
              !this.auditStore.matchOutboundIntent({
                accountId: loop.accountId,
                sessionId,
                promptSha256: m.contentSha256,
                deviceId: m.deviceId ?? m.clientDeviceId ?? null,
                ourNodeId: loop.nodeId,
                messageId: m.messageId!,
              }),
          );
          if (!hasForeignMsg) {
            return;
          }
        } else {
          return;
        }
      }

      this.auditStore.upsertThread({
        accountId: loop.accountId,
        vmId,
        sessionId,
        origin: "foreign",
        isPrimary: Boolean(ev.isPrimary),
        archived: Boolean(ev.archived),
        lastUpdatedAtMs: ev.updatedAtMs ?? null,
      });

      let firstForeignMsgId: string | null = null;
      let devPrefix = "";
      let devMismatch: boolean | null = null;
      if (loop.transport?.auditHistory) {
        const h = await loop.transport.auditHistory(sessionId, 10);
        if (h.ok && h.events) {
          for (const m of h.events) {
            if (m.eventName === "message.user" && m.messageId) {
              const dev = m.deviceId ?? m.clientDeviceId ?? null;
              firstForeignMsgId = firstForeignMsgId ?? m.messageId;
              if (dev) {
                devPrefix = dev.slice(0, 8);
                devMismatch = dev !== loop.nodeId;
              }
              this.auditStore.upsertMessage({
                accountId: loop.accountId,
                vmId,
                sessionId,
                messageId: m.messageId,
                origin: "foreign",
                role: m.role ?? "user",
                seq: m.seq,
                deviceId: dev,
                promptSha256: m.contentSha256,
                occurredAtMs: m.occurredAtMs,
              });
            }
          }
        }
      }

      this.handleCriticalAlert(
        loop.accountId,
        vmId,
        "foreign_thread",
        `Phát hiện hội thoại mới lạ (${sessionId.slice(0, 10)}) được tạo ngoài K Studio.`,
        {
          sessionId,
          messageId: firstForeignMsgId,
          details: {
            change: ev.change ?? "created",
            archived: Boolean(ev.archived),
            isPrimary: Boolean(ev.isPrimary),
            seq: ev.seq ?? null,
            updatedAtMs: ev.updatedAtMs ?? null,
            ...(devPrefix ? { deviceIdPrefix: devPrefix } : {}),
            ...(devMismatch !== null ? { deviceMismatch: devMismatch } : {}),
          },
        },
      );
      return;
    }

    // Known thread archived unexpectedly
    if (ev.archived === true && thread.archived === 0) {
      this.auditStore.upsertThread({
        accountId: loop.accountId,
        vmId,
        sessionId,
        archived: true,
        lastUpdatedAtMs: ev.updatedAtMs ?? thread.last_updated_at_ms,
      });
      this.handleSuspectAlert(
        loop.accountId,
        vmId,
        "thread_archived",
        `Hội thoại ${sessionId.slice(0, 10)} vừa bị lưu trữ (archive) trên Muse.`,
        {
          sessionId,
          details: {
            archived: true,
            seq: ev.seq ?? null,
            updatedAtMs: ev.updatedAtMs ?? null,
          },
        },
      );
      return;
    }

    if (ev.archived === false && thread.archived === 1) {
      this.auditStore.upsertThread({
        accountId: loop.accountId,
        vmId,
        sessionId,
        archived: false,
      });
    }

    const updatedChanged =
      typeof ev.updatedAtMs === "number" &&
      ev.updatedAtMs > (thread.last_updated_at_ms ?? 0);
    if (updatedChanged) {
      await this.reconcileThreadHistory(
        loop.accountId,
        vmId,
        sessionId,
        "live",
        loop.transport,
        loop.nodeId,
      );
    }
  }

  async runPollCycle(loop: AccountWatchLoop): Promise<void> {
    if (!this.isLoopActive(loop) || loop.pollRunning || loop.baselineRunning) return;
    if (!loop.transport?.auditSessions || !loop.transport?.auditHistory) return;
    loop.pollRunning = true;
    const startOutageGen = loop.outageGen;
    const startWatchGen = loop.watchGen;
    let anyHistoryFetchFailed = false;
    try {
      const sessRes = await loop.transport.auditSessions();
      if (!this.isLoopActive(loop)) return;
      if (
        loop.outageGen !== startOutageGen ||
        loop.outageStartedAt !== null ||
        loop.watchGen !== startWatchGen
      ) {
        return;
      }
      if (!sessRes.ok || !sessRes.sessions) {
        this.handleOutage(
          loop,
          sessRes.error || "Poll sessions.list thất bại.",
          isAuthError(sessRes.error, sessRes.httpStatus),
        );
        return;
      }

      const vmId = sessRes.vmId?.trim() || loop.vmId || UNKNOWN_VM_ID;
      loop.vmId = vmId;
      const state = this.auditStore.getState(loop.accountId, vmId);
      if (!state?.baseline_captured_at) {
        await this.captureBaseline(loop, vmId);
        return;
      }

      const seenIds = new Set<string>();
      const changedThreads = new Set<string>();
      for (const s of sessRes.sessions) {
        seenIds.add(s.sessionId);
        if (s.isPrimary) loop.primarySessionId = s.sessionId;
        const existing = this.auditStore.getThread(loop.accountId, vmId, s.sessionId);
        if (!existing) {
          await this.processSessionUpdated(loop, s.sessionId, {
            event: "sessions.updated",
            sessionId: s.sessionId,
            hasSession: true,
            archived: s.archived,
            isPrimary: s.isPrimary,
            isThread: s.isThread,
            updatedAtMs: s.updatedAtMs,
            unreadCount: s.unreadCount,
          });
          continue;
        }
        if (s.archived && existing.archived === 0) {
          this.auditStore.upsertThread({
            accountId: loop.accountId,
            vmId,
            sessionId: s.sessionId,
            archived: true,
          });
          this.handleSuspectAlert(
            loop.accountId,
            vmId,
            "thread_archived",
            `Hội thoại ${s.sessionId.slice(0, 10)} bị lưu trữ (archive).`,
            { sessionId: s.sessionId, details: { archived: true, trigger: "poll" } },
          );
        } else if (!s.archived && existing.archived === 1) {
          this.auditStore.upsertThread({
            accountId: loop.accountId,
            vmId,
            sessionId: s.sessionId,
            archived: false,
          });
        }
        if (
          typeof s.updatedAtMs === "number" &&
          s.updatedAtMs > (existing.last_updated_at_ms ?? 0)
        ) {
          changedThreads.add(s.sessionId);
        }
      }

      // Check known non-archived threads that disappeared from sessions.list
      const knownThreads = this.auditStore.listThreads(loop.accountId, vmId);
      for (const kt of knownThreads) {
        if (kt.deleted_at !== null || kt.archived !== 0 || seenIds.has(kt.session_id)) continue;
        if (kt.origin !== "baseline" && kt.origin !== "kstudio") continue;
        const check = await loop.transport.auditHistory(kt.session_id, 5);
        if (!this.isLoopActive(loop)) return;
        if (isNotFoundError(check.error, check.httpStatus)) {
          this.auditStore.markThreadDeleted(loop.accountId, vmId, kt.session_id);
          this.handleCriticalAlert(
            loop.accountId,
            vmId,
            "thread_deleted",
            `Hội thoại ${kt.session_id.slice(0, 10)} đã biến mất khỏi tài khoản Muse.`,
            { sessionId: kt.session_id, details: { trigger: "poll" } },
          );
        } else if (check.ok) {
          this.auditStore.upsertThread({
            accountId: loop.accountId,
            vmId,
            sessionId: kt.session_id,
            archived: true,
          });
          this.handleSuspectAlert(
            loop.accountId,
            vmId,
            "thread_archived",
            `Hội thoại ${kt.session_id.slice(0, 10)} bị ẩn (archive) khỏi danh sách sessions.`,
            { sessionId: kt.session_id, details: { archived: true, trigger: "poll" } },
          );
        } else {
          anyHistoryFetchFailed = true;
        }
      }

      // Reconcile Main Chat every poll + changed threads + round-robin oldest threads (catches delete_turn)
      const toCheck = new Set<string>(changedThreads);
      if (loop.primarySessionId) toCheck.add(loop.primarySessionId);
      const oldest = this.auditStore.listOldestCheckedThreads(
        loop.accountId,
        vmId,
        this.roundRobinPerPoll,
      );
      for (const t of oldest) {
        toCheck.add(t.session_id);
      }

      for (const sid of toCheck) {
        if (!this.isLoopActive(loop)) return;
        const r = await this.reconcileThreadHistory(
          loop.accountId,
          vmId,
          sid,
          "poll",
          loop.transport,
          loop.nodeId,
        );
        if (r.authError) {
          this.handleOutage(loop, r.authError, true);
          return;
        }
        if (r.fetchFailed || r.historyGap) anyHistoryFetchFailed = true;
      }

      if (
        !this.isLoopActive(loop) ||
        loop.outageGen !== startOutageGen ||
        loop.outageStartedAt !== null ||
        loop.watchGen !== startWatchGen
      ) {
        return;
      }
      const now = Date.now();
      const postState = this.auditStore.getState(loop.accountId, vmId);
      const quarantined =
        postState?.quarantined_at !== null && postState?.quarantined_at !== undefined;
      if (anyHistoryFetchFailed) {
        this.auditStore.upsertState(loop.accountId, vmId, {
          status: quarantined ? "quarantined" : "coverage_lost",
          primarySessionId: loop.primarySessionId,
          lastPollAt: now,
          coverageLostSince: postState?.coverage_lost_since ?? now,
          coverageLostReason:
            postState?.coverage_lost_reason ??
            "Một số hội thoại chưa kiểm chứng đủ lịch sử trong chu kỳ quét.",
          lastError: "Một số hội thoại chưa kiểm chứng đủ lịch sử trong chu kỳ quét.",
        });
        this.emitStatus(loop.accountId);
        return;
      }
      this.auditStore.upsertState(loop.accountId, vmId, {
        status: quarantined ? "quarantined" : "watching",
        primarySessionId: loop.primarySessionId,
        lastPollAt: now,
        coverageLostSince: null,
        coverageLostReason: null,
        lastError: null,
      });
      if (!quarantined && loop.lastRecoveredOutage) {
        const rec = loop.lastRecoveredOutage;
        loop.lastRecoveredOutage = null;
        if (
          !rec.isAuth &&
          rec.vmId === vmId &&
          rec.durationMs <= this.transientAutoAckMaxMs &&
          rec.alertIds.length > 0
        ) {
          this.auditStore.ackCoverageAlertsByIds(loop.accountId, vmId, rec.alertIds);
        }
      }
      this.emitStatus(loop.accountId);
    } finally {
      loop.pollRunning = false;
    }
  }

  async reconcileThreadHistory(
    accountId: string,
    vmId: string,
    sessionId: string,
    trigger: "live" | "poll" | "pre_turn",
    transport: MuseWatcherTransportLike | null,
    ourNodeId: string,
  ): Promise<{
    ok: boolean;
    error?: string;
    triggeredCritical?: boolean;
    fetchFailed?: boolean;
    historyGap?: boolean;
    authError?: string;
  }> {
    if (!transport?.auditHistory) {
      return { ok: true, fetchFailed: true };
    }
    const thread = this.auditStore.getThread(accountId, vmId, sessionId);
    const prevRev = thread?.last_transcript_revision ?? null;
    const prevMaxSeq = thread?.last_max_seq ?? null;

    let res = await transport.auditHistory(sessionId, 20);
    if (!res.ok || !res.events) {
      if (isNotFoundError(res.error, res.httpStatus) && thread && !thread.deleted_at) {
        this.auditStore.markThreadDeleted(accountId, vmId, sessionId);
        this.handleCriticalAlert(
          accountId,
          vmId,
          "thread_deleted",
          `Hội thoại ${sessionId.slice(0, 10)} trả về 404 (đã bị xóa).`,
          { sessionId, details: { trigger, httpStatus: 404 } },
        );
        return {
          ok: false,
          error: "Hội thoại đã bị xóa trên tài khoản Muse.",
          triggeredCritical: true,
        };
      }
      if (isAuthError(res.error, res.httpStatus)) {
        return {
          ok: true,
          fetchFailed: true,
          authError: res.error || `auditHistory HTTP ${res.httpStatus ?? 401}`,
        };
      }
      return { ok: true, fetchFailed: true };
    }

    let widerFetchFailed = false;
    if (res.hasMore && prevMaxSeq !== null) {
      const minSeq = res.events.reduce<number | null>(
        (acc, e) => (typeof e.seq === "number" ? (acc === null ? e.seq : Math.min(acc, e.seq)) : acc),
        null,
      );
      if (minSeq === null || minSeq > prevMaxSeq) {
        const wider = await transport.auditHistory(sessionId, 50);
        if (wider.ok && wider.events) {
          res = wider;
        } else if (isAuthError(wider.error, wider.httpStatus)) {
          return {
            ok: true,
            fetchFailed: true,
            authError: wider.error || `auditHistory HTTP ${wider.httpStatus ?? 401}`,
          };
        } else {
          widerFetchFailed = true;
        }
      }
    }

    const events = res.events ?? [];
    const state = this.auditStore.getState(accountId, vmId);
    const isPrimary = Boolean(thread?.is_primary || state?.primary_session_id === sessionId);
    let maxSeq = prevMaxSeq ?? 0;
    let sawEventSeqAbovePrevRev = false;
    let triggeredCritical = false;
    let firstCriticalError: string | undefined;
    const seenUserIds = new Set<string>();

    for (const ev of events) {
      if (typeof ev.seq === "number") {
        if (ev.seq > maxSeq) maxSeq = ev.seq;
        if (prevRev !== null && ev.seq > prevRev) {
          sawEventSeqAbovePrevRev = true;
        }
      }
      if (ev.eventName !== "message.user") {
        // Ignore proactive assistant messages with empty device_id
        continue;
      }
      const msgId = ev.messageId?.trim();
      if (!msgId) continue;
      seenUserIds.add(msgId);
      if (this.auditStore.hasMessage(accountId, vmId, sessionId, msgId)) {
        continue;
      }
      const devId = ev.deviceId ?? ev.clientDeviceId ?? null;
      const matched = this.auditStore.matchOutboundIntent({
        accountId,
        sessionId,
        promptSha256: ev.contentSha256,
        deviceId: devId,
        ourNodeId,
        messageId: msgId,
      });
      if (matched) {
        this.auditStore.upsertMessage({
          accountId,
          vmId,
          sessionId,
          messageId: msgId,
          origin: "kstudio",
          role: ev.role ?? "user",
          seq: ev.seq,
          deviceId: devId,
          promptSha256: ev.contentSha256,
          occurredAtMs: ev.occurredAtMs,
        });
        continue;
      }

      this.auditStore.upsertMessage({
        accountId,
        vmId,
        sessionId,
        messageId: msgId,
        origin: "foreign",
        role: ev.role ?? "user",
        seq: ev.seq,
        deviceId: devId,
        promptSha256: ev.contentSha256,
        occurredAtMs: ev.occurredAtMs,
      });
      const kind: MuseAuditAlertKind = isPrimary ? "foreign_main_chat" : "foreign_message";
      const reason = isPrimary
        ? "Phát hiện tin nhắn người dùng lạ trong Main Chat trên tài khoản Muse."
        : `Phát hiện tin nhắn lạ trong hội thoại ${sessionId.slice(0, 10)}.`;
      this.handleCriticalAlert(accountId, vmId, kind, reason, {
        sessionId,
        messageId: msgId,
        details: {
          trigger,
          deviceIdPrefix: devId ? devId.slice(0, 8) : "",
          deviceMismatch: devId !== ourNodeId,
          hasKstudioHeader: ev.hasKstudioHeader,
          seq: ev.seq ?? null,
          occurredAtMs: ev.occurredAtMs ?? null,
        },
      });
      triggeredCritical = true;
      firstCriticalError = reason;
    }

    const nextRev = typeof res.transcriptRevision === "number" ? res.transcriptRevision : prevRev;
    let deletedTurnDetected = false;
    let missingCount = 0;

    if (prevRev !== null && nextRev !== null && nextRev > prevRev && !sawEventSeqAbovePrevRev) {
      deletedTurnDetected = true;
    }
    let historyGap = false;
    if (!res.hasMore && thread) {
      const knownIds = this.auditStore.listKnownMessageIds(accountId, vmId, sessionId);
      for (const kid of knownIds) {
        if (!seenUserIds.has(kid)) {
          this.auditStore.markMessageDeleted(accountId, vmId, sessionId, kid);
          missingCount += 1;
        }
      }
      if (missingCount > 0) deletedTurnDetected = true;
    } else if (res.hasMore && prevMaxSeq !== null) {
      const minSeq = events.reduce<number | null>(
        (acc, e) => (typeof e.seq === "number" ? (acc === null ? e.seq : Math.min(acc, e.seq)) : acc),
        null,
      );
      if (minSeq !== null && minSeq > prevMaxSeq) {
        historyGap = true;
        const loop = this.loops.get(accountId);
        if (loop) {
          this.raiseCoverageAlert(
            loop,
            "coverage_lost",
            `Lịch sử hội thoại ${sessionId.slice(0, 10)} vượt quá 50 event mới chưa kiểm hết.`,
            { hasMore: true, trigger },
          );
        }
      }
    }

    if (deletedTurnDetected) {
      const reason = `Phát hiện thao tác xóa tin nhắn/turn trong hội thoại ${sessionId.slice(0, 10)} (revision ${prevRev ?? "?"} → ${nextRev ?? "?"}).`;
      if (trigger === "pre_turn") {
        this.handleCriticalAlert(accountId, vmId, "turn_deleted", reason, {
          sessionId,
          details: {
            trigger,
            previousRevision: prevRev,
            transcriptRevision: nextRev,
            missingCount,
          },
        });
        triggeredCritical = true;
        firstCriticalError = reason;
      } else {
        this.handleSuspectAlert(accountId, vmId, "turn_deleted", reason, {
          sessionId,
          details: {
            trigger,
            previousRevision: prevRev,
            transcriptRevision: nextRev,
            missingCount,
          },
        });
      }
    }

    this.auditStore.upsertThread({
      accountId,
      vmId,
      sessionId,
      origin:
        thread?.origin === "foreign"
          ? "foreign"
          : thread?.origin === "kstudio"
            ? "kstudio"
            : "baseline",
      isPrimary,
      lastTranscriptRevision: widerFetchFailed ? prevRev : nextRev,
      lastMaxSeq: widerFetchFailed ? prevMaxSeq : (maxSeq || null),
      lastCheckedAt: Date.now(),
    });

    return {
      ok: !triggeredCritical,
      ...(firstCriticalError ? { error: firstCriticalError } : {}),
      ...(triggeredCritical ? { triggeredCritical: true } : {}),
      ...(widerFetchFailed ? { fetchFailed: true } : {}),
      ...(historyGap ? { historyGap: true } : {}),
    };
  }

  async runManualCheck(accountId: string): Promise<MuseAuditSummary> {
    const acc = this.store.getAccount(accountId);
    if (!acc) return makeDefaultOffWatchSummary(false);
    if ((acc.transport ?? "python-worker") === "chrome-cdp") {
      return this.getSummary(accountId, Boolean(acc.cdpUrl?.trim()));
    }
    const loop = this.loops.get(accountId);
    if (!loop || loop.stopped) {
      const handle = this.ensureTransportForWatch(accountId);
      if (!handle?.transport.auditSessions || !handle.transport.auditHistory) {
        return this.getSummary(accountId, Boolean(acc.intrusionWatchEnabled));
      }
      const sessRes = await handle.transport.auditSessions();
      if (!sessRes.ok || !sessRes.sessions) {
        if (isAuthError(sessRes.error, sessRes.httpStatus)) {
          const prevSt = this.auditStore.getLatestStateForAccount(accountId);
          const vmId = prevSt?.vm_id || UNKNOWN_VM_ID;
          const quarantined = prevSt?.quarantined_at !== null && prevSt?.quarantined_at !== undefined;
          const reason = (sessRes.error || "Lỗi xác thực khi kiểm tra thủ công.").slice(0, 240);
          this.auditStore.upsertState(accountId, vmId, {
            status: quarantined ? "quarantined" : "coverage_lost",
            coverageLostSince: prevSt?.coverage_lost_since ?? Date.now(),
            coverageLostReason: reason,
            lastError: reason,
          });
          this.emitStatus(accountId);
        }
        return this.getSummary(accountId, Boolean(acc.intrusionWatchEnabled));
      }
      let shouldResumeWatch = false;
      if (sessRes.ok && sessRes.sessions) {
        const vmId =
          sessRes.vmId?.trim() ||
          this.auditStore.getLatestStateForAccount(accountId)?.vm_id ||
          UNKNOWN_VM_ID;
        const tempLoop: AccountWatchLoop = {
          accountId,
          gen: -1,
          stopped: false,
          vmId,
          primarySessionId: sessRes.sessions.find((s) => s.isPrimary)?.sessionId ?? null,
          transport: handle.transport,
          nodeId: handle.nodeId,
          pollTimer: null,
          reconnectTimer: null,
          coverageTimer: null,
          startTimer: null,
          coalesceTimers: new Map(),
          pendingUpdates: new Map(),
          backoffIdx: 0,
          outageStartedAt: null,
          outageAlerted: false,
          pendingForceReconnect: false,
          watchGen: 0,
          outageGen: 0,
          currentOutageAlertIds: [],
          currentOutageIsAuth: false,
          currentOutageVmId: null,
          lastRecoveredOutage: null,
          startupGraceUntil: 0,
          baselineRunning: false,
          pollRunning: false,
          inFlightNewThreadCount: 0,
          recentKstudioThreads: new Set(),
        };
        const prevLoops = this.loops.get(accountId);
        // Temporarily allow isLoopActive during manual one-shot check
        this.loops.set(accountId, tempLoop);
        try {
          const st = this.auditStore.getState(accountId, vmId);
          if (!st?.baseline_captured_at) {
            await this.captureBaseline(tempLoop, vmId);
          } else {
            await this.runPollCycle(tempLoop);
          }
          const updatedSt = this.auditStore.getState(accountId, tempLoop.vmId || vmId);
          if (acc.intrusionWatchEnabled && updatedSt && updatedSt.status !== "coverage_lost") {
            shouldResumeWatch = true;
          }
        } finally {
          if (this.loops.get(accountId) === tempLoop) {
            if (prevLoops) this.loops.set(accountId, prevLoops);
            else this.loops.delete(accountId);
          }
        }
      }
      if (shouldResumeWatch) {
        this.syncAccountWatch(accountId, 0);
      }
      return this.getSummary(accountId, Boolean(acc.intrusionWatchEnabled));
    }
    await this.runPollCycle(loop);
    return this.getSummary(accountId, Boolean(acc.intrusionWatchEnabled));
  }

  async verifyThreadBeforeTurn(
    accountId: string,
    threadId: string,
  ): Promise<{
    ok: boolean;
    status?: "verified" | "unavailable" | "compromised" | "disabled";
    error?: string;
  }> {
    if (this.isQuarantined(accountId)) {
      return {
        ok: false,
        status: "compromised",
        error:
          "Tài khoản Muse đang bị khóa cách ly do phát hiện hoạt động lạ. Vào Settings → Muse để kiểm tra và mở khóa.",
      };
    }
    const acc = this.store.getAccount(accountId);
    if ((acc?.transport ?? "python-worker") === "chrome-cdp") {
      return { ok: true, status: "disabled" };
    }
    if (!acc?.intrusionWatchEnabled) return { ok: true, status: "disabled" };
    const state = this.auditStore.getLatestStateForAccount(accountId);
    const vmId = this.loops.get(accountId)?.vmId || state?.vm_id;
    if (!vmId || vmId === UNKNOWN_VM_ID) {
      return {
        ok: false,
        status: "unavailable",
        error:
          "Watcher giám sát xâm nhập đang bật nhưng chưa xác định được VM của tài khoản Muse (chưa hoàn tất kết nối/baseline). Kiểm tra Settings → Muse trước khi tiếp tục thread cũ.",
      };
    }
    const transport = this.getTransport(accountId);
    const auth = this.store.getAuthConfig(accountId);
    if (!transport?.auditHistory || !auth) {
      return {
        ok: false,
        status: "unavailable",
        error:
          "Watcher giám sát xâm nhập đang bật nhưng transport/xác thực Muse chưa sẵn sàng để xác minh lịch sử thread trước lượt gửi.",
      };
    }
    const res = await this.reconcileThreadHistory(
      accountId,
      vmId,
      threadId,
      "pre_turn",
      transport,
      auth.nodeId,
    );
    if (!res.ok) {
      return { ok: false, status: "compromised", error: res.error };
    }
    if (res.fetchFailed) {
      return {
        ok: false,
        status: "unavailable",
        error:
          "Watcher giám sát xâm nhập đang bật nhưng không thể tải lịch sử thread Muse để xác minh trước lượt gửi. Đã chặn tái sử dụng thread cũ để bảo vệ tài khoản.",
      };
    }
    if (res.historyGap) {
      return {
        ok: false,
        status: "unavailable",
        error:
          "Lịch sử thread Muse có hơn 50 sự kiện chưa kiểm chứng hết — không thể xác minh toàn vẹn trước lượt gửi.",
      };
    }
    return { ok: true, status: "verified" };
  }

  beginPendingThreadStart(accountId: string): () => void {
    const prev = this.globalInFlightNewThreads.get(accountId) ?? 0;
    this.globalInFlightNewThreads.set(accountId, prev + 1);
    const loop = this.loops.get(accountId);
    if (loop) loop.inFlightNewThreadCount = prev + 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = Math.max(0, (this.globalInFlightNewThreads.get(accountId) ?? 1) - 1);
      if (cur === 0) {
        this.globalInFlightNewThreads.delete(accountId);
      } else {
        this.globalInFlightNewThreads.set(accountId, cur);
      }
      const lp = this.loops.get(accountId);
      if (lp) lp.inFlightNewThreadCount = cur;
    };
  }

  recordTurnIntent(input: {
    accountId: string;
    threadId?: string | null;
    turnId: string;
    promptText: string;
    deviceId: string;
  }): { intentId: string; promptSha256: string } {
    const promptSha256 = hashMusePrompt(input.promptText);
    const vmId =
      this.loops.get(input.accountId)?.vmId ??
      this.auditStore.getLatestStateForAccount(input.accountId)?.vm_id ??
      null;
    const intentId = this.auditStore.recordOutboundIntent({
      accountId: input.accountId,
      vmId: vmId && vmId !== UNKNOWN_VM_ID ? vmId : null,
      sessionId: input.threadId ?? null,
      turnId: input.turnId,
      promptSha256,
      deviceId: input.deviceId,
    });
    return { intentId, promptSha256 };
  }

  touchTurnIntent(input: {
    intentId: string;
    threadId?: string | null;
    vmId?: string | null;
  }): void {
    const cleanVm = input.vmId?.trim();
    this.auditStore.touchOutboundIntent({
      intentId: input.intentId,
      sessionId: input.threadId ?? null,
      vmId: cleanVm && cleanVm !== UNKNOWN_VM_ID ? cleanVm : null,
    });
  }

  onTurnThreadKnown(input: {
    accountId: string;
    vmId?: string | null;
    threadId: string;
    studioSessionId: string;
  }): void {
    const vmId =
      input.vmId?.trim() ||
      this.loops.get(input.accountId)?.vmId ||
      this.auditStore.getLatestStateForAccount(input.accountId)?.vm_id ||
      null;
    const loop = this.loops.get(input.accountId);
    if (loop) {
      loop.recentKstudioThreads.add(input.threadId);
      if (input.vmId) loop.vmId = input.vmId;
    }
    if (!vmId || vmId === UNKNOWN_VM_ID) return;
    this.auditStore.upsertThread({
      accountId: input.accountId,
      vmId,
      sessionId: input.threadId,
      origin: "kstudio",
      isPrimary: false,
      archived: false,
      studioSessionId: input.studioSessionId,
    });
  }

  onTurnUserMessageAck(input: {
    intentId: string;
    accountId: string;
    vmId?: string | null;
    threadId: string;
    messageId: string;
    turnId: string;
    promptSha256: string;
    deviceId: string;
  }): void {
    const vmId =
      input.vmId?.trim() ||
      this.loops.get(input.accountId)?.vmId ||
      this.auditStore.getLatestStateForAccount(input.accountId)?.vm_id ||
      null;
    this.auditStore.resolveOutboundIntentByTurn({
      intentId: input.intentId,
      accountId: input.accountId,
      turnId: input.turnId,
      vmId: vmId && vmId !== UNKNOWN_VM_ID ? vmId : null,
      sessionId: input.threadId,
      messageId: input.messageId,
      status: "matched",
    });
    if (!vmId || vmId === UNKNOWN_VM_ID) return;
    this.auditStore.upsertThread({
      accountId: input.accountId,
      vmId,
      sessionId: input.threadId,
      origin: "kstudio",
      isPrimary: false,
      archived: false,
    });
    this.auditStore.upsertMessage({
      accountId: input.accountId,
      vmId,
      sessionId: input.threadId,
      messageId: input.messageId,
      origin: "kstudio",
      role: "user",
      deviceId: input.deviceId,
      promptSha256: input.promptSha256,
      occurredAtMs: Date.now(),
    });
  }

  finalizeTurnIntent(input: {
    intentId: string;
    accountId: string;
    turnId: string;
    resolved: boolean;
  }): void {
    if (input.resolved) return;
    this.auditStore.resolveOutboundIntentByTurn({
      intentId: input.intentId,
      accountId: input.accountId,
      turnId: input.turnId,
      status: "unresolved",
    });
  }

  async unlockAccount(
    accountId: string,
    opts: { rebaseline?: boolean } = {},
  ): Promise<MuseAuditSummary> {
    const acc = this.store.getAccount(accountId);
    if ((acc?.transport ?? "python-worker") === "chrome-cdp") {
      const enabled = Boolean(acc?.cdpUrl?.trim());
      // H6: Start in "initializing" until Chrome observer & baseline are verified!
      const nextStatus = enabled ? "initializing" : "off";
      this.auditStore.ackAlerts(accountId, { all: true });
      this.auditStore.clearQuarantine(accountId, nextStatus);
      this.memoryQuarantined.delete(accountId);
      this.emitStatus(accountId);
      return this.getSummary(accountId, enabled);
    }
    const enabled = Boolean(acc?.intrusionWatchEnabled);
    const loop = this.loops.get(accountId);
    const nextStatus = !enabled
      ? "off"
      : loop && loop.outageStartedAt !== null
        ? "coverage_lost"
        : "watching";
    this.auditStore.ackAlerts(accountId, { all: true });
    this.auditStore.clearQuarantine(accountId, nextStatus);
    this.memoryQuarantined.delete(accountId);
    if (opts.rebaseline) {
      const vmId = loop?.vmId ?? this.auditStore.getLatestStateForAccount(accountId)?.vm_id ?? null;
      this.auditStore.clearBaseline(accountId, vmId && vmId !== UNKNOWN_VM_ID ? vmId : null);
      if (loop && vmId && vmId !== UNKNOWN_VM_ID) {
        await this.captureBaseline(loop, vmId);
      }
    }
    if (enabled && (!loop || loop.stopped)) {
      this.syncAccountWatch(accountId);
    }
    this.emitStatus(accountId);
    return this.getSummary(accountId, enabled);
  }

  purgeAccount(accountId: string): void {
    this.memoryQuarantined.delete(accountId);
    this.stopAccount(accountId);
    this.auditStore.purgeAccount(accountId);
  }
}
