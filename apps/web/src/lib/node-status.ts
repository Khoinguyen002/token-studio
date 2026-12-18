import type { NodePowerState, RemoteNodeSummary } from "@studio/protocol";

export interface PowerStateMeta {
  label: string;
  dotClass: string;
  badgeClass: string;
}

export const POWER_STATE_META: Record<NodePowerState, PowerStateMeta> = {
  active: {
    label: "active",
    dotClass: "bg-emerald-400",
    badgeClass: "bg-emerald-400 text-zinc-950",
  },
  "keep-awake": {
    label: "keep-awake",
    dotClass: "bg-amber-400",
    badgeClass: "bg-amber-400 text-zinc-950",
  },
  "soft-sleep": {
    label: "soft-sleep",
    dotClass: "bg-amber-300/60",
    badgeClass: "bg-amber-400 text-zinc-950",
  },
  sleeping: {
    label: "sleeping",
    dotClass: "bg-zinc-500",
    badgeClass: "bg-zinc-700 text-zinc-100",
  },
  offline: {
    label: "offline",
    dotClass: "bg-zinc-600",
    badgeClass: "bg-zinc-700 text-zinc-100",
  },
};

export function getPowerStateMeta(node: RemoteNodeSummary): PowerStateMeta {
  const state: NodePowerState = node.powerState || (node.online ? "active" : "offline");
  return POWER_STATE_META[state] ?? POWER_STATE_META.offline;
}

export function canWakeNode(node: RemoteNodeSummary): boolean {
  return (!node.online && Boolean(node.wol?.wakeRelayId)) || node.powerState === "soft-sleep";
}
