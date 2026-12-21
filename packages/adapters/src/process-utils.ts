import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import type { AttachedContext } from "@studio/protocol";

const execFileAsync = promisify(execFile);

export function findBinary(name: string): string | undefined {
  if (path.isAbsolute(name)) {
    return fs.existsSync(name) ? name : undefined;
  }

  const extraDirs = [
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const envDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([...envDirs, ...extraDirs])];

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return undefined;
}

// Enabled by the Linux Hub at boot. Compat adapters never call this launcher.
let nativeHubPort: number | undefined;
export function enableNativeVpnIsolation(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Hub port");
  nativeHubPort = port;
}

export function nativeCommand(binary: string, args: string[], env?: NodeJS.ProcessEnv): [string, string[]] {
  if (!nativeHubPort) return [binary, args];
  const gate = parseEgressProxyUrl(env?.ALL_PROXY ?? "");
  if (gate.host !== "127.0.0.1" || gate.port === nativeHubPort) {
    throw new Error("Native VPN requires a separate 127.0.0.1 tunnel");
  }
  const launcher = fileURLToPath(new URL("../../../scripts/native-vpn.py", import.meta.url));
  return ["/usr/bin/python3", ["-I", launcher, String(gate.port), String(nativeHubPort), binary, ...args]];
}

export async function getBinaryVersion(binaryPath: string, nativeProxy?: () => { url: string }): Promise<string | undefined> {
  try {
    const env = nativeProxy ? { ...process.env, ...buildEgressProxyEnv(nativeProxy().url) } : undefined;
    const command: [string, string[]] = env
      ? nativeCommand(binaryPath, ["--version"], env)
      : [binaryPath, ["--version"]];
    const { stdout } = await execFileAsync(...command, {
      env,
      timeout: 3000,
    });
    return stdout.trim().split("\n")[0];
  } catch {
    return undefined;
  }
}

export function killProcessTree(child: ChildProcess, graceMs = 1500): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;

  const tryKill = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // already dead
      }
    }
  };

  tryKill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      tryKill("SIGKILL");
    }
  }, graceMs);
  timer.unref();
}

export function formatPromptWithContext(
  prompt: string,
  attachedContext?: AttachedContext[],
  options?: { nativeImages?: boolean; remoteNode?: boolean },
): string {
  if (!attachedContext || attachedContext.length === 0) return prompt;

  const blocks = attachedContext.map((ctx) => {
    if (ctx.kind === "upload") {
      const displayName = ctx.name || path.basename(ctx.path);
      const isImage = ctx.mimeType?.startsWith("image/");
      if (options?.remoteNode) {
        const storedName = path.basename(ctx.path);
        if (ctx.selection) {
          return `[Uploaded file: ${displayName} (attachment: ${storedName})]\n\`\`\`\n${ctx.selection}\n\`\`\``;
        }
        if (isImage && options?.nativeImages) {
          return `[Uploaded image: ${displayName} (${ctx.mimeType}, attachment: ${storedName}) — attached natively to this message; use node_push_attachment if you need to transfer this file to the remote node.]`;
        }
        return `[Uploaded ${isImage ? "image" : "file"}: ${displayName} (${ctx.mimeType ?? "application/octet-stream"}, attachment: ${storedName}) — stored on hub; use node_push_attachment to transfer it to the remote node.]`;
      }
      if (ctx.selection) {
        return `[Uploaded file: ${displayName}]\n\`\`\`\n${ctx.selection}\n\`\`\``;
      }
      if (isImage && options?.nativeImages) {
        return `[Uploaded image: ${displayName} (${ctx.mimeType}) — attached natively to this message; it is already visible to you.]`;
      }
      return `[Uploaded ${isImage ? "image" : "file"}: ${displayName} (${ctx.mimeType ?? "application/octet-stream"}) — absolute path on disk: ${ctx.path}. Inspect this file directly using your Read/file tool.]`;
    }

    const range =
      ctx.startLine && ctx.endLine ? ` (lines ${ctx.startLine}-${ctx.endLine})` : "";
    if (ctx.selection) {
      return `[Attached file: ${ctx.path}${range}]\n\`\`\`\n${ctx.selection}\n\`\`\``;
    }
    return `[Active file in editor: ${ctx.path}]`;
  });

  return `${blocks.join("\n\n")}\n\n${prompt}`;
}

