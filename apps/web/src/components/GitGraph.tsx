import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import type { GitLogEntry } from "@studio/protocol";
import { api } from "../lib/api";
import { Button } from "./ui/Button";

const ROW_H = 30;
const LANE_W = 14;
const NODE_R = 3.5;
const MID_Y = ROW_H / 2;
const LANE_COLORS = [
  "#cabca5", // agy-accent (primary lane)
  "#6ca3b0", // agy-secondary (coastal teal)
  "#34d399", // emerald
  "#a78bfa", // violet
  "#fb7185", // rose
  "#22d3ee", // cyan
  "#a3e635", // lime
  "#f472b6", // pink
];

const laneColor = (lane: number): string => LANE_COLORS[lane % LANE_COLORS.length] ?? "#cabca5";
const laneX = (lane: number) => lane * LANE_W + LANE_W / 2;

interface RowLayout {
  /** Lane holding this commit's node */
  col: number;
  color: string;
  /** Lanes passing straight through the row (excluding col) */
  through: number[];
  /** Edges converging into the node from the row above (duplicate merge lanes) */
  incoming: Array<{ from: number; color: string }>;
  /** Whether a line enters the node from above */
  topStub: boolean;
  /** Edges leaving the node toward parent lanes at the row bottom */
  edges: Array<{ to: number; color: string }>;
}

/**
 * Classic lane assignment: each lane "waits" for a commit sha. A commit takes
 * the lane waiting for it (or a fresh one), then its first parent continues
 * that lane while extra parents open/merge into other lanes. Relies on
 * --topo-order so parents always appear below their children.
 */
function layoutGraph(commits: GitLogEntry[]): { rows: RowLayout[]; maxCols: number } {
  const lanes: Array<string | null> = [];
  const rows: RowLayout[] = [];
  let maxCols = 1;

  const allocLane = (sha: string): number => {
    const empty = lanes.indexOf(null);
    if (empty !== -1) {
      lanes[empty] = sha;
      return empty;
    }
    lanes.push(sha);
    return lanes.length - 1;
  };

  commits.forEach((commit) => {
    const found = lanes.indexOf(commit.sha);
    const col = found !== -1 ? found : allocLane(commit.sha);
    const color = laneColor(col);

    // Other lanes waiting for the same sha (multiple children merging here)
    // converge into this node from above and free their lane.
    const incoming: RowLayout["incoming"] = [];
    lanes.forEach((sha, l) => {
      if (sha === commit.sha && l !== col) {
        incoming.push({ from: l, color: laneColor(l) });
        lanes[l] = null;
      }
    });

    const through: number[] = [];
    lanes.forEach((sha, l) => {
      if (sha !== null && l !== col) through.push(l);
    });

    const edges: RowLayout["edges"] = [];
    lanes[col] = null;
    const [first, ...rest] = commit.parents;
    if (first) {
      const existing = lanes.indexOf(first);
      if (existing !== -1) {
        edges.push({ to: existing, color });
      } else {
        lanes[col] = first; // continue straight down the same lane
      }
    }
    for (const parent of rest) {
      const existing = lanes.indexOf(parent);
      if (existing !== -1) {
        edges.push({ to: existing, color: laneColor(existing) });
      } else {
        const nl = allocLane(parent);
        edges.push({ to: nl, color: laneColor(nl) });
      }
    }

    maxCols = Math.max(maxCols, lanes.length, col + 1);
    rows.push({ col, color, through, incoming, topStub: found !== -1, edges });
  });

  return { rows, maxCols };
}

function RowGraph({ row, width }: { row: RowLayout; width: number }) {
  const xc = laneX(row.col);
  return (
    <svg
      width={width}
      height={ROW_H}
      viewBox={`0 0 ${width} ${ROW_H}`}
      className="shrink-0"
      aria-hidden="true"
    >
      {row.through.map((l) => (
        <line
          key={`t${l}`}
          x1={laneX(l)}
          y1={0}
          x2={laneX(l)}
          y2={ROW_H}
          stroke={laneColor(l)}
          strokeWidth={1.5}
          opacity={0.5}
        />
      ))}
      {row.incoming.map((e, i) => (
        <path
          key={`i${i}`}
          d={`M ${laneX(e.from)} 0 C ${laneX(e.from)} ${MID_Y * 0.7}, ${xc} ${MID_Y * 0.3}, ${xc} ${MID_Y}`}
          fill="none"
          stroke={e.color}
          strokeWidth={1.5}
          opacity={0.7}
        />
      ))}
      {row.topStub && (
        <line x1={xc} y1={0} x2={xc} y2={MID_Y} stroke={row.color} strokeWidth={1.5} opacity={0.7} />
      )}
      {row.edges.map((e, i) => {
        const xt = laneX(e.to);
        return e.to === row.col ? (
          <line
            key={`e${i}`}
            x1={xc}
            y1={MID_Y}
            x2={xt}
            y2={ROW_H}
            stroke={e.color}
            strokeWidth={1.5}
            opacity={0.7}
          />
        ) : (
          <path
            key={`e${i}`}
            d={`M ${xc} ${MID_Y} C ${xc} ${MID_Y + MID_Y * 0.7}, ${xt} ${MID_Y + MID_Y * 0.3}, ${xt} ${ROW_H}`}
            fill="none"
            stroke={e.color}
            strokeWidth={1.5}
            opacity={0.7}
          />
        );
      })}
      <circle cx={xc} cy={MID_Y} r={NODE_R} fill={row.color} />
      <circle cx={xc} cy={MID_Y} r={NODE_R + 2} fill="none" stroke={row.color} strokeWidth={1} opacity={0.35} />
    </svg>
  );
}

