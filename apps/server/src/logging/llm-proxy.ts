import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import {
  buildOpenRouterProviderPayload,
  isNightDiscountActive,
  normalizeEffort,
  normalizeReasoningEffortForModel,
  resolveEffortSpec,
  sanitizeOpenRouterProviderRouting,
  TOKEN_PLAN_ENDPOINTS,
  type AdapterId,
  type ClaudeCodeAuthHeaderMode,
  type EffectiveEffortSpec,
  type LlmCapturedToolCall,
  type LlmProvider,
  type LlmRequestStatus,
  type LlmRequestUsage,
  type LlmStreamMetrics,
  type OpenRouterProviderRouting,
  type ProxyConfig,
} from "@studio/protocol";
import type { Context } from "hono";
import type { LoggerBus } from "./bus.js";
import { maskSecretValue, redactValue, type RedactContext } from "./redact.js";
import type { LogStore } from "./store.js";

const UPSTREAM_TIMEOUT_MS = 650_000; // > 600s Claude CLI API_TIMEOUT_MS
const TOKEN_GRACE_MS = 5_000;
const MAX_NON_STREAM_CAPTURE = 2 * 1024 * 1024;

const STRIP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
  "accept-encoding",
  "te",
  "trailer",
  "upgrade",
  "x-api-key",
  "authorization",
]);

const STRIP_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

