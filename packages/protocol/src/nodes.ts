import { z } from "zod";

export type NodePowerState =
  | "active"
  | "keep-awake"
  | "soft-sleep"
  | "sleeping"
  | "offline";

export type NodePowerAction =
  | "keep-awake-on"
  | "keep-awake-off"
  | "soft-sleep"
  | "hard-sleep"
  | "poweroff"
  | "wake";

export interface NodeWolConfig {
  mac: string;
  broadcastIp?: string;
  port?: number;
  wakeRelayId: string;
}

/** A remote machine managed by ssh-fleet (sf hub) and surfaced in Token Studio. */
export interface RemoteNodeSummary {
  id: string;
  name: string;
  customName?: boolean;
  version?: string | null;
  hostname: string | null;
  os: string | null;
  arch: string | null;
  /** Backwards-compatible OS/arch display string (`${os}/${arch}` or `os`). */
  platform: string | null;
  sshUser?: string | null;
  sshPort?: number | null;
  localIps?: string[];
  macAddrs?: string[];
  broadcastIp?: string | null;
  powerState: NodePowerState;
  online: boolean;
  isVps?: boolean;
  wol?: NodeWolConfig | null;
  keyringLocked?: boolean | null;
  keyringUnlockPending?: boolean;
  keyringUnlockError?: string | null;
  connectedAt?: number | null;
  lastSeenAt: number | null;
}

export interface FleetHubInfo {
  configured: boolean;
  reachable: boolean;
  url: string;
  publicUrl: string;
  version: string | null;
  cfAccessEnabled: boolean;
  /** True when SF_CF_CLIENT_ID & SF_CF_CLIENT_SECRET are configured in Token Studio server env. */
  cfCredentialsConfigured?: boolean;
  releasesAvailable?: boolean;
  esp32RelaysOnline: number;
  error?: string;
}

export interface FleetJoinTokenResult {
  token: string;
  /** Unix ms — the one-time join token expires at this instant. */
  expiresAt: number;
  ttlSec: number;
  hubUrl: string;
  hubUrlIsLoopback: boolean;
  cfAccessEnabled: boolean;
  /** True when SF_CF_CLIENT_ID & SF_CF_CLIENT_SECRET were embedded into the commands from server env. */
  cfCredentialsEmbedded?: boolean;
  bashCommand: string;
  windowsCommand: string;
}

export interface WakeRelaySummary {
  id: string;
  name: string;
  online: boolean;
  firmwareVersion?: string | null;
  createdAt: number;
  lastSeenAt: number | null;
}

export interface CreateWakeRelayResult {
  relay: WakeRelaySummary;
  token: string;
  wsPath: string;
  wsUrl: string;
}

export interface NodePowerResult {
  ok: boolean;
  nodeId: string;
  method?: string;
  powerState?: NodePowerState;
  relays?: string[];
  unlockQueued?: boolean;
  keyringUnlocked?: boolean;
  keyringError?: string;
  error?: string;
}

export interface NodeUnlockKeyringResult {
  ok: boolean;
  nodeId: string;
  keyringLocked?: boolean | null;
  error?: string;
}

export interface NodeUpdateResult {
  ok: boolean;
  nodeId: string;
  updated: boolean;
  version?: string;
  error?: string;
}

export interface RemoteDirEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size: number;
  mtimeMs: number;
}

export interface RemoteNodeExecResult {
  exitCode: number;
  output: string;
}

export const RenameNodeBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
});

export const NodePowerBodySchema = z.object({
  action: z.enum([
    "keep-awake-on",
    "keep-awake-off",
    "soft-sleep",
    "hard-sleep",
    "poweroff",
    "wake",
  ]),
  mac: z.string().max(64).optional(),
  broadcastIp: z.string().max(64).optional(),
  relayNodeId: z.string().max(64).optional(),
  keyringPassword: z.string().max(512).optional(),
});

export const NodeWolBodySchema = z.object({
  wol: z
    .object({
      mac: z.string().trim().min(1).max(64),
      broadcastIp: z.string().trim().max(64).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      wakeRelayId: z.string().trim().min(1).max(64),
    })
    .nullable(),
});

export const NodeUnlockKeyringBodySchema = z.object({
  password: z.string().min(1).max(512),
});

export const CreateWakeRelayBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
});

/** Relative path inside the node root. "" addresses the root itself (list only). */
export const NodePathBodySchema = z.object({
  path: z.string().max(4096),
});

export const NodeWriteBodySchema = z.object({
  path: z.string().min(1).max(4096),
  content: z.string().max(4 * 1024 * 1024),
});

export const NodeExecBodySchema = z.object({
  command: z.string().min(1).max(20_000),
  cwd: z.string().max(4096).optional(),
});
