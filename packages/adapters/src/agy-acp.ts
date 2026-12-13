import type {
  AdapterStatus,
  AgentEngine,
  RunTurnInput,
  RunTurnResult,
  StudioEvent,
} from "@studio/protocol";
import { findBinary, getBinaryVersion } from "./process-utils.js";

/**
 * Registry descriptor for Hub-hosted Antigravity ACP (`agy acp`).
 *
 * Execution is orchestrated on the server by `AgyAcpRuntimeManager` using
 * isolated Hub HOME, fail-closed Egress Proxy, Pure Hub permission guards,
 * and `studio_node` / `studio_tasks` HTTP MCP servers.
 */
export class AgyAcpAdapter implements AgentEngine {
  readonly id = "agy-acp" as const;
  readonly label = "Antigravity ACP (Hub Centralized + MCP)";
  readonly description =
    "Runs `agy acp` centrally on the Hub through the Egress Proxy with isolated auth, Pure Hub permission guards, and `studio_node` / `studio_tasks` MCP access to remote nodes.";
  readonly protocol = "ACP JSON-RPC 2.0 (Hub stdio + HTTP MCP)";
  readonly supportsResume = true;

  async checkAvailability(): Promise<AdapterStatus> {
    const binaryPath = findBinary("agy");
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        description: this.description,
        protocol: this.protocol,
        supportsResume: this.supportsResume,
        available: false,
        reason: "Binary `agy` not found in PATH on Hub server",
        installHint:
          "Install Antigravity CLI (>= 1.5.10) on the Hub server and sign in via Settings → Runtime.",
      };
    }

    const version = await getBinaryVersion(binaryPath);
    return {
      id: this.id,
      label: this.label,
      description: this.description,
      protocol: this.protocol,
      supportsResume: this.supportsResume,
      available: true,
      binaryPath,
      version,
    };
  }

  async runTurn(
    _input: RunTurnInput,
    _emit: (event: StudioEvent) => void,
    _signal: AbortSignal,
  ): Promise<RunTurnResult> {
    throw new Error(
      "agy-acp is orchestrated by AgyAcpRuntimeManager on the server.",
    );
  }
}