function relativeTime(unixSeconds: number): string {
  if (!unixSeconds) return "";
  const diffMs = Date.now() - unixSeconds * 1000;
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(unixSeconds * 1000).toLocaleDateString();
}

function RefBadge({ label }: { label: string }) {
  const isHead = label.startsWith("HEAD");
  const text = label.replace("HEAD -> ", "HEAD → ");
  return (
    <span
      className={`shrink-0 text-[9px] font-mono font-medium px-1.5 py-px rounded-full ${
        isHead
          ? "bg-amber-400 text-zinc-950"
          : label.startsWith("tag:")
            ? "bg-violet-500 text-white"
            : "bg-coastal-500 text-white"
      }`}
    >
      {text}
    </span>
  );
}

interface GitGraphProps {
  sessionId: string;
  workDir: string;
  refreshNonce?: number;
}

export function GitGraph({ sessionId, workDir, refreshNonce = 0 }: GitGraphProps) {
  const graphId = useId();
  const [commits, setCommits] = useState<GitLogEntry[]>([]);
  const [isGitRepo, setIsGitRepo] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.gitLog(sessionId);
      setCommits(res.commits);
      setIsGitRepo(res.isGitRepo);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load, workDir, refreshNonce]);

  const { rows, maxCols } = layoutGraph(commits);
  const graphWidth = maxCols * LANE_W;

  return (
    <div className="h-full min-h-0 flex flex-col">
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 text-xs text-zinc-400 border-b border-white/[0.06]">
        <span className="font-mono tabular-nums truncate">
          {isGitRepo ? `Commit graph · ${commits.length} commits` : "Not a git repository"}
        </span>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void load()}
          disabled={loading}
          aria-busy={loading}
          className="gap-1.5 shrink-0"
        >
          <RefreshCw aria-hidden="true" className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          <span>Refresh</span>
        </Button>
      </div>

      <div className="flex-1 min-h-0 overflow-auto overscroll-contain p-3">
        {error ? (
          <div role="alert" className="py-12 text-center text-xs text-rose-300">
            Failed to load git log: {error}
          </div>
        ) : !isGitRepo ? (
          <div className="py-12 text-center text-xs text-zinc-500">
            This workspace is not a git repository.
          </div>
        ) : commits.length === 0 ? (
          <div role="status" className="py-12 text-center text-xs text-zinc-500">
            {loading ? "Loading commits…" : "No commits yet."}
          </div>
        ) : (
          <ul className="space-y-0">
            {commits.map((commit, i) => {
              const row = rows[i];
              if (!row) return null;
              const authored = new Date(commit.authoredAt * 1000);
              const detailsId = `${graphId}-${commit.sha}`;
              return (
                <li
                  key={commit.sha}
                  className="flex items-center gap-2 rounded-md hover:bg-white/[0.04] transition-colors"
                  style={{ height: ROW_H }}
                  title={`${commit.sha}\n${commit.authorName} · ${authored.toLocaleString()}\n\n${commit.subject}`}
                >
                  <RowGraph row={row} width={graphWidth} />
                  <button
                    type="button"
                    popoverTarget={detailsId}
                    className="shrink-0 h-6 cursor-pointer font-mono text-[11px] text-amber-300 underline decoration-amber-300/40 underline-offset-2 hover:text-amber-100"
                  >
                    <span aria-hidden="true">{commit.shortSha}</span>
                    <span className="sr-only">
                      {commit.sha} · {commit.authorName} · {authored.toLocaleString()}
                    </span>
                  </button>
                  <div
                    id={detailsId}
                    popover="auto"
                    className="m-auto w-80 max-w-[90vw] rounded-xl border border-white/[0.1] bg-agy-elevated p-3 text-xs text-zinc-200 shadow-xl break-words"
                  >
                    <p>{commit.subject}</p>
                    <p className="my-2 font-mono text-amber-200">{commit.sha}</p>
                    {commit.authorName} · <time dateTime={authored.toISOString()}>{authored.toLocaleString()}</time>
                  </div>
                  {commit.refs.map((ref) => (
                    <RefBadge key={ref} label={ref} />
                  ))}
                  <span className="min-w-0 flex-1 truncate text-xs text-zinc-200">
                    {commit.subject}
                  </span>
                  <time dateTime={authored.toISOString()} aria-hidden="true" className="ml-auto shrink-0 text-[10px] text-zinc-500">
                    <span className="hidden md:inline">{commit.authorName} · </span>
                    {relativeTime(commit.authoredAt)}
                  </time>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
