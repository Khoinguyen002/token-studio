import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import webpush from "web-push";
import type { StudioEvent } from "@studio/protocol";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { SfClient } from "../nodes/sf-client.js";
import { FcmClient, FcmUnregisteredError } from "./fcm.js";

export type NotifyKind = "turn" | "node" | "test" | "security";

export interface NotifyPayload {
  kind: NotifyKind;
  title: string;
  body: string;
  /** In-app deep link, e.g. `/?session=<id>`. */
  url: string;
  tag: string;
  /** Skip the "app is focused" suppression (tests). */
  force?: boolean;
}

export interface DevicePrefs {
  turn: boolean;
  node: boolean;
}

export interface PushDevice {
  id: string;
  kind: "webpush" | "fcm";
  endpoint: string;
  keysJson: string | null;
  email: string | null;
  label: string;
  prefs: DevicePrefs;
  createdAt: number;
}

export interface AccessIpRow {
  email: string;
  ip: string;
  country: string | null;
  userAgent: string | null;
  firstSeen: number;
  lastSeen: number;
  hits: number;
}

/** Verified identity (CF Access email / "token") per request, set by the auth middleware. */
export const requestEmail = new WeakMap<Request, string>();

const FOCUS_TTL_MS = 45_000;
const NODE_POLL_MS = 15_000;
const IP_TOUCH_THROTTLE_MS = 60_000;

