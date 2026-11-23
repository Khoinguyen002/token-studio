import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RemoteNodeSummary } from "@studio/protocol";

export interface RemoteNodeRecord {
  id: string;
  name: string;
  hostname: string | null;
  platform: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  connectTokenExpiresAt: number | null;
}

export const NODE_CONNECT_TOKEN_TTL_MS = 5 * 60_000;

export function hashNodeToken(raw: string): string {
  return `sha256:${crypto.createHash("sha256").update(raw).digest("hex")}`;
}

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
    hostname: row.hostname,
    platform: row.platform,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    connectTokenExpiresAt: row.connect_token_expires_at ?? null,
  };
}

/**
 * Persistent registry of remote nodes. Both long-lived node credentials
 * (`knode_...`) and one-time connect tokens (`knc_...`) are stored as SHA-256
 * hashes only (`sha256:...`). Plaintext tokens are returned once at creation /
 * bootstrap and never leave the server afterwards.
 */
export class NodeStore {
  constructor(private readonly db: DatabaseSync) {}

  create(name: string): RemoteNodeRecord {
    const id = crypto.randomUUID();
    // Unmatchable random placeholder hash until the user runs bootstrap.
    const placeholderHash = `sha256:${crypto.randomBytes(32).toString("hex")}`;
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO remote_nodes (id, name, token, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(id, name, placeholderHash, now);
    return {
      id,
      name,
      hostname: null,
      platform: null,
      createdAt: now,
      lastSeenAt: null,
      connectTokenExpiresAt: null,
    };
  }

  /** Issue a fresh one-time connect token; any previous unused one is revoked. */
  issueConnectToken(id: string): { token: string; expiresAt: number } | null {
    const node = this.getById(id);
    if (!node) return null;
    const token = `knc_${crypto.randomBytes(24).toString("hex")}`;
    const tokenHash = hashNodeToken(token);
    const expiresAt = Date.now() + NODE_CONNECT_TOKEN_TTL_MS;
    this.db
      .prepare(
        "UPDATE remote_nodes SET connect_token = ?, connect_token_expires_at = ? WHERE id = ?",
      )
      .run(tokenHash, expiresAt, id);
    return { token, expiresAt };
  }

  /**
   * Validate + atomically consume a one-time connect token and rotate the
   * node's long-lived credential to a brand-new `knode_...` token.
   */
  consumeConnectToken(
    rawToken: string,
  ): { node: RemoteNodeRecord; token: string } | null {
    if (!rawToken || rawToken.length > 200) return null;
    const connectHash = hashNodeToken(rawToken);
    const row = this.db
      .prepare("SELECT * FROM remote_nodes WHERE connect_token = ?")
      .get(connectHash) as unknown as NodeRow | undefined;
    if (!row) return null;
    const now = Date.now();
    const expiresAt = row.connect_token_expires_at ?? 0;
    if (expiresAt <= now) return null;

    const newToken = `knode_${crypto.randomBytes(24).toString("hex")}`;
    const newTokenHash = hashNodeToken(newToken);
    const info = this.db
      .prepare(
        `UPDATE remote_nodes
         SET token = ?, connect_token = NULL, connect_token_expires_at = NULL
         WHERE id = ? AND connect_token = ? AND connect_token_expires_at > ?`,
      )
      .run(newTokenHash, row.id, connectHash, now);
    if (Number(info.changes ?? 0) === 0) return null;

    return {
      node: toRecord({
        ...row,
        token: newTokenHash,
        connect_token: null,
        connect_token_expires_at: null,
      }),
      token: newToken,
    };
  }

  /** Invalidate the current node credential and any pending connect token. */
  revokeToken(id: string): boolean {
    const placeholderHash = `sha256:${crypto.randomBytes(32).toString("hex")}`;
    const info = this.db
      .prepare(
        "UPDATE remote_nodes SET token = ?, connect_token = NULL, connect_token_expires_at = NULL WHERE id = ?",
      )
      .run(placeholderHash, id);
    return Number(info.changes ?? 0) > 0;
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

  getByToken(rawToken: string): RemoteNodeRecord | null {
    if (!rawToken || rawToken.length > 200) return null;
    const tokenHash = hashNodeToken(rawToken);
    const row = this.db
      .prepare("SELECT * FROM remote_nodes WHERE token = ?")
      .get(tokenHash) as unknown as NodeRow | undefined;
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