export class LineBuffer {
  private buffer = "";
  private readonly maxLineBytes: number;

  constructor(maxLineBytes = 4 * 1024 * 1024) {
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: string, onLine: (line: string) => void): void {
    this.buffer += chunk;
    if (this.buffer.length > this.maxLineBytes) {
      const truncated = this.buffer.slice(0, this.maxLineBytes);
      this.buffer = "";
      onLine(truncated);
      return;
    }

    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (line.length > 0) onLine(line);
      idx = this.buffer.indexOf("\n");
    }
  }

  flush(onLine: (line: string) => void): void {
    const trimmed = this.buffer.trim();
    this.buffer = "";
    if (trimmed.length > 0) onLine(trimmed);
  }
}

export class RingBuffer {
  private buf = "";
  private readonly maxChars: number;

  constructor(maxChars = 8192) {
    this.maxChars = maxChars;
  }

  push(chunk: string): void {
    this.buf += chunk;
    if (this.buf.length > this.maxChars) {
      this.buf = this.buf.slice(-this.maxChars);
    }
  }

  toString(): string {
    return this.buf.trim();
  }
}

export type EgressProxyProtocol = "http:" | "https:" | "socks5:" | "socks5h:";

export interface ParsedEgressProxyUrl {
  /** Normalized URL (upgrades `socks5://` to `socks5h://` to prevent VPS DNS leaks). */
  url: string;
  protocol: EgressProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const SUPPORTED_PROXY_PROTOCOLS = new Set<string>(["http:", "https:", "socks5:", "socks5h:"]);
const DEFAULT_NO_PROXY = "127.0.0.1,localhost,::1";

export function parseEgressProxyUrl(raw: string): ParsedEgressProxyUrl {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Egress proxy URL is empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid egress proxy URL. Expected http://, https://, or socks5h://host:port");
  }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported egress proxy protocol "${parsed.protocol}". Use http://, https://, or socks5h://.`,
    );
  }
  const host = parsed.hostname;
  if (!host) {
    throw new Error("Egress proxy URL must include a hostname.");
  }
  const defaultPort =
    parsed.protocol === "https:"
      ? 443
      : parsed.protocol === "http:"
        ? 80
        : 1080;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid egress proxy port: ${parsed.port}`);
  }

  // Upgrade socks5:// -> socks5h:// so DNS resolution happens at the exit gate, not on VPS.
  const normalizedProtocol: EgressProxyProtocol =
    parsed.protocol === "socks5:" ? "socks5h:" : (parsed.protocol as EgressProxyProtocol);
  const normalized = new URL(parsed.toString());
  if (parsed.protocol === "socks5:") {
    normalized.protocol = "socks5h:";
  }

  return {
    url: normalized.toString().replace(/\/$/, ""),
    protocol: normalizedProtocol,
    host,
    port,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
  };
}

export function redactProxyUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = parseEgressProxyUrl(trimmed);
    const auth = parsed.username
      ? `${encodeURIComponent(parsed.username)}${parsed.password ? ":****" : ""}@`
      : "";
    const hostPart = parsed.host.includes(":") ? `[${parsed.host}]` : parsed.host;
    return `${parsed.protocol}//${auth}${hostPart}:${parsed.port}`;
  } catch {
    return "***";
  }
}

export function buildEgressProxyEnv(proxyUrl?: string | null): Record<string, string> {
  const trimmed = proxyUrl?.trim();
  if (!trimmed) return {};
  const parsed = parseEgressProxyUrl(trimmed);
  return {
    HTTP_PROXY: parsed.url,
    HTTPS_PROXY: parsed.url,
    ALL_PROXY: parsed.url,
    http_proxy: parsed.url,
    https_proxy: parsed.url,
    all_proxy: parsed.url,
    NO_PROXY: DEFAULT_NO_PROXY,
    no_proxy: DEFAULT_NO_PROXY,
  };
}

