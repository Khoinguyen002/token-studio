import WebSocket from "ws";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALLOWED_MUSE_HOSTS = new Set(["muse.ai", "www.muse.ai"]);
const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const MAX_CDP_PAYLOAD_BYTES = 48 * 1024 * 1024;
const CHECKPOINT_URL_RE = /^https:\/\/auth\.meta\.com\/checkpoints/i;

export interface CdpTargetInfo {
  id: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpPageConnectionInfo {
  targetId: string;
  url: string;
  title: string;
  browserVersion?: string;
}

export function isAllowedMuseUrl(raw: string | undefined | null): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && ALLOWED_MUSE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isCheckpointUrl(raw: string | undefined | null): boolean {
  if (!raw || typeof raw !== "string") return false;
  return CHECKPOINT_URL_RE.test(raw);
}

export function validateMuseCdpUrl(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new Error("CDP URL không được để trống.");
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("CDP URL không được chứa ký tự điều khiển.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`CDP URL không hợp lệ: "${trimmed}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("CDP URL chỉ hỗ trợ giao thức http:// hoặc https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("CDP URL không được chứa thông tin đăng nhập (user:pass@).");
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `CDP URL bắt buộc trỏ về loopback (127.0.0.1, localhost, ::1), nhận được "${parsed.hostname}".`,
    );
  }
  if (parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== "/")) {
    throw new Error("CDP URL chỉ nên là origin (ví dụ http://127.0.0.1:9225).");
  }
  return parsed.origin;
}

function pinLoopbackHost(parsed: URL): string {
  const host = parsed.hostname.toLowerCase();
  return host === "localhost" ? "127.0.0.1" : parsed.hostname;
}

function toLoopbackConnectUrl(cdpOrigin: string, suffixPath: string): string {
  const parsed = new URL(cdpOrigin);
  parsed.hostname = pinLoopbackHost(parsed);
  parsed.pathname = suffixPath;
  parsed.search = "";
  parsed.hash = "";
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}

