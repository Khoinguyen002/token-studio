import crypto from "node:crypto";
import WebSocket from "ws";
import type { LoggerBus } from "../logging/bus.js";

function encodeRemainingLength(len: number): Buffer {
  const bytes: number[] = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    bytes.push(digit);
  } while (x > 0);
  return Buffer.from(bytes);
}

function encodeMqttString(value: string): Buffer {
  const strBuf = Buffer.from(value, "utf8");
  if (strBuf.length > 0xffff) {
    throw new Error(`MQTT UTF-8 string too long (${strBuf.length} bytes)`);
  }
  const lenBuf = Buffer.allocUnsafe(2);
  lenBuf.writeUInt16BE(strBuf.length, 0);
  return Buffer.concat([lenBuf, strBuf]);
}

export function encodeConnect(opts: {
  clientId: string;
  username?: string;
  password?: string;
  keepAliveSec?: number;
  cleanSession?: boolean;
}): Buffer {
  const keepAlive = Math.max(0, Math.min(0xffff, opts.keepAliveSec ?? 60));
  const cleanSession = opts.cleanSession ?? true;
  const hasUser = Boolean(opts.username && opts.username.length > 0);
  const hasPass = hasUser && Boolean(opts.password && opts.password.length > 0);

  let flags = cleanSession ? 0x02 : 0x00;
  if (hasUser) flags |= 0x80;
  if (hasPass) flags |= 0x40;

  const varHeader = Buffer.from([
    0x00,
    0x04,
    0x4d,
    0x51,
    0x54,
    0x54, // "MQTT"
    0x04, // MQTT 3.1.1
    flags,
    (keepAlive >> 8) & 0xff,
    keepAlive & 0xff,
  ]);

  const parts: Buffer[] = [varHeader, encodeMqttString(opts.clientId)];
  if (hasUser && opts.username) parts.push(encodeMqttString(opts.username));
  if (hasPass && opts.password) parts.push(encodeMqttString(opts.password));

  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0x10]), encodeRemainingLength(body.length), body]);
}

export function encodeSubscribe(
  packetId: number,
  topics: Array<{ topic: string; qos?: 0 | 1 }>,
): Buffer {
  const idBuf = Buffer.allocUnsafe(2);
  idBuf.writeUInt16BE(packetId & 0xffff, 0);
  const parts: Buffer[] = [idBuf];
  for (const item of topics) {
    parts.push(encodeMqttString(item.topic), Buffer.from([item.qos ?? 1]));
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0x82]), encodeRemainingLength(body.length), body]);
}

export function encodePublish(opts: {
  topic: string;
  payload: Buffer;
  qos?: 0 | 1;
  retain?: boolean;
  dup?: boolean;
  packetId?: number;
}): Buffer {
  const qos = opts.qos ?? 1;
  const flags =
    (opts.dup ? 0x08 : 0) | ((qos & 0x03) << 1) | (opts.retain ? 0x01 : 0);
  const parts: Buffer[] = [encodeMqttString(opts.topic)];
  if (qos > 0) {
    const idBuf = Buffer.allocUnsafe(2);
    idBuf.writeUInt16BE((opts.packetId ?? 1) & 0xffff, 0);
    parts.push(idBuf);
  }
  parts.push(opts.payload);
  const body = Buffer.concat(parts);
  return Buffer.concat([
    Buffer.from([0x30 | flags]),
    encodeRemainingLength(body.length),
    body,
  ]);
}

export function encodePuback(packetId: number): Buffer {
  return Buffer.from([0x40, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]);
}

export function encodePingreq(): Buffer {
  return Buffer.from([0xc0, 0x00]);
}

export function encodeDisconnect(): Buffer {
  return Buffer.from([0xe0, 0x00]);
}

export type DecodedMqttPacket =
  | { type: "connack"; sessionPresent: boolean; returnCode: number }
  | {
      type: "publish";
      dup: boolean;
      qos: number;
      retain: boolean;
      topic: string;
      packetId?: number;
      payload: Buffer;
    }
  | { type: "puback"; packetId: number }
  | { type: "suback"; packetId: number; returnCodes: number[] }
  | { type: "pingresp" }
  | { type: "other"; packetType: number; body: Buffer };