const FORBIDDEN_EXTRA_HEADER_NAMES = new Set([
  ...STRIP_REQUEST_HEADERS,
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);
const SAFE_EXTRA_HEADER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EXTRA_HEADER_CONTROL_RE = /[\r\n\0]/;

function sanitizeProxyExtraHeaders(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    if (!SAFE_EXTRA_HEADER_NAME_RE.test(key) || FORBIDDEN_EXTRA_HEADER_NAMES.has(key)) {
      continue;
    }
    const val = String(rawVal ?? "").trim();
    if (EXTRA_HEADER_CONTROL_RE.test(val) || EXTRA_HEADER_CONTROL_RE.test(rawKey)) {
      continue;
    }
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export type LlmProxyLiveEvent =
  | { type: "thinking_delta"; itemId: string; delta: string }
  | { type: "text_delta"; itemId: string; delta: string }
  | { type: "web_search_start"; itemId: string; query?: string; action?: unknown }
  | { type: "web_search_done"; itemId: string; query?: string; action?: unknown };

interface EphemeralTokenEntry {
  token: string;
  sessionId: string;
  turnId: string;
  traceId: string;
  adapterId: AdapterId;
  realApiKey: string;
  providerId?: string;
  profileId?: string;
  upstreamBaseUrl?: string;
  authHeaderMode?: ClaudeCodeAuthHeaderMode;
  extraHeaders?: Record<string, string>;
  nightDiscountEnabled?: boolean;
  selectedModelId?: string;
  selectedModelEffortSpec?: EffectiveEffortSpec;
  modelEffortSpecs?: Record<string, EffectiveEffortSpec>;
  openRouterProviderRouting?: Record<string, OpenRouterProviderRouting>;
  turnAbortSignal: AbortSignal;
  onLiveEvent?: (event: LlmProxyLiveEvent) => void;
  graceTimer?: NodeJS.Timeout;
}

export interface SseAccumulator {
  actualModel?: string;
  stopReason?: string;
  receivedTerminalEvent: boolean;
  usage: LlmRequestUsage;
  thinking: string;
  text: string;
  toolCalls: Map<number | string, { id?: string; name: string; rawArgs: string; objArgs?: unknown }>;
  startedWebSearchIds: Set<string>;
  currentBlockIndex: number;
  sseEventCount: number;
  thinkingChunkCount: number;
  textChunkCount: number;
  firstThinkingAt?: number;
  firstTextAt?: number;
  lastEventAt?: number;
  maxChunkGapMs: number;
}

export function createAccumulator(): SseAccumulator {
  return {
    receivedTerminalEvent: false,
    usage: {},
    thinking: "",
    text: "",
    toolCalls: new Map(),
    startedWebSearchIds: new Set(),
    currentBlockIndex: -1,
    sseEventCount: 0,
    thinkingChunkCount: 0,
    textChunkCount: 0,
    maxChunkGapMs: 0,
  };
}

function extractWebSearchHint(action: unknown): string | undefined {
  if (!action || typeof action !== "object") return undefined;
  const obj = action as Record<string, unknown>;
  if (typeof obj.query === "string" && obj.query.trim()) return obj.query.trim();
  if (typeof obj.url === "string" && obj.url.trim()) return obj.url.trim();
  if (typeof obj.pattern === "string" && obj.pattern.trim()) return obj.pattern.trim();
  return undefined;
}

export function finalizeToolCalls(acc: SseAccumulator): LlmCapturedToolCall[] {
  const out: LlmCapturedToolCall[] = [];
  for (const tc of acc.toolCalls.values()) {
    let args: unknown = tc.objArgs;
    if (args === undefined) {
      if (tc.rawArgs.trim()) {
        try {
          args = JSON.parse(tc.rawArgs);
        } catch {
          args = tc.rawArgs;
        }
      } else {
        args = {};
      }
    }
    out.push({ id: tc.id, name: tc.name, arguments: args });
  }
  return out;
}

function applyAnthropicUsage(
  u: Record<string, unknown>,
  target: SseAccumulator["usage"],
  isDelta = false,
): void {
  const uncachedIn = typeof u.input_tokens === "number" ? u.input_tokens : undefined;
  const cacheRead =
    typeof u.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : undefined;
  const cacheWrite =
    typeof u.cache_creation_input_tokens === "number"
      ? u.cache_creation_input_tokens
      : undefined;

  if (!isDelta) {
    if (uncachedIn !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
      // Anthropic keeps input_tokens disjoint from cache_read/cache_creation; normalize to total input.
      target.inputTokens = (uncachedIn ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    }
    if (cacheRead !== undefined) target.cachedTokens = cacheRead;
    if (cacheWrite !== undefined) target.cacheWriteTokens = cacheWrite;
  } else if (uncachedIn !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
    const deltaTotal = (uncachedIn ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    if (deltaTotal > 0) {
      const nextCacheRead =
        cacheRead !== undefined && (cacheRead > 0 || target.cachedTokens === undefined)
          ? cacheRead
          : (target.cachedTokens ?? 0);
      const nextCacheWrite =
        cacheWrite !== undefined && (cacheWrite > 0 || target.cacheWriteTokens === undefined)
          ? cacheWrite
          : (target.cacheWriteTokens ?? 0);
      const nextUncached =
        uncachedIn !== undefined
          ? uncachedIn
          : Math.max(
              0,
              (target.inputTokens ?? 0) -
                (target.cachedTokens ?? 0) -
                (target.cacheWriteTokens ?? 0),
            );
      target.inputTokens = nextUncached + nextCacheRead + nextCacheWrite;
      if (cacheRead !== undefined && (cacheRead > 0 || target.cachedTokens === undefined)) {
        target.cachedTokens = cacheRead;
      }
      if (cacheWrite !== undefined && (cacheWrite > 0 || target.cacheWriteTokens === undefined)) {
        target.cacheWriteTokens = cacheWrite;
      }
    } else if (target.inputTokens === undefined) {
      target.inputTokens = 0;
    }
  }

  if (typeof u.output_tokens === "number") target.outputTokens = u.output_tokens;
}

export function parseSseDataEvent(
  provider: LlmProvider,
  payload: Record<string, unknown>,
  acc: SseAccumulator,
  onLiveEvent?: (event: LlmProxyLiveEvent) => void,
  reqPrefix = "llm",
): void {
  // ---- Anthropic /v1/messages SSE ----
  if (provider === "anthropic") {
    const type = payload.type;
    if (type === "message_start" && payload.message && typeof payload.message === "object") {
      const msg = payload.message as Record<string, unknown>;
      if (typeof msg.model === "string") acc.actualModel = msg.model;
      const u = msg.usage as Record<string, unknown> | undefined;
      if (u) applyAnthropicUsage(u, acc.usage);
      return;
    }

    if (type === "content_block_start" && payload.content_block && typeof payload.content_block === "object") {
      const idx = typeof payload.index === "number" ? payload.index : acc.toolCalls.size;
      acc.currentBlockIndex = idx;
      const block = payload.content_block as Record<string, unknown>;
      if (block.type === "tool_use") {
        acc.toolCalls.set(idx, {
          id: typeof block.id === "string" ? block.id : undefined,
          name: String(block.name ?? "tool"),
          rawArgs: "",
        });
      }
      return;
    }

    if (type === "content_block_delta" && payload.delta && typeof payload.delta === "object") {
      const delta = payload.delta as Record<string, unknown>;
      const idx = typeof payload.index === "number" ? payload.index : acc.currentBlockIndex;
      if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        acc.thinking += delta.thinking;
      } else if (delta.type === "text_delta" && typeof delta.text === "string") {
        acc.text += delta.text;
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const existing = acc.toolCalls.get(idx);
        if (existing) existing.rawArgs += delta.partial_json;
      }
      return;
    }

    if (type === "message_delta") {
      const delta = payload.delta as Record<string, unknown> | undefined;
      if (typeof delta?.stop_reason === "string") {
        acc.stopReason = delta.stop_reason;
        acc.receivedTerminalEvent = true;
      }
      const u = payload.usage as Record<string, unknown> | undefined;
      if (u) applyAnthropicUsage(u, acc.usage, true);
      return;
    }

    if (type === "message_stop") {
      acc.receivedTerminalEvent = true;
      return;
    }
    return;
  }

  // ---- OpenAI /chat/completions & /responses SSE ----
  if (typeof payload.model === "string") {
    acc.actualModel = payload.model;
  }

  // OpenAI Responses API events
  const evType = typeof payload.type === "string" ? payload.type : undefined;
  if (evType?.startsWith("response.")) {
    if (evType === "response.created" && payload.response && typeof payload.response === "object") {
      const resp = payload.response as Record<string, unknown>;
      if (typeof resp.model === "string") acc.actualModel = resp.model;
    } else if (
      evType === "response.output_item.added" &&
      payload.item &&
      typeof payload.item === "object"
    ) {
      const item = payload.item as Record<string, unknown>;
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        // Key consistently by item.id (which matches payload.item_id in delta events).
        const mapKey = String(item.id ?? item.call_id ?? payload.output_index ?? acc.toolCalls.size);
        const callId = typeof item.call_id === "string" ? item.call_id : mapKey;
        const existing = acc.toolCalls.get(mapKey);
        acc.toolCalls.set(mapKey, {
          id: callId,
          name: String(item.name ?? existing?.name ?? "function"),
          rawArgs: existing?.rawArgs ?? "",
        });
      } else if (item.type === "web_search_call") {
        const wsId = `${reqPrefix}:ws:${String(item.id ?? payload.output_index ?? acc.toolCalls.size)}`;
        if (!acc.startedWebSearchIds.has(wsId)) {
          acc.startedWebSearchIds.add(wsId);
          onLiveEvent?.({
            type: "web_search_start",
            itemId: wsId,
            query: extractWebSearchHint(item.action),
            action: item.action,
          });
        }
      }
    } else if (
      evType === "response.web_search_call.in_progress" ||
      evType === "response.web_search_call.searching"
    ) {
      const wsId = `${reqPrefix}:ws:${String(payload.item_id ?? payload.output_index ?? 0)}`;
      if (!acc.startedWebSearchIds.has(wsId)) {
        acc.startedWebSearchIds.add(wsId);
        onLiveEvent?.({
          type: "web_search_start",
          itemId: wsId,
        });
      }
    } else if (
      (evType === "response.reasoning_summary_text.delta" || evType === "response.reasoning_text.delta") &&
      typeof payload.delta === "string"
    ) {
      acc.thinking += payload.delta;
      if (payload.delta.length > 0 && onLiveEvent) {
        const itemId = `${reqPrefix}:think:${String(payload.item_id ?? payload.output_index ?? 0)}`;
        onLiveEvent({ type: "thinking_delta", itemId, delta: payload.delta });
      }
    } else if (evType === "response.output_text.delta" && typeof payload.delta === "string") {
      acc.text += payload.delta;
      if (payload.delta.length > 0 && onLiveEvent) {
        const itemId = `${reqPrefix}:text:${String(payload.item_id ?? payload.output_index ?? 0)}`;
        onLiveEvent({ type: "text_delta", itemId, delta: payload.delta });
      }
    } else if (
      (evType === "response.function_call_arguments.delta" ||
        evType === "response.custom_tool_call_input.delta") &&
      typeof payload.delta === "string"
    ) {
      const mapKey = String(payload.item_id ?? payload.output_index ?? "fn-0");
      const tc = acc.toolCalls.get(mapKey) ?? { id: mapKey, name: "function", rawArgs: "" };
      tc.rawArgs += payload.delta;
      acc.toolCalls.set(mapKey, tc);
    } else if (evType === "response.output_item.done" && payload.item && typeof payload.item === "object") {
      const item = payload.item as Record<string, unknown>;
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        const mapKey = String(item.id ?? item.call_id ?? payload.output_index ?? acc.toolCalls.size);
        const callId = typeof item.call_id === "string" ? item.call_id : mapKey;
        const rawFromDone =
          typeof item.arguments === "string"
            ? item.arguments
            : typeof item.input === "string"
              ? item.input
              : "";
        const prev = acc.toolCalls.get(mapKey);
        if (typeof item.call_id === "string" && item.call_id !== mapKey) {
          acc.toolCalls.delete(item.call_id);
        }
        acc.toolCalls.set(mapKey, {
          id: callId,
          name: String(item.name ?? prev?.name ?? "function"),
          rawArgs: rawFromDone || prev?.rawArgs || "",
        });
      } else if (item.type === "web_search_call") {
        const itemId = String(item.id ?? `ws-${acc.toolCalls.size}`);
        acc.toolCalls.set(itemId, {
          id: itemId,
          name: "web_search",
          rawArgs: "",
          objArgs: item.action ?? {},
        });
        const wsId = `${reqPrefix}:ws:${String(item.id ?? payload.output_index ?? acc.toolCalls.size)}`;
        acc.startedWebSearchIds.add(wsId);
        onLiveEvent?.({
          type: "web_search_done",
          itemId: wsId,
          query: extractWebSearchHint(item.action),
          action: item.action,
        });
      } else if (item.type === "reasoning" && !acc.thinking) {
        const parts = Array.isArray(item.summary)
          ? item.summary
          : Array.isArray(item.content)
            ? item.content
            : [];
        const extracted = parts
          .map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string" ? String((p as Record<string, unknown>).text) : ""))
          .filter(Boolean)
          .join("\n");
        if (extracted) acc.thinking = extracted;
      } else if (item.type === "message" && !acc.text && Array.isArray(item.content)) {
        const extracted = item.content
          .map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string" ? String((p as Record<string, unknown>).text) : ""))
          .filter(Boolean)
          .join("");
        if (extracted) acc.text = extracted;
      }
    } else if (evType === "response.completed" && payload.response && typeof payload.response === "object") {
      const resp = payload.response as Record<string, unknown>;
      if (typeof resp.status === "string") acc.stopReason = resp.status;
      acc.receivedTerminalEvent = true;
      const u = resp.usage as Record<string, unknown> | undefined;
      if (u) {
        if (typeof u.input_tokens === "number") acc.usage.inputTokens = u.input_tokens;
        if (typeof u.output_tokens === "number") acc.usage.outputTokens = u.output_tokens;
        const details = u.input_tokens_details as Record<string, unknown> | undefined;
        if (typeof details?.cached_tokens === "number") acc.usage.cachedTokens = details.cached_tokens;
      }
    }
    return;
  }

  // OpenAI Chat Completions chunks
  const choices = Array.isArray(payload.choices)
    ? (payload.choices as Array<Record<string, unknown>>)
    : [];
  const first = choices[0];
  if (first) {
    if (typeof first.finish_reason === "string") {
      acc.stopReason = first.finish_reason;
      acc.receivedTerminalEvent = true;
    }
    const delta = first.delta as Record<string, unknown> | undefined;
    if (delta) {
      if (typeof delta.reasoning_content === "string") acc.thinking += delta.reasoning_content;
      if (typeof delta.content === "string") acc.text += delta.content;
      if (Array.isArray(delta.tool_calls)) {
        for (const tcRaw of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof tcRaw.index === "number" ? tcRaw.index : 0;
          const existing = acc.toolCalls.get(idx) ?? { name: "", rawArgs: "" };
          if (typeof tcRaw.id === "string") existing.id = tcRaw.id;
          const fn = tcRaw.function as Record<string, unknown> | undefined;
          if (typeof fn?.name === "string") existing.name = fn.name;
          if (typeof fn?.arguments === "string") existing.rawArgs += fn.arguments;
          acc.toolCalls.set(idx, existing);
        }
      }
    }
  }

  const u = payload.usage as Record<string, unknown> | undefined;
  if (u) {
    if (typeof u.prompt_tokens === "number") acc.usage.inputTokens = u.prompt_tokens;
    if (typeof u.completion_tokens === "number") acc.usage.outputTokens = u.completion_tokens;
    const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
    if (typeof details?.cached_tokens === "number") acc.usage.cachedTokens = details.cached_tokens;
  }
}

function parseNonStreamingJsonResponse(
  provider: LlmProvider,
  body: Record<string, unknown>,
  acc: SseAccumulator,
): void {
  if (typeof body.model === "string") acc.actualModel = body.model;
  if (provider === "anthropic") {
    if (typeof body.stop_reason === "string") acc.stopReason = body.stop_reason;
    const u = body.usage as Record<string, unknown> | undefined;
    if (u) applyAnthropicUsage(u, acc.usage);
    if (Array.isArray(body.content)) {
      let idx = 0;
      for (const b of body.content as Array<Record<string, unknown>>) {
        if (b.type === "thinking" && typeof b.thinking === "string") acc.thinking += b.thinking;
        else if (b.type === "text" && typeof b.text === "string") acc.text += b.text;
        else if (b.type === "tool_use") {
          acc.toolCalls.set(idx++, {
            id: typeof b.id === "string" ? b.id : undefined,
            name: String(b.name ?? "tool"),
            rawArgs: "",
            objArgs: b.input ?? {},
          });
        }
      }
    }
    return;
  }

  // OpenAI non-streaming
  const u = body.usage as Record<string, unknown> | undefined;
  if (u) {
    if (typeof u.prompt_tokens === "number") acc.usage.inputTokens = u.prompt_tokens;
    if (typeof u.completion_tokens === "number") acc.usage.outputTokens = u.completion_tokens;
    if (typeof u.input_tokens === "number") acc.usage.inputTokens = u.input_tokens;
    if (typeof u.output_tokens === "number") acc.usage.outputTokens = u.output_tokens;
  }
  const choices = Array.isArray(body.choices)
    ? (body.choices as Array<Record<string, unknown>>)
    : [];
  const first = choices[0];
  if (first) {
    if (typeof first.finish_reason === "string") acc.stopReason = first.finish_reason;
    const msg = first.message as Record<string, unknown> | undefined;
    if (typeof msg?.reasoning_content === "string") acc.thinking += msg.reasoning_content;
    if (typeof msg?.content === "string") acc.text += msg.content;
    if (Array.isArray(msg?.tool_calls)) {
      let idx = 0;
      for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
        const fn = tc.function as Record<string, unknown> | undefined;
        acc.toolCalls.set(idx++, {
          id: typeof tc.id === "string" ? tc.id : undefined,
          name: String(fn?.name ?? "tool"),
          rawArgs: typeof fn?.arguments === "string" ? fn.arguments : "",
        });
      }
    }
  }
}