export async function assertEgressProxyReady(opts: {
  proxyUrl?: string | null;
  required?: boolean;
  timeoutMs?: number;
}): Promise<ParsedEgressProxyUrl | null> {
  const trimmed = opts.proxyUrl?.trim() ?? "";
  if (!trimmed) {
    if (opts.required) {
      throw new Error(
        "Egress Proxy (VPN Gate) đang bật chế độ fail-closed nhưng chưa cấu hình URL. Mở Settings → Runtime hoặc đặt STUDIO_EGRESS_PROXY_URL.",
      );
    }
    return null;
  }

  const parsed = parseEgressProxyUrl(trimmed);
  const timeoutMs = opts.timeoutMs ?? 2500;

  await new Promise<void>((resolve, reject) => {
    const sock = net.createConnection({ host: parsed.host, port: parsed.port });
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      sock.destroy();
      if (err) reject(err);
      else resolve();
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish());
    sock.once("timeout", () =>
      finish(
        new Error(
          `Egress Proxy (VPN Gate) tại ${parsed.host}:${parsed.port} không phản hồi sau ${timeoutMs}ms — từ chối fallback ra IP VPS.`,
        ),
      ),
    );
    sock.once("error", (err) =>
      finish(
        new Error(
          `Egress Proxy (VPN Gate) tại ${parsed.host}:${parsed.port} không kết nối được (${err.message}) — từ chối fallback ra IP VPS.`,
        ),
      ),
    );
  });

  return parsed;
}

export interface EgressProxyProbeResult {
  ok: boolean;
  maskedUrl: string | null;
  egressIp?: string;
  country?: string;
  colo?: string;
  latencyMs: number;
  error?: string;
}

function readExactBytes(
  sock: net.Socket,
  count: number,
  timeoutMs: number,
  carry?: Buffer,
): Promise<{ data: Buffer; extra: Buffer }> {
  if (carry && carry.length >= count) {
    return Promise.resolve({
      data: carry.subarray(0, count),
      extra: carry.subarray(count),
    });
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = carry && carry.length > 0 ? [carry] : [];
    let total = carry?.length ?? 0;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out reading proxy handshake"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      sock.off("data", onData);
      sock.off("error", onErr);
      sock.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= count) {
        cleanup();
        const combined = Buffer.concat(chunks);
        resolve({
          data: combined.subarray(0, count),
          extra: combined.subarray(count),
        });
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Proxy connection closed during handshake"));
    };
    sock.on("data", onData);
    sock.once("error", onErr);
    sock.once("close", onClose);
  });
}

function readHttpHeaders(sock: net.Socket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for HTTP CONNECT response"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      sock.off("data", onData);
      sock.off("error", onErr);
      sock.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      raw += chunk.toString("latin1");
      if (raw.includes("\r\n\r\n") || raw.length > 16384) {
        cleanup();
        resolve(raw);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Proxy closed before completing HTTP CONNECT"));
    };
    sock.on("data", onData);
    sock.once("error", onErr);
    sock.once("close", onClose);
  });
}

