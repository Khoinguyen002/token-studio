import { z } from "zod";

/** A user machine connected back to the studio via the outbound /tunnel long-poll. */
export interface RemoteNodeSummary {
  id: string;
  name: string;
  hostname: string | null;
  platform: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  online: boolean;
}

export interface RemoteNodeConnectInfo {
  nodeId: string;
  /** One-time bootstrap token (`knc_...`): consumed on POST /tunnel/bootstrap. */
  token: string;
  /** Unix ms — the token is rejected after this instant (5 min TTL). */
  expiresAt: number;
  baseUrl: string;
  /** One-liner for Linux/macOS (bash + curl). */
  bashCommand: string;
  /** One-liner for Windows (works from cmd.exe or PowerShell). */
  windowsCommand: string;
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

export const CreateNodeBodySchema = z.object({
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
