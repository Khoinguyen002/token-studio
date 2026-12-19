import {
  normalizeEffort,
  resolveEffortSpec,
  toEffectiveEffortSpecFromModel,
  type AdapterId,
  type EffectiveEffortSpec,
  type EffortEngine,
  type ResolvedProviderDefaultThinkingByProvider,
} from "@studio/protocol";
import type { ClaudeCodeService } from "../claude-code/service.js";
import type { OpenAiCompatService } from "../openai-compat/service.js";

export interface CompatModelEffortResolution {
  engine: EffortEngine;
  providerId?: string;
  spec: EffectiveEffortSpec;
  modelEffortSpecs: Record<string, EffectiveEffortSpec>;
}

/**
 * Resolves the canonical `EffectiveEffortSpec` (plus sibling catalog specs for auxiliary
 * requests) for a compat adapter (`claude-code` or `codex`), returning `null` for native
 * runtime-catalog engines (`agy-acp`, `codex-openai`).
 */
export function resolveCompatModelEffort(params: {
  adapterId: AdapterId;
  modelId: string;
  accountId?: string | null;
  claudeCodeService?: ClaudeCodeService;
  openAiCompatService?: OpenAiCompatService;
}): CompatModelEffortResolution | null {
  const { adapterId, modelId, accountId, claudeCodeService, openAiCompatService } = params;
  if (adapterId === "claude-code") {
    if (!claudeCodeService) {
      const spec = resolveEffortSpec({ modelId, engine: "claude-code" });
      return {
        engine: "claude-code",
        spec,
        modelEffortSpecs: modelId ? { [modelId]: spec } : {},
      };
    }
    const resolvedId = claudeCodeService.resolveProfileId(accountId ?? undefined);
    const providerId = resolvedId
      ? (claudeCodeService.getTurnCredentials(resolvedId)?.providerId ??
        claudeCodeService.getProfiles().find((p) => p.id === resolvedId)?.providerId)
      : undefined;
    const models = claudeCodeService.getModels(resolvedId);
    const modelEffortSpecs: Record<string, EffectiveEffortSpec> = {};
    for (const m of models) {
      modelEffortSpecs[m.id] = toEffectiveEffortSpecFromModel(m, {
        engine: "claude-code",
        providerId,
      });
    }
    const spec =
      (Object.hasOwn(modelEffortSpecs, modelId) ? modelEffortSpecs[modelId] : undefined) ??
      resolveEffortSpec({ modelId, engine: "claude-code", providerId });
    if (modelId && !Object.hasOwn(modelEffortSpecs, modelId)) {
      modelEffortSpecs[modelId] = spec;
    }
    return {
      engine: "claude-code",
      ...(providerId ? { providerId } : {}),
      spec,
      modelEffortSpecs,
    };
  }

  if (adapterId === "codex") {
    if (!openAiCompatService) {
      const spec = resolveEffortSpec({
        modelId,
        engine: "codex",
        providerId: "alibaba",
      });
      return {
        engine: "codex",
        providerId: "alibaba",
        spec,
        modelEffortSpecs: modelId ? { [modelId]: spec } : {},
      };
    }
    const resolvedId = openAiCompatService.resolveProfileId(accountId ?? undefined);
    const providerId = resolvedId
      ? (openAiCompatService.getTurnCredentials(resolvedId)?.providerId ??
        openAiCompatService.getProfiles().find((p) => p.id === resolvedId)?.providerId)
      : "alibaba";
    const models = openAiCompatService.getModels(resolvedId);
    const modelEffortSpecs: Record<string, EffectiveEffortSpec> = {};
    for (const m of models) {
      modelEffortSpecs[m.id] = toEffectiveEffortSpecFromModel(m, {
        engine: "codex",
        providerId,
      });
    }
    const spec =
      (Object.hasOwn(modelEffortSpecs, modelId) ? modelEffortSpecs[modelId] : undefined) ??
      resolveEffortSpec({ modelId, engine: "codex", providerId });
    if (modelId && !Object.hasOwn(modelEffortSpecs, modelId)) {
      modelEffortSpecs[modelId] = spec;
    }
    return {
      engine: "codex",
      ...(providerId ? { providerId } : {}),
      spec,
      modelEffortSpecs,
    };
  }

  return null;
}

export function coerceThinkingLevelForSpec(
  requested: string | null | undefined,
  spec: EffectiveEffortSpec,
  ctx: { modelId: string; engine: EffortEngine; providerId?: string },
): string | undefined {
  if (!spec.supported) return undefined;
  const trimmed = requested?.trim();
  if (!trimmed) return undefined;
  return normalizeEffort(trimmed, spec, ctx);
}

export function lookupProviderDefaultThinking(
  map: ResolvedProviderDefaultThinkingByProvider | null | undefined,
  adapterId: string,
  modelId: string,
): string | undefined {
  if (!map || !modelId) return undefined;
  const bucket =
    adapterId === "codex" ||
    adapterId === "codex-openai" ||
    adapterId === "agy-acp" ||
    adapterId === "claude-code"
      ? map[adapterId]
      : undefined;
  const raw = bucket?.[modelId];
  const trimmed = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return trimmed || undefined;
}
