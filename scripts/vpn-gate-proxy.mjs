#!/usr/bin/env node
/**
 * Lightweight zero-dependency dual-protocol Egress Proxy (SOCKS5h + HTTP CONNECT)
 * designed to run locally on a residential host and be exposed to the VPS Hub
 * exclusively over an SSH reverse tunnel (`ssh -R 127.0.0.1:10808:127.0.0.1:10808 vps`).
 *
 * Env vars:
 *   VPN_GATE_HOST          Bind address (default: 127.0.0.1)
 *   VPN_GATE_PORT          Bind port (default: 10808)
 *   VPN_GATE_USER          Optional username (requires VPN_GATE_PASS)
 *   VPN_GATE_PASS          Optional password
 *   VPN_GATE_IDLE_MS       Socket idle timeout in ms (default: 180000)
 *   VPN_GATE_ALLOW_PRIVATE Set to "1" to allow private/loopback targets (default: blocked)
 */
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";

const BIND_HOST = process.env.VPN_GATE_HOST?.trim() || "127.0.0.1";
const BIND_PORT = Number(process.env.VPN_GATE_PORT || 10808);
const AUTH_USER = process.env.VPN_GATE_USER?.trim() || "";
const AUTH_PASS = process.env.VPN_GATE_PASS?.trim() || "";
const REQUIRE_AUTH = Boolean(AUTH_USER);
const IDLE_TIMEOUT_MS = Number(process.env.VPN_GATE_IDLE_MS || 180_000);
const ALLOW_PRIVATE = process.env.VPN_GATE_ALLOW_PRIVATE === "1";