export function extractClientIp(get: (name: string) => string | undefined | null): string {
  const cf = get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const xff = get("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff) return xff;
  return get("x-real-ip")?.trim() || "unknown";
}

function ensureTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_devices (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('webpush','fcm')),
      endpoint TEXT NOT NULL UNIQUE,
      keys_json TEXT,
      email TEXT,
      label TEXT NOT NULL DEFAULT '',
      prefs_json TEXT NOT NULL DEFAULT '{"turn":true,"node":true}',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS access_ips (
      email TEXT NOT NULL,
      ip TEXT NOT NULL,
      country TEXT,
      user_agent TEXT,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      hits INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (email, ip)
    );
  `);
}

export class NotificationService {
  private readonly db: DatabaseSync;
  private readonly fcm: FcmClient;
  private readonly vapidPublicKey: string;
  private readonly presence = new Map<string, number>();
  private readonly ipTouched = new Map<string, number>();
  private readonly lastSecurityPushByAccount = new Map<string, number>();
  private readonly securityPushCooldownMs: number;
  private readonly lastTurnUpdatePushAt = new Map<string, number>();
  private readonly turnUpdateCooldownMs: number;
  private readonly lastApprovalPushAt = new Map<string, number>();
  private readonly approvalPushCooldownMs: number;
  private readonly knownIps = new Set<string>();
  private nodeState = new Map<string, { online: boolean; name: string; pending?: boolean }>();
  private nodeTimer: NodeJS.Timeout | null = null;
  private nodeSeeded = false;
  private nodePollInFlight = false;

  constructor(
    db: DatabaseSync,
    private readonly deps: {
      configDir: string;
      repo: StudioRepository;
      sfClient: SfClient;
      loggerBus: LoggerBus;
      hasQueuedMessages: (sessionId: string) => boolean;
      hasActiveTurn?: (sessionId: string) => boolean;
      securityPushCooldownMs?: number;
      turnUpdateCooldownMs?: number;
      approvalPushCooldownMs?: number;
    },
  ) {
    this.db = db;
    this.securityPushCooldownMs = Math.max(0, deps.securityPushCooldownMs ?? 60_000);
    this.turnUpdateCooldownMs = Math.max(0, deps.turnUpdateCooldownMs ?? 15_000);
    this.approvalPushCooldownMs = Math.max(0, deps.approvalPushCooldownMs ?? 60_000);
    ensureTables(db);
    this.fcm = new FcmClient(path.join(deps.configDir, "fcm-service-account.json"));
    const vapid = this.loadOrCreateVapid();
    this.vapidPublicKey = vapid.publicKey;
    const vapidSubject = process.env.STUDIO_VAPID_SUBJECT?.trim() || "mailto:admin@dounus.id.vn";
    webpush.setVapidDetails(vapidSubject, vapid.publicKey, vapid.privateKey);
    const rows = db.prepare("SELECT email, ip FROM access_ips").all() as Array<{
      email: string;
      ip: string;
    }>;
    for (const r of rows) {
      this.knownIps.add(`${r.email}|${r.ip}`);
    }
  }

  private loadOrCreateVapid(): { publicKey: string; privateKey: string } {
    const file = path.join(this.deps.configDir, "vapid.json");
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8")) as {
        publicKey?: string;
        privateKey?: string;
      };
      if (j.publicKey && j.privateKey) return { publicKey: j.publicKey, privateKey: j.privateKey };
    } catch {
      // generate below
    }
    const keys = webpush.generateVAPIDKeys();
    fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
    return keys;
  }

  get publicConfig(): { vapidPublicKey: string; fcmEnabled: boolean } {
    return { vapidPublicKey: this.vapidPublicKey, fcmEnabled: this.fcm.enabled };
  }

  // ---------- presence (focus suppression) ----------
  setPresence(clientId: string, focused: boolean): void {
    if (focused) this.presence.set(clientId, Date.now());
    else this.presence.delete(clientId);
  }

  private isAnyClientFocused(): boolean {
    const now = Date.now();
    let focused = false;
    for (const [id, ts] of this.presence) {
      if (now - ts <= FOCUS_TTL_MS) focused = true;
      else this.presence.delete(id);
    }
    return focused;
  }

  // ---------- devices ----------
  listDevices(): PushDevice[] {
    const rows = this.db
      .prepare("SELECT * FROM push_devices ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      kind: r.kind as "webpush" | "fcm",
      endpoint: String(r.endpoint),
      keysJson: (r.keys_json as string | null) ?? null,
      email: (r.email as string | null) ?? null,
      label: String(r.label ?? ""),
      prefs: parsePrefs(String(r.prefs_json ?? "")),
      createdAt: Number(r.created_at),
    }));
  }

  upsertDevice(input: {
    kind: "webpush" | "fcm";
    endpoint: string;
    keys?: unknown;
    email?: string | null;
    label?: string;
  }): PushDevice {
    const existing = this.db
      .prepare("SELECT id FROM push_devices WHERE endpoint = ?")
      .get(input.endpoint) as { id?: string } | undefined;
    const id = existing?.id ?? crypto.randomUUID();
    if (existing) {
      this.db
        .prepare("UPDATE push_devices SET kind=?, keys_json=?, email=?, label=? WHERE id=?")
        .run(
          input.kind,
          input.keys ? JSON.stringify(input.keys) : null,
          input.email ?? null,
          input.label ?? "",
          id,
        );
    } else {
      this.db
        .prepare(
          "INSERT INTO push_devices (id, kind, endpoint, keys_json, email, label, created_at) VALUES (?,?,?,?,?,?,?)",
        )
        .run(
          id,
          input.kind,
          input.endpoint,
          input.keys ? JSON.stringify(input.keys) : null,
          input.email ?? null,
          input.label ?? "",
          Date.now(),
        );
    }
    return this.listDevices().find((d) => d.id === id)!;
  }

  removeDeviceByEndpoint(endpoint: string): void {
    this.db.prepare("DELETE FROM push_devices WHERE endpoint = ?").run(endpoint);
  }

  removeDevice(id: string): void {
    this.db.prepare("DELETE FROM push_devices WHERE id = ?").run(id);
  }

  updatePrefs(endpoint: string, prefs: Partial<DevicePrefs>): boolean {
    const row = this.db
      .prepare("SELECT prefs_json FROM push_devices WHERE endpoint = ?")
      .get(endpoint) as { prefs_json?: string } | undefined;
    if (!row) return false;
    const next = { ...parsePrefs(String(row.prefs_json ?? "")), ...prefs };
    this.db
      .prepare("UPDATE push_devices SET prefs_json = ? WHERE endpoint = ?")
      .run(JSON.stringify(next), endpoint);
    return true;
  }

  // ---------- sending ----------
  async notify(payload: NotifyPayload): Promise<{ sent: number; skipped?: string }> {
    if (!payload.force && this.isAnyClientFocused()) {
      return { sent: 0, skipped: "focused" };
    }
    const devices = this.listDevices().filter((d) => {
      if (payload.kind === "turn") return d.prefs.turn;
      if (payload.kind === "node") return d.prefs.node;
      return true;
    });
    let sent = 0;
    await Promise.all(
      devices.map(async (d) => {
        try {
          if (d.kind === "webpush") {
            await webpush.sendNotification(
              { endpoint: d.endpoint, keys: JSON.parse(d.keysJson ?? "{}") },
              JSON.stringify({
                title: payload.title,
                body: payload.body,
                url: payload.url,
                tag: payload.tag,
              }),
              { TTL: 3600, urgency: "high" },
            );
          } else {
            await this.fcm.send(d.endpoint, {
              title: payload.title,
              body: payload.body,
              url: payload.url,
              tag: payload.tag,
            });
          }
          sent++;
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410 || err instanceof FcmUnregisteredError) {
            this.removeDevice(d.id);
          } else {
            this.deps.loggerBus.warn(
              "system",
              "notify.send_failed",
              `Push ${d.kind} failed: ${(err as Error).message}`,
            );
          }
        }
      }),
    );
    return { sent };
  }

  private fire(payload: NotifyPayload): void {
    void this.notify(payload).catch(() => undefined);
  }

  // ---------- event hooks ----------
  handleStudioEvent(event: StudioEvent): void {
    if (event.type === "muse_watch_status") {
      if (!event.watch.quarantined) {
        this.lastSecurityPushByAccount.delete(event.accountId);
      }
      return;
    }
    if (event.type === "muse_audit_alert") {
      if (event.alert.severity !== "critical") return;
      const now = Date.now();
      const lastPushAt = this.lastSecurityPushByAccount.get(event.accountId) ?? 0;
      if (this.securityPushCooldownMs > 0 && now - lastPushAt < this.securityPushCooldownMs) {
        return;
      }
      if (this.lastSecurityPushByAccount.size > 200) {
        for (const [k, ts] of this.lastSecurityPushByAccount) {
          if (now - ts > 600_000) this.lastSecurityPushByAccount.delete(k);
        }
      }
      this.lastSecurityPushByAccount.set(event.accountId, now);
      const KNOWN_ALERT_KINDS = new Set([
        "foreign_thread",
        "foreign_main_chat",
        "foreign_message",
        "thread_deleted",
        "thread_archived",
        "turn_deleted",
        "coverage_lost",
        "queue_overflow",
      ]);
      const safeKind = KNOWN_ALERT_KINDS.has(event.alert.kind)
        ? event.alert.kind
        : "security_alert";
      this.fire({
        kind: "security",
        title: "Cảnh báo bảo mật Muse — Đã khóa cách ly",
        body: `Phát hiện hoạt động bất thường (${safeKind}). Quyền MCP đã bị thu hồi — mở K Studio để kiểm tra.`,
        url: "/",
        tag: `muse-quarantine-${event.accountId}`,
        force: true,
      });
      return;
    }
    if (event.type === "turn_updated") {
      if (this.deps.hasQueuedMessages(event.sessionId)) return;
      if (this.deps.hasActiveTurn?.(event.sessionId)) return;
      const session = this.deps.repo.getSession(event.sessionId);
      if (session?.sessionType === "sub") return;
      const now = Date.now();
      const lastAt = this.lastTurnUpdatePushAt.get(event.turnId) ?? 0;
      if (this.turnUpdateCooldownMs > 0 && now - lastAt < this.turnUpdateCooldownMs) {
        return;
      }
      if (this.lastTurnUpdatePushAt.size >= 200) {
        for (const [k, ts] of this.lastTurnUpdatePushAt) {
          if (now - ts > 600_000) this.lastTurnUpdatePushAt.delete(k);
        }
        while (this.lastTurnUpdatePushAt.size >= 200) {
          const oldest = this.lastTurnUpdatePushAt.keys().next().value;
          if (oldest === undefined) break;
          this.lastTurnUpdatePushAt.delete(oldest);
        }
      }
      this.lastTurnUpdatePushAt.set(event.turnId, now);
      const title = clip(session?.title?.trim() || "Session", 60);
      const preview = collapseForNotification(event.text, 140);
      this.fire({
        kind: "turn",
        title,
        body: preview || "Đã cập nhật câu trả lời mới.",
        url: session?.nodeId
          ? `/node/${encodeURIComponent(session.nodeId)}?session=${encodeURIComponent(event.sessionId)}`
          : "/",
        tag: `turn-${event.sessionId}-${event.turnId}`,
      });
      return;
    }
    if (event.type === "status" && event.kind === "approval_needed") {
      const now = Date.now();
      const dedupKey = `${event.turnId}:${event.approvalKey ?? event.message.slice(0, 64)}`;
      const lastAt = this.lastApprovalPushAt.get(dedupKey) ?? 0;
      if (this.approvalPushCooldownMs > 0 && now - lastAt < this.approvalPushCooldownMs) {
        return;
      }
      if (this.lastApprovalPushAt.size >= 200) {
        for (const [k, ts] of this.lastApprovalPushAt) {
          if (now - ts > 600_000) this.lastApprovalPushAt.delete(k);
        }
        while (this.lastApprovalPushAt.size >= 200) {
          const oldest = this.lastApprovalPushAt.keys().next().value;
          if (oldest === undefined) break;
          this.lastApprovalPushAt.delete(oldest);
        }
      }
      this.lastApprovalPushAt.set(dedupKey, now);
      const session = this.deps.repo.getSession(event.sessionId);
      const sessionTitle = clip(session?.title?.trim() || "Muse", 50);
      const body =
        collapseForNotification(event.message, 160) ||
        "Muse đang chờ duyệt thao tác trên Chrome (VNC).";
      this.fire({
        kind: "turn",
        title: `Muse cần duyệt · ${sessionTitle}`,
        body,
        url: session?.nodeId
          ? `/node/${encodeURIComponent(session.nodeId)}?session=${encodeURIComponent(event.sessionId)}`
          : "/",
        tag: `muse-approval-${event.sessionId}-${event.approvalKey ?? event.turnId}`,
        force: true,
      });
      return;
    }
    if (event.type !== "turn_done") return;
    if (event.status === "aborted" || event.aborted) return;
    if (this.deps.hasQueuedMessages(event.sessionId)) return;
    const session = this.deps.repo.getSession(event.sessionId);
    if (session?.sessionType === "sub") return;
    const title = clip(session?.title?.trim() || "Session", 60);
    const failed = event.status === "error";
    const detail = this.deps.repo.getSessionWithTurns(event.sessionId, { turnLimit: 1 });
    const lastTurn = detail?.turns[detail.turns.length - 1];
    const preview = collapseForNotification(
      failed ? (lastTurn?.error ?? "") : (lastTurn?.text ?? ""),
      140,
    );
    this.fire({
      kind: "turn",
      // The notification already comes from "K Studio": repeating the status in
      // the title and a hostname + "đã hoàn tất" body was pure noise.
      title: failed ? `Lỗi · ${title}` : title,
      body: failed ? preview || "Turn kết thúc với lỗi." : preview || "Đã trả lời xong.",
      url: session?.nodeId
        ? `/node/${encodeURIComponent(session.nodeId)}?session=${encodeURIComponent(event.sessionId)}`
        : "/",
      tag: `turn-${event.sessionId}`,
    });
  }

  async pollNodesOnce(): Promise<void> {
    if (this.nodePollInFlight) return;
    this.nodePollInFlight = true;
    try {
      const { nodes } = await this.deps.sfClient.listNodes();
      const next = new Map<string, { online: boolean; name: string; pending?: boolean }>();
      for (const n of nodes) {
        const prev = this.nodeState.get(n.id);
        if (!this.nodeSeeded || !prev) {
          next.set(n.id, { online: n.online, name: n.name });
          continue;
        }
        if (prev.online === n.online) {
          next.set(n.id, { online: n.online, name: n.name });
          continue;
        }
        // Debounce flapping: require the new state to hold for two consecutive polls.
        if (!prev.pending) {
          next.set(n.id, { ...prev, name: n.name, pending: true });
          continue;
        }
        next.set(n.id, { online: n.online, name: n.name });
        this.fire({
          kind: "node",
          title: n.online ? `Node online · ${n.name}` : `Node offline · ${n.name}`,
          // The title already says online/offline; the body only repeated it.
          body: "",
          url: "/",
          tag: `node-${n.id}`,
        });
      }
      this.nodeState = next;
      this.nodeSeeded = true;
    } catch {
      // hub unreachable: keep the previous state
    } finally {
      this.nodePollInFlight = false;
    }
  }

  startNodeWatcher(): void {
    if (this.nodeTimer) return;
    void this.pollNodesOnce();
    this.nodeTimer = setInterval(() => void this.pollNodesOnce(), NODE_POLL_MS);
    this.nodeTimer.unref?.();
  }

  stop(): void {
    if (this.nodeTimer) clearInterval(this.nodeTimer);
    this.nodeTimer = null;
  }

  // ---------- IP audit (log-only) ----------
  recordAccess(email: string, ip: string, ua: string | undefined, country: string | undefined): void {
    if (!ip || ip === "unknown") return;
    const key = `${email}|${ip}`;
    const now = Date.now();
    if (this.knownIps.has(key)) {
      const last = this.ipTouched.get(key) ?? 0;
      if (now - last < IP_TOUCH_THROTTLE_MS) return;
      this.ipTouched.set(key, now);
      this.db
        .prepare(
          "UPDATE access_ips SET last_seen=?, hits=hits+1, user_agent=COALESCE(?, user_agent), country=COALESCE(?, country) WHERE email=? AND ip=?",
        )
        .run(now, ua ?? null, country ?? null, email, ip);
      return;
    }
    this.knownIps.add(key);
    this.ipTouched.set(key, now);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO access_ips (email, ip, country, user_agent, first_seen, last_seen) VALUES (?,?,?,?,?,?)",
      )
      .run(email, ip, country ?? null, ua ?? null, now, now);
    this.deps.loggerBus.info("http", "access.new_ip", `New IP ${ip} for ${email}`, {
      data: { ip, country, email },
    });
  }

  listAccessIps(limit = 100): AccessIpRow[] {
    const rows = this.db
      .prepare("SELECT * FROM access_ips ORDER BY last_seen DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      email: String(r.email),
      ip: String(r.ip),
      country: (r.country as string | null) ?? null,
      userAgent: (r.user_agent as string | null) ?? null,
      firstSeen: Number(r.first_seen),
      lastSeen: Number(r.last_seen),
      hits: Number(r.hits),
    }));
  }
}

function clip(value: string, max: number): string {
  const s = value.trim();
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

/** Turn text is markdown; the OS notification renders plain text. */
function collapseForNotification(raw: string, max: number): string {
  const flat = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_~]{1,3}/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clip(flat, max);
}

function parsePrefs(raw: string): DevicePrefs {
  try {
    const j = JSON.parse(raw) as Partial<DevicePrefs>;
    return { turn: j.turn !== false, node: j.node !== false };
  } catch {
    return { turn: true, node: true };
  }
}