function isInferenceEndpoint(method: string, provider: LlmProvider, subpath: string): boolean {
  if (method.toUpperCase() !== "POST") return false;
  const clean = `/${subpath.replace(/^\/+/, "").replace(/\/+$/, "")}`;
  if (provider === "anthropic") {
    return clean === "/v1/messages" || clean === "/messages";
  }
  if (provider === "openai") {
    return clean === "/chat/completions" || clean === "/responses" || clean === "/v1/chat/completions" || clean === "/v1/responses";
  }
  return false;
}

function joinUpstreamUrl(base: string, subpath: string, search: string): string {
  const cleanBase = base.replace(/\/+$/, "");
  let cleanSub = subpath.replace(/^\/+/, "");
  if (cleanBase.toLowerCase().endsWith("/v1") && cleanSub.toLowerCase().startsWith("v1/")) {
    cleanSub = cleanSub.slice(3);
  }
  return `${cleanBase}/${cleanSub}${search}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function hasOpenAiReasoningEffort(body: Record<string, unknown>): boolean {
  if (typeof body.reasoning_effort === "string") return true;
  if (isPlainRecord(body.reasoning) && typeof body.reasoning.effort === "string") return true;
  return false;
}

export function stripOpenAiReasoningEffortOnly(
  body: Record<string, unknown>,
): { body: Record<string, unknown>; stripped: boolean } {
  let stripped = false;
  const nextBody: Record<string, unknown> = { ...body };
  if ("reasoning_effort" in nextBody) {
    delete nextBody.reasoning_effort;
    stripped = true;
  }
  if (isPlainRecord(nextBody.reasoning) && "effort" in nextBody.reasoning) {
    const nextReasoning = { ...nextBody.reasoning };
    delete nextReasoning.effort;
    if (Object.keys(nextReasoning).length === 0) {
      delete nextBody.reasoning;
    } else {
      nextBody.reasoning = nextReasoning;
    }
    stripped = true;
  }
  return { body: nextBody, stripped };
}

export function normalizeOpenAiReasoningRequest(
  body: Record<string, unknown>,
  opts?: { providerId?: string; effortSpec?: EffectiveEffortSpec },
): { body: Record<string, unknown>; mutated: boolean } {
  const model = typeof body.model === "string" ? body.model.trim() : "";

  if (opts?.effortSpec) {
    if (!opts.effortSpec.supported) {
      const stripped = stripOpenAiReasoningEffortOnly(body);
      return { body: stripped.body, mutated: stripped.stripped };
    }

    let nextBody: Record<string, unknown> = body;
    let mutated = false;

    if (typeof body.reasoning_effort === "string") {
      const normalized = normalizeEffort(body.reasoning_effort, opts.effortSpec, {
        modelId: model || undefined,
        engine: "codex",
        providerId: opts.providerId,
      });
      if (normalized === undefined) {
        nextBody = { ...nextBody };
        delete nextBody.reasoning_effort;
        mutated = true;
      } else if (normalized !== body.reasoning_effort) {
        nextBody = { ...nextBody, reasoning_effort: normalized };
        mutated = true;
      }
    }

    if (isPlainRecord(body.reasoning) && typeof body.reasoning.effort === "string") {
      const normalized = normalizeEffort(body.reasoning.effort, opts.effortSpec, {
        modelId: model || undefined,
        engine: "codex",
        providerId: opts.providerId,
      });
      if (normalized === undefined) {
        const nextReasoning = { ...body.reasoning };
        delete nextReasoning.effort;
        nextBody = { ...(mutated ? nextBody : body) };
        if (Object.keys(nextReasoning).length === 0) {
          delete nextBody.reasoning;
        } else {
          nextBody.reasoning = nextReasoning;
        }
        mutated = true;
      } else if (normalized !== body.reasoning.effort) {
        nextBody = {
          ...(mutated ? nextBody : body),
          reasoning: { ...body.reasoning, effort: normalized },
        };
        mutated = true;
      }
    }

    return { body: nextBody, mutated };
  }

  if (!model) {
    return { body, mutated: false };
  }

  let nextBody: Record<string, unknown> = body;
  let mutated = false;

  if (typeof body.reasoning_effort === "string") {
    const normalizedEffort = normalizeReasoningEffortForModel(model, body.reasoning_effort);
    if (normalizedEffort !== body.reasoning_effort) {
      nextBody = { ...nextBody, reasoning_effort: normalizedEffort };
      mutated = true;
    }
  }

  if (isPlainRecord(body.reasoning) && typeof body.reasoning.effort === "string") {
    const normalizedEffort = normalizeReasoningEffortForModel(model, body.reasoning.effort);
    if (normalizedEffort !== body.reasoning.effort) {
      nextBody = {
        ...(mutated ? nextBody : body),
        reasoning: { ...body.reasoning, effort: normalizedEffort },
      };
      mutated = true;
    }
  }

  return { body: nextBody, mutated };
}

export function stripOpenAiReasoningRequest(
  body: Record<string, unknown>,
): { body: Record<string, unknown>; stripped: boolean } {
  let stripped = false;
  const nextBody: Record<string, unknown> = { ...body };
  if ("reasoning_effort" in nextBody) {
    delete nextBody.reasoning_effort;
    stripped = true;
  }
  if ("reasoning" in nextBody) {
    delete nextBody.reasoning;
    stripped = true;
  }
  return { body: nextBody, stripped };
}

export function isReasoningEffortBadRequest(httpStatus: number, errorBody: string): boolean {
  return httpStatus === 400 && /reasoning[._]effort/i.test(errorBody);
}

export function hasAnthropicEffort(body: Record<string, unknown>): boolean {
  return isPlainRecord(body.output_config) && typeof body.output_config.effort === "string";
}

export function stripAnthropicEffortRequest(
  body: Record<string, unknown>,
): { body: Record<string, unknown>; stripped: boolean } {
  if (!isPlainRecord(body.output_config) || !("effort" in body.output_config)) {
    return { body, stripped: false };
  }
  const nextOutputConfig = { ...body.output_config };
  delete nextOutputConfig.effort;
  const nextBody: Record<string, unknown> = { ...body };
  if (Object.keys(nextOutputConfig).length === 0) {
    delete nextBody.output_config;
  } else {
    nextBody.output_config = nextOutputConfig;
  }
  return { body: nextBody, stripped: true };
}

export function normalizeAnthropicEffortRequest(
  body: Record<string, unknown>,
  opts?: { providerId?: string; effortSpec?: EffectiveEffortSpec },
): { body: Record<string, unknown>; mutated: boolean } {
  if (!hasAnthropicEffort(body)) {
    return { body, mutated: false };
  }
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const spec =
    opts?.effortSpec ??
    (model
      ? resolveEffortSpec({
          modelId: model,
          engine: "claude-code",
          providerId: opts?.providerId,
        })
      : undefined);
  if (!spec) {
    return { body, mutated: false };
  }
  if (!spec.supported) {
    const stripped = stripAnthropicEffortRequest(body);
    return { body: stripped.body, mutated: stripped.stripped };
  }
  const outputConfig = body.output_config as Record<string, unknown>;
  const currentEffort = outputConfig.effort as string;
  const normalized = normalizeEffort(currentEffort, spec, {
    modelId: model || undefined,
    engine: "claude-code",
    providerId: opts?.providerId,
  });
  if (normalized === undefined) {
    const stripped = stripAnthropicEffortRequest(body);
    return { body: stripped.body, mutated: stripped.stripped };
  }
  if (normalized !== currentEffort) {
    return {
      body: {
        ...body,
        output_config: {
          ...outputConfig,
          effort: normalized,
        },
      },
      mutated: true,
    };
  }
  return { body, mutated: false };
}

export function isAnthropicEffortBadRequest(httpStatus: number, errorBody: string): boolean {
  if (httpStatus !== 400) return false;
  const trimmed = errorBody.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as {
      param?: unknown;
      error?: { param?: unknown };
    };
    const rawParam =
      typeof parsed?.error?.param === "string"
        ? parsed.error.param
        : typeof parsed?.param === "string"
          ? parsed.param
          : "";
    const param = rawParam.trim().toLowerCase();
    if (param) {
      if (param === "output_config.format" || param.startsWith("output_config.format.")) {
        return false;
      }
      if (
        param === "output_config.effort" ||
        param === "reasoning.effort" ||
        param === "reasoning_effort" ||
        param === "effort"
      ) {
        return true;
      }
      return false;
    }
  } catch {
    // Plain text error body — evaluate strict phrase match below
  }

  if (/output_config\.format/i.test(trimmed) && !/output_config\.effort/i.test(trimmed)) {
    return false;
  }
  const mentionsEffortField =
    /(?:output_config\.effort|reasoning[._]effort|["'`]effort["'`]|\beffort\s+(?:level|value|param(?:eter)?|field|mode))/i.test(
      trimmed,
    );
  const indicatesRejection =
    /(?:invalid|unsupported|unknown|unrecognized|unexpected|extra_forbidden|extra\s+inputs|enum|must\s+be|should\s+be|does\s+not\s+support|not\s+(?:supported|allowed|valid|recognized|permitted|enabled))/i.test(
      trimmed,
    );
  return mentionsEffortField && indicatesRejection;
}

