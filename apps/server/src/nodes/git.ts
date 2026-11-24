import type { GitLogEntry, GitStatusEntry } from "@studio/protocol";
import { PathSecurityError } from "../workspace/fs.js";
import { resolveNodeScopedPath } from "./paths.js";
import type { SfClient } from "./sf-client.js";

const GIT_STATUS_TIMEOUT_MS = 15_000;
const GIT_PROBE_TIMEOUT_MS = 10_000;
const GIT_LOG_FORMAT = "--pretty=format:%H%x1f%P%x1f%h%x1f%an%x1f%at%x1f%s%x1f%D";

/**
 * Quote a single git CLI argument safely for bash (POSIX) or powershell.exe (Windows).
 * Rejects control characters that could break single-line command parsing.
 */
export function shellQuote(arg: string, isWindows: boolean): string {
  if (/[\0\r\n]/.test(arg)) {
    throw new Error("Invalid control character in git argument");
  }
  if (isWindows) {
    return `'${arg.replace(/'/g, "''")}'`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

async function resolveNodeIsWindows(sf: SfClient, nodeId: string): Promise<boolean> {
  const node = await sf.getNode(nodeId).catch(() => null);
  const os = node?.os?.toLowerCase() ?? "";
  const platform = node?.platform?.toLowerCase() ?? "";
  return os === "windows" || platform.startsWith("windows");
}

function parseBranchHeader(headerLine: string): string | undefined {
  const rest = headerLine.slice(3).trim();
  if (!rest) return undefined;
  const unbornMatch = /^(?:No commits yet|Initial commit) on (.+)$/.exec(rest);
  if (unbornMatch?.[1]) {
    return unbornMatch[1].trim();
  }
  if (rest.startsWith("HEAD (no branch)")) {
    return "HEAD";
  }
  const dotsIdx = rest.indexOf("...");
  const branchPart = dotsIdx !== -1 ? rest.slice(0, dotsIdx) : rest.split(/\s+/)[0] ?? "";
  return branchPart.trim() || undefined;
}

export function parsePorcelainStatusWithBranch(output: string): {
  branch?: string;
  entries: GitStatusEntry[];
} {
  let branch: string | undefined;
  const entries: GitStatusEntry[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.startsWith("## ")) {
      branch = parseBranchHeader(line);
      continue;
    }
    if (line.length < 4) continue;
    const x = line[0] ?? " ";
    const y = line[1] ?? " ";
    const status = `${x}${y}`.trim() || "M";
    let filePath = line.slice(3).trim();
    if (status.includes("R") && filePath.includes(" -> ")) {
      const idx = filePath.lastIndexOf(" -> ");
      if (idx !== -1) {
        filePath = filePath.slice(idx + 4).trim();
      }
    }
    if (!filePath) continue;
    entries.push({
      path: filePath,
      status,
      staged: x !== " " && x !== "?",
    });
  }
  return { branch, entries };
}

export async function getNodeGitStatus(
  sf: SfClient,
  nodeId: string,
  basePath: string,
): Promise<{
  isGitRepo: boolean;
  branch?: string;
  entries: GitStatusEntry[];
}> {
  const statusRes = await sf.exec(
    nodeId,
    "git -c core.quotepath=false status --porcelain=v1 -b -uall",
    basePath,
    GIT_STATUS_TIMEOUT_MS,
  );
  if (statusRes.exitCode !== 0) {
    return { isGitRepo: false, entries: [] };
  }

  const parsed = parsePorcelainStatusWithBranch(statusRes.output);
  return {
    isGitRepo: true,
    branch: parsed.branch,
    entries: parsed.entries,
  };
}

export async function getNodeGitLog(
  sf: SfClient,
  nodeId: string,
  basePath: string,
  limit = 60,
): Promise<{ isGitRepo: boolean; commits: GitLogEntry[] }> {
  const isWindows = await resolveNodeIsWindows(sf, nodeId);
  const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
  const fmt = shellQuote(GIT_LOG_FORMAT, isWindows);
  const logRes = await sf.exec(
    nodeId,
    `git -c core.quotepath=false log --topo-order -n ${safeLimit} ${fmt}`,
    basePath,
    GIT_STATUS_TIMEOUT_MS,
  );

  if (logRes.exitCode !== 0) {
    const out = (logRes.output ?? "").toLowerCase();
    if (
      out.includes("does not have any commits yet") ||
      out.includes("bad default revision")
    ) {
      return { isGitRepo: true, commits: [] };
    }
    if (out.includes("not a git repository")) {
      return { isGitRepo: false, commits: [] };
    }
    // Fallback probe only when exit code != 0 with an unrecognized error
    const probeRes = await sf.exec(
      nodeId,
      "git rev-parse --is-inside-work-tree",
      basePath,
      GIT_PROBE_TIMEOUT_MS,
    );
    return {
      isGitRepo: probeRes.exitCode === 0 && probeRes.output.trim() === "true",
      commits: [],
    };
  }

  const commits: GitLogEntry[] = [];
  if (logRes.output) {
    for (const rawLine of logRes.output.split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      if (!line.trim()) continue;
      const [sha, parents, shortSha, authorName, at, subject, refs] = line.split("\x1f");
      if (!sha) continue;
      commits.push({
        sha,
        shortSha: shortSha || sha.slice(0, 7),
        parents: parents ? parents.split(" ").filter(Boolean) : [],
        subject: subject ?? "",
        authorName: authorName ?? "",
        authoredAt: Number(at) || 0,
        refs: refs ? refs.split(",").map((r) => r.trim()).filter(Boolean) : [],
      });
    }
  }
  return { isGitRepo: true, commits };
}

export async function getNodeGitFileOriginal(
  sf: SfClient,
  nodeId: string,
  basePath: string,
  relPath: string,
): Promise<{ original: string; diff: string }> {
  const scoped = resolveNodeScopedPath(basePath, relPath, false);
  if (!scoped.ok) {
    throw new PathSecurityError(scoped.error);
  }
  if (/[\0\r\n]/.test(scoped.displayPath)) {
    throw new PathSecurityError("Invalid control character in git file path.");
  }

  const isWindows = await resolveNodeIsWindows(sf, nodeId);
  const qHeadPath = shellQuote(`HEAD:${scoped.displayPath}`, isWindows);
  const qRelPath = shellQuote(scoped.displayPath, isWindows);

  const [origRes, headDiffRes] = await Promise.all([
    sf.exec(nodeId, `git -c core.quotepath=false show ${qHeadPath}`, basePath, GIT_STATUS_TIMEOUT_MS),
    sf.exec(nodeId, `git -c core.quotepath=false diff HEAD -- ${qRelPath}`, basePath, GIT_STATUS_TIMEOUT_MS),
  ]);

  let diff = headDiffRes.exitCode === 0 ? headDiffRes.output : "";
  if (headDiffRes.exitCode !== 0) {
    const fallbackDiff = await sf.exec(
      nodeId,
      `git -c core.quotepath=false diff -- ${qRelPath}`,
      basePath,
      GIT_STATUS_TIMEOUT_MS,
    );
    diff = fallbackDiff.exitCode === 0 ? fallbackDiff.output : "";
  }

  return {
    original: origRes.exitCode === 0 ? origRes.output : "",
    diff,
  };
}
