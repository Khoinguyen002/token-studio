import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  HunonicApiStatus,
  HunonicBrokerStatus,
  HunonicDoorCommandBody,
  HunonicDoorDevice,
  HunonicDoorMotion,
  HunonicEventEntry,
  HunonicLoginBody,
  HunonicSnapshot,
} from "@studio/protocol";
import type { LoggerBus } from "../logging/bus.js";
import {
  decryptBytesPayload,
  decryptBytesWithKeyIv,
  decryptMqttInfo,
  DEFAULT_MQTT_BROKERS,
  DOOR_CODE,
  DOOR_SRC_USER,
  DOOR_TYPES,
  encryptBytesWithKeyIv,
  hunonicSign,
  maskPhone,
  md5Hex,
  MOBILE_API_URL,
  MQTT_FALLBACK_PASS,
  MQTT_FALLBACK_USER,
  MQTT_INFO_URL,
  MQTT_WS_PATH,
  MQTT_WS_PORT,
  signedQuery,
  type HunonicBrokerEndpoint,
} from "./crypto.js";
import {
  HunonicMqttWsClient,
  type HunonicMqttBrokerState,
  type HunonicMqttWsClientOptions,
} from "./mqtt-ws.js";

const SESSION_FILE_NAME = "hunonic-session.json";
const HISTORY_FILE_NAME = "hunonic-history.json";
const MAX_HISTORY_ENTRIES = 150;
const DEDUP_WINDOW_MS = 600;
const TELEMETRY_ACK_COALESCE_MS = 3500;
const MOTION_SETTLE_MS = 4000;
const OPEN_NOTIFY_COOLDOWN_MS = 15_000;
const RECENT_KSTUDIO_OPEN_MS = 10_000;
const QUERY_SUPPRESS_OPEN_MS = 6_000;
const POST_STOP_SUPPRESS_MS = 3_000;

export interface CachedDoorDevice {
  id: string;
  rootId: string;
  rootType: string;
  name: string;
  roomName: string;
  homeId: string;
  homeName: string;
  version: string;
  topicsub: string;
  topicpub: string;
  key: string;
  iv: string;
  blocked: boolean;
  presetPercent: number | null;
}

export interface PersistedHunonicSession {
  tokenId: string;
  userId: number | null;
  userName: string | null;
  phone: string | null;
  devices: CachedDoorDevice[];
  brokers: HunonicBrokerEndpoint[];
  updatedAt: number;
}

interface DoorRuntimeState {
  online: boolean | null;
  position: number | null;
  motion: HunonicDoorMotion;
  locked: boolean | null;
  lastEventAt: number | null;
  lastSdr: number | null;
  lastStt: number | null;
  activeTimedStopAt: number | null;
  settleTimer: NodeJS.Timeout | null;
  timedStopTimer: NodeJS.Timeout | null;
  lastOpenCmdAt: number | null;
  lastOpenCmdActor: string | null;
  lastQueryAt: number | null;
  lastStopAt: number | null;
  openNotifiedInCycle: boolean;
  lastOpenNotifiedAt: number | null;
}

export interface HunonicDoorOpenedEvent {
  deviceId: string;
  deviceName: string;
  trigger: "open" | "percent" | "telemetry";
  position: number | null;
  targetPercent: number | null;
  source: "kstudio" | "external";
  actor: string | null;
  ts: number;
}

export interface HunonicMqttClientLike {
  start(): void;
  dispose(): void;
  isConnected(): boolean;
  getState(): HunonicMqttBrokerState;
  setTopics(topics: string[]): void;
  publish(topic: string, payload: Buffer, qos?: 0 | 1): Promise<boolean>;
}

export interface HunonicServiceOptions {
  configDir: string;
  loggerBus?: LoggerBus;
  fetchImpl?: typeof fetch;
  createMqttClient?: (opts: HunonicMqttWsClientOptions) => HunonicMqttClientLike;
  onDoorOpened?: (event: HunonicDoorOpenedEvent) => void;
}

function writeAtomicPrivateJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function extractPresetPercent(dev: Record<string, unknown>, userId: number | null): number | null {
  const extra = dev.data_extra;
  if (!extra || typeof extra !== "object") return null;
  const openPcn1 = (extra as Record<string, unknown>).openPcn1;
  if (!openPcn1 || typeof openPcn1 !== "object") return null;
  const map = openPcn1 as Record<string, unknown>;

  const tryEntry = (entry: unknown): number | null => {
    if (!entry || typeof entry !== "object") return null;
    const obj = entry as Record<string, unknown>;
    if (obj.isEnable === false) return null;
    const num = Number(obj.num);
    if (!Number.isFinite(num) || num < 0 || num > 100) return null;
    return Math.round(num);
  };

  if (userId !== null) {
    const preferred = tryEntry(map[`${userId}_pcn_open`]);
    if (preferred !== null) return preferred;
  }
  for (const val of Object.values(map)) {
    const found = tryEntry(val);
    if (found !== null) return found;
  }
  return null;
}

