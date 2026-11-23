import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RemoteNodeSummary } from "@studio/protocol";

export interface RemoteNodeRecord {
  id: string;
  name: string;
  token: string;
  hostname: string | null;
  platform: string | null;
  createdAt: number;
  lastSeenAt: number | null;
}

interface NodeRow {
  id: string;
  name: string;
  token: string;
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
    hostname: row.hostname,
    platform: row.platform,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

/**
 * Persistent registry of remote nodes. The connect token is stored server-side
 * (same trust boundary as config.json / session prompts in this DB) so the web
 * UI can re-display the one-liner connect command at any time.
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
    return { id, name, token, hostname: null, platform: null, createdAt: now, lastSeenAt: null };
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
