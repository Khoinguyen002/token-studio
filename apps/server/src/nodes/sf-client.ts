import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type {
  CreateWakeRelayResult,
  FleetHubInfo,
  FleetJoinTokenResult,
  NodePowerAction,
  NodePowerResult,
  NodePowerState,
  NodeUnlockKeyringResult,
  NodeUpdateResult,
  NodeWolConfig,
  RemoteNodeSummary,
  WakeRelaySummary,
} from "@studio/protocol";
import WebSocket from "ws";
import {
  assertSafeNodeId,
  NodeAbortedError,
  NodeOfflineError,
  nodePathError,
  NodeTimeoutError,
  SfHubError,
} from "./paths.js";

const FS_FRAME_REQUEST = 0x10;
const FS_FRAME_RESPONSE = 0x11;
const MAX_FS_FRAME_BYTES = 8 * 1024 * 1024;

const EXEC_FRAME_START = 0x00;
const EXEC_FRAME_STDIN = 0x01;
const EXEC_FRAME_EOF = 0x02;
const EXEC_FRAME_STDOUT = 0x03;
const EXEC_FRAME_STDERR = 0x04;
const EXEC_FRAME_EXIT = 0x05;
const EXEC_FRAME_CANCEL = 0x06;
const MAX_EXEC_FRAME_BYTES = 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
const EXEC_STREAM_KEEPALIVE_MS = 25_000;

export interface SfExecStream {
  readonly closed: boolean;
  writeStdin(data: string | Buffer): void;
  closeStdin(): void;
  cancel(): void;
}

export interface SfExecStreamCallbacks {
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  onExit?: (exitCode: number, error?: string) => void;
  onError?: (err: Error) => void;
}

const DEFAULT_REST_TIMEOUT_MS = 10_000;
const WS_CONNECT_TIMEOUT_MS = 12_000;
const OUTBOUND_CHUNK_BYTES = 512 * 1024;

export interface SfClientConfig {
  url: string;
  token: string;
  publicUrl?: string;
  cfClientId?: string;
  cfClientSecret?: string;
}

export interface SfFsRequest {
  id: string;
  op: "list" | "tree" | "glob" | "grep" | "read" | "write" | "mkdir" | "delete";
  path?: string;
  pattern?: string;
  glob?: string;
  case_sensitive?: boolean;
  regex?: boolean;
  max_depth?: number;
  max_results?: number;
  content_b64?: string;
  allow_binary?: boolean;
}

export interface SfFsEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size: number;
  mtime_ms: number;
}

export interface SfFsGrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface SfFsResponse {
  id: string;
  ok: boolean;
  error?: string;
  entries?: SfFsEntry[];
  matches?: string[];
  grep?: SfFsGrepMatch[];
  truncated?: boolean;
  content_b64?: string;
  size?: number;
  mtime_ms?: number;
}

interface RawNodeWol {
  mac?: string;
  broadcast_ip?: string;
  port?: number;
  wake_relay_id?: string;
}

interface RawNodeInfo {
  node_id: string;
  name?: string;
  custom_name?: boolean;
  version?: string;
  hostname?: string;
  os?: string;
  arch?: string;
  ssh_user?: string;
  ssh_port?: number;
  local_ips?: string[];
  mac_addrs?: string[];
  broadcast_ip?: string;
  power_state?: NodePowerState;
  online?: boolean;
  is_vps?: boolean;
  wol?: RawNodeWol | null;
  keyring_locked?: boolean | null;
  keyring_unlock_pending?: boolean;
  keyring_unlock_error?: string;
  connected_at?: string;
  last_seen?: string;
}

interface RawWakeRelaySummary {
  id: string;
  name: string;
  online?: boolean;
  firmware_version?: string;
  created_at?: string;
  last_seen_at?: string | null;
}

function parseIsoMs(raw?: string | null): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return ms;
}

function mapNodeInfo(raw: RawNodeInfo): RemoteNodeSummary {
  const os = raw.os?.trim() || null;
  const arch = raw.arch?.trim() || null;
  const platform = os && arch ? `${os}/${arch}` : os;
  const online = Boolean(raw.online);
  const powerState: NodePowerState = raw.power_state || (online ? "active" : "offline");

  let wol: NodeWolConfig | null = null;
  if (raw.wol && (raw.wol.mac || raw.wol.wake_relay_id)) {
    wol = {
      mac: raw.wol.mac ?? "",
      broadcastIp: raw.wol.broadcast_ip || undefined,
      port: raw.wol.port && raw.wol.port > 0 ? raw.wol.port : undefined,
      wakeRelayId: raw.wol.wake_relay_id ?? "",
    };
  }

  return {
    id: raw.node_id,
    name: raw.name?.trim() || raw.node_id,
    customName: raw.custom_name,
    version: raw.version?.trim() || null,
    hostname: raw.hostname?.trim() || null,
    os,
    arch,
    platform,
    sshUser: raw.ssh_user?.trim() || null,
    sshPort: typeof raw.ssh_port === "number" && raw.ssh_port > 0 ? raw.ssh_port : null,
    localIps: Array.isArray(raw.local_ips) ? raw.local_ips : undefined,
    macAddrs: Array.isArray(raw.mac_addrs) ? raw.mac_addrs : undefined,
    broadcastIp: raw.broadcast_ip?.trim() || null,
    powerState,
    online,
    isVps: Boolean(raw.is_vps),
    wol,
    keyringLocked: typeof raw.keyring_locked === "boolean" ? raw.keyring_locked : null,
    keyringUnlockPending: Boolean(raw.keyring_unlock_pending),
    keyringUnlockError: raw.keyring_unlock_error?.trim() || null,
    connectedAt: parseIsoMs(raw.connected_at),
    lastSeenAt: parseIsoMs(raw.last_seen),
  };
}

