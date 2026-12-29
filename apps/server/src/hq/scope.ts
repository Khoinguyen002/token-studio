import type { HqApprovalItem, HqTaskRecord, ProjectRecord } from "@studio/protocol";
import type { StudioRepository } from "../db/repository.js";

export type ScopeCheckResult =
  | { ok: true }
  | { ok: false; status: 403; error: string };

export function resolveTaskNodeId(
  repo: Pick<StudioRepository, "getProject" | "getSession">,
  task: Pick<HqTaskRecord, "projectId" | "chiefSessionId">,
): string | null {
  if (task.projectId) {
    return repo.getProject(task.projectId)?.nodeId ?? null;
  }
  return repo.getSession(task.chiefSessionId)?.nodeId ?? null;
}

export function resolveApprovalNodeId(
  repo: Pick<StudioRepository, "getProject" | "getSession">,
  approval: Pick<HqApprovalItem, "projectId" | "chiefSessionId">,
): string | null {
  if (approval.projectId) {
    return repo.getProject(approval.projectId)?.nodeId ?? null;
  }
  return repo.getSession(approval.chiefSessionId)?.nodeId ?? null;
}

export function assertProjectInNode(
  project: Pick<ProjectRecord, "id" | "name" | "nodeId">,
  expectedNodeId?: string | null,
): ScopeCheckResult {
  const expected = expectedNodeId?.trim() || null;
  if (expected && project.nodeId !== expected) {
    return {
      ok: false,
      status: 403,
      error: `Project "${project.name}" belongs to node "${project.nodeId ?? "hub"}", not "${expected}".`,
    };
  }
  return { ok: true };
}

export function assertTaskOwnership(
  repo: Pick<StudioRepository, "getProject" | "getSession">,
  task: Pick<HqTaskRecord, "id" | "projectId" | "chiefSessionId">,
  opts?: { expectedNodeId?: string | null; expectedChiefSessionId?: string | null },
): ScopeCheckResult {
  const expectedChief = opts?.expectedChiefSessionId?.trim() || null;
  if (expectedChief && task.chiefSessionId !== expectedChief) {
    return {
      ok: false,
      status: 403,
      error: `Task "${task.id}" belongs to a different Chief session.`,
    };
  }
  const expectedNode = opts?.expectedNodeId?.trim() || null;
  if (expectedNode) {
    const taskNodeId = resolveTaskNodeId(repo, task);
    if (taskNodeId !== expectedNode) {
      return {
        ok: false,
        status: 403,
        error: `Task "${task.id}" belongs to node "${taskNodeId ?? "hub"}", not "${expectedNode}".`,
      };
    }
  }
  return { ok: true };
}

export function assertApprovalOwnership(
  repo: Pick<StudioRepository, "getProject" | "getSession">,
  approval: Pick<HqApprovalItem, "id" | "projectId" | "chiefSessionId">,
  opts?: { expectedNodeId?: string | null; expectedChiefSessionId?: string | null },
): ScopeCheckResult {
  const expectedChief = opts?.expectedChiefSessionId?.trim() || null;
  if (expectedChief && approval.chiefSessionId !== expectedChief) {
    return {
      ok: false,
      status: 403,
      error: `Approval "${approval.id}" belongs to a different Chief session.`,
    };
  }
  const expectedNode = opts?.expectedNodeId?.trim() || null;
  if (expectedNode) {
    const approvalNodeId = resolveApprovalNodeId(repo, approval);
    if (approvalNodeId !== expectedNode) {
      return {
        ok: false,
        status: 403,
        error: `Approval "${approval.id}" belongs to node "${approvalNodeId ?? "hub"}", not "${expectedNode}".`,
      };
    }
  }
  return { ok: true };
}
