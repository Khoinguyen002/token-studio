import type {
  AdapterStatus,
  AgentEngine,
  RunTurnInput,
  RunTurnResult,
  StudioEvent,
} from "@studio/protocol";

/**
 * Registry descriptor for the Node-side Antigravity ACP Strict Thin Client.
 *
 * Execution is handled on the server by `AgyAcpRuntimeManager` over the remote
 * node's `/tunnel/client-exec` stream so the unmodified `agy acp` binary runs
 * directly on the user's machine with its own native login, tools, background
 * tasks, subagents, and session history.
 */
export class AgyAcpAdapter implements AgentEngine {
  readonly id = "agy-acp" as const;
  readonly label = "Antigravity ACP (Node Thin Client)";
  readonly description =
    "Launches unmodified `agy acp` directly on the selected remote node over ssh-fleet stdio. Native tools, subagents, background tasks, artifacts, and interactive permissions.";
  readonly protocol = "ACP JSON-RPC 2.0 (Node stdio via sf)";
  readonly supportsResume = true;

  async checkAvailability(): Promise<AdapterStatus> {
    return {
      id: this.id,
      label: this.label,
      description: this.description,
      protocol: this.protocol,
      supportsResume: this.supportsResume,
      available: true,
      version: "node-side (check per-node status)",
      installHint:
        "Install Antigravity CLI >= 1.5.10 on your node and sign in natively (`agy` or `agy acp --login`).",
    };
  }

  async runTurn(
    _input: RunTurnInput,
    _emit: (event: StudioEvent) => void,
    _signal: AbortSignal,
  ): Promise<RunTurnResult> {
    throw new Error(
      "agy-acp runs directly on the selected remote node via AgyAcpRuntimeManager, not locally on the Hub.",
    );
  }
}