function resolveProxyEffortSpec(
  entry: EphemeralTokenEntry,
  modelId: string,
  provider: LlmProvider,
): EffectiveEffortSpec | undefined {
  if (!modelId) return undefined;
  if (entry.selectedModelId === modelId && entry.selectedModelEffortSpec !== undefined) {
    return entry.selectedModelEffortSpec;
  }
  if (
    entry.modelEffortSpecs &&
    Object.hasOwn(entry.modelEffortSpecs, modelId) &&
    entry.modelEffortSpecs[modelId] !== undefined
  ) {
    return entry.modelEffortSpecs[modelId];
  }
  if (entry.providerId) {
    return resolveEffortSpec({
      modelId,
      engine: provider === "anthropic" ? "claude-code" : "codex",
      providerId: entry.providerId,
    });
  }
  return undefined;
}

export function isOfficialAnthropicHost(hostname: string): boolean {
  return hostname.trim().toLowerCase() === "api.anthropic.com";
}

export function isOpenRouterUpstream(providerId?: string, hostname?: string): boolean {
  if (providerId === "openrouter") return true;
  const host = (hostname ?? "").trim().toLowerCase();
  return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
}

function sanitizeOpenRouterRoutingMap(
  raw?: Record<string, OpenRouterProviderRouting>,
): Record<string, OpenRouterProviderRouting> | undefined {
  if (!raw) return undefined;
  const out: Record<string, OpenRouterProviderRouting> = {};
  for (const [modelId, routing] of Object.entries(raw)) {
    const key = modelId.trim().toLowerCase();
    if (!key) continue;
    const sanitized = sanitizeOpenRouterProviderRouting(routing);
    if (sanitized) {
      out[key] = sanitized;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Injects OpenRouter `provider` routing preferences (`order`, `only`, `ignore`,
 * `allow_fallbacks`, `sort`) into Anthropic `/v1/messages` and OpenAI `/responses`
 * or `/chat/completions` payloads when the active model has a pin configured.
 */
export function applyOpenRouterProviderRouting(
  body: Record<string, unknown>,
  opts: {
    providerId?: string;
    upstreamHostname?: string;
    routingByModel?: Record<string, OpenRouterProviderRouting>;
  },
): { body: Record<string, unknown>; mutated: boolean } {
  if (!opts.routingByModel || !isOpenRouterUpstream(opts.providerId, opts.upstreamHostname)) {
    return { body, mutated: false };
  }
  if (body.provider !== undefined) {
    return { body, mutated: false };
  }
  const modelId = typeof body.model === "string" ? body.model.trim().toLowerCase() : "";
  if (!modelId) {
    return { body, mutated: false };
  }
  const routing = opts.routingByModel[modelId];
  const providerPayload = buildOpenRouterProviderPayload(routing);
  if (!providerPayload) {
    return { body, mutated: false };
  }
  return {
    body: {
      ...body,
      provider: providerPayload,
    },
    mutated: true,
  };
}

function toAnthropicContentBlocks(
  content: unknown,
  wrapSystemReminder: boolean,
): Array<Record<string, unknown>> {
  if (typeof content === "string") {
    if (!wrapSystemReminder) {
      return [{ type: "text", text: content }];
    }
    return content.length > 0
      ? [{ type: "text", text: `<system-reminder>\n${content}\n</system-reminder>` }]
      : [];
  }
  if (Array.isArray(content)) {
    const out: Array<Record<string, unknown>> = [];
    for (const blk of content) {
      if (!isPlainRecord(blk)) continue;
      if (!wrapSystemReminder) {
        out.push({ ...blk });
      } else if (blk.type === "text" && typeof blk.text === "string") {
        out.push({
          ...blk,
          type: "text",
          text: `<system-reminder>\n${blk.text}\n</system-reminder>`,
        });
      } else {
        out.push({ ...blk });
      }
    }
    return out;
  }
  return [];
}

/**
 * Folds mid-conversation `role: "system"` messages injected by newer Claude Code
 * CLIs into adjacent `role: "user"` `<system-reminder>` blocks when forwarding
 * to non-official Anthropic gateways, preventing gateways from hoisting dynamic
 * per-step text into top-level `system[]` and breaking prompt caching.
 */
export function normalizeAnthropicGatewayRequest(
  body: Record<string, unknown>,
): { body: Record<string, unknown>; mutated: boolean } {
  if (!Array.isArray(body.messages)) {
    return { body, mutated: false };
  }
  const hasMidSystem = body.messages.some((m) => isPlainRecord(m) && m.role === "system");
  if (!hasMidSystem) {
    return { body, mutated: false };
  }

  const nextMessages: unknown[] = [];
  let lastWasSyntheticSystemUser = false;

  for (const rawMsg of body.messages) {
    if (isPlainRecord(rawMsg) && rawMsg.role === "system") {
      const sysBlocks = toAnthropicContentBlocks(rawMsg.content, true);
      if (sysBlocks.length === 0) continue;
      const prev = nextMessages[nextMessages.length - 1];
      if (isPlainRecord(prev) && prev.role === "user") {
        const prevBlocks = toAnthropicContentBlocks(prev.content, false);
        nextMessages[nextMessages.length - 1] = {
          ...prev,
          role: "user",
          content: [...prevBlocks, ...sysBlocks],
        };
      } else {
        nextMessages.push({
          role: "user",
          content: sysBlocks,
        });
        lastWasSyntheticSystemUser = true;
      }
    } else if (lastWasSyntheticSystemUser && isPlainRecord(rawMsg) && rawMsg.role === "user") {
      const synth = nextMessages[nextMessages.length - 1] as Record<string, unknown>;
      const synthBlocks = toAnthropicContentBlocks(synth.content, false);
      const userBlocks = toAnthropicContentBlocks(rawMsg.content, false);
      nextMessages[nextMessages.length - 1] = {
        ...rawMsg,
        role: "user",
        content: [...userBlocks, ...synthBlocks],
      };
      lastWasSyntheticSystemUser = false;
    } else {
      nextMessages.push(rawMsg);
      lastWasSyntheticSystemUser = false;
    }
  }

  return {
    body: { ...body, messages: nextMessages },
    mutated: true,
  };
}

function decodeUpstreamStream(res: http.IncomingMessage): Readable {
  const contentEncoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
  if (contentEncoding.includes("gzip")) {
    return res.pipe(zlib.createGunzip());
  }
  if (contentEncoding.includes("deflate")) {
    return res.pipe(zlib.createInflate());
  }
  if (contentEncoding.includes("br")) {
    return res.pipe(zlib.createBrotliDecompress());
  }
  return res;
}

function readStreamToBuffer(
  stream: Readable,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (signal.aborted) {
      stream.destroy();
      reject(new Error("Aborted"));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      reject(new Error("Aborted"));
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes < maxBytes) {
        const remaining = maxBytes - totalBytes;
        chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
      }
      totalBytes += buf.length;
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    signal.addEventListener("abort", onAbort, { once: true });
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.on("close", onClose);
  });
}

/**
 * Extracts untruncated tool_result payloads from incoming messages[] (step 2+)
 * and updates tool_executions in LogStore (overcoming adapters' 12KB StudioEvent truncation).
 */
function captureFullToolResultsFromMessages(
  store: LogStore,
  messages: unknown[] | undefined,
  scope?: { sessionId?: string; turnId?: string },
): void {
  if (!Array.isArray(messages)) return;
  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== "object") continue;
    const msg = rawMsg as Record<string, unknown>;
    // Anthropic format: role=user, content=[{ type: "tool_result", tool_use_id, content }]
    if (Array.isArray(msg.content)) {
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
          store.recordToolResult({
            sessionId: scope?.sessionId,
            turnId: scope?.turnId,
            toolCallId: block.tool_use_id,
            output: block.content,
            isError: Boolean(block.is_error),
            preferFullOverride: true,
          });
        }
      }
    }
    // OpenAI Chat format: role=tool, tool_call_id, content
    if (msg.role === "tool" && typeof msg.tool_call_id === "string") {
      store.recordToolResult({
        sessionId: scope?.sessionId,
        turnId: scope?.turnId,
        toolCallId: msg.tool_call_id,
        output: msg.content,
        preferFullOverride: true,
      });
    }
    // OpenAI Responses API format: type=function_call_output / custom_tool_call_output
    if (
      (msg.type === "function_call_output" || msg.type === "custom_tool_call_output") &&
      typeof msg.call_id === "string"
    ) {
      store.recordToolResult({
        sessionId: scope?.sessionId,
        turnId: scope?.turnId,
        toolCallId: msg.call_id,
        output: msg.output,
        preferFullOverride: true,
      });
    }
  }
}

