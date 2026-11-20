#!/usr/bin/env node
/**
 * Unified read-only observability CLI for Token Studio.
 * Joins studio.db (sessions/turns) + logs.db (llm_requests/tool_executions/system_logs)
 * and automatically decompresses .json.gz blobs.
 *
 * Usage:
 *   pnpm trace                              # Latest session + latest turn
 *   pnpm trace latest [--blobs] [--all-turns] [--json]
 *   pnpm trace sessions [limit]
 *   pnpm trace errors [limit] [--subsystem ui|agent|llm|adapter|ws|http|tool]
 *   pnpm trace <sessionId-or-turnId-or-prefix> [--blobs] [--all-turns] [--json]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";

const CONFIG_DIR = process.env.STUDIO_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "token-studio");
const STUDIO_DB_PATH = process.env.STUDIO_DB_PATH?.trim() || path.join(CONFIG_DIR, "studio.db");
const LOGS_DIR = process.env.STUDIO_LOGS_DIR?.trim() || path.join(CONFIG_DIR, "logs");
const LOGS_DB_PATH = path.join(LOGS_DIR, "logs.db");
const BLOBS_DIR = path.join(LOGS_DIR, "blobs");

function parseArgs(argv) {
  const flags = {
    blobs: false,
    allTurns: false,
    json: false,
    subsystem: undefined,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--blobs") flags.blobs = true;
    else if (a === "--all-turns") flags.allTurns = true;
    else if (a === "--json") flags.json = true;
    else if (a === "-h" || a === "--help") flags.help = true;
    else if (a === "--subsystem" && argv[i + 1]) {
      flags.subsystem = argv[i + 1];
      i += 1;
    } else if (a.startsWith("--subsystem=")) {
      flags.subsystem = a.slice("--subsystem=".length);
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function safeJson(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function openReadOnly(dbPath) {
  if (!fs.existsSync(dbPath)) return null;
  return new DatabaseSync(dbPath, { open: true, readOnly: true });
}

function readBlob(logsDb, hash) {
  if (!logsDb || !hash) return null;
  const row = logsDb.prepare("SELECT file_rel_path FROM blobs WHERE hash = ?").get(hash);
  if (!row?.file_rel_path) return null;
  const fullPath = path.join(BLOBS_DIR, String(row.file_rel_path));
  if (!fs.existsSync(fullPath)) return null;
  try {
    const gz = fs.readFileSync(fullPath);
    const raw = zlib.gunzipSync(gz).toString("utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function fmtMs(ms) {
  if (ms == null || Number.isNaN(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function fmtTime(ts) {
  if (!ts) return "-";
  return new Date(Number(ts)).toISOString().replace("T", " ").replace("Z", "");
}

function trunc(text, max = 140) {
  if (!text) return "";
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function printHelp() {
  console.log(`Token Studio Trace CLI

Usage:
  pnpm trace [latest] [--blobs] [--all-turns] [--json]
  pnpm trace sessions [limit] [--json]
  pnpm trace errors [limit] [--subsystem <name>] [--json]
  pnpm trace <sessionId | turnId | prefix> [--blobs] [--all-turns] [--json]

Paths:
  studio.db : ${STUDIO_DB_PATH}
  logs.db   : ${LOGS_DB_PATH}
`);
}

function listSessionsCmd(studioDb, logsDb, limit, asJson) {
  if (!studioDb) {
    console.error(`studio.db not found at ${STUDIO_DB_PATH}`);
    process.exit(1);
  }
  const rows = studioDb
    .prepare(
      `SELECT s.id, s.title, s.kind, s.adapter_id, s.model, s.permission_mode, s.last_message_at,
              (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,
              (SELECT status FROM turns t WHERE t.session_id = s.id ORDER BY seq DESC LIMIT 1) AS last_status
       FROM sessions s
       ORDER BY s.last_message_at DESC
       LIMIT ?`,
    )
    .all(limit);

  const enriched = rows.map((r) => {
    const errCount = logsDb
      ? Number(
          logsDb
            .prepare(
              `SELECT COUNT(*) AS n FROM system_logs WHERE session_id = ? AND level IN ('warn','error')`,
            )
            .get(r.id)?.n ?? 0,
        )
      : 0;
    return { ...r, warn_or_err_count: errCount };
  });

  if (asJson) {
    console.log(JSON.stringify(enriched, null, 2));
    return;
  }

  console.log(`Recent Sessions (${enriched.length}):\n`);
  for (const r of enriched) {
    const warnTag = r.warn_or_err_count > 0 ? ` [warn/err:${r.warn_or_err_count}]` : "";
    console.log(
      `${String(r.id).slice(0, 8)}  ${fmtTime(r.last_message_at)}  turns=${r.turn_count}  last=${r.last_status ?? "-"}  ${r.adapter_id}/${r.model}${warnTag}`,
    );
    console.log(`          ${trunc(r.title, 100)}  (full id: ${r.id})`);
  }
}

function listErrorsCmd(logsDb, limit, subsystem, asJson) {
  if (!logsDb) {
    console.error(`logs.db not found at ${LOGS_DB_PATH}`);
    process.exit(1);
  }
  const where = ["level IN ('warn', 'error')"];
  const params = [];
  if (subsystem) {
    where.push("subsystem = ?");
    params.push(subsystem);
  }
  const rows = logsDb
    .prepare(`SELECT * FROM system_logs WHERE ${where.join(" AND ")} ORDER BY ts DESC, id DESC LIMIT ?`)
    .all(...params, limit);

  const parsed = rows.map((r) => ({
    ...r,
    data: safeJson(r.data_json, undefined),
  }));

  if (asJson) {
    console.log(JSON.stringify(parsed, null, 2));
    return;
  }

  console.log(`Recent Warnings & Errors (${parsed.length}${subsystem ? `, subsystem=${subsystem}` : ""}):\n`);
  for (const r of parsed) {
    const sid = r.session_id ? ` sess=${String(r.session_id).slice(0, 8)}` : "";
    const tid = r.turn_id ? ` turn=${String(r.turn_id).slice(0, 8)}` : "";
    console.log(
      `#${r.id} ${fmtTime(r.ts)} [${String(r.level).toUpperCase()}] ${r.subsystem}/${r.event}${sid}${tid}`,
    );
    console.log(`   ${r.summary}`);
    if (r.data) {
      console.log(`   data: ${trunc(JSON.stringify(r.data), 220)}`);
    }
  }
}

function buildTurnReport(turn, logsDb, includeBlobs) {
  const blocks = safeJson(turn.blocks_json, []);
  const tools = safeJson(turn.tools_json, []);
  const usage = safeJson(turn.usage_json, null);

  const llmRows = logsDb
    ? logsDb
        .prepare(`SELECT * FROM llm_requests WHERE turn_id = ? ORDER BY step_index ASC, started_at ASC`)
        .all(turn.id)
    : [];

  const toolRows = logsDb
    ? logsDb
        .prepare(`SELECT * FROM tool_executions WHERE turn_id = ? ORDER BY started_at ASC`)
        .all(turn.id)
    : [];

  const sysRows = logsDb
    ? logsDb
        .prepare(`SELECT * FROM system_logs WHERE turn_id = ? ORDER BY ts ASC, id ASC`)
        .all(turn.id)
    : [];

  const llmRequests = llmRows.map((r) => {
    const streamMetrics = safeJson(r.stream_metrics_json, null);
    const responseBlob = includeBlobs || r.status === "error" ? readBlob(logsDb, r.response_blob_hash) : null;
    return {
      id: r.id,
      stepIndex: r.step_index,
      source: r.source,
      provider: r.provider,
      endpoint: r.endpoint,
      requestedModel: r.requested_model,
      actualModel: r.actual_model,
      httpStatus: r.http_status,
      status: r.status,
      startedAt: r.started_at,
      ttftMs: r.ttft_ms,
      durationMs: r.duration_ms,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cachedTokens: r.cached_tokens,
      toolCallCount: r.tool_call_count,
      stopReason: r.stop_reason,
      error: r.error,
      streamMetrics,
      responsePreview: responseBlob
        ? {
            thinkingLen: responseBlob.thinking?.length ?? 0,
            textLen: responseBlob.text?.length ?? 0,
            toolCalls: (responseBlob.toolCalls ?? []).map((tc) => tc.name),
            thinkingSample: responseBlob.thinking ? trunc(responseBlob.thinking, 220) : undefined,
            textSample: responseBlob.text ? trunc(responseBlob.text, 280) : undefined,
            rawErrorBody: responseBlob.rawErrorBody ? trunc(responseBlob.rawErrorBody, 400) : undefined,
          }
        : undefined,
    };
  });

  const systemLogs = sysRows.map((r) => ({
    id: r.id,
    ts: r.ts,
    relMs: Math.max(0, Number(r.ts) - Number(turn.started_at)),
    level: r.level,
    subsystem: r.subsystem,
    event: r.event,
    durationMs: r.duration_ms,
    summary: r.summary,
    data: safeJson(r.data_json, undefined),
  }));

  return {
    id: turn.id,
    seq: turn.seq,
    status: turn.status,
    adapterId: turn.adapter_id,
    model: turn.model,
    permissionMode: turn.permission_mode,
    startedAt: turn.started_at,
    finishedAt: turn.finished_at,
    durationMs: turn.duration_ms,
    prompt: turn.prompt,
    thinkingLen: String(turn.thinking ?? "").length,
    textLen: String(turn.text ?? "").length,
    blocksCount: Array.isArray(blocks) ? blocks.length : 0,
    blockSequence: Array.isArray(blocks) ? blocks.map((b) => b.type).join(" -> ") : "",
    toolsCount: Array.isArray(tools) ? tools.length : 0,
    usage,
    error: turn.error ?? null,
    llmRequests,
    toolExecutions: toolRows.map((t) => ({
      toolCallId: t.tool_call_id,
      toolName: t.tool_name,
      relStartMs: Math.max(0, Number(t.started_at) - Number(turn.started_at)),
      durationMs: t.duration_ms,
      isError: Boolean(t.is_error),
      inputPreview: t.input_preview,
      outputPreview: t.output_preview,
    })),
    systemLogs,
  };
}

function printTurnReport(report) {
  console.log(
    `--- Turn #${report.seq} (${report.id}) | ${report.status.toUpperCase()} | ${report.adapterId}/${report.model} | ${fmtMs(report.durationMs)} ---`,
  );
  console.log(`Started : ${fmtTime(report.startedAt)}   Mode: ${report.permissionMode}`);
  console.log(`Prompt  : ${trunc(report.prompt, 160)}`);
  console.log(
    `Output  : text=${report.textLen} chars, thinking=${report.thinkingLen} chars, blocks=${report.blocksCount}, tools=${report.toolsCount}`,
  );
  if (report.blockSequence) {
    console.log(`Blocks  : ${report.blockSequence}`);
  }
  if (report.error) {
    console.log(`Error   : ${report.error}`);
  }

  console.log(`\n[LLM Requests: ${report.llmRequests.length}]`);
  if (report.llmRequests.length === 0) {
    console.log("  (none recorded)");
  } else {
    for (const req of report.llmRequests) {
      const relStart = Math.max(0, Number(req.startedAt) - Number(report.startedAt));
      const sm = req.streamMetrics;
      const cadence = sm
        ? ` | firstThink=${fmtMs(sm.firstThinkingMs)} firstText=${fmtMs(sm.firstTextMs)} maxGap=${fmtMs(sm.maxChunkGapMs)} chunks(sse=${sm.sseEventCount ?? 0},think=${sm.thinkingChunkCount ?? 0},txt=${sm.textChunkCount ?? 0}) chars(think=${sm.thinkingChars ?? 0},txt=${sm.textChars ?? 0})`
        : "";
      console.log(
        `  step #${req.stepIndex} +${fmtMs(relStart)} ${req.provider} ${req.endpoint} [${req.actualModel ?? req.requestedModel ?? "-"}] HTTP=${req.httpStatus ?? "-"} ${req.status} TTFT=${fmtMs(req.ttftMs)} dur=${fmtMs(req.durationMs)} tok=${req.inputTokens ?? "-"}/${req.outputTokens ?? "-"} tools=${req.toolCallCount} stop=${req.stopReason ?? "-"}${cadence}`,
      );
      if (req.error) console.log(`    ERROR: ${req.error}`);
      if (req.responsePreview) {
        const rp = req.responsePreview;
        console.log(
          `    BLOB: text=${rp.textLen}c thinking=${rp.thinkingLen}c toolCalls=[${rp.toolCalls.join(", ")}]`,
        );
        if (rp.textSample) console.log(`      text: ${rp.textSample}`);
        if (rp.thinkingSample) console.log(`      think: ${rp.thinkingSample}`);
        if (rp.rawErrorBody) console.log(`      rawError: ${rp.rawErrorBody}`);
      }
    }
  }

  console.log(`\n[Tool Executions: ${report.toolExecutions.length}]`);
  if (report.toolExecutions.length === 0) {
    console.log("  (none)");
  } else {
    for (const t of report.toolExecutions) {
      console.log(
        `  +${fmtMs(t.relStartMs).padEnd(7)} ${t.toolName.padEnd(14)} ${fmtMs(t.durationMs).padEnd(8)} ${t.isError ? "ERR" : "OK "} in=${trunc(t.inputPreview, 70)} | out=${trunc(t.outputPreview, 70)}`,
      );
    }
  }

  console.log(`\n[System / Adapter / UI / WS Logs: ${report.systemLogs.length}]`);
  if (report.systemLogs.length === 0) {
    console.log("  (none)");
  } else {
    for (const l of report.systemLogs) {
      const lvl = String(l.level).toUpperCase().padEnd(5);
      console.log(
        `  +${fmtMs(l.relMs).padEnd(7)} ${lvl} ${String(l.subsystem).padEnd(8)} ${String(l.event).padEnd(22)} ${l.summary}`,
      );
      if (l.data && (l.level === "warn" || l.level === "error" || l.event === "turn.done")) {
        console.log(`           data: ${trunc(JSON.stringify(l.data), 260)}`);
      }
    }
  }
  console.log("");
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    return;
  }

  const cmd = positional[0] || "latest";
  const studioDb = openReadOnly(STUDIO_DB_PATH);
  const logsDb = openReadOnly(LOGS_DB_PATH);

  try {
    if (cmd === "sessions") {
      const limit = Number(positional[1] ?? 15) || 15;
      listSessionsCmd(studioDb, logsDb, limit, flags.json);
      return;
    }

    if (cmd === "errors") {
      const limit = Number(positional[1] ?? 30) || 30;
      listErrorsCmd(logsDb, limit, flags.subsystem, flags.json);
      return;
    }

    if (!studioDb) {
      console.error(`studio.db not found at ${STUDIO_DB_PATH}`);
      process.exit(1);
    }

    let session = null;
    let targetTurns = [];

    if (cmd === "latest") {
      session = studioDb.prepare("SELECT * FROM sessions ORDER BY last_message_at DESC LIMIT 1").get();
      if (!session) {
        console.log("No sessions found in studio.db.");
        return;
      }
      targetTurns = flags.allTurns
        ? studioDb.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY seq ASC").all(session.id)
        : studioDb.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY seq DESC LIMIT 1").all(session.id);
    } else {
      // Try exact or prefix match on turn.id first, then session.id
      const turnMatch = studioDb
        .prepare("SELECT * FROM turns WHERE id = ? OR id LIKE ? ORDER BY started_at DESC LIMIT 1")
        .get(cmd, `${cmd}%`);
      if (turnMatch) {
        session = studioDb.prepare("SELECT * FROM sessions WHERE id = ?").get(turnMatch.session_id);
        targetTurns = [turnMatch];
      } else {
        session = studioDb
          .prepare("SELECT * FROM sessions WHERE id = ? OR id LIKE ? ORDER BY last_message_at DESC LIMIT 1")
          .get(cmd, `${cmd}%`);
        if (!session) {
          console.error(`No session or turn matching "${cmd}" found.`);
          process.exit(1);
        }
        targetTurns = flags.allTurns
          ? studioDb.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY seq ASC").all(session.id)
          : studioDb.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY seq DESC LIMIT 1").all(session.id);
      }
    }

    const sessionLogs = logsDb
      ? logsDb
          .prepare(
            `SELECT * FROM system_logs WHERE session_id = ? AND turn_id IS NULL ORDER BY ts DESC LIMIT 20`,
          )
          .all(session.id)
          .map((r) => ({ ...r, data: safeJson(r.data_json, undefined) }))
      : [];

    const turnReports = targetTurns.map((t) => buildTurnReport(t, logsDb, flags.blobs));
    const output = {
      session: {
        id: session.id,
        title: session.title,
        kind: session.kind,
        workDir: session.work_dir,
        adapterId: session.adapter_id,
        model: session.model,
        permissionMode: session.permission_mode,
        lastMessageAt: session.last_message_at,
      },
      turns: turnReports,
      sessionLevelLogs: sessionLogs,
    };

    if (flags.json) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }

    console.log(`=== Session: ${session.title} (${session.id}) ===`);
    console.log(
      `Kind: ${session.kind} | WorkDir: ${session.work_dir} | Default: ${session.adapter_id}/${session.model} (${session.permission_mode})`,
    );
    console.log(`Updated: ${fmtTime(session.last_message_at)}\n`);

    if (turnReports.length === 0) {
      console.log("(No turns recorded in this session)");
    } else {
      for (const tr of turnReports) {
        printTurnReport(tr);
      }
    }

    if (sessionLogs.length > 0) {
      console.log(`[Session-level Logs without turnId: ${sessionLogs.length}]`);
      for (const l of sessionLogs) {
        console.log(
          `  ${fmtTime(l.ts)} ${String(l.level).toUpperCase().padEnd(5)} ${l.subsystem}/${l.event} ${l.summary}`,
        );
      }
    }
  } finally {
    studioDb?.close();
    logsDb?.close();
  }
}

main();
