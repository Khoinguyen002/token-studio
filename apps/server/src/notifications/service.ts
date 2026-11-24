import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import webpush from "web-push";
import type { StudioEvent } from "@studio/protocol";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { SfClient } from "../nodes/sf-client.js";
import { FcmClient, FcmUnregisteredError } from "./fcm.js";

export type NotifyKind = "turn" | "node" | "ip" | "test";

export interface NotifyPayload {
  kind: NotifyKind;
  title: string;
  body: string;
  /** In-app deep link, e.g. `/?session=<id>`. */
  url: string;
  tag: string;
  /** Skip the "app is focused" suppression (security alerts, tests). */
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
  verified: boolean;
}

/** Verified identity (CF Access email / "token") per request, set by the auth middleware. */
export const requestEmail = new WeakMap<Request, string>();

const UNVERIFIED_REALERT_MS = 6 * 60 * 60 * 1000;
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
  const cols = db.prepare("PRAGMA table_info(access_ips)").all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === "verified")) {
    // Pre-existing rows were already seen and accepted: treat them as verified.
    db.exec("ALTER TABLE access_ips ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;");
    db.exec("UPDATE access_ips SET verified = 1;");
  }
}

export class NotificationService {
  private readonly db: DatabaseSync;
  private readonly fcm: FcmClient;
  private readonly vapidPublicKey: string;
  private readonly presence = new Map<string, number>();
  private readonly ipTouched = new Map<string, number>();
  private readonly knownIps = new Map<string, { verified: boolean; lastAlert: number }>();
  private readonly seededEmails = new Set<string>();
  private nodeState = new Map<string, { online: boolean; name: string; pending?: boolean }>();
  private nodeTimer: NodeJS.Timeout | null = null;
  private nodeSeeded = false;

  constructor(
    db: DatabaseSync,
    private readonly deps: {
      configDir: string;
      repo: StudioRepository;
      sfClient: SfClient;
      loggerBus: LoggerBus;
      hasQueuedMessages: (sessionId: string) => boolean;
    },
  ) {
    this.db = db;
    ensureTables(db);
    this.fcm = new FcmClient(path.join(deps.configDir, "fcm-service-account.json"));
    const vapid = this.loadOrCreateVapid();
    this.vapidPublicKey = vapid.publicKey;
    webpush.setVapidDetails("mailto:admin@dounus.id.vn", vapid.publicKey, vapid.privateKey);
    const rows = db.prepare("SELECT email, ip, verified FROM access_ips").all() as Array<{
      email: string;
      ip: string;
      verified: number;
    }>;
    for (const r of rows) {
      this.knownIps.set(`${r.email}|${r.ip}`, { verified: r.verified === 1, lastAlert: Date.now() });
      this.seededEmails.add(r.email);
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
        .prepare("UPDATE push_devices SET keys_json=?, email=?, label=? WHERE id=?")
        .run(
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
    if (!payload.force && payload.kind !== "ip" && this.isAnyClientFocused()) {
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
    if (event.type !== "turn_done") return;
    if (event.status === "aborted" || event.aborted) return;
    if (this.deps.hasQueuedMessages(event.sessionId)) return;
    const session = this.deps.repo.getSession(event.sessionId);
    const title = session?.title?.trim() || "Session";
    const failed = event.status === "error";
    this.fire({
      kind: "turn",
      title: failed ? `Lỗi · ${title}` : `Agent đã trả lời xong · ${title}`,
      body: failed ? "Phiên kết thúc với lỗi." : "Phiên làm việc đã hoàn tất.",
      url: session?.nodeId
        ? `/node/${encodeURIComponent(session.nodeId)}?session=${encodeURIComponent(event.sessionId)}`
        : "/",
      tag: `turn-${event.sessionId}`,
    });
  }

  startNodeWatcher(): void {
    if (this.nodeTimer) return;
    const tick = async () => {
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
            body: n.online ? "Máy đã kết nối lại với Hub." : "Máy đã mất kết nối với Hub.",
            url: "/",
            tag: `node-${n.id}`,
          });
        }
        this.nodeState = next;
        this.nodeSeeded = true;
      } catch {
        // hub unreachable: keep the previous state
      }
    };
    void tick();
    this.nodeTimer = setInterval(() => void tick(), NODE_POLL_MS);
    this.nodeTimer.unref?.();
  }

  stop(): void {
    if (this.nodeTimer) clearInterval(this.nodeTimer);
    this.nodeTimer = null;
  }

  // ---------- IP audit ----------
  recordAccess(email: string, ip: string, ua: string | undefined, country: string | undefined): void {
    if (!ip || ip === "unknown") return;
    const key = `${email}|${ip}`;
    const now = Date.now();
    const known = this.knownIps.get(key);
    if (known) {
      const last = this.ipTouched.get(key) ?? 0;
      if (!known.verified && now - known.lastAlert >= UNVERIFIED_REALERT_MS) {
        known.lastAlert = now;
        this.alertIp(email, ip, country);
      }
      if (now - last < IP_TOUCH_THROTTLE_MS) return;
      this.ipTouched.set(key, now);
      this.db
        .prepare(
          "UPDATE access_ips SET last_seen=?, hits=hits+1, user_agent=COALESCE(?, user_agent) WHERE email=? AND ip=?",
        )
        .run(now, ua ?? null, email, ip);
      return;
    }
    const firstForEmail = !this.seededEmails.has(email);
    this.knownIps.set(key, { verified: firstForEmail, lastAlert: now });
    this.seededEmails.add(email);
    this.ipTouched.set(key, now);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO access_ips (email, ip, country, user_agent, first_seen, last_seen, verified) VALUES (?,?,?,?,?,?,?)",
      )
      .run(email, ip, country ?? null, ua ?? null, now, now, firstForEmail ? 1 : 0);
    if (firstForEmail) return; // baseline, nothing to compare against
    this.alertIp(email, ip, country);
  }

  private alertIp(email: string, ip: string, country: string | undefined): void {
    this.deps.loggerBus.warn("http", "security.new_ip", `Unverified IP ${ip} for ${email}`, {
      data: { ip, country, email },
    });
    this.fire({
      kind: "ip",
      title: "Cảnh báo: IP lạ truy cập",
      body: `${email} · ${ip}${country ? ` (${country})` : ""}`,
      url: "/",
      tag: `ip-${ip}`,
      force: true,
    });
  }

  verifyIp(email: string, ip: string, verified = true): boolean {
    const res = this.db
      .prepare("UPDATE access_ips SET verified = ? WHERE email = ? AND ip = ?")
      .run(verified ? 1 : 0, email, ip);
    const known = this.knownIps.get(`${email}|${ip}`);
    if (known) {
      known.verified = verified;
      known.lastAlert = Date.now();
    }
    return Number(res.changes) > 0;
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
      verified: Number(r.verified) === 1,
    }));
  }
}

function parsePrefs(raw: string): DevicePrefs {
  try {
    const j = JSON.parse(raw) as Partial<DevicePrefs>;
    return { turn: j.turn !== false, node: j.node !== false };
  } catch {
    return { turn: true, node: true };
  }
}