export interface LlmProxyManagerOptions {
  port: number;
  store: LogStore;
  bus: LoggerBus;
  redactContext: RedactContext;
  anthropicUpstreamBase?: string;
  openaiUpstreamBase?: string;
}

export class LlmProxyManager {
  private readonly port: number;
  private readonly store: LogStore;
  private readonly bus: LoggerBus;
  private readonly redactContext: RedactContext;
  private readonly anthropicUpstreamBase: string;
  private readonly openaiUpstreamBase: string;
  private readonly tokens = new Map<string, EphemeralTokenEntry>();
  private readonly inFlightRequests = new Set<http.ClientRequest>();
  private readonly shutdownController = new AbortController();

  constructor(options: LlmProxyManagerOptions) {
    this.port = options.port;
    this.store = options.store;
    this.bus = options.bus;
    this.redactContext = options.redactContext;
    this.anthropicUpstreamBase =
      options.anthropicUpstreamBase ||
      process.env.STUDIO_ANTHROPIC_UPSTREAM_URL?.trim() ||
      TOKEN_PLAN_ENDPOINTS.anthropicBaseUrl;
    this.openaiUpstreamBase =
      options.openaiUpstreamBase ||
      process.env.STUDIO_OPENAI_UPSTREAM_URL?.trim() ||
      TOKEN_PLAN_ENDPOINTS.openaiBaseUrl;
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    const out: Array<{ value: string; mask: string }> = [];
    for (const token of this.tokens.keys()) {
      out.push({ value: token, mask: maskSecretValue(token) });
    }
    return out;
  }

  issueTurnProxyConfig(params: {
    sessionId: string;
    turnId: string;
    traceId: string;
    adapterId: AdapterId;
    realApiKey: string;
    providerId?: string;
    profileId?: string;
    upstreamBaseUrl?: string;
    authHeaderMode?: ClaudeCodeAuthHeaderMode;
    extraHeaders?: Record<string, string>;
    nightDiscountEnabled?: boolean;
    selectedModelId?: string;
    selectedModelEffortSpec?: EffectiveEffortSpec;
    modelEffortSpecs?: Record<string, EffectiveEffortSpec>;
    openRouterProviderRouting?: Record<string, OpenRouterProviderRouting>;
    turnAbortSignal: AbortSignal;
    onLiveEvent?: (event: LlmProxyLiveEvent) => void;
  }): ProxyConfig {
    const token = `sk-studio-proxy-${crypto.randomUUID()}`;
    const safeExtraHeaders = sanitizeProxyExtraHeaders(params.extraHeaders);
    const safeOpenRouterRouting = sanitizeOpenRouterRoutingMap(params.openRouterProviderRouting);
    this.tokens.set(token, {
      token,
      sessionId: params.sessionId,
      turnId: params.turnId,
      traceId: params.traceId,
      adapterId: params.adapterId,
      realApiKey: params.realApiKey,
      ...(params.providerId ? { providerId: params.providerId } : {}),
      ...(params.profileId ? { profileId: params.profileId } : {}),
      ...(params.upstreamBaseUrl ? { upstreamBaseUrl: params.upstreamBaseUrl } : {}),
      ...(params.authHeaderMode ? { authHeaderMode: params.authHeaderMode } : {}),
      ...(safeExtraHeaders ? { extraHeaders: safeExtraHeaders } : {}),
      ...(params.nightDiscountEnabled !== undefined
        ? { nightDiscountEnabled: params.nightDiscountEnabled }
        : {}),
      ...(params.selectedModelId !== undefined
        ? { selectedModelId: params.selectedModelId }
        : {}),
      ...(params.selectedModelEffortSpec !== undefined
        ? { selectedModelEffortSpec: params.selectedModelEffortSpec }
        : {}),
      ...(params.modelEffortSpecs !== undefined
        ? { modelEffortSpecs: params.modelEffortSpecs }
        : {}),
      ...(safeOpenRouterRouting ? { openRouterProviderRouting: safeOpenRouterRouting } : {}),
      turnAbortSignal: params.turnAbortSignal,
      onLiveEvent: params.onLiveEvent,
    });
    return {
      anthropicBaseUrl: `http://127.0.0.1:${this.port}/llm-proxy/anthropic`,
      openaiBaseUrl: `http://127.0.0.1:${this.port}/llm-proxy/openai/v1`,
      ephemeralToken: token,
    };
  }

