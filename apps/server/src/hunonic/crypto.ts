import crypto from "node:crypto";

export const MOBILE_API_URL = "https://api.hunonicpro.com/v3/";
export const MQTT_INFO_URL = "https://infoserver.hunonicpro.com/HardwareAPI/getInfoMqtt.php";
export const MQTT_WS_PORT = 8080;
export const MQTT_WS_PATH = "/ws";
export const DEFAULT_MQTT_BROKERS = ["103.109.43.24", "123.30.48.196"] as const;
export const MQTT_FALLBACK_USER = "bestbug";
export const MQTT_FALLBACK_PASS = "bigbugdmm";

export const DOOR_TYPES = new Set([
  "sdoor2",
  "sdoor3",
  "sdoor4",
  "sdoor5",
  "sdoor6",
  "sdoor7",
  "sdoor8",
  "sdoor9",
  "sdoor10",
  "sdoor12",
]);

export const DOOR_CODE = {
  OPEN: 1,
  CLOSE: 2,
  STOP: 3,
  LOCK: 4,
  UNLOCK: 5,
  GET_HEIGHT: 9,
  OPEN_PERCENT: 20,
} as const;

export const DOOR_SRC_USER = 1;

const SLOT5 = "HUNONICBIGBUG94d3c445e72ae7805fca3489edac9608c893e66b";
const SLOT6 = "accessKey98ccdcbbe7b5528bec0ca31bbe8d93b4e76590dd";
const ENV7 = 58;
const KEY_ZERO = Buffer.from("0000000000000000", "ascii");

export function md5Hex(text: string): string {
  return crypto.createHash("md5").update(text, "utf8").digest("hex");
}

function isSignZero(value: string): boolean {
  if (value === "") return true;
  if (value.trim() === "") return false;
  if (/[xXbBoO]/.test(value)) return false;
  const n = Number(value);
  return Number.isFinite(n) && n === 0;
}

/**
 * Compute Hunonic mobile API `signature` (`hunonicEncodeSign` from APK bytecode).
 */
export function hunonicSign(params: Record<string, unknown>): string {
  let acc = 0;
  for (const [key, raw] of Object.entries(params)) {
    if (key === "signature") continue;
    const value = raw == null ? "" : String(raw);
    if (isSignZero(value)) {
      const code = key.length > 0 ? key.charCodeAt(0) : 97;
      acc += code + ENV7;
    } else {
      const b64 = Buffer.from(value, "utf8").toString("base64");
      acc +=
        b64.charCodeAt(0) +
        b64.charCodeAt(Math.floor(b64.length / 2)) +
        b64.charCodeAt(b64.length - 1);
    }
  }
  return md5Hex(`sha256fakeaccessKey=${SLOT6}${md5Hex(String(acc))}${SLOT5}`);
}

export function signedQuery(params: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(params)) {
    if (key === "signature") continue;
    out[key] = raw == null ? "" : String(raw);
  }
  out.signature = hunonicSign(out);
  return out;
}

export function deriveKey(rootId: string): { key: Buffer; iv: Buffer } {
  const cipher = crypto.createCipheriv("aes-128-cbc", KEY_ZERO, KEY_ZERO);
  const encrypted = Buffer.concat([cipher.update(rootId, "utf8"), cipher.final()]);
  return {
    key: encrypted.subarray(4, 20),
    iv: Buffer.from(KEY_ZERO),
  };
}

function parseDeviceKeyIv(keyB64: string, ivB64: string): { key: Buffer; iv: Buffer } {
  const key = Buffer.from(keyB64, "base64");
  const iv = Buffer.from(ivB64, "base64");
  if (key.length !== 16 || iv.length !== 16) {
    throw new Error("Invalid Hunonic AES key/iv length");
  }
  return { key, iv };
}

/**
 * Encrypt MQTT command JSON to raw binary AES-128-CBC bytes (required by sdoor devices).
 */
export function encryptBytesWithKeyIv(plaintext: string, keyB64: string, ivB64: string): Buffer {
  const { key, iv } = parseDeviceKeyIv(keyB64, ivB64);
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
}

export function decryptBytesWithKeyIv(data: Buffer, keyB64: string, ivB64: string): string {
  const { key, iv } = parseDeviceKeyIv(keyB64, ivB64);
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function decryptBytesPayload(data: Buffer, rootId: string): string {
  const { key, iv } = deriveKey(rootId);
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function isGlobalPublicIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b, c] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

export interface HunonicBrokerEndpoint {
  host: string;
  tcpPort: number;
  user: string;
  pass: string;
}

/**
 * Decrypt `getInfoMqtt.php` response payload without PKCS7 unpadding (first 16 bytes are junk).
 */
export function decryptMqttInfo(dataB64: string, rootId: string): HunonicBrokerEndpoint[] {
  const enc = Buffer.from(dataB64, "base64");
  if (enc.length < 32) return [];
  const { key } = deriveKey(rootId);
  const iv = enc.subarray(12, 28);
  const usableLen = enc.length - (enc.length % 16);
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
  decipher.setAutoPadding(false);
  const text = Buffer.concat([decipher.update(enc.subarray(0, usableLen)), decipher.final()]).toString(
    "latin1",
  );
  const re =
    /"(\d{1,3}(?:\.\d{1,3}){3})"\s*,\s*"port"\s*:\s*"(\d+)"\s*,\s*"user"\s*:\s*"([^"]*)"\s*,\s*"pass"\s*:\s*"([^"]*)"/g;
  const seen = new Set<string>();
  const out: HunonicBrokerEndpoint[] = [];
  for (const match of text.matchAll(re)) {
    const host = match[1] ?? "";
    const tcpPort = Number(match[2] ?? "1883");
    if (!isGlobalPublicIpv4(host) || seen.has(host)) continue;
    seen.add(host);
    out.push({
      host,
      tcpPort: Number.isFinite(tcpPort) && tcpPort > 0 ? tcpPort : 1883,
      user: match[3] || MQTT_FALLBACK_USER,
      pass: match[4] || MQTT_FALLBACK_PASS,
    });
  }
  return out;
}

export function maskPhone(phone: string | null | undefined): string | null {
  const trimmed = phone?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) return "***";
  if (trimmed.length <= 7) return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}