function safeEquals(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:")) return true;
    if (lower.startsWith("::ffff:")) {
      return isPrivateIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

async function resolveAndValidateTarget(host) {
  if (ALLOW_PRIVATE) return host;
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(`Blocked private/loopback target IP: ${host}`);
    }
    return host;
  }
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) {
    throw new Error(`Blocked local target hostname: ${host}`);
  }
  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${host}`);
  }
  for (const r of records) {
    if (isPrivateIp(r.address)) {
      throw new Error(`Blocked private/loopback resolved IP (${r.address}) for ${host}`);
    }
  }
  return records[0].address;
}

function createBufferedReader(sock, initialChunk) {
  let buf = initialChunk && initialChunk.length > 0 ? Buffer.from(initialChunk) : Buffer.alloc(0);
  let waiting = null;
  let closed = false;

  const onData = (chunk) => {
    buf = buf.length > 0 ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    if (waiting && buf.length >= waiting.count) {
      const w = waiting;
      waiting = null;
      const out = buf.subarray(0, w.count);
      buf = buf.subarray(w.count);
      w.resolve(out);
    }
  };
  const onEnd = () => {
    closed = true;
    if (waiting) {
      const w = waiting;
      waiting = null;
      w.reject(new Error("Client closed during handshake"));
    }
  };
  sock.on("data", onData);
  sock.once("close", onEnd);
  sock.once("error", onEnd);

  return {
    readExact(count) {
      if (buf.length >= count) {
        const out = buf.subarray(0, count);
        buf = buf.subarray(count);
        return Promise.resolve(out);
      }
      if (closed) return Promise.reject(new Error("Client closed during handshake"));
      return new Promise((resolve, reject) => {
        waiting = { count, resolve, reject };
      });
    },
    detach() {
      sock.off("data", onData);
      sock.off("close", onEnd);
      sock.off("error", onEnd);
      return buf;
    },
  };
}

function bridgeSockets(clientSock, upstreamSock, leftoverClientData) {
  clientSock.setTimeout(IDLE_TIMEOUT_MS);
  upstreamSock.setTimeout(IDLE_TIMEOUT_MS);

  const closeBoth = () => {
    if (!clientSock.destroyed) clientSock.destroy();
    if (!upstreamSock.destroyed) upstreamSock.destroy();
  };
  clientSock.once("timeout", closeBoth);
  upstreamSock.once("timeout", closeBoth);
  clientSock.once("error", closeBoth);
  upstreamSock.once("error", closeBoth);

  if (leftoverClientData && leftoverClientData.length > 0) {
    upstreamSock.write(leftoverClientData);
  }
  clientSock.pipe(upstreamSock);
  upstreamSock.pipe(clientSock);
}

async function handleSocks5(clientSock, firstChunk) {
  const reader = createBufferedReader(clientSock, firstChunk);
  try {
    const verN = await reader.readExact(2);
    if (verN[0] !== 0x05) {
      clientSock.destroy();
      return;
    }
    const methods = await reader.readExact(verN[1]);

    if (REQUIRE_AUTH) {
      if (!methods.includes(0x02)) {
        clientSock.end(Buffer.from([0x05, 0xff]));
        return;
      }
      clientSock.write(Buffer.from([0x05, 0x02]));
      const authVer = await reader.readExact(2);
      if (authVer[0] !== 0x01) {
        clientSock.end(Buffer.from([0x01, 0x01]));
        return;
      }
      const user = (await reader.readExact(authVer[1])).toString("utf8");
      const passLen = (await reader.readExact(1))[0];
      const pass = (await reader.readExact(passLen)).toString("utf8");
      if (!safeEquals(user, AUTH_USER) || !safeEquals(pass, AUTH_PASS)) {
        clientSock.end(Buffer.from([0x01, 0x01]));
        return;
      }
      clientSock.write(Buffer.from([0x01, 0x00]));
    } else {
      if (!methods.includes(0x00)) {
        clientSock.end(Buffer.from([0x05, 0xff]));
        return;
      }
      clientSock.write(Buffer.from([0x05, 0x00]));
    }

    const reqHead = await reader.readExact(4);
    if (reqHead[0] !== 0x05 || reqHead[1] !== 0x01) {
      clientSock.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      return;
    }

    const atyp = reqHead[3];
    let targetHost;
    if (atyp === 0x01) {
      const ipBytes = await reader.readExact(4);
      targetHost = [...ipBytes].join(".");
    } else if (atyp === 0x03) {
      const len = (await reader.readExact(1))[0];
      targetHost = (await reader.readExact(len)).toString("utf8");
    } else if (atyp === 0x04) {
      const ipBytes = await reader.readExact(16);
      const groups = [];
      for (let i = 0; i < 16; i += 2) {
        groups.push(ipBytes.readUInt16BE(i).toString(16));
      }
      targetHost = groups.join(":");
    } else {
      clientSock.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      return;
    }

    const portBytes = await reader.readExact(2);
    const targetPort = portBytes.readUInt16BE(0);
    const leftover = reader.detach();

    let resolvedIp;
    try {
      resolvedIp = await resolveAndValidateTarget(targetHost);
    } catch {
      clientSock.end(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      return;
    }

    const upstream = net.createConnection({ host: resolvedIp, port: targetPort });
    upstream.once("connect", () => {
      clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      bridgeSockets(clientSock, upstream, leftover);
    });
    upstream.once("error", () => {
      if (!clientSock.destroyed) {
        clientSock.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      }
    });
  } catch {
    reader.detach();
    clientSock.destroy();
  }
}

async function handleHttpConnect(clientSock, firstChunk) {
  let rawBuf = Buffer.from(firstChunk);
  const readHeaders = () =>
    new Promise((resolve, reject) => {
      const check = () => {
        const idx = rawBuf.indexOf("\r\n\r\n");
        if (idx !== -1) {
          cleanup();
          resolve({
            headerText: rawBuf.subarray(0, idx).toString("latin1"),
            leftover: rawBuf.subarray(idx + 4),
          });
          return true;
        }
        if (rawBuf.length > 16_384) {
          cleanup();
          reject(new Error("HTTP CONNECT header too large"));
          return true;
        }
        return false;
      };
      const onData = (c) => {
        rawBuf = Buffer.concat([rawBuf, c]);
        check();
      };
      const onErr = () => {
        cleanup();
        reject(new Error("Client closed during HTTP CONNECT"));
      };
      const cleanup = () => {
        clientSock.off("data", onData);
        clientSock.off("close", onErr);
        clientSock.off("error", onErr);
      };
      if (!check()) {
        clientSock.on("data", onData);
        clientSock.once("close", onErr);
        clientSock.once("error", onErr);
      }
    });

  try {
    const { headerText, leftover } = await readHeaders();
    const lines = headerText.split("\r\n");
    const reqLine = lines[0] || "";
    const match = /^CONNECT\s+([^:\s]+|\[[^\]]+\]):(\d+)\s+HTTP\/1\.[01]$/i.exec(reqLine);
    if (!match) {
      clientSock.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
      return;
    }

    if (REQUIRE_AUTH) {
      const authLine = lines.find((l) => /^proxy-authorization:\s*basic\s+/i.test(l));
      const b64 = authLine ? authLine.replace(/^proxy-authorization:\s*basic\s+/i, "").trim() : "";
      const decoded = b64 ? Buffer.from(b64, "base64").toString("utf8") : "";
      const colon = decoded.indexOf(":");
      const user = colon >= 0 ? decoded.slice(0, colon) : "";
      const pass = colon >= 0 ? decoded.slice(colon + 1) : "";
      if (!safeEquals(user, AUTH_USER) || !safeEquals(pass, AUTH_PASS)) {
        clientSock.end(
          'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="vpn-gate"\r\nConnection: close\r\n\r\n',
        );
        return;
      }
    }

    const targetHost = match[1].replace(/^\[|\]$/g, "");
    const targetPort = Number(match[2]);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      clientSock.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }

    let resolvedIp;
    try {
      resolvedIp = await resolveAndValidateTarget(targetHost);
    } catch {
      clientSock.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }

    const upstream = net.createConnection({ host: resolvedIp, port: targetPort });
    upstream.once("connect", () => {
      clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      bridgeSockets(clientSock, upstream, leftover);
    });
    upstream.once("error", () => {
      if (!clientSock.destroyed) {
        clientSock.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
    });
  } catch {
    clientSock.destroy();
  }
}

export function createVpnGateServer() {
  return net.createServer((clientSock) => {
    clientSock.setTimeout(15_000);
    clientSock.once("timeout", () => clientSock.destroy());
    clientSock.once("error", () => clientSock.destroy());
    clientSock.once("data", (firstChunk) => {
      clientSock.setTimeout(0);
      if (!firstChunk || firstChunk.length === 0) {
        clientSock.destroy();
        return;
      }
      if (firstChunk[0] === 0x05) {
        void handleSocks5(clientSock, firstChunk);
      } else {
        void handleHttpConnect(clientSock, firstChunk);
      }
    });
  });
}

const isMain = process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url;
if (isMain) {
  const server = createVpnGateServer();
  server.listen(BIND_PORT, BIND_HOST, () => {
    console.log(
      `[vpn-gate-proxy] Listening on ${BIND_HOST}:${BIND_PORT} (SOCKS5h + HTTP CONNECT, auth=${REQUIRE_AUTH ? "required" : "none"}, privateTargets=${ALLOW_PRIVATE ? "allowed" : "blocked"})`,
    );
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