  releaseTurnProxyConfig(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => {
      this.tokens.delete(token);
    }, TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  disposeAll(): void {
    this.shutdownController.abort();
    for (const entry of this.tokens.values()) {
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.tokens.clear();
    for (const req of this.inFlightRequests) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
    this.inFlightRequests.clear();
  }

  private resolveEphemeralEntry(c: Context): EphemeralTokenEntry | null {
    const authHdr = c.req.header("authorization") ?? "";
    const bearer = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : "";
    const apiKeyHdr = (c.req.header("x-api-key") ?? "").trim();

    if (bearer && this.tokens.has(bearer)) {
      return this.tokens.get(bearer)!;
    }
    if (apiKeyHdr && this.tokens.has(apiKeyHdr)) {
      return this.tokens.get(apiKeyHdr)!;
    }
    return null;
  }

  async handleProxyRequest(c: Context): Promise<Response> {
    const host = (c.req.header("host") ?? "").split(":")[0]?.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost") {
      this.bus.warn("llm", "proxy.forbidden_host", `Blocked proxy request from host ${host || "unknown"}`);
      return c.json({ error: "Forbidden host" }, 403);
    }

    const entry = this.resolveEphemeralEntry(c);
    if (!entry) {
      this.bus.warn("llm", "proxy.unauthorized", `Rejected proxy request with missing/expired ephemeral token on ${c.req.path}`);
      return c.json({ error: "Unauthorized: invalid or expired Studio proxy token" }, 401);
    }

    const reqUrl = new URL(c.req.url);
    const pathname = reqUrl.pathname;
    let provider: LlmProvider = "unknown";
    let upstreamBase = "";
    let subpath = "";

    if (pathname.startsWith("/llm-proxy/anthropic/")) {
      provider = "anthropic";
      upstreamBase = entry.upstreamBaseUrl || this.anthropicUpstreamBase;
      subpath = pathname.slice("/llm-proxy/anthropic/".length);
    } else if (pathname.startsWith("/llm-proxy/openai/v1/")) {
      provider = "openai";
      upstreamBase = entry.upstreamBaseUrl || this.openaiUpstreamBase;
      subpath = pathname.slice("/llm-proxy/openai/v1/".length);
    } else {
      return c.json({ error: "Unsupported proxy provider prefix" }, 404);
    }

    const upstreamUrlStr = joinUpstreamUrl(upstreamBase, subpath, reqUrl.search);
    const upstreamUrl = new URL(upstreamUrlStr);
    const method = c.req.method.toUpperCase();
    const endpoint = `/${subpath.replace(/^\/+/, "")}`;

    // Read & optionally gunzip incoming request body
    let rawBody = Buffer.alloc(0);
    if (method !== "GET" && method !== "HEAD") {
      const ab = await c.req.arrayBuffer();
      rawBody = Buffer.from(ab);
      const reqEncoding = (c.req.header("content-encoding") ?? "").toLowerCase();
      if (rawBody.length > 0 && reqEncoding.includes("gzip")) {
        try {
          rawBody = zlib.gunzipSync(rawBody);
        } catch {
          // keep original if not valid gzip
        }
      }
    }

    // Build sanitized upstream headers (strip both X-Api-Key & Authorization, inject real sk-sp-...)
    const outgoingHeaders: Record<string, string> = {};
    const redactedCapturedHeaders: Record<string, string> = {};
    c.req.raw.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      redactedCapturedHeaders[lower] = value;
      if (STRIP_REQUEST_HEADERS.has(lower)) return;
      outgoingHeaders[lower] = value;
    });
    outgoingHeaders["accept-encoding"] = "identity";
    if (entry.extraHeaders) {
      for (const [key, value] of Object.entries(entry.extraHeaders)) {
        const lower = key.trim().toLowerCase();
        if (
          !lower ||
          !SAFE_EXTRA_HEADER_NAME_RE.test(lower) ||
          FORBIDDEN_EXTRA_HEADER_NAMES.has(lower) ||
          EXTRA_HEADER_CONTROL_RE.test(value)
        ) {
          continue;
        }
        if (outgoingHeaders[lower] === undefined) {
          outgoingHeaders[lower] = value;
        }
      }
    }
    if (entry.authHeaderMode === "x-api-key") {
      outgoingHeaders["x-api-key"] = entry.realApiKey;
    } else {
      outgoingHeaders["authorization"] = `Bearer ${entry.realApiKey}`;
    }
    if (rawBody.length > 0) {
      outgoingHeaders["content-length"] = String(rawBody.length);
    }

    const inference = isInferenceEndpoint(method, provider, subpath);
    const startedAt = Date.now();
    const llmRequestId = inference ? crypto.randomUUID() : undefined;

    // Parse inference JSON payload for structured logging + O(N) blob dedup
    let parsedReqJson: Record<string, unknown> | null = null;
    if (inference && rawBody.length > 0) {
      try {
        const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
        parsedReqJson = isPlainRecord(parsed) ? parsed : null;
      } catch {
        parsedReqJson = null;
      }
    }

    let gatewayNormalized = false;
    let retriedWithoutReasoning = false;
    const reqModelId = typeof parsedReqJson?.model === "string" ? parsedReqJson.model.trim() : "";
    const effectiveSpec =
      inference && parsedReqJson ? resolveProxyEffortSpec(entry, reqModelId, provider) : undefined;

    if (inference && provider === "openai" && parsedReqJson) {
      const normalized = normalizeOpenAiReasoningRequest(parsedReqJson, {
        providerId: entry.providerId,
        effortSpec: effectiveSpec,
      });
      if (normalized.mutated) {
        gatewayNormalized = true;
        parsedReqJson = normalized.body;
        rawBody = Buffer.from(JSON.stringify(parsedReqJson), "utf8");
        outgoingHeaders["content-length"] = String(rawBody.length);
      }
    }

    if (
      inference &&
      provider === "anthropic" &&
      parsedReqJson &&
      !isOfficialAnthropicHost(upstreamUrl.hostname)
    ) {
      const gatewayNorm = normalizeAnthropicGatewayRequest(parsedReqJson);
      if (gatewayNorm.mutated) {
        gatewayNormalized = true;
        parsedReqJson = gatewayNorm.body;
      }
      const effortNorm = normalizeAnthropicEffortRequest(parsedReqJson, {
        providerId: entry.providerId,
        effortSpec: effectiveSpec,
      });
      if (effortNorm.mutated) {
        gatewayNormalized = true;
        parsedReqJson = effortNorm.body;
      }
      if (gatewayNorm.mutated || effortNorm.mutated) {
        rawBody = Buffer.from(JSON.stringify(parsedReqJson), "utf8");
        outgoingHeaders["content-length"] = String(rawBody.length);
      }
    }

    if (inference && parsedReqJson && entry.openRouterProviderRouting) {
      const routingApplied = applyOpenRouterProviderRouting(parsedReqJson, {
        providerId: entry.providerId,
        upstreamHostname: upstreamUrl.hostname,
        routingByModel: entry.openRouterProviderRouting,
      });
      if (routingApplied.mutated) {
        gatewayNormalized = true;
        parsedReqJson = routingApplied.body;
        rawBody = Buffer.from(JSON.stringify(parsedReqJson), "utf8");
        outgoingHeaders["content-length"] = String(rawBody.length);
      }
    }

    if (inference && llmRequestId) {
      const stepIndex = this.store.nextStepIndex(entry.turnId);
      const requestedModel =
        typeof parsedReqJson?.model === "string" ? parsedReqJson.model : undefined;
      const streaming = Boolean(parsedReqJson?.stream);
      const messages = Array.isArray(parsedReqJson?.messages)
        ? parsedReqJson.messages
        : Array.isArray(parsedReqJson?.input)
          ? parsedReqJson.input
          : undefined;
      const tools = Array.isArray(parsedReqJson?.tools) ? parsedReqJson.tools : undefined;
      const rawSystem = parsedReqJson?.system ?? parsedReqJson?.instructions;
      let systemPrompt =
        typeof rawSystem === "string"
          ? rawSystem.trim().length > 0
            ? rawSystem
            : undefined
          : rawSystem;
      if (systemPrompt === undefined && Array.isArray(messages)) {
        const sysMsgs = messages.filter(
          (m): m is Record<string, unknown> =>
            Boolean(m) &&
            typeof m === "object" &&
            ((m as Record<string, unknown>).role === "developer" ||
              (m as Record<string, unknown>).role === "system"),
        );
        if (sysMsgs.length > 0) {
          systemPrompt = sysMsgs.length === 1 ? sysMsgs[0] : sysMsgs;
        }
      }

      // Capture ALL real top-level request parameters (excluding large fields stored in dedicated blobs)
      const EXCLUDED_PARAM_KEYS = new Set(["system", "instructions", "tools", "messages", "input"]);
      const params: Record<string, unknown> = {};
      if (parsedReqJson) {
        for (const [k, v] of Object.entries(parsedReqJson)) {
          if (EXCLUDED_PARAM_KEYS.has(k) || v === undefined) continue;
          params[k] = v;
        }
      }

      // Update tool_executions with untruncated tool_result content from next step's messages[]
      captureFullToolResultsFromMessages(this.store, messages, {
        sessionId: entry.sessionId,
        turnId: entry.turnId,
      });

      const nightDiscountActive =
        (entry.adapterId === "codex" && entry.nightDiscountEnabled !== false) ||
        (entry.adapterId === "claude-code" && entry.nightDiscountEnabled === true)
          ? isNightDiscountActive()
          : false;
      const upstreamOrigin = upstreamUrl.origin;
      this.store.createLlmRequest({
        id: llmRequestId,
        traceId: entry.traceId,
        sessionId: entry.sessionId,
        turnId: entry.turnId,
        stepIndex,
        adapterId: entry.adapterId,
        source: "wire_proxy",
        provider,
        providerId: entry.providerId,
        profileId: entry.profileId,
        upstreamOrigin,
        authHeaderMode: entry.authHeaderMode,
        endpoint,
        requestedModel,
        streaming,
        startedAt,
        nightDiscountActive,
        requestHeaders: redactValue(redactedCapturedHeaders, this.redactContext),
        params,
        systemPrompt,
        tools,
        messages,
      });

      this.bus.info(
        "llm",
        "llm.request.start",
        `${provider} ${endpoint} (${requestedModel ?? "default"}) step #${stepIndex}`,
        {
          traceId: entry.traceId,
          sessionId: entry.sessionId,
          turnId: entry.turnId,
          llmRequestId,
          adapterId: entry.adapterId,
          data: {
            provider,
            providerId: entry.providerId ?? null,
            profileId: entry.profileId ?? null,
            upstreamOrigin,
            authHeaderMode: entry.authHeaderMode ?? null,
            endpoint,
            requestedModel: requestedModel ?? null,
            streaming,
            nightDiscountActive,
            nightDiscountEnabled: entry.nightDiscountEnabled ?? null,
            gatewayNormalized,
          },
        },
      );
    } else {
      this.bus.debug("llm", "llm.utility_passthrough", `${method} ${provider} ${endpoint}`, {
        traceId: entry.traceId,
        sessionId: entry.sessionId,
        turnId: entry.turnId,
        adapterId: entry.adapterId,
        data: {
          provider,
          providerId: entry.providerId ?? null,
          profileId: entry.profileId ?? null,
          upstreamOrigin: upstreamUrl.origin,
          authHeaderMode: entry.authHeaderMode ?? null,
        },
      });
    }