function rewriteWsToLoopback(rawWsUrl: string, cdpOrigin: string): string {
  const cdpParsed = new URL(cdpOrigin);
  const wsParsed = new URL(rawWsUrl);
  if (wsParsed.protocol !== "ws:" && wsParsed.protocol !== "wss:") {
    throw new Error(`Invalid CDP WebSocket protocol: ${wsParsed.protocol}`);
  }
  wsParsed.protocol = cdpParsed.protocol === "https:" ? "wss:" : "ws:";
  wsParsed.hostname = pinLoopbackHost(cdpParsed);
  wsParsed.port = cdpParsed.port || (cdpParsed.protocol === "https:" ? "443" : "80");
  wsParsed.username = "";
  wsParsed.password = "";
  return wsParsed.toString();
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs: number): Promise<T> {
  const res = await fetch(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`CDP HTTP ${res.status} at ${url}`);
  }
  return (await res.json()) as T;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class CdpClient {
  readonly cdpUrl: string;
  private readonly defaultTimeoutMs: number;
  private ws: WebSocket | null = null;
  private connected = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private targetId: string | null = null;
  private connectPromise: Promise<CdpPageConnectionInfo> | null = null;
  private connectGen = 0;

  constructor(opts: { cdpUrl: string; timeoutMs?: number }) {
    this.cdpUrl = validateMuseCdpUrl(opts.cdpUrl);
    this.defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  }

  isConnected(): boolean {
    return this.connected && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getTargetId(): string | null {
    return this.targetId;
  }

  async connectToMusePage(opts?: {
    museOrigin?: string;
    attachOnly?: boolean;
  }): Promise<CdpPageConnectionInfo> {
    if (this.connectPromise) {
      return this.connectPromise;
    }
    const gen = ++this.connectGen;
    const promise = this.connectToMusePageInternal(opts, gen).finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null;
      }
    });
    this.connectPromise = promise;
    return promise;
  }

  private async connectToMusePageInternal(
    opts: { museOrigin?: string; attachOnly?: boolean } | undefined,
    gen: number,
  ): Promise<CdpPageConnectionInfo> {
    const museOrigin = (opts?.museOrigin ?? "https://muse.ai").replace(/\/+$/, "");
    const attachOnly = Boolean(opts?.attachOnly);
    if (!isAllowedMuseUrl(`${museOrigin}/`)) {
      throw new Error(`Invalid Muse origin: ${museOrigin}`);
    }

    if (this.isConnected()) {
      const info = await this.evaluate<{ url: string; title: string }>(
        "({ url: location.href, title: document.title })",
      ).catch(() => null);
      if (info && this.targetId && (isAllowedMuseUrl(info.url) || isCheckpointUrl(info.url))) {
        return { targetId: this.targetId, url: info.url, title: info.title };
      }
      await this.close();
      if (this.connectGen !== gen) {
        throw new Error("CDP connection superseded.");
      }
      if (attachOnly) {
        throw new Error("Chưa có tab Muse nào đang mở trên Chrome GUI.");
      }
    }

    const version = await fetchJsonWithTimeout<{ Browser?: string }>(
      toLoopbackConnectUrl(this.cdpUrl, "/json/version"),
      DEFAULT_HTTP_TIMEOUT_MS,
    ).catch(() => null);
    if (this.connectGen !== gen) {
      throw new Error("CDP connection aborted.");
    }
    const targets = await fetchJsonWithTimeout<CdpTargetInfo[]>(
      toLoopbackConnectUrl(this.cdpUrl, "/json/list"),
      DEFAULT_HTTP_TIMEOUT_MS,
    );
    if (this.connectGen !== gen) {
      throw new Error("CDP connection aborted.");
    }
    const pageTargets = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
    const museTarget =
      pageTargets.find((t) => isAllowedMuseUrl(t.url)) ??
      pageTargets.find((t) => isCheckpointUrl(t.url));
    const target = attachOnly ? museTarget : (museTarget ?? pageTargets[0]);
    if (!target || !target.webSocketDebuggerUrl) {
      throw new Error(
        attachOnly
          ? "Chưa có tab Muse nào đang mở trên Chrome GUI."
          : "Không tìm thấy tab trình duyệt nào trên CDP endpoint.",
      );
    }

    const safeWsUrl = rewriteWsToLoopback(target.webSocketDebuggerUrl, this.cdpUrl);
    await this.openSocket(safeWsUrl, gen);
    if (this.connectGen !== gen) {
      await this.close();
      throw new Error("CDP connection aborted.");
    }
    this.targetId = target.id;

    try {
      await this.send("Page.enable");
      await this.send("Runtime.enable");
    } catch (err) {
      await this.close();
      throw err;
    }

    let currentUrl = target.url ?? "";
    let currentTitle = target.title ?? "";
    if (!isAllowedMuseUrl(currentUrl) && !isCheckpointUrl(currentUrl)) {
      if (attachOnly) {
        await this.close();
        throw new Error("Chưa có tab Muse nào đang mở trên Chrome GUI.");
      }
      await this.send("Page.navigate", { url: `${museOrigin}/` });
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (this.connectGen !== gen || !this.isConnected()) {
          throw new Error("CDP connection closed while navigating to Muse.");
        }
        await new Promise((r) => setTimeout(r, 300));
        const info = await this.evaluate<{ url: string; title: string }>(
          "({ url: location.href, title: document.title })",
        ).catch(() => null);
        if (info && (isAllowedMuseUrl(info.url) || isCheckpointUrl(info.url))) {
          currentUrl = info.url;
          currentTitle = info.title;
          break;
        }
      }
      if (!isAllowedMuseUrl(currentUrl) && !isCheckpointUrl(currentUrl)) {
        await this.close();
        throw new Error("Tab Chrome GUI không chuyển được về https://muse.ai/.");
      }
    }

    return {
      targetId: target.id,
      url: currentUrl,
      title: currentTitle,
      browserVersion: version?.Browser,
    };
  }

  private openSocket(wsUrl: string, gen: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        maxPayload: MAX_CDP_PAYLOAD_BYTES,
        handshakeTimeout: DEFAULT_HTTP_TIMEOUT_MS,
        followRedirects: false,
      });
      this.ws = ws;
      this.connected = false;
      let settled = false;

      const onOpen = () => {
        if (settled) return;
        settled = true;
        if (this.ws !== ws || this.connectGen !== gen) {
          this.disposeSocket(ws);
          reject(new Error("CDP WebSocket superseded."));
          return;
        }
        this.connected = true;
        resolve();
      };
      const onError = (err: Error) => {
        if (!settled) {
          settled = true;
          this.handleDisconnect(ws, new Error(`CDP WebSocket error: ${err.message}`));
          this.disposeSocket(ws);
          reject(new Error(`CDP WebSocket error: ${err.message}`));
          return;
        }
        this.handleDisconnect(ws, new Error(`CDP WebSocket error: ${err.message}`));
      };
      const onClose = () => {
        if (!settled) {
          settled = true;
          this.handleDisconnect(ws, new Error("CDP WebSocket closed before open."));
          reject(new Error("CDP WebSocket closed before open."));
          return;
        }
        this.handleDisconnect(ws, new Error("CDP WebSocket disconnected."));
      };
      const onMessage = (data: WebSocket.RawData) => {
        if (this.ws !== ws) return;
        this.handleMessage(data);
      };

      ws.once("open", onOpen);
      ws.on("error", onError);
      ws.on("close", onClose);
      ws.on("message", onMessage);
    });
  }

  private disposeSocket(ws: WebSocket): void {
    ws.removeAllListeners("open");
    ws.removeAllListeners("message");
    ws.removeAllListeners("close");
    ws.removeAllListeners("error");
    ws.on("error", () => {
      // prevent unhandled error events while tearing down closing/connecting socket
    });
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    } catch {
      // ignore close failure
    }
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(`CDP error ${msg.error.code ?? ""}: ${msg.error.message ?? "unknown"}`.trim()),
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      const listeners = this.eventListeners.get(msg.method);
      if (!listeners || listeners.size === 0) return;
      const params = msg.params ?? {};
      for (const fn of [...listeners]) {
        try {
          fn(params);
        } catch {
          // isolate listener errors
        }
      }
    }
  }

  private handleDisconnect(ws: WebSocket, err: Error): void {
    if (this.ws !== ws) return;
    this.connected = false;
    this.ws = null;
    this.targetId = null;
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.isConnected() || !this.ws) {
      throw new Error("CDP client is not connected.");
    }
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.defaultTimeoutMs;
    const payload = JSON.stringify(params ? { id, method, params } : { id, method });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeout}ms: ${method}`));
      }, timeout);
      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });
      this.ws!.send(payload, (sendErr) => {
        if (sendErr) {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(new Error(`CDP send failed (${method}): ${sendErr.message}`));
          }
        }
      });
    });
  }

  async evaluate<T = unknown>(
    expression: string,
    opts?: { awaitPromise?: boolean; timeoutMs?: number },
  ): Promise<T> {
    const res = await this.send<{
      result?: { type?: string; value?: unknown; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: Boolean(opts?.awaitPromise),
      },
      opts?.timeoutMs,
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Runtime.evaluate exception";
      throw new Error(`CDP evaluate failed: ${desc}`);
    }
    return res.result?.value as T;
  }

  onEvent(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      const cur = this.eventListeners.get(method);
      if (!cur) return;
      cur.delete(handler);
      if (cur.size === 0) this.eventListeners.delete(method);
    };
  }

  async close(): Promise<void> {
    this.connectGen += 1;
    this.connectPromise = null;
    const ws = this.ws;
    if (ws) {
      this.handleDisconnect(ws, new Error("CDP client closed."));
      this.disposeSocket(ws);
    }
    this.eventListeners.clear();
  }
}
