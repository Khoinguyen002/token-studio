import type { AdapterId, AdapterStatus, AgentEngine } from "@studio/protocol";
import { AcpAdapter, type AcpAdapterOptions } from "./acp.js";
import { AgyAcpAdapter } from "./agy-acp.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexOpenAiAdapter, type CodexOpenAiAdapterOptions } from "./codex-openai.js";
import { CodexAdapter, type CodexAdapterOptions } from "./codex.js";
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from "./opencode.js";
import { ConcurrencySemaphore } from "./semaphore.js";

export interface AdapterRegistryOptions {
  maxConcurrentAgents: number;
  opencode: OpenCodeAdapterOptions;
  acp: AcpAdapterOptions;
  codex?: CodexAdapterOptions;
  codexOpenAi?: CodexOpenAiAdapterOptions;
}

export class AdapterRegistry {
  readonly semaphore: ConcurrencySemaphore;
  private readonly adapters: Map<AdapterId, AgentEngine>;

  constructor(options: AdapterRegistryOptions) {
    this.semaphore = new ConcurrencySemaphore(options.maxConcurrentAgents);
    this.adapters = new Map<AdapterId, AgentEngine>([
      ["claude-code", new ClaudeCodeAdapter()],
      ["codex", new CodexAdapter(options.codex)],
      ["codex-openai", new CodexOpenAiAdapter(options.codexOpenAi)],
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