    const combinedSignal = AbortSignal.any([
      c.req.raw.signal,
      entry.turnAbortSignal,
      this.shutdownController.signal,
    ]);

    const requester = upstreamUrl.protocol === "https:" ? https.request : http.request;

    const sendUpstreamRequest = (bodyBuf: Buffer, headers: Record<string, string>) =>
      new Promise<{
        req: http.ClientRequest;
        res: http.IncomingMessage;
      }>((resolve, reject) => {
        if (combinedSignal.aborted) {
          reject(new Error("Request aborted before upstream connect"));
          return;
        }

        const req = requester(
          upstreamUrl,
          {
            method,
            headers,
            timeout: UPSTREAM_TIMEOUT_MS,
          },
          (res) => {
            resolve({ req, res });
          },
        );
        this.inFlightRequests.add(req);

        const onAbort = () => {
          req.destroy(new Error("Aborted"));
        };
        combinedSignal.addEventListener("abort", onAbort, { once: true });

        req.on("timeout", () => {
          req.destroy(new Error(`Upstream LLM request timed out after ${UPSTREAM_TIMEOUT_MS}ms`));
        });

        req.on("error", (err) => {
          combinedSignal.removeEventListener("abort", onAbort);
          this.inFlightRequests.delete(req);
          reject(err);
        });

        req.on("close", () => {
          combinedSignal.removeEventListener("abort", onAbort);
          this.inFlightRequests.delete(req);
        });

        if (bodyBuf.length > 0) {
          req.write(bodyBuf);
        }
        req.end();
      });

    let upstreamRes: http.IncomingMessage;
    let upstreamReq: http.ClientRequest;
    let preBufferedErrorBody: Buffer | undefined;