export function decodeMqttPackets(buf: Buffer): {
  packets: DecodedMqttPacket[];
  remainder: Buffer;
} {
  const packets: DecodedMqttPacket[] = [];
  let offset = 0;

  while (offset < buf.length) {
    const header = buf[offset]!;
    const packetType = header >> 4;
    const flags = header & 0x0f;

    let multiplier = 1;
    let remainingLength = 0;
    let lenBytes = 0;
    let incompleteHeader = false;

    while (true) {
      const pos = offset + 1 + lenBytes;
      if (pos >= buf.length) {
        incompleteHeader = true;
        break;
      }
      const encodedByte = buf[pos]!;
      remainingLength += (encodedByte & 0x7f) * multiplier;
      lenBytes += 1;
      if ((encodedByte & 0x80) === 0) break;
      if (lenBytes >= 4) {
        throw new Error("Malformed MQTT remaining length");
      }
      multiplier *= 128;
    }

    if (incompleteHeader) break;

    const totalLen = 1 + lenBytes + remainingLength;
    if (offset + totalLen > buf.length) break;

    const bodyStart = offset + 1 + lenBytes;
    const body = buf.subarray(bodyStart, bodyStart + remainingLength);
    offset += totalLen;

    if (packetType === 2) {
      if (body.length < 2) throw new Error("Malformed CONNACK packet");
      packets.push({
        type: "connack",
        sessionPresent: (body[0]! & 0x01) === 0x01,
        returnCode: body[1]!,
      });
    } else if (packetType === 3) {
      if (body.length < 2) throw new Error("Malformed PUBLISH packet");
      const topicLen = body.readUInt16BE(0);
      let cursor = 2 + topicLen;
      if (cursor > body.length) throw new Error("Malformed PUBLISH topic");
      const topic = body.subarray(2, cursor).toString("utf8");
      const qos = (flags >> 1) & 0x03;
      let packetId: number | undefined;
      if (qos > 0) {
        if (cursor + 2 > body.length) throw new Error("Malformed PUBLISH packetId");
        packetId = body.readUInt16BE(cursor);
        cursor += 2;
      }
      packets.push({
        type: "publish",
        dup: Boolean(flags & 0x08),
        qos,
        retain: Boolean(flags & 0x01),
        topic,
        packetId,
        payload: Buffer.from(body.subarray(cursor)),
      });
    } else if (packetType === 4) {
      if (body.length < 2) throw new Error("Malformed PUBACK packet");
      packets.push({ type: "puback", packetId: body.readUInt16BE(0) });
    } else if (packetType === 9) {
      if (body.length < 2) throw new Error("Malformed SUBACK packet");
      packets.push({
        type: "suback",
        packetId: body.readUInt16BE(0),
        returnCodes: Array.from(body.subarray(2)),
      });
    } else if (packetType === 13) {
      packets.push({ type: "pingresp" });
    } else {
      packets.push({ type: "other", packetType, body: Buffer.from(body) });
    }
  }

  return {
    packets,
    remainder: Buffer.from(buf.subarray(offset)),
  };
}

export interface HunonicMqttBrokerState {
  host: string;
  port: number;
  connected: boolean;
  subscribed: boolean;
  lastMessageAt: number | null;
  lastError: string | null;
}

export interface HunonicMqttWsClientOptions {
  host: string;
  port: number;
  wsPath: string;
  username: string;
  password: string;
  topics: string[];
  onMessage: (host: string, topic: string, payload: Buffer, retain: boolean) => void;
  onStatusChange: (state: HunonicMqttBrokerState) => void;
  loggerBus?: LoggerBus;
}

export class HunonicMqttWsClient {
  private readonly host: string;
  private readonly port: number;
  private readonly wsPath: string;
  private readonly username: string;
  private readonly password: string;
  private topics: string[];
  private readonly onMessage: HunonicMqttWsClientOptions["onMessage"];
  private readonly onStatusChange: HunonicMqttWsClientOptions["onStatusChange"];
  private readonly loggerBus?: LoggerBus;