async function openProxyTunnel(
  proxy: ParsedEgressProxyUrl,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    const s =
      proxy.protocol === "https:"
        ? tls.connect({ host: proxy.host, port: proxy.port, servername: proxy.host })
        : net.createConnection({ host: proxy.host, port: proxy.port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`Timed out connecting to proxy ${proxy.host}:${proxy.port}`));
    }, timeoutMs);
    const onOk = () => {
      clearTimeout(timer);
      s.off("error", onErr);
      resolve(s);
    };
    const onErr = (err: Error) => {
      clearTimeout(timer);
      s.destroy();
      reject(err);
    };
    s.once(proxy.protocol === "https:" ? "secureConnect" : "connect", onOk);
    s.once("error", onErr);
  });

  try {
    if (proxy.protocol === "http:" || proxy.protocol === "https:") {
      const headers = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
      ];
      if (proxy.username !== undefined) {
        const token = Buffer.from(`${proxy.username}:${proxy.password ?? ""}`).toString("base64");
        headers.push(`Proxy-Authorization: Basic ${token}`);
      }
      headers.push("", "");
      sock.write(headers.join("\r\n"));
      const resp = await readHttpHeaders(sock, timeoutMs);
      const statusLine = resp.split("\r\n")[0] ?? "";
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        throw new Error(`Proxy rejected CONNECT: ${statusLine || "empty response"}`);
      }
      return sock;
    }

    // SOCKS5 (RFC 1928) with remote hostname resolution (ATYP=0x03)
    const hasAuth = proxy.username !== undefined;
    sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greeting = await readExactBytes(sock, 2, timeoutMs);
    if (greeting.data[0] !== 0x05 || greeting.data[1] === 0xff) {
      throw new Error("SOCKS5 proxy rejected authentication methods");
    }
    let carry = greeting.extra;
    if (greeting.data[1] === 0x02) {
      const uBuf = Buffer.from(proxy.username ?? "", "utf8");
      const pBuf = Buffer.from(proxy.password ?? "", "utf8");
      const authReq = Buffer.concat([
        Buffer.from([0x01, uBuf.length]),
        uBuf,
        Buffer.from([pBuf.length]),
        pBuf,
      ]);
      sock.write(authReq);
      const authResp = await readExactBytes(sock, 2, timeoutMs, carry);
      carry = authResp.extra;
      if (authResp.data[1] !== 0x00) {
        throw new Error("SOCKS5 proxy authentication failed");
      }
    }

    const hostBuf = Buffer.from(targetHost, "utf8");
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const connectReq = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
      hostBuf,
      portBuf,
    ]);
    sock.write(connectReq);
    const header = await readExactBytes(sock, 4, timeoutMs, carry);
    carry = header.extra;
    if (header.data[0] !== 0x05 || header.data[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed (reply code 0x${(header.data[1] ?? 0).toString(16)})`);
    }
    const atyp = header.data[3];
    let remaining = 0;
    if (atyp === 0x01) {
      remaining = 4 + 2;
    } else if (atyp === 0x04) {
      remaining = 16 + 2;
    } else if (atyp === 0x03) {
      const lenByte = await readExactBytes(sock, 1, timeoutMs, carry);
      carry = lenByte.extra;
      remaining = (lenByte.data[0] ?? 0) + 2;
    } else {
      throw new Error(`SOCKS5 unsupported ATYP: 0x${(atyp ?? 0).toString(16)}`);
    }
    const tail = await readExactBytes(sock, remaining, timeoutMs, carry);
    if (tail.extra.length > 0) {
      sock.unshift(tail.extra);
    }
    return sock;
  } catch (err) {
    sock.destroy();
    throw err;
  }
}

export async function probeEgressProxy(
  proxyUrl: string,
  opts?: { timeoutMs?: number; targetHost?: string; targetPort?: number; targetPath?: string; useTls?: boolean },
): Promise<EgressProxyProbeResult> {
  const startedAt = Date.now();
  const maskedUrl = redactProxyUrl(proxyUrl);
  const timeoutMs = opts?.timeoutMs ?? 8000;
  const targetHost = opts?.targetHost ?? "cloudflare.com";
  const targetPort = opts?.targetPort ?? 443;
  const targetPath = opts?.targetPath ?? "/cdn-cgi/trace";
  const useTls = opts?.useTls ?? true;

  try {
    const parsed = parseEgressProxyUrl(proxyUrl);
    const tunnel = await openProxyTunnel(parsed, targetHost, targetPort, timeoutMs);

    const body = await new Promise<string>((resolve, reject) => {
      const stream: net.Socket | tls.TLSSocket = useTls
        ? tls.connect({
            socket: tunnel,
            ...(net.isIP(targetHost) ? {} : { servername: targetHost }),
          })
        : tunnel;
      const chunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stream.destroy();
        reject(new Error(`Timed out probing ${targetHost}${targetPath} via proxy`));
      }, timeoutMs);

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stream.destroy();
        if (err) reject(err);
        else resolve(Buffer.concat(chunks).toString("utf8"));
      };

      const sendReq = () => {
        stream.write(
          `GET ${targetPath} HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: token-studio-egress-probe/1.0\r\nConnection: close\r\n\r\n`,
        );
      };

      if (useTls) {
        stream.once("secureConnect", sendReq);
      } else {
        sendReq();
      }
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.once("end", () => finish());
      stream.once("error", (err) => finish(err));
    });

    const splitIdx = body.indexOf("\r\n\r\n");
    const responseBody = splitIdx >= 0 ? body.slice(splitIdx + 4) : body;
    const fields: Record<string, string> = {};
    for (const line of responseBody.split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq > 0) {
        fields[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
      }
    }

    return {
      ok: true,
      maskedUrl,
      ...(fields.ip ? { egressIp: fields.ip } : {}),
      ...(fields.loc ? { country: fields.loc } : {}),
      ...(fields.colo ? { colo: fields.colo } : {}),
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (err) {
    return {
      ok: false,
      maskedUrl,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