    try {
      let opened = await sendUpstreamRequest(rawBody, outgoingHeaders);
      const firstStatus = opened.res.statusCode ?? 502;
      const firstContentType = String(opened.res.headers["content-type"] ?? "").toLowerCase();

      const retryStrategy =
        inference && parsedReqJson
          ? provider === "openai" && hasOpenAiReasoningEffort(parsedReqJson)
            ? {
                isEffortError: isReasoningEffortBadRequest,
                strip: stripOpenAiReasoningRequest,
                formatWarn: (m?: string) =>
                  `Upstream rejected reasoning_effort for ${m ?? "model"} (HTTP 400); retrying without reasoning parameters`,
              }
            : provider === "anthropic" &&
                !isOfficialAnthropicHost(upstreamUrl.hostname) &&
                hasAnthropicEffort(parsedReqJson)
              ? {
                  isEffortError: isAnthropicEffortBadRequest,
                  strip: stripAnthropicEffortRequest,
                  formatWarn: (m?: string) =>
                    `Upstream rejected output_config.effort for ${m ?? "model"} (HTTP 400); retrying without effort parameter`,
                }
              : null
          : null;

      if (
        retryStrategy &&
        parsedReqJson &&
        firstStatus === 400 &&
        !firstContentType.includes("text/event-stream")
      ) {
        let errBuf: Buffer;
        try {
          errBuf = await readStreamToBuffer(
            decodeUpstreamStream(opened.res),
            MAX_NON_STREAM_CAPTURE,
            combinedSignal,
          );
        } catch (readErr) {
          opened.req.destroy();
          throw readErr;
        }

        const errText = errBuf.toString("utf8");
        if (retryStrategy.isEffortError(firstStatus, errText) && !combinedSignal.aborted) {
          const strippedResult = retryStrategy.strip(parsedReqJson);
          if (strippedResult.stripped) {
            const requestedModel =
              typeof parsedReqJson.model === "string" ? parsedReqJson.model : undefined;
            this.bus.warn(
              "llm",
              "llm.request.retry_without_reasoning",
              retryStrategy.formatWarn(requestedModel),
              {
                traceId: entry.traceId,
                sessionId: entry.sessionId,
                turnId: entry.turnId,
                llmRequestId,
                adapterId: entry.adapterId,
                data: {
                  provider,
                  providerId: entry.providerId ?? null,
                  profileId: entry.profileId ?? null,
                  upstreamOrigin: upstreamUrl.origin,
                  authHeaderMode: entry.authHeaderMode ?? null,
                  requestedModel: requestedModel ?? null,
                  reason: errText.slice(0, 300),
                },
              },
            );
            const retryBody = Buffer.from(JSON.stringify(strippedResult.body), "utf8");
            const retryHeaders = {
              ...outgoingHeaders,
              "content-length": String(retryBody.length),
            };
            retriedWithoutReasoning = true;
            opened = await sendUpstreamRequest(retryBody, retryHeaders);
          } else {
            preBufferedErrorBody = errBuf;
          }
        } else {
          preBufferedErrorBody = errBuf;
        }
      }

      upstreamReq = opened.req;
      upstreamRes = opened.res;
    } catch (err) {
      const finishedAt = Date.now();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const aborted = combinedSignal.aborted;
      const msg = err instanceof Error ? err.message : String(err);

      if (inference && llmRequestId) {
        this.store.finishLlmRequest(llmRequestId, {
          status: aborted ? "aborted" : "error",
          finishedAt,
          durationMs,
          error: aborted ? "Aborted" : msg,
        });
        this.bus.log({
          level: aborted ? "warn" : "error",
          subsystem: "llm",
          event: aborted ? "llm.request.aborted" : "llm.request.error",
          traceId: entry.traceId,
          sessionId: entry.sessionId,
          turnId: entry.turnId,
          llmRequestId,
          adapterId: entry.adapterId,
          durationMs,
          summary: aborted ? `LLM request aborted (${durationMs}ms)` : `LLM upstream error: ${msg}`,
          data: {
            provider,
            providerId: entry.providerId ?? null,
            profileId: entry.profileId ?? null,
            upstreamOrigin: upstreamUrl.origin,
            authHeaderMode: entry.authHeaderMode ?? null,
            endpoint,
            phase: "pre_response",
            gatewayNormalized,
            retriedWithoutReasoning,
          },
        });
      }

      return new Response(JSON.stringify({ error: msg }), {
        status: aborted ? 499 : 502,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    const httpStatus = upstreamRes.statusCode ?? 502;
    const upstreamRequestId =
      (typeof upstreamRes.headers["x-request-id"] === "string"
        ? upstreamRes.headers["x-request-id"]
        : undefined) ??
      (typeof upstreamRes.headers["request-id"] === "string"
        ? upstreamRes.headers["request-id"]
        : undefined);
    const contentType = String(upstreamRes.headers["content-type"] ?? "");

    // Transparently decompress upstream if server ignored Accept-Encoding: identity
    const decodedStream: Readable = preBufferedErrorBody
      ? Readable.from(preBufferedErrorBody.length > 0 ? [preBufferedErrorBody] : [])
      : decodeUpstreamStream(upstreamRes);

    // Build clean downstream response headers (NEVER leak stale content-encoding / content-length)
    const responseHeaders = new Headers();
    for (const [key, val] of Object.entries(upstreamRes.headers)) {
      if (val === undefined) continue;
      const lower = key.toLowerCase();
      if (STRIP_RESPONSE_HEADERS.has(lower)) continue;
      if (Array.isArray(val)) {
        for (const item of val) responseHeaders.append(key, item);
      } else {
        responseHeaders.set(key, val);
      }
    }

    const acc = createAccumulator();
    const isSse = contentType.toLowerCase().includes("text/event-stream");
    let firstByteAt: number | undefined;
    let sseBuf = "";
    const nonStreamChunks: Buffer[] = [];
    let nonStreamBytes = 0;
    let finalized = false;

    const finalize = (forcedStatus?: LlmRequestStatus, forcedError?: string) => {
      if (finalized) return;
      finalized = true;

      if (!inference || !llmRequestId) return;

      const finishedAt = Date.now();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const ttftMs = firstByteAt ? Math.max(0, firstByteAt - startedAt) : undefined;

      let rawErrorBody: string | undefined;
      if (!isSse && nonStreamChunks.length > 0) {
        const textBody = Buffer.concat(nonStreamChunks).toString("utf8");
        if (httpStatus >= 400) {
          rawErrorBody = textBody.slice(0, 8000);
        } else {
          try {
            const parsed = JSON.parse(textBody) as Record<string, unknown>;
            parseNonStreamingJsonResponse(provider, parsed, acc);
          } catch {
            // non-JSON response
          }
        }
      }

      const status: LlmRequestStatus =
        forcedStatus ??
        (combinedSignal.aborted
          ? "aborted"
          : httpStatus >= 400
            ? "error"
            : "completed");

      const toolCalls = finalizeToolCalls(acc);
      const streamMetrics: LlmStreamMetrics = {
        firstThinkingMs:
          acc.firstThinkingAt !== undefined ? Math.max(0, acc.firstThinkingAt - startedAt) : undefined,
        firstTextMs:
          acc.firstTextAt !== undefined ? Math.max(0, acc.firstTextAt - startedAt) : undefined,
        sseEventCount: acc.sseEventCount,
        thinkingChunkCount: acc.thinkingChunkCount,
        textChunkCount: acc.textChunkCount,
        maxChunkGapMs: acc.maxChunkGapMs > 0 ? acc.maxChunkGapMs : undefined,
        thinkingChars: acc.thinking.length,
        textChars: acc.text.length,
      };
      const errorMsg =
        forcedError ??
        (status === "error" && httpStatus >= 400
          ? `HTTP ${httpStatus}${rawErrorBody ? `: ${rawErrorBody.slice(0, 300)}` : ""}`
          : undefined);

      this.store.finishLlmRequest(llmRequestId, {
        actualModel: acc.actualModel,
        upstreamRequestId,
        httpStatus,
        status,
        firstByteAt,
        finishedAt,
        ttftMs,
        durationMs,
        usage: acc.usage,
        streamMetrics,
        toolCallCount: toolCalls.length,
        stopReason: acc.stopReason,
        error: errorMsg,
        responsePayload: {
          thinking: acc.thinking || undefined,
          text: acc.text || undefined,
          toolCalls,
          rawErrorBody,
        },
      });

      const stallNote =
        streamMetrics.maxChunkGapMs && streamMetrics.maxChunkGapMs >= 8000
          ? `, maxGap ${(streamMetrics.maxChunkGapMs / 1000).toFixed(1)}s`
          : "";
      this.bus.log({
        level: status === "error" ? "error" : status === "aborted" ? "warn" : "info",
        subsystem: "llm",
        event:
          status === "error"
            ? "llm.request.error"
            : status === "aborted"
              ? "llm.request.aborted"
              : "llm.request.done",
        traceId: entry.traceId,
        sessionId: entry.sessionId,
        turnId: entry.turnId,
        llmRequestId,
        adapterId: entry.adapterId,
        durationMs,
        summary: `${provider} ${endpoint} -> HTTP ${httpStatus} (${acc.actualModel ?? "model"}, ${durationMs}ms${ttftMs ? `, TTFT ${ttftMs}ms` : ""}${stallNote})`,
        data: {
          provider,
          providerId: entry.providerId ?? null,
          profileId: entry.profileId ?? null,
          upstreamOrigin: upstreamUrl.origin,
          authHeaderMode: entry.authHeaderMode ?? null,
          httpStatus,
          actualModel: acc.actualModel,
          ttftMs,
          usage: acc.usage,
          streamMetrics,
          stopReason: acc.stopReason,
          upstreamRequestId,
          gatewayNormalized,
          retriedWithoutReasoning,
        },
      });
    };

    const decoder = new TextDecoder();
    const reqPrefix = llmRequestId ? `proxy-${llmRequestId.slice(0, 8)}` : "proxy";
    const consumeSseChunk = (buf: Buffer) => {
      sseBuf += decoder.decode(buf, { stream: true }).replace(/\r\n/g, "\n");
      let boundary = sseBuf.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = sseBuf.slice(0, boundary);
        sseBuf = sseBuf.slice(boundary + 2);
        boundary = sseBuf.indexOf("\n\n");

        const dataLines = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim());
        if (dataLines.length === 0) continue;
        const joined = dataLines.join("\n");
        if (joined === "[DONE]") {
          acc.receivedTerminalEvent = true;
          continue;
        }
        try {
          const parsed = JSON.parse(joined) as Record<string, unknown>;
          const now = Date.now();
          if (acc.lastEventAt !== undefined) {
            const gap = now - acc.lastEventAt;
            if (gap > acc.maxChunkGapMs) acc.maxChunkGapMs = gap;
          }
          acc.lastEventAt = now;
          acc.sseEventCount += 1;

          const prevThinkingLen = acc.thinking.length;
          const prevTextLen = acc.text.length;
          parseSseDataEvent(provider, parsed, acc, entry.onLiveEvent, reqPrefix);
          if (acc.thinking.length > prevThinkingLen) {
            acc.thinkingChunkCount += 1;
            if (acc.firstThinkingAt === undefined) acc.firstThinkingAt = now;
          }
          if (acc.text.length > prevTextLen) {
            acc.textChunkCount += 1;
            if (acc.firstTextAt === undefined) acc.firstTextAt = now;
          }
        } catch {
          // ignore non-JSON SSE keepalive/comment
        }
      }
    };

    const onAbortDuringStream = () => {
      const abortErr = new Error("Aborted");
      upstreamReq.destroy(abortErr);
      decodedStream.destroy(abortErr);
    };
    combinedSignal.addEventListener("abort", onAbortDuringStream, { once: true });

    // Single-pass ReadableStream: forward every byte immediately while parsing in-place
    const responseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        let streamClosed = false;
        const closeOnce = () => {
          if (streamClosed) return;
          streamClosed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        const errorOnce = (err: Error) => {
          if (streamClosed) return;
          streamClosed = true;
          try {
            controller.error(err);
          } catch {
            // ignore
          }
        };

        decodedStream.on("data", (chunk: Buffer) => {
          if (!firstByteAt) firstByteAt = Date.now();
          try {
            controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          } catch {
            // downstream consumer closed
            upstreamReq.destroy();
            decodedStream.destroy();
            return;
          }
          if (inference) {
            if (isSse) {
              consumeSseChunk(chunk);
            } else if (nonStreamBytes < MAX_NON_STREAM_CAPTURE) {
              nonStreamChunks.push(chunk);
              nonStreamBytes += chunk.length;
            }
          }
        });

        decodedStream.on("end", () => {
          combinedSignal.removeEventListener("abort", onAbortDuringStream);
          finalize();
          closeOnce();
        });

        decodedStream.on("error", (err) => {
          combinedSignal.removeEventListener("abort", onAbortDuringStream);
          const aborted = combinedSignal.aborted;
          finalize(aborted ? "aborted" : "error", aborted ? "Aborted" : err.message);
          errorOnce(err);
        });

        decodedStream.on("close", () => {
          combinedSignal.removeEventListener("abort", onAbortDuringStream);
          if (!finalized) {
            if (acc.receivedTerminalEvent && httpStatus < 400) {
              finalize("completed");
            } else {
              const aborted = combinedSignal.aborted;
              finalize(aborted ? "aborted" : "error", aborted ? "Aborted" : "Upstream stream closed prematurely");
            }
          }
          closeOnce();
        });
      },
      cancel() {
        combinedSignal.removeEventListener("abort", onAbortDuringStream);
        upstreamReq.destroy();
        decodedStream.destroy();
        // Codex CLI closes the SSE stream right after receiving `response.completed` — treat as completed, not aborted!
        if (acc.receivedTerminalEvent && httpStatus < 400) {
          finalize("completed");
        } else {
          finalize("aborted", "Client cancelled stream");
        }
      },
    });

    return new Response(responseStream, {
      status: httpStatus,
      headers: responseHeaders,
    });
  }
}