  private ws: WebSocket | null = null;
  private disposed = false;
  private connected = false;
  private subscribed = false;
  private lastMessageAt: number | null = null;
  private lastError: string | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private nextPacketId = 1;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingInterval: NodeJS.Timeout | null = null;
  private pingTimeout: NodeJS.Timeout | null = null;
  private pendingSubId: number | null = null;
  private readonly pendingPubs = new Map<
    number,
    { resolve: (ok: boolean) => void; timer: NodeJS.Timeout }
  >();

  constructor(opts: HunonicMqttWsClientOptions) {
    this.host = opts.host;
    this.port = opts.port;
    this.wsPath = opts.wsPath;
    this.username = opts.username;
    this.password = opts.password;
    this.topics = [...new Set(opts.topics.filter(Boolean))];
    this.onMessage = opts.onMessage;
    this.onStatusChange = opts.onStatusChange;
    this.loggerBus = opts.loggerBus;
  }

  getState(): HunonicMqttBrokerState {
    return {
      host: this.host,
      port: this.port,
      connected: this.connected,
      subscribed: this.subscribed,
      lastMessageAt: this.lastMessageAt,
      lastError: this.lastError,
    };
  }

  isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (this.disposed) return;
    this.connect();
  }

  setTopics(topics: string[]): void {
    const next = [...new Set(topics.filter(Boolean))];
    const same =
      next.length === this.topics.length && next.every((t, idx) => t === this.topics[idx]);
    if (same) return;
    this.topics = next;
    if (this.isConnected()) {
      this.subscribeTopics();
    }
  }

  async publish(topic: string, payload: Buffer, qos: 0 | 1 = 1): Promise<boolean> {
    const ws = this.ws;
    if (this.disposed || !this.connected || !ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const packetId = qos > 0 ? this.allocPacketId() : undefined;
    const frame = encodePublish({ topic, payload, qos, retain: false, packetId });
    if (qos === 0 || packetId === undefined) {
      try {
        ws.send(frame, { binary: true });
        return true;
      } catch {
        return false;
      }
    }

    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPubs.delete(packetId);
        resolve(false);
      }, 5000);
      timer.unref?.();
      this.pendingPubs.set(packetId, { resolve, timer });
      try {
        ws.send(frame, { binary: true });
      } catch {
        clearTimeout(timer);
        this.pendingPubs.delete(packetId);
        resolve(false);
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimers();
    this.failPendingPubs();
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.subscribed = false;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeDisconnect(), { binary: true });
        }
        ws.close();
      } catch {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    }
  }

  private allocPacketId(): number {
    const id = this.nextPacketId;
    this.nextPacketId = this.nextPacketId >= 0xffff ? 1 : this.nextPacketId + 1;
    return id;
  }

  private emitStatus(): void {
    this.onStatusChange(this.getState());
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.pingTimeout) {
      clearTimeout(this.pingTimeout);
      this.pingTimeout = null;
    }
  }

  private failPendingPubs(): void {
    for (const [id, entry] of this.pendingPubs) {
      clearTimeout(entry.timer);
      entry.resolve(false);
      this.pendingPubs.delete(id);
    }
  }

  private connect(): void {
    if (this.disposed) return;
    this.clearTimers();
    this.rxBuf = Buffer.alloc(0);

    const url = `ws://${this.host}:${this.port}${this.wsPath}`;
    const ws = new WebSocket(url, ["mqtt"], { handshakeTimeout: 8000 });
    ws.binaryType = "nodebuffer";
    this.ws = ws;

    ws.on("open", () => {
      if (this.disposed || this.ws !== ws) return;
      const clientId = `kstudio-${crypto.randomBytes(6).toString("hex")}`;
      try {
        ws.send(
          encodeConnect({
            clientId,
            username: this.username,
            password: this.password,
            keepAliveSec: 60,
            cleanSession: true,
          }),
          { binary: true },
        );
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        ws.terminate();
      }
    });

    ws.on("message", (raw) => {
      if (this.disposed || this.ws !== ws) return;
      const chunk = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      this.rxBuf = Buffer.concat([this.rxBuf, chunk]);

      let decoded: ReturnType<typeof decodeMqttPackets>;
      try {
        decoded = decodeMqttPackets(this.rxBuf);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.emitStatus();
        ws.terminate();
        return;
      }
      this.rxBuf = decoded.remainder;

      for (const pkt of decoded.packets) {
        this.handlePacket(ws, pkt);
      }
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      this.lastError = err.message || "WebSocket error";
      this.emitStatus();
    });

    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const wasConnected = this.connected;
      this.connected = false;
      this.subscribed = false;
      this.clearTimers();
      this.failPendingPubs();
      if (!this.disposed && wasConnected && !this.lastError) {
        this.lastError = `Disconnected (code ${code})`;
      }
      this.emitStatus();
      this.scheduleReconnect();
    });
  }

  private handlePacket(ws: WebSocket, pkt: DecodedMqttPacket): void {
    if (pkt.type === "connack") {
      if (pkt.returnCode !== 0) {
        this.lastError = `MQTT CONNACK refused (${pkt.returnCode})`;
        this.emitStatus();
        ws.close();
        return;
      }
      this.connected = true;
      this.lastError = null;
      this.reconnectAttempt = 0;
      this.startKeepalive(ws);
      this.subscribeTopics();
      this.emitStatus();
      return;
    }

    if (pkt.type === "suback") {
      if (pkt.packetId === this.pendingSubId) {
        this.subscribed = pkt.returnCodes.length > 0 && pkt.returnCodes.every((c) => c !== 0x80);
        if (!this.subscribed) {
          this.lastError = "MQTT subscribe rejected";
        }
        this.emitStatus();
      }
      return;
    }

    if (pkt.type === "puback") {
      const pending = this.pendingPubs.get(pkt.packetId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingPubs.delete(pkt.packetId);
        pending.resolve(true);
      }
      return;
    }

    if (pkt.type === "pingresp") {
      if (this.pingTimeout) {
        clearTimeout(this.pingTimeout);
        this.pingTimeout = null;
      }
      return;
    }

    if (pkt.type === "publish") {
      if (pkt.qos === 1 && pkt.packetId !== undefined) {
        try {
          ws.send(encodePuback(pkt.packetId), { binary: true });
        } catch {
          // ignore
        }
      }
      this.lastMessageAt = Date.now();
      this.onMessage(this.host, pkt.topic, pkt.payload, pkt.retain);
    }
  }

  private subscribeTopics(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.topics.length === 0) {
      this.subscribed = this.topics.length === 0 && this.connected;
      return;
    }
    const pid = this.allocPacketId();
    this.pendingSubId = pid;
    this.subscribed = false;
    try {
      ws.send(
        encodeSubscribe(
          pid,
          this.topics.map((topic) => ({ topic, qos: 1 })),
        ),
        { binary: true },
      );
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  private startKeepalive(ws: WebSocket): void {
    if (this.pingInterval) clearInterval(this.pingInterval);
    this.pingInterval = setInterval(() => {
      if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(encodePingreq(), { binary: true });
        if (this.pingTimeout) clearTimeout(this.pingTimeout);
        this.pingTimeout = setTimeout(() => {
          if (this.ws === ws) {
            this.lastError = "MQTT PINGRESP timeout";
            ws.terminate();
          }
        }, 10_000);
        this.pingTimeout.unref?.();
      } catch {
        ws.terminate();
      }
    }, 30_000);
    this.pingInterval.unref?.();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delayMs = Math.min(30_000, 3000 * 2 ** Math.min(this.reconnectAttempt, 4));
    this.reconnectAttempt += 1;
    this.loggerBus?.debug(
      "system",
      "hunonic.mqtt.reconnect",
      `Scheduling Hunonic MQTT reconnect to ${this.host} in ${delayMs}ms`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }
}
