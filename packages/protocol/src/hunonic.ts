import { z } from "zod";

export const HunonicDoorActionSchema = z.enum([
  "open",
  "close",
  "stop",
  "lock",
  "unlock",
  "percent",
  "query",
  "open_timed",
]);
export type HunonicDoorAction = z.infer<typeof HunonicDoorActionSchema>;

export const HunonicDoorCommandBodySchema = z
  .object({
    action: HunonicDoorActionSchema,
    percent: z.number().int().min(0).max(100).optional(),
    durationSec: z.number().int().min(2).max(60).optional(),
  })
  .refine((v) => v.action !== "percent" || v.percent !== undefined, {
    message: "percent is required when action is 'percent'",
    path: ["percent"],
  });
export type HunonicDoorCommandBody = z.infer<typeof HunonicDoorCommandBodySchema>;

export const HunonicLoginBodySchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("password"),
    phone: z.string().trim().min(6).max(32),
    password: z.string().min(1).max(128),
  }),
  z.object({
    mode: z.literal("token"),
    tokenId: z.string().trim().min(10).max(512),
  }),
]);
export type HunonicLoginBody = z.infer<typeof HunonicLoginBodySchema>;

export type HunonicDoorMotion = "opening" | "closing" | "stopped" | "unknown";

export interface HunonicDoorDevice {
  id: string;
  rootId: string;
  rootType: string;
  name: string;
  roomName: string;
  homeId: string;
  homeName: string;
  version: string;
  online: boolean;
  blocked: boolean;
  position: number | null;
  motion: HunonicDoorMotion;
  locked: boolean | null;
  presetPercent: number | null;
  lastEventAt: number | null;
  lastSdr: number | null;
  lastStt: number | null;
  activeTimedStopAt: number | null;
}

export interface HunonicBrokerStatus {
  host: string;
  port: number;
  connected: boolean;
  subscribed: boolean;
  lastMessageAt: number | null;
  lastError: string | null;
}

export interface HunonicEventEntry {
  id: string;
  ts: number;
  kind: "command" | "telemetry" | "system";
  deviceId?: string;
  deviceName?: string;
  action?: string;
  position?: number | null;
  summary: string;
  actor?: string;
  broker?: string;
}

export type HunonicApiStatus = "ok" | "session_kicked" | "error" | "unconfigured";

export interface HunonicSnapshot {
  configured: boolean;
  connected: boolean;
  apiStatus: HunonicApiStatus;
  apiError: string | null;
  account: {
    userId: number | null;
    userName: string | null;
    phoneMasked: string | null;
  } | null;
  brokers: HunonicBrokerStatus[];
  doors: HunonicDoorDevice[];
  history: HunonicEventEntry[];
  updatedAt: number;
}
