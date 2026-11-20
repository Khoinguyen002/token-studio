import crypto from "node:crypto";
import {
  mergeLiveTokenPlanModels,
  TOKEN_PLAN_ENDPOINTS,
  TOKEN_PLAN_MODELS,
  type TokenPlanModel,
} from "@studio/protocol";
import { z } from "zod";
import type { LoggerBus } from "../logging/bus.js";

const CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;

const OpenAiModelsResponseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      created: z.number().optional(),
      owned_by: z.string().optional(),
    }),
  ),
});

export interface ModelCatalogResult {
  source: "live" | "fallback";
  fetchedAt: number | null;
  totalLiveCount: number;
  models: TokenPlanModel[];
  multimodalModels: TokenPlanModel[];
  error?: string;
}

interface CacheEntry {
  keyHash: string;
  expiresAt: number;
  result: ModelCatalogResult;
}

function hashKey(apiKey: string): string {
  return crypto.createHash("sha256").update(apiKey).digest("hex");
}

function buildFallbackResult(error?: string): ModelCatalogResult {
  return {
    source: "fallback",
    fetchedAt: null,
    totalLiveCount: 0,
    models: TOKEN_PLAN_MODELS.map((m) => ({ ...m, source: "fallback" })),
    multimodalModels: [],
    error,
  };
}

export class ModelCatalogService {
  private readonly loggerBus?: LoggerBus;
  private cache: CacheEntry | null = null;
  private inFlight: { keyHash: string; promise: Promise<ModelCatalogResult> } | null = null;

  constructor(loggerBus?: LoggerBus) {
    this.loggerBus = loggerBus;
  }

  invalidate(): void {
    this.cache = null;
  }

  async getModels(
    apiKey: string,
    options?: { force?: boolean },
  ): Promise<ModelCatalogResult> {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      return buildFallbackResult();
    }

    const keyHash = hashKey(trimmedKey);
    const now = Date.now();

    if (
      !options?.force &&
      this.cache &&
      this.cache.keyHash === keyHash &&
      now < this.cache.expiresAt
    ) {
      return this.cache.result;
    }

    if (this.inFlight && this.inFlight.keyHash === keyHash) {
      return this.inFlight.promise;
    }

    const promise = this.fetchFromAlibaba(trimmedKey, keyHash).finally(() => {
      if (this.inFlight?.keyHash === keyHash) {
        this.inFlight = null;
      }
    });

    this.inFlight = { keyHash, promise };
    return promise;
  }

  private async fetchFromAlibaba(
    apiKey: string,
    keyHash: string,
  ): Promise<ModelCatalogResult> {
    const endpoint = `${TOKEN_PLAN_ENDPOINTS.openaiBaseUrl.replace(/\/+$/, "")}/models`;
    const startedAt = Date.now();

    try {
      const res = await fetch(endpoint, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        const detail = bodyText ? `: ${bodyText.slice(0, 180)}` : "";
        throw new Error(`HTTP ${res.status}${detail}`);
      }

      const rawJson = await res.json();
      const parsed = OpenAiModelsResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new Error("Unexpected /v1/models payload shape");
      }

      const { chatModels, multimodalModels } = mergeLiveTokenPlanModels(parsed.data.data);
      const fetchedAt = Date.now();
      const result: ModelCatalogResult = {
        source: "live",
        fetchedAt,
        totalLiveCount: parsed.data.data.length,
        models: chatModels,
        multimodalModels,
      };

      this.cache = {
        keyHash,
        expiresAt: fetchedAt + CACHE_TTL_MS,
        result,
      };

      this.loggerBus?.info(
        "system",
        "models.sync",
        `Synced ${chatModels.length} chat model(s) & ${multimodalModels.length} multimodal model(s) from Alibaba Token Plan`,
        {
          durationMs: fetchedAt - startedAt,
          data: {
            chatCount: chatModels.length,
            multimodalCount: multimodalModels.length,
            totalLiveCount: parsed.data.data.length,
          },
        },
      );

      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.loggerBus?.warn(
        "system",
        "models.sync_failed",
        `Failed to fetch Token Plan models from Alibaba (${msg}); using fallback catalog`,
        { durationMs: Date.now() - startedAt },
      );

      if (this.cache && this.cache.keyHash === keyHash) {
        return {
          ...this.cache.result,
          error: msg,
        };
      }

      return buildFallbackResult(msg);
    }
  }
}