function mapWakeRelay(raw: RawWakeRelaySummary): WakeRelaySummary {
  return {
    id: raw.id,
    name: raw.name,
    online: Boolean(raw.online),
    firmwareVersion: raw.firmware_version?.trim() || null,
    createdAt: parseIsoMs(raw.created_at) ?? Date.now(),
    lastSeenAt: parseIsoMs(raw.last_seen_at),
  };
}

function encodeFrame(frameType: number, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = frameType & 0xff;
  out.writeUInt32BE(payload.length, 1);
  if (payload.length > 0) {
    payload.copy(out, 5);
  }
  return out;
}

class FrameBuffer {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk]);
  }

  drain(maxFrameBytes: number): Array<{ type: number; payload: Buffer }> {
    const frames: Array<{ type: number; payload: Buffer }> = [];
    while (this.buf.length >= 5) {
      const len = this.buf.readUInt32BE(1);
      if (len > maxFrameBytes) {
        throw new SfHubError(`Stream frame payload too large (${len} bytes)`, 502);
      }
      if (this.buf.length < 5 + len) {
        break;
      }
      const frameType = this.buf[0]!;
      const payload = len > 0 ? Buffer.from(this.buf.subarray(5, 5 + len)) : Buffer.alloc(0);
      this.buf = this.buf.subarray(5 + len);
      frames.push({ type: frameType, payload });
    }
    return frames;
  }
}

function toBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function sendBinaryChunks(ws: WebSocket, data: Buffer): void {
  if (data.length <= OUTBOUND_CHUNK_BYTES) {
    ws.send(data, { binary: true });
    return;
  }
  for (let offset = 0; offset < data.length; offset += OUTBOUND_CHUNK_BYTES) {
    ws.send(data.subarray(offset, Math.min(offset + OUTBOUND_CHUNK_BYTES, data.length)), {
      binary: true,
    });
  }
}

function toWsBase(httpUrl: string): string {
  return httpUrl.replace(/^http(s?):\/\//i, "ws$1://").replace(/\/+$/, "");
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return (
      u.hostname === "127.0.0.1" ||
      u.hostname === "localhost" ||
      u.hostname === "::1" ||
      u.hostname === "[::1]"
    );
  } catch {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(rawUrl);
  }
}

function readUnexpectedResponse(
  res: IncomingMessage,
  op: string,
  timeoutMs: number,
): Promise<Error> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const status = res.statusCode ?? 502;
      const body = Buffer.concat(chunks).toString("utf8").trim();
      let msg = body;
      if (body.startsWith("{")) {
        try {
          const parsed = JSON.parse(body) as { error?: string };
          if (parsed.error) msg = parsed.error;
        } catch {
          // keep plain text
        }
      }
      if (status === 503 || /offline/i.test(msg)) {
        resolve(new NodeOfflineError(msg || undefined));
        return;
      }
      if (status === 504) {
        resolve(new NodeTimeoutError(op, timeoutMs));
        return;
      }
      resolve(new SfHubError(msg || `sf hub rejected ${op} (HTTP ${status})`, status));
    };
    const timer = setTimeout(finish, 1000);
    timer.unref?.();
    res.on("data", (chunk: Buffer) => {
      if (total < 4096) {
        chunks.push(Buffer.from(chunk));
        total += chunk.length;
      }
    });
    res.on("end", finish);
    res.on("error", finish);
  });
}

/**
 * Bridge client for `ssh-fleet` (`sf hub`), acting as the single Source of Truth
 * for remote machine registration, power/Wake-on-LAN control, ESP32 relays,
 * file operations (/tunnel/client-fs), one-shot commands (/tunnel/client-exec),
 * and interactive remote shells (/tunnel/client-shell).
 */
