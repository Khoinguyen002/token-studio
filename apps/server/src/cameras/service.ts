export interface CameraSummary {
  id: string;
  name: string;
  online: boolean;
  activeViewers: number;
  codecs: string[];
}

export interface CamerasStatusSnapshot {
  available: boolean;
  gatewayError: string | null;
  cameras: CameraSummary[];
}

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

const CAMERA_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_LABELS: Record<string, string> = {
  hanet_door: "Camera Cửa cuốn (Hanet)",
};
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const GATEWAY_TIMEOUT_MS = 3000;

export function isValidCameraId(id: string): boolean {
  return CAMERA_ID_RE.test(id);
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
    this.labels = { ...DEFAULT_LABELS, ...opts.labels };
  }

  private formatLabel(id: string): string {
    return this.labels[id] ?? id.replace(/[_-]+/g, " ");
  }

  async getStatus(): Promise<CamerasStatusSnapshot> {
    try {
      const res = await this.fetchImpl(`${this.gatewayUrl}/api/streams`, {
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      });
      if (!res.ok) {
        return {
          available: false,
          gatewayError: `Không kết nối được camera gateway (HTTP ${res.status})`,
          cameras: [],
        };
      }
      const raw = (await res.json()) as unknown;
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
        cameras.push({
          id,
          name: this.formatLabel(id),
          online: true,
          activeViewers,
          codecs,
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

  getStreamWsUrl(cameraId: string): string {
    if (!isValidCameraId(cameraId)) {
      throw new Error(`Invalid camera id: ${cameraId}`);
    }
    const wsBase = this.gatewayUrl.replace(/^http/i, "ws");
    return `${wsBase}/api/ws?src=${encodeURIComponent(cameraId)}`;
  }
}