function parseFiniteNum(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

class HunonicApiError extends Error {
  readonly errorCode: number | null;
  constructor(message: string, errorCode: number | null = null) {
    super(message);
    this.errorCode = errorCode;
  }
}

export class HunonicService {
  private readonly sessionPath: string;
  private readonly historyPath: string;
  private readonly loggerBus?: LoggerBus;
  private readonly fetchImpl: typeof fetch;
  private readonly createMqttClient: (opts: HunonicMqttWsClientOptions) => HunonicMqttClientLike;
  private readonly onDoorOpened?: (event: HunonicDoorOpenedEvent) => void;

  private session: PersistedHunonicSession | null = null;
  private history: HunonicEventEntry[] = [];
  private apiStatus: HunonicApiStatus = "unconfigured";
  private apiError: string | null = null;
  private updatedAt = Date.now();

  private readonly doorRuntime = new Map<string, DoorRuntimeState>();
  private readonly mqttClients = new Map<string, HunonicMqttClientLike>();
  private readonly brokerStates = new Map<string, HunonicBrokerStatus>();
  private readonly recentPayloads = new Map<string, number>();
  private readonly subscribers = new Set<(snapshot: HunonicSnapshot) => void>();
  private disposed = false;

  constructor(opts: HunonicServiceOptions) {
    this.sessionPath = path.join(opts.configDir, SESSION_FILE_NAME);
    this.historyPath = path.join(opts.configDir, HISTORY_FILE_NAME);
    this.loggerBus = opts.loggerBus;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.createMqttClient = opts.createMqttClient ?? ((o) => new HunonicMqttWsClient(o));
    this.onDoorOpened = opts.onDoorOpened;
  }

  getSecretsForRedaction(): string[] {
    if (!this.session) return [];
    const out: string[] = [];
    if (this.session.tokenId) out.push(this.session.tokenId);
    for (const d of this.session.devices) {
      if (d.key) out.push(d.key);
      if (d.iv) out.push(d.iv);
    }
    return out;
  }

  start(): void {
    if (this.disposed) return;
    const savedHistory = readJsonSafe<HunonicEventEntry[]>(this.historyPath);
    if (Array.isArray(savedHistory)) {
      this.history = savedHistory.slice(0, MAX_HISTORY_ENTRIES);
    }

    const saved = readJsonSafe<PersistedHunonicSession>(this.sessionPath);
    if (saved && typeof saved.tokenId === "string" && saved.tokenId.trim().length > 0) {
      this.session = {
        ...saved,
        devices: Array.isArray(saved.devices) ? saved.devices : [],
        brokers: Array.isArray(saved.brokers) ? saved.brokers : [],
      };
      this.apiStatus = "ok";
      this.apiError = null;
      this.ensureDoorRuntimes(this.session.devices);
      this.syncMqttClients();
      this.emitSnapshot();
      void this.refreshInternal("boot").catch(() => {
        // Error state already captured inside refreshInternal
      });
    } else {
      this.apiStatus = "unconfigured";
      this.apiError = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const rt of this.doorRuntime.values()) {
      if (rt.settleTimer) clearTimeout(rt.settleTimer);
      if (rt.timedStopTimer) clearTimeout(rt.timedStopTimer);
      rt.settleTimer = null;
      rt.timedStopTimer = null;
    }
    for (const client of this.mqttClients.values()) {
      client.dispose();
    }
    this.mqttClients.clear();
    this.brokerStates.clear();
    this.subscribers.clear();
  }

  subscribe(fn: (snapshot: HunonicSnapshot) => void): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  getSnapshot(): HunonicSnapshot {
    const configured = Boolean(this.session?.tokenId);
    const brokers = Array.from(this.brokerStates.values());
    const connected = brokers.some((b) => b.connected);
    const doors: HunonicDoorDevice[] = (this.session?.devices ?? []).map((d) => {
      const rt = this.doorRuntime.get(d.id);
      return {
        id: d.id,
        rootId: d.rootId,
        rootType: d.rootType,
        name: d.name,
        roomName: d.roomName,
        homeId: d.homeId,
        homeName: d.homeName,
        version: d.version,
        online: connected && (rt?.online ?? true),
        blocked: d.blocked,
        position: rt?.position ?? null,
        motion: rt?.motion ?? "unknown",
        locked: rt?.locked ?? null,
        presetPercent: d.presetPercent,
        lastEventAt: rt?.lastEventAt ?? null,
        lastSdr: rt?.lastSdr ?? null,
        lastStt: rt?.lastStt ?? null,
        activeTimedStopAt: rt?.activeTimedStopAt ?? null,
      };
    });

    return {
      configured,
      connected,
      apiStatus: configured ? this.apiStatus : "unconfigured",
      apiError: this.apiError,
      account: this.session
        ? {
            userId: this.session.userId,
            userName: this.session.userName,
            phoneMasked: maskPhone(this.session.phone),
          }
        : null,
      brokers,
      doors,
      history: [...this.history],
      updatedAt: this.updatedAt,
    };
  }

  async login(body: HunonicLoginBody, actor?: string): Promise<HunonicSnapshot> {
    let tokenId = "";
    let userId: number | null = null;
    let userName: string | null = null;
    let phone: string | null = null;

    if (body.mode === "password") {
      const loginData = await this.loginMobile(body.phone, body.password);
      tokenId = String(loginData.token_id ?? "").trim();
      if (!tokenId) {
        throw new Error("Đăng nhập thành công nhưng server không trả token_id.");
      }
      userId = parseFiniteNum(loginData.id);
      userName = typeof loginData.name === "string" && loginData.name.trim() ? loginData.name.trim() : null;
      phone = body.phone;
    } else {
      tokenId = body.tokenId.trim();
    }

    const synced = await this.fetchAndBuildSession(tokenId, { userId, userName, phone });
    this.clearAllTimers();
    this.session = synced;
    this.apiStatus = "ok";
    this.apiError = null;
    this.ensureDoorRuntimes(synced.devices);
    this.persistSession();
    this.syncMqttClients();
    this.appendHistory({
      kind: "system",
      action: "login",
      summary: `Đăng nhập Hunonic (${synced.devices.length} cửa cuốn)`,
      actor,
    });
    this.loggerBus?.info("system", "hunonic.login", `Hunonic logged in (${synced.devices.length} door(s))`, {
      data: { doorCount: synced.devices.length, mode: body.mode },
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async refresh(actor?: string): Promise<HunonicSnapshot> {
    if (!this.session?.tokenId) {
      throw new Error("Chưa đăng nhập tài khoản Hunonic.");
    }
    await this.refreshInternal(actor ?? "manual");
    return this.getSnapshot();
  }

  async logout(actor?: string): Promise<HunonicSnapshot> {
    this.clearAllTimers();
    for (const client of this.mqttClients.values()) {
      client.dispose();
    }
    this.mqttClients.clear();
    this.brokerStates.clear();
    this.doorRuntime.clear();
    this.recentPayloads.clear();
    this.session = null;
    this.apiStatus = "unconfigured";
    this.apiError = null;
    try {
      if (fs.existsSync(this.sessionPath)) fs.unlinkSync(this.sessionPath);
    } catch {
      // ignore
    }
    this.appendHistory({
      kind: "system",
      action: "logout",
      summary: "Đã đăng xuất tài khoản Hunonic",
      actor,
    });
    this.loggerBus?.info("system", "hunonic.logout", "Hunonic session cleared");
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async sendDoorCommand(
    deviceId: string,
    body: HunonicDoorCommandBody,
    actor?: string,
  ): Promise<{ publishedBrokers: number; snapshot: HunonicSnapshot }> {
    const door = this.findDoor(deviceId);
    if (!door) {
      throw new Error("Không tìm thấy thiết bị cửa cuốn.");
    }
    if (door.blocked) {
      throw new Error(`Cửa "${door.name}" đang bị khóa quyền điều khiển (block_control).`);
    }
    const userId = this.session?.userId;
    if (userId === null || userId === undefined || !Number.isFinite(userId)) {
      throw new Error("Thiếu userId Hunonic — hãy Refresh hoặc đăng nhập lại.");
    }

    const connectedClients = this.getOrderedConnectedBrokers();
    if (connectedClients.length === 0) {
      throw new Error("Chưa kết nối được tới Hunonic MQTT broker.");
    }

    const rt = this.getOrCreateRuntime(door.id);
    this.clearTimedStopForRuntime(rt);

    let payloadObj: Record<string, number>;
    let summary: string;
    let durationSec: number | null = null;

    switch (body.action) {
      case "open":
        payloadObj = { sdr: DOOR_CODE.OPEN, u: userId, src: DOOR_SRC_USER };
        summary = "Gửi lệnh Mở cửa";
        rt.motion = "opening";
        this.armSettleTimer(door.id);
        break;
      case "close":
        payloadObj = { sdr: DOOR_CODE.CLOSE, u: userId, src: DOOR_SRC_USER };
        summary = "Gửi lệnh Đóng cửa";
        rt.motion = "closing";
        this.armSettleTimer(door.id);
        break;
      case "stop":
        payloadObj = { sdr: DOOR_CODE.STOP, u: userId, src: DOOR_SRC_USER };
        summary = "Gửi lệnh Dừng cửa";
        rt.motion = "stopped";
        this.clearSettleTimer(rt);
        break;
      case "lock":
        payloadObj = { sdr: DOOR_CODE.LOCK, u: userId, src: DOOR_SRC_USER };
        summary = "Gửi lệnh Khóa cửa";
        break;
      case "unlock":
        payloadObj = { sdr: DOOR_CODE.UNLOCK, u: userId, src: DOOR_SRC_USER };
        summary = "Gửi lệnh Mở khóa cửa";
        break;
      case "query":
        payloadObj = { sdr: DOOR_CODE.GET_HEIGHT, u: userId, src: DOOR_SRC_USER };
        summary = "Kiểm tra vị trí cửa";
        break;
      case "percent": {
        const pct = body.percent!;
        payloadObj = { sdr: DOOR_CODE.OPEN_PERCENT, u: userId, pcn: pct };
        summary = `Mở cửa theo ${pct}%`;
        if (rt.position !== null) {
          rt.motion = pct > rt.position ? "opening" : pct < rt.position ? "closing" : "stopped";
        }
        this.armSettleTimer(door.id);
        break;
      }
      case "open_timed": {
        durationSec = body.durationSec ?? 10;
        payloadObj = { sdr: DOOR_CODE.OPEN, u: userId, src: DOOR_SRC_USER };
        summary = `Mở cửa ${durationSec}s (tự dừng)`;
        rt.motion = "opening";
        this.armSettleTimer(door.id);
        break;
      }
    }

    const rawJson = JSON.stringify(payloadObj);
    const payloadBytes = encryptBytesWithKeyIv(rawJson, door.key, door.iv);

    const pubRes = await this.publishOnceWithFailover(door.topicsub, payloadBytes);
    const publishedBrokers = pubRes.publishedBrokers;
    if (publishedBrokers === 0) {
      throw new Error("Gửi lệnh thất bại: không nhận được PUBACK từ MQTT broker.");
    }

    const cmdTs = Date.now();
    if (body.action === "query") {
      rt.lastQueryAt = cmdTs;
    } else if (
      body.action === "open" ||
      body.action === "open_timed" ||
      (body.action === "percent" &&
        (body.percent ?? 0) > 0 &&
        (rt.position === null || (body.percent ?? 0) > rt.position))
    ) {
      rt.lastOpenCmdAt = cmdTs;
      rt.lastOpenCmdActor = actor ?? null;
    } else if (body.action === "close") {
      rt.openNotifiedInCycle = false;
    }

    if (body.action === "open_timed" && durationSec !== null) {
      const stopAt = Date.now() + durationSec * 1000;
      rt.activeTimedStopAt = stopAt;
      const timer = setTimeout(() => {
        rt.timedStopTimer = null;
        rt.activeTimedStopAt = null;
        void this.executeTimedAutoStop(door, userId, durationSec!, actor);
      }, durationSec * 1000);
      timer.unref?.();
      rt.timedStopTimer = timer;
    }

    this.appendHistory({
      kind: "command",
      deviceId: door.id,
      deviceName: door.name,
      action: body.action,
      position: body.action === "percent" ? (body.percent ?? null) : rt.position,
      summary,
      actor,
      broker: pubRes.brokerHost ?? undefined,
    });

    this.loggerBus?.info("system", "hunonic.command", `${door.name}: ${summary}`, {
      data: {
        deviceId: door.id,
        action: body.action,
        publishedBrokers,
        brokerHost: pubRes.brokerHost,
        percent: body.percent,
        durationSec,
      },
    });

    this.emitSnapshot();
    return { publishedBrokers, snapshot: this.getSnapshot() };
  }

  cancelTimedStop(deviceId: string, actor?: string): HunonicSnapshot {
    const door = this.findDoor(deviceId);
    if (!door) {
      throw new Error("Không tìm thấy thiết bị cửa cuốn.");
    }
    const rt = this.doorRuntime.get(door.id);
    if (rt && (rt.timedStopTimer || rt.activeTimedStopAt !== null)) {
      this.clearTimedStopForRuntime(rt);
      this.appendHistory({
        kind: "system",
        deviceId: door.id,
        deviceName: door.name,
        action: "cancel_timer",
        summary: "Đã hủy hẹn giờ tự dừng",
        actor,
      });
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  private getOrderedConnectedBrokers(): Array<{ host: string; client: HunonicMqttClientLike }> {
    const out: Array<{ host: string; client: HunonicMqttClientLike }> = [];
    const seen = new Set<string>();
    for (const broker of this.session?.brokers ?? []) {
      const client = this.mqttClients.get(broker.host);
      if (client && client.isConnected()) {
        out.push({ host: broker.host, client });
        seen.add(broker.host);
      }
    }
    for (const [host, client] of this.mqttClients) {
      if (!seen.has(host) && client.isConnected()) {
        out.push({ host, client });
      }
    }
    return out;
  }

  private async publishOnceWithFailover(
    topic: string,
    payloadBytes: Buffer,
  ): Promise<{ brokerHost: string | null; publishedBrokers: number }> {
    const ordered = this.getOrderedConnectedBrokers();
    for (let i = 0; i < ordered.length; i += 1) {
      const { host, client } = ordered[i]!;
      const ok = await client.publish(topic, payloadBytes, 1);
      if (ok) {
        return { brokerHost: host, publishedBrokers: 1 };
      }
      if (i + 1 < ordered.length) {
        this.loggerBus?.warn(
          "system",
          "hunonic.mqtt.failover",
          `Hunonic MQTT publish failed on ${host}, failing over to next broker`,
          { data: { failedHost: host, nextHost: ordered[i + 1]!.host } },
        );
      }
    }
    return { brokerHost: null, publishedBrokers: 0 };
  }

  private async executeTimedAutoStop(
    door: CachedDoorDevice,
    userId: number,
    durationSec: number,
    actor?: string,
  ): Promise<void> {
    if (this.disposed) return;
    if (this.getOrderedConnectedBrokers().length === 0) {
      this.appendHistory({
        kind: "system",
        deviceId: door.id,
        deviceName: door.name,
        action: "auto_stop_failed",
        summary: `Hết ${durationSec}s nhưng mất kết nối MQTT khi tự dừng`,
        actor,
      });
      this.emitSnapshot();
      return;
    }
    const rawJson = JSON.stringify({ sdr: DOOR_CODE.STOP, u: userId, src: DOOR_SRC_USER });
    const payloadBytes = encryptBytesWithKeyIv(rawJson, door.key, door.iv);
    const pubRes = await this.publishOnceWithFailover(door.topicsub, payloadBytes);
    const okCount = pubRes.publishedBrokers;
    const rt = this.getOrCreateRuntime(door.id);
    if (okCount > 0) {
      rt.motion = "stopped";
      this.clearSettleTimer(rt);
    }
    this.appendHistory({
      kind: "command",
      deviceId: door.id,
      deviceName: door.name,
      action: "auto_stop",
      position: rt.position,
      summary: okCount > 0 ? `Tự dừng cửa sau ${durationSec}s` : `Tự dừng sau ${durationSec}s thất bại`,
      actor,
      broker: pubRes.brokerHost ?? undefined,
    });
    this.emitSnapshot();
  }

  private async refreshInternal(source: string): Promise<void> {
    const current = this.session;
    if (!current?.tokenId) return;
    try {
      const next = await this.fetchAndBuildSession(current.tokenId, {
        userId: current.userId,
        userName: current.userName,
        phone: current.phone,
      });
      if (this.disposed) return;
      this.session = next;
      this.apiStatus = "ok";
      this.apiError = null;
      this.ensureDoorRuntimes(next.devices);
      this.persistSession();
      this.syncMqttClients();
      if (source !== "boot") {
        this.appendHistory({
          kind: "system",
          action: "refresh",
          summary: `Đồng bộ lại thiết bị (${next.devices.length} cửa)`,
          actor: source,
        });
      }
      this.emitSnapshot();
    } catch (err) {
      if (this.disposed) return;
      if (err instanceof HunonicApiError && err.errorCode === 40) {
        this.apiStatus = "session_kicked";
        this.apiError = err.message;
      } else {
        this.apiStatus = "error";
        this.apiError = err instanceof Error ? err.message : String(err);
      }
      this.loggerBus?.warn("system", "hunonic.refresh_error", `Hunonic refresh failed: ${this.apiError}`);
      this.emitSnapshot();
    }
  }

  private async loginMobile(phone: string, password: string): Promise<Record<string, unknown>> {
    const fields = {
      password: md5Hex(password),
      app_name: "hunonic",
      lang: "vi",
      is_pro_app: "0",
      phone,
      app_role: "1",
    };
    const sig = hunonicSign(fields);
    const form = new FormData();
    for (const [key, val] of Object.entries(fields)) {
      form.append(key, val);
    }
    form.append("signature", sig);

    const res = await this.fetchImpl(`${MOBILE_API_URL}user/login`, {
      method: "POST",
      body: form,
      headers: { "User-Agent": "okhttp/4.9.2" },
      signal: AbortSignal.timeout(20_000),
    });
    const payload = (await res.json()) as {
      status?: unknown;
      error_code?: unknown;
      message?: unknown;
      data?: Record<string, unknown>;
    };
    if (!payload?.status) {
      const code = parseFiniteNum(payload?.error_code);
      throw new HunonicApiError(
        `Đăng nhập Hunonic thất bại (${code ?? "?"}): ${String(payload?.message ?? "Unknown error")}`,
        code,
      );
    }
    return payload.data ?? {};
  }

  private async fetchHomesMobile(tokenId: string): Promise<Array<Record<string, unknown>>> {
    const query = signedQuery({ token_id: tokenId, app_role: "1" });
    const qs = new URLSearchParams(query).toString();
    const res = await this.fetchImpl(`${MOBILE_API_URL}home/list?${qs}`, {
      method: "POST",
      body: "",
      headers: { "User-Agent": "okhttp/4.9.2" },
      signal: AbortSignal.timeout(20_000),
    });
    const payload = (await res.json()) as {
      status?: unknown;
      error_code?: unknown;
      message?: unknown;
      data?: unknown;
    };
    if (!payload?.status) {
      const code = parseFiniteNum(payload?.error_code);
      throw new HunonicApiError(
        `Hunonic API lỗi ${code ?? "?"}: ${String(payload?.message ?? "Unknown error")}`,
        code,
      );
    }
    return Array.isArray(payload.data) ? (payload.data as Array<Record<string, unknown>>) : [];
  }

  private async fetchDevicesMobile(tokenId: string): Promise<Array<Record<string, unknown>>> {
    const query = signedQuery({ token_id: tokenId, home_id: "", app_role: "1" });
    const qs = new URLSearchParams(query).toString();
    const res = await this.fetchImpl(`${MOBILE_API_URL}device/listDeviceByHome?${qs}`, {
      method: "POST",
      body: "",
      headers: { "User-Agent": "okhttp/4.9.2" },
      signal: AbortSignal.timeout(20_000),
    });
    const payload = (await res.json()) as {
      status?: unknown;
      error_code?: unknown;
      message?: unknown;
      data?: unknown;
    };
    if (!payload?.status) {
      const code = parseFiniteNum(payload?.error_code);
      throw new HunonicApiError(
        `Hunonic API lỗi ${code ?? "?"}: ${String(payload?.message ?? "Unknown error")}`,
        code,
      );
    }
    const rawData = payload.data;
    const homes = Array.isArray(rawData) ? rawData : rawData ? [rawData] : [];
    const devices: Array<Record<string, unknown>> = [];
    for (const home of homes) {
      if (!home || typeof home !== "object") continue;
      const h = home as Record<string, unknown>;
      const homeId = String(h.id ?? "");
      const homeName = String(h.name ?? "") || `Nhà ${homeId}`;
      const rooms = Array.isArray(h.rooms) ? h.rooms : [];
      for (const room of rooms) {
        if (!room || typeof room !== "object") continue;
        const r = room as Record<string, unknown>;
        const roomName = String(r.name ?? "");
        const list = Array.isArray(r.devices) ? r.devices : [];
        for (const dev of list) {
          if (!dev || typeof dev !== "object") continue;
          const d = dev as Record<string, unknown>;
          if (!d.root_id) continue;
          devices.push({
            ...d,
            home_id: d.home_id ?? homeId,
            home_name: d.home_name ?? homeName,
            room_name: d.room_name ?? roomName,
          });
        }
      }
    }
    return devices;
  }

  private async fetchMqttBrokers(rootId: string, rootType: string): Promise<HunonicBrokerEndpoint[]> {
    try {
      const url = `${MQTT_INFO_URL}?device_id=${encodeURIComponent(rootId)}&type=${encodeURIComponent(rootType)}&dev=0`;
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { "User-Agent": "okhttp/4.9.2" },
        signal: AbortSignal.timeout(15_000),
      });
      const payload = (await res.json()) as { data?: unknown };
      if (typeof payload?.data === "string") {
        const parsed = decryptMqttInfo(payload.data, rootId);
        if (parsed.length > 0) return parsed;
      }
    } catch {
      // fall through to default brokers
    }
    return DEFAULT_MQTT_BROKERS.map((host) => ({
      host,
      tcpPort: 1883,
      user: MQTT_FALLBACK_USER,
      pass: MQTT_FALLBACK_PASS,
    }));
  }

  private async fetchAndBuildSession(
    tokenId: string,
    seed: { userId: number | null; userName: string | null; phone: string | null },
  ): Promise<PersistedHunonicSession> {
    const [homes, rawDevices] = await Promise.all([
      this.fetchHomesMobile(tokenId),
      this.fetchDevicesMobile(tokenId),
    ]);

    let userId = seed.userId;
    let userName = seed.userName;
    let phone = seed.phone;
    if (homes.length > 0) {
      const h0 = homes[0]!;
      if (userId === null) userId = parseFiniteNum(h0.user_id);
      if (!userName && typeof h0.user_name === "string" && h0.user_name.trim()) {
        userName = h0.user_name.trim();
      }
      if (!phone && typeof h0.phone === "string" && h0.phone.trim()) {
        phone = h0.phone.trim();
      }
    }

    const doors: CachedDoorDevice[] = [];
    for (const dev of rawDevices) {
      const rootType = String(dev.root_type ?? "");
      if (!DOOR_TYPES.has(rootType)) continue;
      const topicsub = String(dev.topicsub ?? "");
      const topicpub = String(dev.topicpub ?? "");
      const key = String(dev.key ?? "");
      const iv = String(dev.iv ?? "");
      const rootId = String(dev.root_id ?? "");
      if (!topicsub || !topicpub || !key || !iv || !rootId) continue;

      doors.push({
        id: String(dev.id ?? rootId),
        rootId,
        rootType,
        name: String(dev.name ?? rootId),
        roomName: String(dev.room_name ?? ""),
        homeId: String(dev.home_id ?? ""),
        homeName: String(dev.home_name ?? ""),
        version: String(dev.version ?? ""),
        topicsub,
        topicpub,
        key,
        iv,
        blocked: String(dev.block_control ?? "0") === "1" || Number(dev.blocked ?? 0) === 1,
        presetPercent: extractPresetPercent(dev, userId),
      });
    }

    const brokerMap = new Map<string, HunonicBrokerEndpoint>();
    for (const door of doors) {
      const list = await this.fetchMqttBrokers(door.rootId, door.rootType);
      for (const b of list) {
        if (!brokerMap.has(b.host)) brokerMap.set(b.host, b);
      }
    }
    if (brokerMap.size === 0) {
      for (const host of DEFAULT_MQTT_BROKERS) {
        brokerMap.set(host, {
          host,
          tcpPort: 1883,
          user: MQTT_FALLBACK_USER,
          pass: MQTT_FALLBACK_PASS,
        });
      }
    }

    return {
      tokenId,
      userId,
      userName,
      phone,
      devices: doors,
      brokers: Array.from(brokerMap.values()),
      updatedAt: Date.now(),
    };
  }

  private syncMqttClients(): void {
    const session = this.session;
    if (!session || this.disposed) return;

    const topics = [...new Set(session.devices.map((d) => d.topicpub).filter(Boolean))];
    const desiredHosts = new Set(session.brokers.map((b) => b.host));

    for (const [host, client] of this.mqttClients) {
      if (!desiredHosts.has(host)) {
        client.dispose();
        this.mqttClients.delete(host);
        this.brokerStates.delete(host);
      }
    }

    for (const broker of session.brokers) {
      const existing = this.mqttClients.get(broker.host);
      if (existing) {
        existing.setTopics(topics);
        continue;
      }

      this.brokerStates.set(broker.host, {
        host: broker.host,
        port: MQTT_WS_PORT,
        connected: false,
        subscribed: false,
        lastMessageAt: null,
        lastError: null,
      });

      const client = this.createMqttClient({
        host: broker.host,
        port: MQTT_WS_PORT,
        wsPath: MQTT_WS_PATH,
        username: broker.user || MQTT_FALLBACK_USER,
        password: broker.pass || MQTT_FALLBACK_PASS,
        topics,
        loggerBus: this.loggerBus,
        onStatusChange: (state) => {
          this.brokerStates.set(state.host, { ...state });
          this.emitSnapshot();
        },
        onMessage: (host, topic, payloadBuf, retain) => {
          this.handleMqttMessage(host, topic, payloadBuf, retain);
        },
      });
      this.mqttClients.set(broker.host, client);
      client.start();
    }
  }

  private handleMqttMessage(
    host: string,
    topic: string,
    payloadBuf: Buffer,
    retain: boolean,
  ): void {
    if (retain || payloadBuf.length === 0 || payloadBuf.length > 65536 || !this.session) {
      return;
    }

    const matchingDoors = this.session.devices.filter((d) => d.topicpub === topic);
    if (matchingDoors.length === 0) return;

    const now = Date.now();
    this.pruneRecentPayloads(now);

    for (const door of matchingDoors) {
      let rawText: string | null = null;
      try {
        rawText = decryptBytesWithKeyIv(payloadBuf, door.key, door.iv);
      } catch {
        try {
          rawText = decryptBytesPayload(payloadBuf, door.rootId);
        } catch {
          rawText = null;
        }
      }
      if (!rawText) continue;

      let parsed: Record<string, unknown>;
      try {
        const obj = JSON.parse(rawText) as unknown;
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
        parsed = obj as Record<string, unknown>;
      } catch {
        continue;
      }

      const dedupKey = `${door.id}:${rawText}`;
      const lastSeen = this.recentPayloads.get(dedupKey);
      if (lastSeen !== undefined && now - lastSeen < DEDUP_WINDOW_MS) {
        continue;
      }
      this.recentPayloads.set(dedupKey, now);

      const rt = this.getOrCreateRuntime(door.id);
      const prevPos = rt.position;
      const sdr = parseFiniteNum(parsed.sdr);
      const stt = parseFiniteNum(parsed.stt);
      const pcnRaw = parseFiniteNum(parsed.pcn);
      const pcn = pcnRaw !== null && pcnRaw >= 0 && pcnRaw <= 100 ? Math.round(pcnRaw) : null;

      rt.online = true;
      rt.lastEventAt = now;
      if (sdr !== null) rt.lastSdr = sdr;
      if (stt !== null) rt.lastStt = stt;
      if (pcn !== null) rt.position = pcn;

      if (sdr === DOOR_CODE.LOCK) {
        rt.locked = true;
      } else if (sdr === DOOR_CODE.UNLOCK) {
        rt.locked = false;
      }

      if (sdr === DOOR_CODE.STOP) {
        rt.motion = "stopped";
        rt.lastStopAt = now;
        this.clearSettleTimer(rt);
      } else if (sdr === DOOR_CODE.OPEN) {
        rt.motion = "opening";
        this.armSettleTimer(door.id);
      } else if (sdr === DOOR_CODE.CLOSE) {
        rt.motion = "closing";
        rt.openNotifiedInCycle = false;
        this.armSettleTimer(door.id);
      } else if (sdr === DOOR_CODE.OPEN_PERCENT) {
        if (pcn !== null && prevPos !== null && pcn < prevPos) {
          rt.openNotifiedInCycle = false;
        }
      } else if (sdr === DOOR_CODE.GET_HEIGHT) {
        if (pcn === 0) {
          rt.openNotifiedInCycle = false;
          rt.lastOpenNotifiedAt = null;
        }
        if (pcn === 0 || pcn === 100) {
          rt.motion = "stopped";
          this.clearSettleTimer(rt);
        } else if (stt === 1) {
          rt.motion = "opening";
          this.armSettleTimer(door.id);
        } else if (stt === 2) {
          rt.motion = "closing";
          this.armSettleTimer(door.id);
        } else {
          this.armSettleTimer(door.id);
        }
      }

      this.maybeNotifyDoorOpened(door, rt, { sdr, stt, pcn, prevPos, now });

      const ackSummary = this.describeTelemetry(sdr, pcn, prevPos);
      if (ackSummary) {
        const actionTag = sdr !== null ? `sdr_${sdr}` : undefined;
        const dupTelemetry = this.history.some(
          (h) =>
            h.kind === "telemetry" &&
            h.deviceId === door.id &&
            h.action === actionTag &&
            h.summary === ackSummary &&
            now - h.ts < TELEMETRY_ACK_COALESCE_MS,
        );
        if (!dupTelemetry) {
          this.appendHistory({
            kind: "telemetry",
            deviceId: door.id,
            deviceName: door.name,
            action: actionTag,
            position: pcn ?? rt.position,
            summary: ackSummary,
            broker: host,
          });
        }
      }

      this.emitSnapshot();
    }
  }

  private maybeNotifyDoorOpened(
    door: CachedDoorDevice,
    rt: DoorRuntimeState,
    info: {
      sdr: number | null;
      stt: number | null;
      pcn: number | null;
      prevPos: number | null;
      now: number;
    },
  ): void {
    const { sdr, stt, pcn, prevPos, now } = info;
    let trigger: HunonicDoorOpenedEvent["trigger"] | null = null;
    if (sdr === DOOR_CODE.OPEN) {
      trigger = "open";
    } else if (
      sdr === DOOR_CODE.OPEN_PERCENT &&
      pcn !== null &&
      pcn > 0 &&
      (prevPos === null || pcn > prevPos)
    ) {
      trigger = "percent";
    } else if (sdr === DOOR_CODE.GET_HEIGHT) {
      const recentStop = rt.lastStopAt !== null && now - rt.lastStopAt < POST_STOP_SUPPRESS_MS;
      const recentQuery = rt.lastQueryAt !== null && now - rt.lastQueryAt < QUERY_SUPPRESS_OPEN_MS;
      if (!recentStop) {
        if (prevPos !== null && pcn !== null && pcn > prevPos) {
          trigger = "telemetry";
        } else if (!recentQuery && prevPos === null && pcn !== null && pcn > 0 && pcn < 100 && stt === 1) {
          trigger = "telemetry";
        }
      }
    }
    if (!trigger) return;
    if (rt.openNotifiedInCycle) return;
    if (rt.lastOpenNotifiedAt !== null && now - rt.lastOpenNotifiedAt < OPEN_NOTIFY_COOLDOWN_MS) {
      return;
    }

    rt.openNotifiedInCycle = true;
    rt.lastOpenNotifiedAt = now;

    const isRecentKStudio =
      rt.lastOpenCmdAt !== null && now - rt.lastOpenCmdAt <= RECENT_KSTUDIO_OPEN_MS;
    const event: HunonicDoorOpenedEvent = {
      deviceId: door.id,
      deviceName: door.name,
      trigger,
      position: trigger === "percent" ? prevPos : (pcn ?? prevPos),
      targetPercent: trigger === "percent" ? pcn : null,
      source: isRecentKStudio ? "kstudio" : "external",
      actor: isRecentKStudio ? rt.lastOpenCmdActor : null,
      ts: now,
    };
    try {
      this.onDoorOpened?.(event);
    } catch {
      // ignore notification callback errors
    }
  }

  private describeTelemetry(
    sdr: number | null,
    pcn: number | null,
    prevPos: number | null,
  ): string | null {
    if (sdr === DOOR_CODE.OPEN) return "Thiết bị xác nhận: Đang mở cửa";
    if (sdr === DOOR_CODE.CLOSE) return "Thiết bị xác nhận: Đang đóng cửa";
    if (sdr === DOOR_CODE.STOP) return "Thiết bị xác nhận: Đã dừng cửa";
    if (sdr === DOOR_CODE.LOCK) return "Thiết bị xác nhận: Đã khóa cửa";
    if (sdr === DOOR_CODE.UNLOCK) return "Thiết bị xác nhận: Đã mở khóa";
    if (sdr === DOOR_CODE.OPEN_PERCENT) {
      return `Thiết bị xác nhận: Mở theo ${pcn ?? "?"}%`;
    }
    if (sdr === DOOR_CODE.GET_HEIGHT && pcn !== null) {
      if (pcn === 0 && prevPos !== 0) return "Cửa đã đóng hoàn toàn (0%)";
      if (pcn === 100 && prevPos !== 100) return "Cửa đã mở hoàn toàn (100%)";
    }
    return null;
  }

  private pruneRecentPayloads(now: number): void {
    if (this.recentPayloads.size < 32) return;
    for (const [k, ts] of this.recentPayloads) {
      if (now - ts > 5000) this.recentPayloads.delete(k);
    }
  }

  private findDoor(deviceId: string): CachedDoorDevice | null {
    const list = this.session?.devices ?? [];
    return list.find((d) => d.id === deviceId || d.rootId === deviceId) ?? null;
  }

  private ensureDoorRuntimes(devices: CachedDoorDevice[]): void {
    const keep = new Set(devices.map((d) => d.id));
    for (const [id, rt] of this.doorRuntime) {
      if (!keep.has(id)) {
        this.clearSettleTimer(rt);
        this.clearTimedStopForRuntime(rt);
        this.doorRuntime.delete(id);
      }
    }
    for (const d of devices) {
      this.getOrCreateRuntime(d.id);
    }
  }

  private getOrCreateRuntime(deviceId: string): DoorRuntimeState {
    let rt = this.doorRuntime.get(deviceId);
    if (!rt) {
      rt = {
        online: null,
        position: null,
        motion: "unknown",
        locked: null,
        lastEventAt: null,
        lastSdr: null,
        lastStt: null,
        activeTimedStopAt: null,
        settleTimer: null,
        timedStopTimer: null,
        lastOpenCmdAt: null,
        lastOpenCmdActor: null,
        lastQueryAt: null,
        lastStopAt: null,
        openNotifiedInCycle: false,
        lastOpenNotifiedAt: null,
      };
      this.doorRuntime.set(deviceId, rt);
    }
    return rt;
  }

  private clearSettleTimer(rt: DoorRuntimeState): void {
    if (rt.settleTimer) {
      clearTimeout(rt.settleTimer);
      rt.settleTimer = null;
    }
  }

  private clearTimedStopForRuntime(rt: DoorRuntimeState): void {
    if (rt.timedStopTimer) {
      clearTimeout(rt.timedStopTimer);
      rt.timedStopTimer = null;
    }
    rt.activeTimedStopAt = null;
  }

  private clearAllTimers(): void {
    for (const rt of this.doorRuntime.values()) {
      this.clearSettleTimer(rt);
      this.clearTimedStopForRuntime(rt);
    }
  }

  private armSettleTimer(deviceId: string): void {
    const rt = this.getOrCreateRuntime(deviceId);
    this.clearSettleTimer(rt);
    const timer = setTimeout(() => {
      rt.settleTimer = null;
      if (rt.motion === "opening" || rt.motion === "closing") {
        rt.motion = "stopped";
        rt.openNotifiedInCycle = false;
        const door = this.findDoor(deviceId);
        if (door && rt.position !== null && rt.position > 0 && rt.position < 100) {
          this.appendHistory({
            kind: "telemetry",
            deviceId: door.id,
            deviceName: door.name,
            action: "settled",
            position: rt.position,
            summary: `Cửa dừng ở vị trí ${rt.position}%`,
          });
        }
        this.emitSnapshot();
      }
    }, MOTION_SETTLE_MS);
    timer.unref?.();
    rt.settleTimer = timer;
  }

  private persistSession(): void {
    if (!this.session) return;
    writeAtomicPrivateJson(this.sessionPath, this.session);
  }

  private appendHistory(entry: Omit<HunonicEventEntry, "id" | "ts">): void {
    const item: HunonicEventEntry = {
      id: `hun-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
      ts: Date.now(),
      ...entry,
    };
    this.history.unshift(item);
    if (this.history.length > MAX_HISTORY_ENTRIES) {
      this.history = this.history.slice(0, MAX_HISTORY_ENTRIES);
    }
    try {
      writeAtomicPrivateJson(this.historyPath, this.history);
    } catch {
      // ignore disk write error on history
    }
  }

  private emitSnapshot(): void {
    this.updatedAt = Date.now();
    if (this.subscribers.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const sub of this.subscribers) {
      try {
        sub(snapshot);
      } catch {
        // ignore subscriber errors
      }
    }
  }
}