function escapeDoubleQuotedShell(val: string): string {
  return val.replace(/([\\"$`])/g, "\\$1");
}

function escapeDoubleQuotedPowerShell(val: string): string {
  return val.replace(/([`"$])/g, "`$1");
}

export class SfClient {
  readonly url: string;
  private readonly token: string;
  readonly publicUrl: string;
  private readonly cfClientId: string;
  private readonly cfClientSecret: string;

  constructor(cfg: SfClientConfig) {
    this.url = (cfg.url || "http://127.0.0.1:8090").trim().replace(/\/+$/, "");
    this.token = (cfg.token || "").trim();
    this.publicUrl = (cfg.publicUrl || "").trim().replace(/\/+$/, "");
    this.cfClientId = (cfg.cfClientId || "").trim();
    this.cfClientSecret = (cfg.cfClientSecret || "").trim();
  }

  isConfigured(): boolean {
    return Boolean(this.token);
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (this.cfClientId) {
      headers["CF-Access-Client-Id"] = this.cfClientId;
    }
    if (this.cfClientSecret) {
      headers["CF-Access-Client-Secret"] = this.cfClientSecret;
    }
    return headers;
  }

  private wsUrl(pathname: string, params?: Record<string, string>): string {
    const base = `${toWsBase(this.url)}${pathname}`;
    const u = new URL(base);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        u.searchParams.set(k, v);
      }
    }
    return u.toString();
  }

  private async requestJson<T>(
    pathname: string,
    init?: RequestInit & { timeoutMs?: number },
  ): Promise<T> {
    if (!this.isConfigured()) {
      throw new SfHubError(
        "SF_HUB_TOKEN is not configured on Token Studio server.",
        503,
        "SF_HUB_UNCONFIGURED",
      );
    }
    const timeoutMs = init?.timeoutMs ?? DEFAULT_REST_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const signal = init?.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;

    let res: Response;
    try {
      res = await fetch(`${this.url}${pathname}`, {
        ...init,
        signal,
        headers: this.authHeaders(
          init?.body
            ? { "Content-Type": "application/json", ...(init.headers as Record<string, string>) }
            : (init?.headers as Record<string, string>),
        ),
      });
    } catch (err) {
      clearTimeout(timer);
      if ((err as Error)?.name === "AbortError" && controller.signal.aborted) {
        throw new SfHubError(
          `Timed out reaching sf hub (${this.url}${pathname})`,
          504,
          "SF_HUB_TIMEOUT",
        );
      }
      throw new SfHubError(
        `Cannot reach sf hub at ${this.url}: ${err instanceof Error ? err.message : String(err)}`,
        503,
        "SF_HUB_UNREACHABLE",
      );
    } finally {
      clearTimeout(timer);
    }

    const rawText = await res.text();
    let parsed: (T & { ok?: boolean; error?: string }) | null = null;
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText) as T & { ok?: boolean; error?: string };
      } catch {
        // ignore non-JSON body
      }
    }
    if (!res.ok) {
      const msg =
        parsed?.error?.trim() ||
        rawText.trim() ||
        `sf hub returned HTTP ${res.status} on ${pathname}`;
      throw new SfHubError(msg, res.status);
    }
    return (parsed ?? {}) as T;
  }

  async getHubInfo(): Promise<FleetHubInfo> {
    const cfCredentialsConfigured = Boolean(this.cfClientId && this.cfClientSecret);
    if (!this.isConfigured()) {
      return {
        configured: false,
        reachable: false,
        url: this.url,
        publicUrl: this.publicUrl,
        version: null,
        cfAccessEnabled: false,
        cfCredentialsConfigured,
        esp32RelaysOnline: 0,
        error: "SF_HUB_TOKEN is not configured on Token Studio server.",
      };
    }
    try {
      const data = await this.requestJson<{
        ok?: boolean;
        version?: string;
        public_url?: string;
        cf_access_enabled?: boolean;
        releases_available?: boolean;
        esp32_relays_online?: number;
      }>("/api/v1/hub-info");
      return {
        configured: true,
        reachable: true,
        url: this.url,
        publicUrl: this.publicUrl || data.public_url?.trim() || "",
        version: data.version?.trim() || null,
        cfAccessEnabled: Boolean(data.cf_access_enabled),
        cfCredentialsConfigured,
        releasesAvailable:
          typeof data.releases_available === "boolean" ? data.releases_available : undefined,
        esp32RelaysOnline: Number(data.esp32_relays_online ?? 0),
      };
    } catch (err) {
      return {
        configured: true,
        reachable: false,
        url: this.url,
        publicUrl: this.publicUrl,
        version: null,
        cfAccessEnabled: false,
        cfCredentialsConfigured,
        esp32RelaysOnline: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listNodes(): Promise<{
    nodes: RemoteNodeSummary[];
    wakeRelays: WakeRelaySummary[];
    hubVersion: string | null;
  }> {
    const data = await this.requestJson<{
      ok?: boolean;
      hub_version?: string;
      nodes?: RawNodeInfo[];
      wake_relays?: RawWakeRelaySummary[];
    }>("/api/v1/nodes");
    return {
      nodes: (data.nodes ?? []).map(mapNodeInfo),
      wakeRelays: (data.wake_relays ?? []).map(mapWakeRelay),
      hubVersion: data.hub_version?.trim() || null,
    };
  }

  async getNode(nodeId: string): Promise<RemoteNodeSummary | null> {
    const { nodes } = await this.listNodes();
    return nodes.find((n) => n.id === nodeId) ?? null;
  }

  async createJoinToken(): Promise<FleetJoinTokenResult> {
    const [jt, hubInfo] = await Promise.all([
      this.requestJson<{
        ok?: boolean;
        join_token: string;
        expires_at: string;
        ttl_sec: number;
      }>("/api/v1/join-tokens", { method: "POST" }),
      this.getHubInfo(),
    ]);

    const hubUrl = (this.publicUrl || hubInfo.publicUrl || this.url).replace(/\/+$/, "");
    const cfAccessEnabled = hubInfo.cfAccessEnabled;
    const expiresMs = parseIsoMs(jt.expires_at) ?? Date.now() + (jt.ttl_sec || 300) * 1000;
    const cfCredentialsEmbedded = Boolean(this.cfClientId && this.cfClientSecret);
    const bashCfId = cfCredentialsEmbedded
      ? escapeDoubleQuotedShell(this.cfClientId)
      : "<CF_CLIENT_ID>";
    const bashCfSecret = cfCredentialsEmbedded
      ? escapeDoubleQuotedShell(this.cfClientSecret)
      : "<CF_CLIENT_SECRET>";
    const winCfId = cfCredentialsEmbedded
      ? escapeDoubleQuotedPowerShell(this.cfClientId)
      : "<CF_CLIENT_ID>";
    const winCfSecret = cfCredentialsEmbedded
      ? escapeDoubleQuotedPowerShell(this.cfClientSecret)
      : "<CF_CLIENT_SECRET>";

    // Zero public URLs: both Edge (CF Access Service Token) and Origin (Bearer join token)
    // credentials are supplied via environment variables before loading /dl/install.{sh,ps1}.
    const bashPlaceholderGuard = cfCredentialsEmbedded
      ? ""
      : `case "$SF_CF_CLIENT_ID$SF_CF_CLIENT_SECRET" in *\\<*) echo "Replace <CF_CLIENT_ID> and <CF_CLIENT_SECRET> first" >&2; exit 1;; esac; `;
    const bashCommand =
      `SF_HUB="${hubUrl}" SF_TOKEN="${jt.join_token}" ` +
      `SF_CF_CLIENT_ID="${bashCfId}" SF_CF_CLIENT_SECRET="${bashCfSecret}" ` +
      `bash -c 'set -euo pipefail; ` +
      bashPlaceholderGuard +
      `cf=(); [ -n "$SF_CF_CLIENT_ID" ] && cf+=(-H "CF-Access-Client-Id: $SF_CF_CLIENT_ID" -H "CF-Access-Client-Secret: $SF_CF_CLIENT_SECRET"); ` +
      `curl -fsSL \${cf[@]+"\${cf[@]}"} -H "Authorization: Bearer $SF_TOKEN" "$SF_HUB/dl/install.sh" | bash -s -- join'`;

    const winPlaceholderGuard = cfCredentialsEmbedded
      ? ""
      : `if($env:SF_CF_CLIENT_ID -like "<*" -or $env:SF_CF_CLIENT_SECRET -like "<*"){throw "Replace <CF_CLIENT_ID> and <CF_CLIENT_SECRET> first"}; `;
    const windowsCommand =
      `$env:SF_HUB="${hubUrl}"; $env:SF_TOKEN="${jt.join_token}"; ` +
      `$env:SF_CF_CLIENT_ID="${winCfId}"; $env:SF_CF_CLIENT_SECRET="${winCfSecret}"; ` +
      winPlaceholderGuard +
      `[Net.ServicePointManager]::SecurityProtocol=3072; ` +
      `$h=@{"Authorization"="Bearer $env:SF_TOKEN"}; ` +
      `if($env:SF_CF_CLIENT_ID -and $env:SF_CF_CLIENT_SECRET){$h["CF-Access-Client-Id"]=$env:SF_CF_CLIENT_ID; $h["CF-Access-Client-Secret"]=$env:SF_CF_CLIENT_SECRET}; ` +
      `irm "$env:SF_HUB/dl/install.ps1" -Headers $h | iex`;

    return {
      token: jt.join_token,
      expiresAt: expiresMs,
      ttlSec: Number(jt.ttl_sec || 300),
      hubUrl,
      hubUrlIsLoopback: isLoopbackUrl(hubUrl),
      cfAccessEnabled,
      cfCredentialsEmbedded,
      bashCommand,
      windowsCommand,
    };
  }

  async renameNode(nodeId: string, name: string): Promise<RemoteNodeSummary> {
    const data = await this.requestJson<{ ok?: boolean; node: RawNodeInfo }>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ name }),
      },
    );
    return mapNodeInfo(data.node);
  }

  async deleteNode(nodeId: string): Promise<void> {
    await this.requestJson<{ ok?: boolean }>(`/api/v1/nodes/${encodeURIComponent(nodeId)}`, {
      method: "DELETE",
    });
  }

  async powerNode(
    nodeId: string,
    req: {
      action: NodePowerAction;
      mac?: string;
      broadcastIp?: string;
      relayNodeId?: string;
      keyringPassword?: string;
    },
  ): Promise<NodePowerResult> {
    const body: Record<string, unknown> = { action: req.action };
    if (req.mac) body.mac = req.mac;
    if (req.broadcastIp) body.broadcast_ip = req.broadcastIp;
    if (req.relayNodeId) body.relay_node_id = req.relayNodeId;
    if (req.keyringPassword) body.keyring_password = req.keyringPassword;

    const data = await this.requestJson<{
      ok: boolean;
      node_id: string;
      method?: string;
      power_state?: NodePowerState;
      relays?: string[];
      unlock_queued?: boolean;
      keyring_unlocked?: boolean;
      keyring_error?: string;
      error?: string;
    }>(`/api/v1/nodes/${encodeURIComponent(nodeId)}/power`, {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: 15_000,
    });
    return {
      ok: Boolean(data.ok),
      nodeId: data.node_id || nodeId,
      method: data.method,
      powerState: data.power_state,
      relays: data.relays,
      unlockQueued: data.unlock_queued,
      keyringUnlocked: data.keyring_unlocked,
      keyringError: data.keyring_error,
      error: data.error,
    };
  }

  async updateNodeWol(nodeId: string, wol: NodeWolConfig | null): Promise<RemoteNodeSummary> {
    const payload = {
      wol: wol
        ? {
            mac: wol.mac,
            broadcast_ip: wol.broadcastIp || "",
            port: wol.port ?? 9,
            wake_relay_id: wol.wakeRelayId,
          }
        : null,
    };
    const data = await this.requestJson<{ ok?: boolean; node: RawNodeInfo }>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/wol`,
      {
        method: "PATCH",
        body: JSON.stringify(payload),
      },
    );
    return mapNodeInfo(data.node);
  }

  async unlockKeyring(nodeId: string, password: string): Promise<NodeUnlockKeyringResult> {
    const data = await this.requestJson<{
      ok: boolean;
      node_id: string;
      keyring_locked?: boolean | null;
      error?: string;
    }>(`/api/v1/nodes/${encodeURIComponent(nodeId)}/unlock-keyring`, {
      method: "POST",
      body: JSON.stringify({ password }),
      timeoutMs: 15_000,
    });
    return {
      ok: Boolean(data.ok),
      nodeId: data.node_id || nodeId,
      keyringLocked: data.keyring_locked,
      error: data.error,
    };
  }

  async updateNode(nodeId: string): Promise<NodeUpdateResult> {
    const data = await this.requestJson<{
      ok: boolean;
      node_id: string;
      updated?: boolean;
      version?: string;
      error?: string;
    }>(`/api/v1/nodes/${encodeURIComponent(nodeId)}/update`, {
      method: "POST",
      timeoutMs: 35_000,
    });
    return {
      ok: Boolean(data.ok),
      nodeId: data.node_id || nodeId,
      updated: Boolean(data.updated),
      version: data.version,
      error: data.error,
    };
  }

  async listWakeRelays(): Promise<WakeRelaySummary[]> {
    const data = await this.requestJson<{
      ok?: boolean;
      wake_relays?: RawWakeRelaySummary[];
    }>("/api/v1/wake-relays");
    return (data.wake_relays ?? []).map(mapWakeRelay);
  }

  private async resolveWsPublicBase(): Promise<string> {
    if (this.publicUrl) return toWsBase(this.publicUrl);
    const info = await this.getHubInfo().catch(() => null);
    return toWsBase(info?.publicUrl || this.url);
  }

  async createWakeRelay(name: string): Promise<CreateWakeRelayResult> {
    const data = await this.requestJson<{
      ok?: boolean;
      relay: RawWakeRelaySummary;
      token: string;
      ws_path: string;
    }>("/api/v1/wake-relays", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    const wsBase = await this.resolveWsPublicBase();
    const wsPath = data.ws_path || "/hub/ws/wake";
    return {
      relay: mapWakeRelay(data.relay),
      token: data.token,
      wsPath,
      wsUrl: `${wsBase}${wsPath}`,
    };
  }

  async rotateWakeRelay(id: string): Promise<CreateWakeRelayResult> {
    const data = await this.requestJson<{
      ok?: boolean;
      relay: RawWakeRelaySummary;
      token: string;
      ws_path: string;
    }>(`/api/v1/wake-relays/${encodeURIComponent(id)}/rotate`, {
      method: "POST",
    });
    const wsBase = await this.resolveWsPublicBase();
    const wsPath = data.ws_path || "/hub/ws/wake";
    return {
      relay: mapWakeRelay(data.relay),
      token: data.token,
      wsPath,
      wsUrl: `${wsBase}${wsPath}`,
    };
  }

  async deleteWakeRelay(id: string): Promise<void> {
    await this.requestJson<{ ok?: boolean }>(
      `/api/v1/wake-relays/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }

  async fsRequest(
    nodeId: string,
    req: Omit<SfFsRequest, "id">,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<SfFsResponse> {
    if (!this.isConfigured()) {
      throw new SfHubError(
        "SF_HUB_TOKEN is not configured on Token Studio server.",
        503,
        "SF_HUB_UNCONFIGURED",
      );
    }
    if (signal?.aborted) {
      throw new NodeAbortedError(req.op);
    }

    const reqId = crypto.randomUUID();
    const payload = Buffer.from(JSON.stringify({ id: reqId, ...req }), "utf8");
    const frameBuf = encodeFrame(FS_FRAME_REQUEST, payload);
    const url = this.wsUrl("/tunnel/client-fs", { node_id: nodeId });

    return new Promise<SfFsResponse>((resolve, reject) => {
      // Never pass a subprotocol: ssh-fleet's RFC 6455 handshake does not echo Sec-WebSocket-Protocol.
      const ws = new WebSocket(url, { headers: this.authHeaders() });
      const fb = new FrameBuffer();
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      const finishResolve = (res: SfFsResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.close();
        } catch {
          ws.terminate();
        }
        resolve(res);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(err);
      };

      const onAbort = () => finishReject(new NodeAbortedError(req.op));

      const timer = setTimeout(() => {
        finishReject(new NodeTimeoutError(req.op, timeoutMs));
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      ws.on("unexpected-response", (_reqMsg, resMsg) => {
        void readUnexpectedResponse(resMsg, req.op, timeoutMs).then(finishReject);
      });

      ws.on("open", () => {
        if (settled) return;
        try {
          sendBinaryChunks(ws, frameBuf);
        } catch (err) {
          finishReject(err instanceof Error ? err : new SfHubError(String(err), 502));
        }
      });

      ws.on("message", (rawData) => {
        if (settled) return;
        try {
          fb.push(toBuffer(rawData));
          for (const frame of fb.drain(MAX_FS_FRAME_BYTES)) {
            if (frame.type !== FS_FRAME_RESPONSE) continue;
            const parsed = JSON.parse(frame.payload.toString("utf8")) as SfFsResponse;
            if (!parsed.id || parsed.id === reqId) {
              finishResolve(parsed);
              return;
            }
          }
        } catch (err) {
          finishReject(err instanceof Error ? err : new SfHubError(String(err), 502));
        }
      });

      ws.on("error", (err) => {
        finishReject(
          new SfHubError(
            `FS tunnel error on ${req.op}: ${err instanceof Error ? err.message : String(err)}`,
            502,
          ),
        );
      });

      ws.on("close", () => {
        finishReject(new SfHubError(`FS stream closed before receiving "${req.op}" response`, 502));
      });
    });
  }

  async exec(
    nodeId: string,
    command: string,
    dir = "",
    timeoutMs = 90_000,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number; output: string }> {
    if (!this.isConfigured()) {
      throw new SfHubError(
        "SF_HUB_TOKEN is not configured on Token Studio server.",
        503,
        "SF_HUB_UNCONFIGURED",
      );
    }
    if (signal?.aborted) {
      throw new NodeAbortedError("exec");
    }

    const startPayload = Buffer.from(
      JSON.stringify(dir ? { command, dir } : { command }),
      "utf8",
    );
    const startFrame = encodeFrame(EXEC_FRAME_START, startPayload);
    const eofFrame = encodeFrame(EXEC_FRAME_EOF, Buffer.alloc(0));
    const url = this.wsUrl("/tunnel/client-exec", { node_id: nodeId });

    return new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
      const ws = new WebSocket(url, { headers: this.authHeaders() });
      const fb = new FrameBuffer();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let settled = false;

      const appendChunk = (chunk: Buffer) => {
        if (chunk.length === 0 || truncated) return;
        const remaining = MAX_EXEC_OUTPUT_BYTES - totalBytes;
        if (chunk.length <= remaining) {
          chunks.push(chunk);
          totalBytes += chunk.length;
        } else {
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          chunks.push(Buffer.from("\n[output truncated at 1MB]\n", "utf8"));
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      const finishResolve = (exitCode: number, exitError?: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (exitError) {
          chunks.push(Buffer.from(`${chunks.length > 0 ? "\n" : ""}${exitError}`, "utf8"));
        }
        try {
          ws.close();
        } catch {
          ws.terminate();
        }
        resolve({ exitCode, output: Buffer.concat(chunks).toString("utf8") });
      };

      const sendCancelAndClose = () => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(encodeFrame(EXEC_FRAME_CANCEL, Buffer.alloc(0)), { binary: true }, () => {
              const t = setTimeout(() => {
                try {
                  ws.terminate();
                } catch {
                  // ignore
                }
              }, 100);
              t.unref?.();
            });
            return;
          } catch {
            // fall through to terminate
          }
        }
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      };

      const finishReject = (err: Error, sendCancel: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (sendCancel) {
          sendCancelAndClose();
        } else {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
        reject(err);
      };

      const onAbort = () => finishReject(new NodeAbortedError("exec"), true);

      const timer = setTimeout(() => {
        finishReject(new NodeTimeoutError("exec", timeoutMs), true);
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      ws.on("unexpected-response", (_reqMsg, resMsg) => {
        void readUnexpectedResponse(resMsg, "exec", timeoutMs).then((err) =>
          finishReject(err, false),
        );
      });

      ws.on("open", () => {
        if (settled) return;
        try {
          sendBinaryChunks(ws, startFrame);
          ws.send(eofFrame, { binary: true });
        } catch (err) {
          finishReject(err instanceof Error ? err : new SfHubError(String(err), 502), false);
        }
      });

      ws.on("message", (rawData) => {
        if (settled) return;
        try {
          fb.push(toBuffer(rawData));
          for (const frame of fb.drain(MAX_EXEC_FRAME_BYTES)) {
            if (frame.type === EXEC_FRAME_STDOUT || frame.type === EXEC_FRAME_STDERR) {
              appendChunk(frame.payload);
            } else if (frame.type === EXEC_FRAME_EXIT) {
              const parsed = JSON.parse(frame.payload.toString("utf8")) as {
                code?: number;
                error?: string;
              };
              finishResolve(typeof parsed.code === "number" ? parsed.code : -1, parsed.error);
              return;
            }
          }
        } catch (err) {
          finishReject(err instanceof Error ? err : new SfHubError(String(err), 502), false);
        }
      });

      ws.on("error", (err) => {
        finishReject(
          new SfHubError(
            `Exec tunnel error: ${err instanceof Error ? err.message : String(err)}`,
            502,
          ),
          false,
        );
      });

      ws.on("close", (code, reason) => {
        if (!settled) {
          try {
            for (const frame of fb.drain(MAX_EXEC_FRAME_BYTES)) {
              if (frame.type === EXEC_FRAME_STDOUT || frame.type === EXEC_FRAME_STDERR) {
                appendChunk(frame.payload);
              } else if (frame.type === EXEC_FRAME_EXIT) {
                const parsed = JSON.parse(frame.payload.toString("utf8")) as {
                  code?: number;
                  error?: string;
                };
                finishResolve(typeof parsed.code === "number" ? parsed.code : -1, parsed.error);
                return;
              }
            }
          } catch {
            // fall through to premature close rejection
          }
        }
        const reasonStr = reason && reason.length > 0 ? reason.toString("utf8") : "";
        const partial = Buffer.concat(chunks).toString("utf8").trim();
        const detail = [
          `wsCode=${code}`,
          reasonStr ? `reason=${reasonStr}` : "",
          totalBytes > 0 ? `capturedBytes=${totalBytes}` : "",
          partial ? `tail=${JSON.stringify(partial.slice(-240))}` : "",
        ]
          .filter(Boolean)
          .join(", ");
        finishReject(new SfHubError(`Exec stream closed before command exited (${detail})`, 502), false);
      });
    });
  }

  openExecStream(
    nodeId: string,
    opts: { command: string; dir?: string } & SfExecStreamCallbacks,
  ): Promise<SfExecStream> {
    if (!this.isConfigured()) {
      return Promise.reject(
        new SfHubError(
          "SF_HUB_TOKEN is not configured on Token Studio server.",
          503,
          "SF_HUB_UNCONFIGURED",
        ),
      );
    }
    if (!assertSafeNodeId(nodeId)) {
      return Promise.reject(new SfHubError(`Invalid nodeId: ${nodeId}`, 400));
    }
    const dir = opts.dir ?? "";
    const pathErr = nodePathError(dir, true);
    if (pathErr) {
      return Promise.reject(new SfHubError(pathErr, 400));
    }

    const startPayload = Buffer.from(
      JSON.stringify(dir ? { command: opts.command, dir } : { command: opts.command }),
      "utf8",
    );
    const startFrame = encodeFrame(EXEC_FRAME_START, startPayload);
    const url = this.wsUrl("/tunnel/client-exec", { node_id: nodeId });

    return new Promise<SfExecStream>((resolve, reject) => {
      const ws = new WebSocket(url, { headers: this.authHeaders() });
      const fb = new FrameBuffer();
      let opened = false;
      let finished = false;
      let pingTimer: NodeJS.Timeout | null = null;
      let cancelTimer: NodeJS.Timeout | null = null;

      const cleanupTimers = () => {
        clearTimeout(connectTimer);
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (cancelTimer) {
          clearTimeout(cancelTimer);
          cancelTimer = null;
        }
      };

      const rejectBeforeOpen = (err: Error) => {
        if (opened || finished) return;
        finished = true;
        cleanupTimers();
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(err);
      };

      const finishExit = (exitCode: number, error?: string) => {
        if (finished) return;
        finished = true;
        cleanupTimers();
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
        opts.onExit?.(exitCode, error);
      };

      const finishError = (err: Error) => {
        if (finished) return;
        finished = true;
        cleanupTimers();
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        if (opts.onError) {
          opts.onError(err);
        } else {
          opts.onExit?.(1, err.message);
        }
      };

      const streamHandle: SfExecStream = {
        get closed() {
          return finished || ws.readyState !== WebSocket.OPEN;
        },
        writeStdin(data: string | Buffer) {
          if (finished || ws.readyState !== WebSocket.OPEN) return;
          const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
          if (raw.length === 0) return;
          // Chunk stdin writes to stay comfortably within MaxExecFrameBytes.
          const maxChunk = Math.min(OUTBOUND_CHUNK_BYTES, MAX_EXEC_FRAME_BYTES - 1024);
          for (let offset = 0; offset < raw.length; offset += maxChunk) {
            const slice = raw.subarray(offset, Math.min(offset + maxChunk, raw.length));
            ws.send(encodeFrame(EXEC_FRAME_STDIN, slice), { binary: true });
          }
        },
        closeStdin() {
          if (finished || ws.readyState !== WebSocket.OPEN) return;
          ws.send(encodeFrame(EXEC_FRAME_EOF, Buffer.alloc(0)), { binary: true });
        },
        cancel() {
          if (finished) return;
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(encodeFrame(EXEC_FRAME_CANCEL, Buffer.alloc(0)), { binary: true });
            } catch {
              // fall through to timer
            }
          }
          if (!cancelTimer) {
            cancelTimer = setTimeout(() => {
              finishExit(-1, "Remote exec cancel timed out");
            }, 2000);
            cancelTimer.unref?.();
          }
        },
      };

      const connectTimer = setTimeout(() => {
        rejectBeforeOpen(new NodeTimeoutError("exec", WS_CONNECT_TIMEOUT_MS));
      }, WS_CONNECT_TIMEOUT_MS);
      connectTimer.unref?.();

      ws.on("unexpected-response", (_reqMsg, resMsg) => {
        void readUnexpectedResponse(resMsg, "exec", WS_CONNECT_TIMEOUT_MS).then(rejectBeforeOpen);
      });

      ws.on("open", () => {
        if (finished) return;
        try {
          sendBinaryChunks(ws, startFrame);
          opened = true;
          clearTimeout(connectTimer);
          pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.ping();
              } catch {
                // ignore
              }
            }
          }, EXEC_STREAM_KEEPALIVE_MS);
          pingTimer.unref?.();
          resolve(streamHandle);
        } catch (err) {
          rejectBeforeOpen(err instanceof Error ? err : new SfHubError(String(err), 502));
        }
      });

      ws.on("message", (rawData) => {
        if (finished) return;
        try {
          fb.push(toBuffer(rawData));
          for (const frame of fb.drain(MAX_EXEC_FRAME_BYTES)) {
            if (frame.type === EXEC_FRAME_STDOUT) {
              if (frame.payload.length > 0) opts.onStdout?.(frame.payload);
            } else if (frame.type === EXEC_FRAME_STDERR) {
              if (frame.payload.length > 0) opts.onStderr?.(frame.payload);
            } else if (frame.type === EXEC_FRAME_EXIT) {
              const parsed = JSON.parse(frame.payload.toString("utf8")) as {
                code?: number;
                error?: string;
              };
              finishExit(typeof parsed.code === "number" ? parsed.code : -1, parsed.error);
              return;
            }
          }
        } catch (err) {
          finishError(err instanceof Error ? err : new SfHubError(String(err), 502));
        }
      });

      ws.on("error", (err) => {
        const wrapped = new SfHubError(
          `Exec stream error: ${err instanceof Error ? err.message : String(err)}`,
          502,
        );
        if (!opened) {
          rejectBeforeOpen(wrapped);
        } else {
          finishError(wrapped);
        }
      });

      ws.on("close", () => {
        if (!opened) {
          rejectBeforeOpen(new SfHubError("Exec stream closed before opening", 502));
        } else if (!finished) {
          finishExit(1, "Remote exec stream disconnected unexpectedly");
        }
      });
    });
  }

  openShellStream(
    nodeId: string,
    opts: { cols: number; rows: number; dir?: string },
  ): Promise<WebSocket> {
    if (!this.isConfigured()) {
      return Promise.reject(
        new SfHubError(
          "SF_HUB_TOKEN is not configured on Token Studio server.",
          503,
          "SF_HUB_UNCONFIGURED",
        ),
      );
    }

    const params: Record<string, string> = {
      node_id: nodeId,
      cols: String(Math.max(40, Math.floor(opts.cols || 80))),
      rows: String(Math.max(12, Math.floor(opts.rows || 24))),
    };
    if (opts.dir) {
      params.dir = opts.dir;
    }

    const url = this.wsUrl("/tunnel/client-shell", params);

    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url, { headers: this.authHeaders() });
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("unexpected-response", onUnexpected);
        ws.off("error", onError);
        ws.off("close", onClose);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(err);
      };

      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ws);
      };

      const onUnexpected = (_reqMsg: unknown, resMsg: IncomingMessage) => {
        void readUnexpectedResponse(resMsg, "shell", WS_CONNECT_TIMEOUT_MS).then(fail);
      };

      const onError = (err: Error) => {
        fail(
          new SfHubError(
            `Shell tunnel error: ${err instanceof Error ? err.message : String(err)}`,
            502,
          ),
        );
      };

      const onClose = () => {
        fail(new SfHubError("Shell tunnel closed before opening", 502));
      };

      const timer = setTimeout(() => {
        fail(new NodeTimeoutError("shell", WS_CONNECT_TIMEOUT_MS));
      }, WS_CONNECT_TIMEOUT_MS);
      timer.unref?.();

      ws.on("open", onOpen);
      ws.on("unexpected-response", onUnexpected);
      ws.on("error", onError);
      ws.on("close", onClose);
    });
  }
}
