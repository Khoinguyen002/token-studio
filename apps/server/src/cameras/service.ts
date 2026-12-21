export interface CameraSummary {
  id: string;
  name: string;
  online: boolean;
  activeViewers: number;
  codecs: string[];
  ptz: boolean;
}

export interface CamerasStatusSnapshot {
  available: boolean;
  gatewayError: string | null;
  cameras: CameraSummary[];
}

export interface CameraPtzPosition {
  x: number;
  y: number;
}

export interface CameraPtzPreset {
  token: string;
  name: string;
}

export interface CameraPtzStatus {
  supported: boolean;
  position: CameraPtzPosition | null;
  presets: CameraPtzPreset[];
  maxPresets: number;
}

export type CameraPtzDirection = "left" | "right" | "up" | "down";

export type CameraPtzMoveBody =
  | { direction: CameraPtzDirection; step?: number }
  | { action: "stop" | "center" };

export interface CameraGatewayServiceOptions {
  gatewayUrl?: string;
  fetchImpl?: typeof fetch;
  labels?: Record<string, string>;
}

interface RawStreamProducer {
  medias?: unknown;
  url?: unknown;
}

interface RawStreamEntry {
  producers?: unknown;
  consumers?: unknown;
}

export class CameraGatewayError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = "CameraGatewayError";
    this.status = status;
  }
}

const CAMERA_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const PTZ_TOKEN_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const DEFAULT_LABELS: Record<string, string> = {
  tapo_door: "Camera Cửa cuốn (Tapo C222)",
  hanet_door: "Camera Cửa cuốn (Hanet)",
};
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const GATEWAY_TIMEOUT_MS = 3000;
const PTZ_CAMERAS_TIMEOUT_MS = 2000;
const PTZ_TIMEOUT_MS = 6000;

export function isValidCameraId(id: string): boolean {
  return CAMERA_ID_RE.test(id);
}

export function isValidPtzToken(token: string): boolean {
  return PTZ_TOKEN_RE.test(token);
}

export function validateLoopbackGatewayUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported camera gateway protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("Camera gateway URL must not contain credentials");
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(`Camera gateway host must be loopback, got: ${url.hostname}`);
  }
  return url.origin;
}

function parseEnvLabels(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidCameraId(key) && typeof val === "string" && val.trim()) {
        out[key] = val.trim().slice(0, 80);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function extractSafeCodecs(producers: unknown): string[] {
  if (!Array.isArray(producers)) return [];
  const codecs = new Set<string>();
  for (const prod of producers as RawStreamProducer[]) {
    if (!prod || !Array.isArray(prod.medias)) continue;
    for (const rawMedia of prod.medias) {
      if (typeof rawMedia !== "string") continue;
      const upper = rawMedia.toUpperCase();
      if (/\b(H265|HEVC)\b/.test(upper)) codecs.add("H265");
      if (/\b(H264|AVC)\b/.test(upper)) codecs.add("H264");
      if (/\bAAC\b/.test(upper)) codecs.add("AAC");
      if (/\bOPUS\b/.test(upper)) codecs.add("OPUS");
      if (/\bPCMA\b/.test(upper)) codecs.add("PCMA");
      if (/\bPCMU\b/.test(upper)) codecs.add("PCMU");
    }
  }
  return [...codecs];
}

function sanitizePosition(raw: unknown): CameraPtzPosition | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.x !== "number" || typeof obj.y !== "number") return null;
  if (!Number.isFinite(obj.x) || !Number.isFinite(obj.y)) return null;
  return { x: obj.x, y: obj.y };
}

function sanitizePresets(raw: unknown): CameraPtzPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: CameraPtzPreset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.token !== "string" || !isValidPtzToken(obj.token)) continue;
    const name =
      typeof obj.name === "string" && obj.name.trim()
        ? obj.name.trim().slice(0, 24)
        : obj.token;
    out.push({ token: obj.token, name });
  }
  return out;
}

function mapGatewayHttpStatus(status: number): number {
  if (status === 400 || status === 404 || status === 429 || status === 503) return status;
  return 502;
}

function extractErrorMessage(raw: unknown, fallback: string): string {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const msg = (raw as Record<string, unknown>).error;
    if (typeof msg === "string" && msg.trim()) {
      return msg.trim().slice(0, 200);
    }
  }
  return fallback;
}

export class CameraGatewayService {
  private readonly gatewayUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly labels: Record<string, string>;

  constructor(opts: CameraGatewayServiceOptions = {}) {
    const rawUrl =
      opts.gatewayUrl?.trim() ||
      process.env.STUDIO_CAMERA_GATEWAY_URL?.trim() ||
      "http://127.0.0.1:1984";
    this.gatewayUrl = validateLoopbackGatewayUrl(rawUrl);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.labels = {
      ...DEFAULT_LABELS,
      ...parseEnvLabels(process.env.STUDIO_CAMERA_LABELS),
      ...opts.labels,
    };
  }

  private formatLabel(id: string): string {
    return this.labels[id] ?? id.replace(/[_-]+/g, " ");
  }

  private assertCameraId(cameraId: string): void {
    if (!isValidCameraId(cameraId)) {
      throw new CameraGatewayError("Invalid camera id", 400);
    }
  }

  private async fetchPtzCamerasMap(): Promise<Record<string, { supported?: boolean }>> {
    try {
      const res = await this.fetchImpl(`${this.gatewayUrl}/api/ptz/cameras`, {
        signal: AbortSignal.timeout(PTZ_CAMERAS_TIMEOUT_MS),
        redirect: "error",
      });
      if (!res.ok) return {};
      const raw = (await res.json()) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      return raw as Record<string, { supported?: boolean }>;
    } catch {
      return {};
    }
  }

