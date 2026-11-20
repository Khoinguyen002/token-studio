import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitStatusEntry } from "@studio/protocol";
import { resolveSafePath } from "./fs.js";

const execFileAsync = promisify(execFile);
const MAX_DIFF_BYTES = 1024 * 1024; // 1 MB

async function runGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: MAX_DIFF_BYTES,
      timeout: 5000,
    });
    return stdout;
  } catch {
    return null;
  }
}

export async function getGitStatus(workspaceRoot: string): Promise<{
  isGitRepo: boolean;
  branch?: string;
  entries: GitStatusEntry[];
}> {
  const branchOut = await runGit(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branchOut === null) {
    return { isGitRepo: false, entries: [] };
  }

  const statusOut = await runGit(workspaceRoot, ["status", "--porcelain=v1", "-uall"]);
  const entries: GitStatusEntry[] = [];

  if (statusOut) {
    for (const rawLine of statusOut.split("\n")) {
      if (rawLine.length < 4) continue;
      const x = rawLine[0] ?? " ";
      const y = rawLine[1] ?? " ";
      const filePath = rawLine.slice(3).trim();
      entries.push({
        path: filePath,
        status: `${x}${y}`.trim() || "M",
        staged: x !== " " && x !== "?",
      });
    }
  }

  return {
    isGitRepo: true,
    branch: branchOut.trim(),
    entries,
  };
}

export async function getGitFileOriginal(
  workspaceRoot: string,
  relPath: string,
): Promise<{ original: string; diff: string }> {
  // Validate path safety before invoking git
  resolveSafePath(workspaceRoot, relPath);
  const normalized = relPath.replace(/^\/+/, "");
  const [original, diff] = await Promise.all([
    runGit(workspaceRoot, ["show", `HEAD:${normalized}`]),
    runGit(workspaceRoot, ["diff", "--", normalized]),
  ]);

  return {
    original: original ?? "",
    diff: diff ?? "",
  };
}
