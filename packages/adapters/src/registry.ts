import type { AdapterId, AdapterStatus, AgentEngine } from "@studio/protocol";
import { AcpAdapter, type AcpAdapterOptions } from "./acp.js";
import { AgyAcpAdapter } from "./agy-acp.js";
import { ClaudeCodeAdapter, type ClaudeCodeAdapterOptions } from "./claude-code.js";
import { CodexOpenAiAdapter, type CodexOpenAiAdapterOptions } from "./codex-openai.js";
import { CodexAdapter, type CodexAdapterOptions } from "./codex.js";
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from "./opencode.js";
import {
  type ConcurrencyProviderBucket,
  type ConcurrencySemaphore,
  ProviderConcurrencyPool,
} from "./semaphore.js";

export interface AdapterRegistryOptions {
  maxConcurrentAgents: number;
  providerConcurrencyLimits?: Partial<Record<ConcurrencyProviderBucket, number>>;
  opencode: OpenCodeAdapterOptions;
  acp: AcpAdapterOptions;
  codex?: CodexAdapterOptions;
  codexOpenAi?: CodexOpenAiAdapterOptions;
  claudeCode?: ClaudeCodeAdapterOptions;
}

export class AdapterRegistry {
  readonly concurrency: ProviderConcurrencyPool;
  /** Backwards-compatible alias to the Token Plan (`codex`) semaphore. */
  readonly semaphore: ConcurrencySemaphore;
  private readonly adapters: Map<AdapterId, AgentEngine>;

  constructor(options: AdapterRegistryOptions) {
    const codexLimit = options.providerConcurrencyLimits?.codex ?? options.maxConcurrentAgents;
    this.concurrency = new ProviderConcurrencyPool({
      codex: codexLimit,
      "codex-openai": options.providerConcurrencyLimits?.["codex-openai"] ?? 4,
      "agy-acp": options.providerConcurrencyLimits?.["agy-acp"] ?? 4,
      "claude-code": options.providerConcurrencyLimits?.["claude-code"] ?? 4,
    });
    this.semaphore = this.concurrency.semaphoreFor("codex");
    this.adapters = new Map<AdapterId, AgentEngine>([
      ["claude-code", new ClaudeCodeAdapter(options.claudeCode)],
      ["codex", new CodexAdapter(options.codex)],
      ["codex-openai", new CodexOpenAiAdapter(options.codexOpenAi)],
      ["muse", {
        id: "muse", label: "Muse", description: "Muse Web via Noise-XX WS + Remote MCP",
        protocol: "Noise-XX WS + Remote MCP", supportsResume: true,
        async checkAvailability() {
          return {id:"muse" as const,label:"Muse",description:"Direct Noise-XX WebSocket + Remote MCP (no extension needed)",protocol:"Noise-XX WS + Remote MCP",supportsResume:true,available:true};
        },
        async runTurn() { throw Error("Muse requires a Hub project session"); }
      }],
      ["opencode", new OpenCodeAdapter(options.opencode)],
      ["acp", new AcpAdapter(options.acp)],
      ["agy-acp", new AgyAcpAdapter()],
    ]);
  }

  get(id: AdapterId): AgentEngine {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      throw new Error(`Unknown adapter: ${id}`);
    }
    return adapter;
  }

  async listStatus(): Promise<AdapterStatus[]> {
    return Promise.all([...this.adapters.values()].map((a) => a.checkAvailability()));
  }
}
