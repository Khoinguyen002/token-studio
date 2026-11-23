import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RemoteNodeSummary } from "@studio/protocol";

export interface RemoteNodeRecord {
  id: string;
  name: string;
  /** Long-lived node credential. Never exposed via the web API. */
  token: string;
  /** One-time bootstrap token (5 min TTL), issued only when the user copies
   *  the connect command. Consumed on the first successful tunnel poll. */
  connectToken: string | null;
  connectTokenExpiresAt: number | null;
  hostname: string | null;
  platform: string | null;
  createdAt: number;
  lastSeenAt: number | null;
}

export const NODE_CONNECT_TOKEN_TTL_MS = 5 * 60_000;

interface NodeRow {
  id: string;
  name: string;
  token: string;
  connect_token: string | null;
  connect_token_expires_at: number | null;
  hostname: string | null;
  platform: string | null;
  created_at: number;
  last_seen_at: number | null;
}

function toRecord(row: NodeRow): RemoteNodeRecord {
  return {
    id: row.id,
    name: row.name,
    token: row.token,
    connectToken: row.connect_token ?? null,
    connectTokenExpiresAt: row.connect_token_expires_at ?? null,
    hostname: row.hostname,
    platform: row.platform,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

/**
 * Persistent registry of remote nodes. The long-lived node credential is
 * stored server-side (same trust boundary as config.json / session prompts in
 * this DB) and never leaves the server via the web API. The UI only ever sees
 * short-lived one-time connect tokens, issued on demand when the user copies
 * the connect command.
 */
export class NodeStore {
  constructor(private readonly db: DatabaseSync) {}

  create(name: string): RemoteNodeRecord {
    const id = crypto.randomUUID();
    const token = `knode_${crypto.randomBytes(24).toString("hex")}`;
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO remote_nodes (id, name, token, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(id, name, token, now);
    return {
      id,
      name,
      token,
      connectToken: null,
      connectTokenExpiresAt: null,
      hostname: null,
      platform: null,
      createdAt: now,
      lastSeenAt: null,
    };
  }

  /** Issue a fresh one-time connect token; any previous unused one is revoked. */
  issueConnectToken(id: string): { token: string; expiresAt: number } | null {
    const node = this.getById(id);
    if (!node) return null;
    const token = `knode_${crypto.randomBytes(24).toString("hex")}`;
    const expiresAt = Date.now() + NODE_CONNECT_TOKEN_TTL_MS;
    this.db
      .prepare(
        "UPDATE remote_nodes SET connect_token = ?, connect_token_expires_at = ? WHERE id = ?",
      )
      .run(token, expiresAt, id);
    return { token, expiresAt };
  }

  /**
   * Validate + atomically consume a one-time connect token. Returns the node
   * (with its long-lived credential) exactly once; expired or already-consumed
   * tokens return null.
   */
  consumeConnectToken(token: string): RemoteNodeRecord | null {
    if (!token || token.length > 200) return null;
    const row = this.db
      .prepare("SELECT * FROM remote_nodes WHERE connect_token = ?")
      .get(token) as unknown as NodeRow | undefined;
    if (!row) return null;
    const expiresAt = row.connect_token_expires_at ?? 0;
    if (expiresAt <= Date.now()) return null;
    const info = this.db
      .prepare(
        "UPDATE remote_nodes SET connect_token = NULL, connect_token_expires_at = NULL WHERE id = ? AND connect_token = ?",
      )
      .run(row.id, token);
    if (Number(info.changes ?? 0) === 0) return null;
    return toRecord({ ...row, connect_token: null, connect_token_expires_at: null });
  }

  list(): RemoteNodeRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM remote_nodes ORDER BY created_at ASC")
      .all() as unknown as NodeRow[];
    return rows.map(toRecord);
  }

  getById(id: string): RemoteNodeRecord | null {
    const row = this.db
      .prepare("SELECT * FROM remote_nodes WHERE id = ?")
      .get(id) as unknown as NodeRow | undefined;
    return row ? toRecord(row) : null;
  }

  getByToken(token: string): RemoteNodeRecord | null {
    if (!token || token.length > 200) return null;
    const row = this.db
      .prepare("SELECT * FROM remote_nodes WHERE token = ?")
      .get(token) as unknown as NodeRow | undefined;
    return row ? toRecord(row) : null;
  }

  delete(id: string): boolean {
    const info = this.db.prepare("DELETE FROM remote_nodes WHERE id = ?").run(id);
    return Number(info.changes ?? 0) > 0;
  }

  touch(id: string, hostname: string | null, platform: string | null): void {
    this.db
      .prepare(
        "UPDATE remote_nodes SET last_seen_at = ?, hostname = COALESCE(?, hostname), platform = COALESCE(?, platform) WHERE id = ?",
      )
      .run(Date.now(), hostname, platform, id);
  }

  toSummary(record: RemoteNodeRecord, online: boolean): RemoteNodeSummary {
    return {
      id: record.id,
      name: record.name,
      hostname: record.hostname,
      platform: record.platform,
      createdAt: record.createdAt,
      lastSeenAt: record.lastSeenAt,
      online,
    };
  }
}