  private async requestPtzJson(
    path: string,
    init?: RequestInit,
  ): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.gatewayUrl}${path}`, {
        ...init,
        signal: AbortSignal.timeout(PTZ_TIMEOUT_MS),
        redirect: "error",
      });
    } catch {
      throw new CameraGatewayError("Không kết nối được camera gateway (tvbox)", 502);
    }

    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const mappedStatus = mapGatewayHttpStatus(res.status);
      const fallback =
        mappedStatus === 404
          ? "Camera không hỗ trợ điều khiển góc quay (PTZ)."
          : mappedStatus === 429
            ? "Thao tác xoay quá nhanh, chờ chút..."
            : mappedStatus === 503
              ? "Camera gateway đang bận hoặc tạm ngưng xác thực, chờ chút..."
              : `Lỗi camera gateway (HTTP ${res.status}).`;
      throw new CameraGatewayError(extractErrorMessage(body, fallback), mappedStatus);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new CameraGatewayError("Phản hồi PTZ từ camera gateway không hợp lệ.", 502);
    }
    return body as Record<string, unknown>;
  }

  async getStatus(): Promise<CamerasStatusSnapshot> {
    try {
      const [streamsRes, ptzMap] = await Promise.all([
        this.fetchImpl(`${this.gatewayUrl}/api/streams`, {
          signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
          redirect: "error",
        }),
        this.fetchPtzCamerasMap(),
      ]);
      if (!streamsRes.ok) {
        return {
          available: false,
          gatewayError: `Không kết nối được camera gateway (HTTP ${streamsRes.status})`,
          cameras: [],
        };
      }
      const raw = (await streamsRes.json()) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {
          available: false,
          gatewayError: "Phản hồi camera gateway không hợp lệ",
          cameras: [],
        };
      }

      const cameras: CameraSummary[] = [];
      for (const [id, entry] of Object.entries(raw as Record<string, RawStreamEntry>)) {
        if (!isValidCameraId(id)) continue;
        const activeViewers =
          entry && Array.isArray(entry.consumers) ? entry.consumers.length : 0;
        const codecs = entry ? extractSafeCodecs(entry.producers) : [];
        const ptz = Boolean(ptzMap[id]?.supported);
        cameras.push({
          id,
          name: this.formatLabel(id),
          online: true,
          activeViewers,
          codecs,
          ptz,
        });
      }

      return {
        available: true,
        gatewayError: null,
        cameras,
      };
    } catch {
      return {
        available: false,
        gatewayError: "Không kết nối được camera gateway (tvbox)",
        cameras: [],
      };
    }
  }

  async getPtzStatus(cameraId: string): Promise<CameraPtzStatus> {
    this.assertCameraId(cameraId);
    const data = await this.requestPtzJson(
      `/api/ptz/${encodeURIComponent(cameraId)}/status`,
    );
    const maxPresets =
      typeof data.maxPresets === "number" && Number.isFinite(data.maxPresets)
        ? Math.max(0, Math.floor(data.maxPresets))
        : 8;
    return {
      supported: Boolean(data.supported),
      position: sanitizePosition(data.position),
      presets: sanitizePresets(data.presets),
      maxPresets,
    };
  }

  async movePtz(
    cameraId: string,
    body: CameraPtzMoveBody,
  ): Promise<{ ok: boolean; position: CameraPtzPosition | null }> {
    this.assertCameraId(cameraId);
    const data = await this.requestPtzJson(
      `/api/ptz/${encodeURIComponent(cameraId)}/move`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    return {
      ok: Boolean(data.ok),
      position: sanitizePosition(data.position),
    };
  }

  async gotoPtzPreset(cameraId: string, token: string): Promise<{ ok: boolean }> {
    this.assertCameraId(cameraId);
    if (!isValidPtzToken(token)) {
      throw new CameraGatewayError("Preset token không hợp lệ.", 400);
    }
    const data = await this.requestPtzJson(
      `/api/ptz/${encodeURIComponent(cameraId)}/preset/goto`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      },
    );
    return { ok: Boolean(data.ok) };
  }

  async savePtzPreset(
    cameraId: string,
    name: string,
    token?: string,
  ): Promise<{ ok: boolean; presets: CameraPtzPreset[] }> {
    this.assertCameraId(cameraId);
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 24) {
      throw new CameraGatewayError("Tên góc lưu phải từ 1–24 ký tự.", 400);
    }
    if (token !== undefined && !isValidPtzToken(token)) {
      throw new CameraGatewayError("Preset token không hợp lệ.", 400);
    }
    const payload: { name: string; token?: string } = { name: trimmed };
    if (token !== undefined) payload.token = token;
    const data = await this.requestPtzJson(
      `/api/ptz/${encodeURIComponent(cameraId)}/preset/save`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
    return {
      ok: Boolean(data.ok),
      presets: sanitizePresets(data.presets),
    };
  }

  async deletePtzPreset(
    cameraId: string,
    token: string,
  ): Promise<{ ok: boolean; presets: CameraPtzPreset[] }> {
    this.assertCameraId(cameraId);
    if (!isValidPtzToken(token)) {
      throw new CameraGatewayError("Preset token không hợp lệ.", 400);
    }
    const data = await this.requestPtzJson(
      `/api/ptz/${encodeURIComponent(cameraId)}/preset/delete`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      },
    );
    return {
      ok: Boolean(data.ok),
      presets: sanitizePresets(data.presets),
    };
  }

  getStreamWsUrl(cameraId: string): string {
    if (!isValidCameraId(cameraId)) {
      throw new Error(`Invalid camera id: ${cameraId}`);
    }
    const wsBase = this.gatewayUrl.replace(/^http/i, "ws");
    return `${wsBase}/api/ws?src=${encodeURIComponent(cameraId)}`;
  }
}
