import fs from "node:fs";
import path from "node:path";
import { findBinary, getBinaryVersion } from "@studio/adapters";
import {
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_CLAUDE_EFFORT_LEVELS,
  getModelContextWindow,
  inferClaudeModelMeta,
  normalizeClaudeBaseUrl,
  resolveClaudeAuthHeaderMode,
  type AttachedContext,
  type ClaudeCodeAuthHeaderMode,
  type ClaudeCodeAuthMode,
  type ClaudeCodeFetchModelsResult,
  type ClaudeCodeModelOption,
  type ClaudeCodeStatus,
  type ClaudeCodeTestResult,
  type UpdateClaudeCodeConfigBody,
} from "@studio/protocol";
import {
  buildCodexTitlePrompt,
  SessionTitleError,
  TITLE_SYSTEM_INSTRUCTION,
  validateGeneratedTitle,
} from "../agent/title.js";
import {
  loadStoredConfig,
  saveStoredConfig,
  STUDIO_CLAUDE_HOME_DIR,
  type StudioRuntimeConfig,
} from "../config.js";
import type { LoggerBus } from "../logging/bus.js";
import { maskSecretValue } from "../logging/redact.js";

const BINARY_CACHE_TTL_MS = 30_000;
const HTTP_TIMEOUT_MS = 15_000;
const TEST_MESSAGE_TIMEOUT_MS = 20_000;
const TITLE_TIMEOUT_MS = 15_000;

const IMAGE_EXT_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export interface ClaudeCodeServiceOptions {
  config: StudioRuntimeConfig;
  claudeHomeDir?: string;
  loggerBus?: LoggerBus;
  binaryPathOverride?: string;
  fetchImpl?: typeof fetch;
}

function assertValidHttpBaseUrl(raw: string): string {
  const normalized = normalizeClaudeBaseUrl(raw);
  if (!normalized) return "";
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Base URL không hợp lệ: "${raw}". Ví dụ đúng: https://ai.gamikey.com`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Base URL chỉ hỗ trợ http:// hoặc https:// (nhận được ${parsed.protocol}).`);
  }
  return normalized;
}

function normalizeModelList(rawModels: ClaudeCodeModelOption[]): ClaudeCodeModelOption[] {
  const seen = new Set<string>();
  const normalized: ClaudeCodeModelOption[] = [];
  for (const item of rawModels) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const inferred = inferClaudeModelMeta(id, item.label);
    const supportsEffort = item.supportsEffort !== false;
    const thinkingLevels = supportsEffort
      ? item.thinkingLevels && item.thinkingLevels.length > 0
        ? item.thinkingLevels
        : (inferred.thinkingLevels ?? DEFAULT_CLAUDE_EFFORT_LEVELS)
      : [];
    const defaultThinkingLevel =
      supportsEffort && thinkingLevels.length > 0
        ? item.defaultThinkingLevel &&
          thinkingLevels.some((l) => l.value === item.defaultThinkingLevel)
          ? item.defaultThinkingLevel
          : (thinkingLevels.find((l) => l.value === inferred.defaultThinkingLevel)?.value ??
            thinkingLevels[0]?.value)
        : undefined;

    normalized.push({
      id,
      label: item.label?.trim() || inferred.label,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      contextWindow: item.contextWindow ?? getModelContextWindow(id),
      supportsEffort,
      thinkingLevels,
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
    });
  }
  return normalized;
}

function buildAuthHeaders(
  authToken: string,
  authHeaderMode: ClaudeCodeAuthHeaderMode,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (authHeaderMode === "x-api-key") {
    headers["x-api-key"] = authToken;
  } else {
    headers.authorization = `Bearer ${authToken}`;
  }
  return headers;
}

function extractApiErrorMessage(rawText: string, status: number): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown; type?: unknown } | unknown;
      message?: unknown;
    };
    if (
      parsed?.error &&
      typeof parsed.error === "object" &&
      typeof (parsed.error as { message?: unknown }).message === "string"
    ) {
      return `HTTP ${status}: ${(parsed.error as { message: string }).message}`;
    }
    if (typeof parsed?.message === "string" && parsed.message.trim()) {
      return `HTTP ${status}: ${parsed.message.trim()}`;
    }
  } catch {
    // Plain text error body
  }
  return `HTTP ${status}: ${trimmed.slice(0, 240)}`;
}

function parseModelsPayload(payload: unknown): ClaudeCodeModelOption[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as { data?: unknown; models?: unknown };
  const rawList = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : [];
  const seen = new Set<string>();
  const models: ClaudeCodeModelOption[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { id?: unknown; display_name?: unknown; name?: unknown };
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.name === "string" && rec.name.trim()
          ? rec.name.trim()
          : undefined;
    models.push(inferClaudeModelMeta(id, displayName));
  }
  return models;
}

export class ClaudeCodeService {
  private readonly config: StudioRuntimeConfig;
  private readonly claudeHomeDir: string;
  private readonly loggerBus?: LoggerBus;
  private readonly binaryPathOverride?: string;
  private readonly fetchImpl: typeof fetch;
  private cachedBinary?: {
    installed: boolean;
    binaryPath?: string;
    version?: string;
    checkedAt: number;
  };

  constructor(options: ClaudeCodeServiceOptions) {
    this.config = options.config;
    this.claudeHomeDir = options.claudeHomeDir?.trim() || STUDIO_CLAUDE_HOME_DIR;
    this.loggerBus = options.loggerBus;
    this.binaryPathOverride = options.binaryPathOverride?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.config.claudeCode.baseUrl.trim() && this.config.claudeCode.authToken.trim());
  }

  getDefaultModel(): string {
    return (
      this.config.claudeCode.defaultModel.trim() ||
      this.config.claudeCode.models[0]?.id ||
      "claude-sonnet-4-6"
    );
  }

  getModels(): ClaudeCodeModelOption[] {
    return this.config.claudeCode.models.length > 0
      ? this.config.claudeCode.models
      : DEFAULT_CLAUDE_CODE_MODELS;
  }

  getTurnCredentials(): {
    baseUrl: string;
    authToken: string;
    authHeaderMode: ClaudeCodeAuthHeaderMode;
    configDir: string;
  } | null {
    const baseUrl = normalizeClaudeBaseUrl(this.config.claudeCode.baseUrl);
    const authToken = this.config.claudeCode.authToken.trim();
    if (!baseUrl || !authToken) return null;
    return {
      baseUrl,
      authToken,
      authHeaderMode: resolveClaudeAuthHeaderMode(baseUrl, this.config.claudeCode.authMode),
      configDir: this.claudeHomeDir,
    };
  }

  private async checkBinary(force = false): Promise<{
    installed: boolean;
    binaryPath?: string;
    version?: string;
  }> {
    if (
      !force &&
      this.cachedBinary &&
      Date.now() - this.cachedBinary.checkedAt < BINARY_CACHE_TTL_MS
    ) {
      return {
        installed: this.cachedBinary.installed,
        binaryPath: this.cachedBinary.binaryPath,
        version: this.cachedBinary.version,
      };
    }

    const binaryPath = this.binaryPathOverride
      ? findBinary(this.binaryPathOverride)
      : findBinary("claude");
    if (!binaryPath) {
      this.cachedBinary = { installed: false, checkedAt: Date.now() };
      return { installed: false };
    }

    const version = await getBinaryVersion(binaryPath);
    this.cachedBinary = {
      installed: true,
      binaryPath,
      version,
      checkedAt: Date.now(),
    };
    return {
      installed: true,
      binaryPath,
      version,
    };
  }

  async getStatus(opts?: { force?: boolean }): Promise<ClaudeCodeStatus> {
    const bin = await this.checkBinary(Boolean(opts?.force));
    const cc = this.config.claudeCode;
    const models = this.getModels();
    const defaultModel = models.some((m) => m.id === cc.defaultModel)
      ? cc.defaultModel
      : (models[0]?.id ?? "claude-sonnet-4-6");
    const resolvedAuthHeader = resolveClaudeAuthHeaderMode(cc.baseUrl, cc.authMode);

    return {
      installed: bin.installed,
      ...(bin.binaryPath ? { binaryPath: bin.binaryPath } : {}),
      ...(bin.version ? { version: bin.version } : {}),
      configured: this.isConfigured(),
      baseUrl: cc.baseUrl,
      baseUrlSource: cc.baseUrlSource,
      authTokenConfigured: Boolean(cc.authToken.trim()),
      authTokenMasked: cc.authToken.trim() ? maskSecretValue(cc.authToken.trim()) : null,
      authTokenSource: cc.authTokenSource,
      authMode: cc.authMode,
      resolvedAuthHeader,
      defaultModel,
      models,
      ...(!bin.installed
        ? { error: "Binary `claude` chưa được cài đặt trên Hub host." }
        : {}),
    };
  }

  async updateConfig(patch: UpdateClaudeCodeConfigBody): Promise<ClaudeCodeStatus> {
    const stored = loadStoredConfig();
    const prev = stored.claudeCode ?? {};

    let nextBaseUrl = prev.baseUrl ?? "";
    if (patch.baseUrl !== undefined) {
      nextBaseUrl = assertValidHttpBaseUrl(patch.baseUrl);
    }

    let nextAuthToken = prev.authToken;
    if (patch.clearAuthToken) {
      nextAuthToken = undefined;
    } else if (patch.authToken !== undefined && patch.authToken.trim().length > 0) {
      nextAuthToken = patch.authToken.trim();
    }

    const nextAuthMode: ClaudeCodeAuthMode = patch.authMode ?? prev.authMode ?? "auto";

    let nextModels: ClaudeCodeModelOption[] | undefined = prev.models;
    if (patch.models !== undefined) {
      const normalized = normalizeModelList(patch.models);
      nextModels =
        normalized.length > 0 ? normalized : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
    }

    const effectiveModels =
      nextModels && nextModels.length > 0 ? nextModels : DEFAULT_CLAUDE_CODE_MODELS;
    let nextDefaultModel = patch.defaultModel?.trim() || prev.defaultModel || effectiveModels[0]!.id;
    if (!effectiveModels.some((m) => m.id === nextDefaultModel)) {
      nextDefaultModel = effectiveModels[0]!.id;
    }

    const storedClaude = {
      ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
      ...(nextAuthToken ? { authToken: nextAuthToken } : {}),
      authMode: nextAuthMode,
      defaultModel: nextDefaultModel,
      ...(nextModels ? { models: nextModels } : {}),
    };

    saveStoredConfig({ claudeCode: storedClaude });

    const envBase = normalizeClaudeBaseUrl(process.env.STUDIO_CLAUDE_BASE_URL ?? "");
    const resolvedBase = nextBaseUrl || envBase;
    const envToken = process.env.STUDIO_CLAUDE_AUTH_TOKEN?.trim() || "";
    const resolvedToken = nextAuthToken?.trim() || envToken;

    this.config.claudeCode = {
      baseUrl: resolvedBase,
      baseUrlSource: nextBaseUrl ? "config" : envBase ? "env" : "none",
      authToken: resolvedToken,
      authTokenSource: nextAuthToken?.trim() ? "config" : envToken ? "env" : "none",
      authMode: nextAuthMode,
      defaultModel: nextDefaultModel,
      models: effectiveModels.map((m) => ({ ...m })),
    };

    this.loggerBus?.info(
      "agent",
      "claude_code.config_updated",
      `Updated Claude Code config (baseUrl=${resolvedBase || "(none)"}, authMode=${nextAuthMode}, models=${effectiveModels.length}, defaultModel=${nextDefaultModel})`,
    );

    return this.getStatus();
  }

  private resolveDraftCredentials(opts?: {
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
  }): {
    baseUrl: string;
    authToken: string;
    authMode: ClaudeCodeAuthMode;
    authHeaderMode: ClaudeCodeAuthHeaderMode;
  } {
    const rawBase =
      opts?.baseUrl !== undefined ? opts.baseUrl : this.config.claudeCode.baseUrl;
    const baseUrl = assertValidHttpBaseUrl(rawBase);
    if (!baseUrl) {
      throw new Error("Thiếu Base URL (vd: https://ai.gamikey.com).");
    }
    const authToken = opts?.authToken?.trim() || this.config.claudeCode.authToken.trim();
    if (!authToken) {
      throw new Error("Thiếu Auth Token để xác thực với API endpoint.");
    }
    const authMode = opts?.authMode ?? this.config.claudeCode.authMode;
    const authHeaderMode = resolveClaudeAuthHeaderMode(baseUrl, authMode);
    return { baseUrl, authToken, authMode, authHeaderMode };
  }

  async fetchModels(opts?: {
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
  }): Promise<ClaudeCodeFetchModelsResult> {
    const startedAt = Date.now();
    let creds: ReturnType<ClaudeCodeService["resolveDraftCredentials"]>;
    try {
      creds = this.resolveDraftCredentials(opts);
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const endpoint = `${creds.baseUrl}/v1/models`;
    const headers = buildAuthHeaders(creds.authToken, creds.authHeaderMode);
    try {
      const res = await this.fetchImpl(endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - startedAt;
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          models: [],
          latencyMs,
          httpStatus: res.status,
          error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại Auth Token hoặc Auth Header mode.`,
        };
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        return {
          ok: false,
          models: [],
          latencyMs,
          httpStatus: res.status,
          error: extractApiErrorMessage(errBody, res.status),
        };
      }

      const payload = (await res.json()) as unknown;
      const models = parseModelsPayload(payload);
      if (models.length === 0) {
        return {
          ok: false,
          models: [],
          latencyMs,
          httpStatus: res.status,
          error: "Endpoint /v1/models trả về danh sách rỗng — hãy thêm model thủ công bên dưới.",
        };
      }
      return {
        ok: true,
        models,
        latencyMs,
        httpStatus: res.status,
      };
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Date.now() - startedAt,
        error: `Lỗi kết nối ${creds.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async testConnection(opts?: {
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
    model?: string;
  }): Promise<ClaudeCodeTestResult> {
    const startedAt = Date.now();
    let creds: ReturnType<ClaudeCodeService["resolveDraftCredentials"]>;
    try {
      creds = this.resolveDraftCredentials(opts);
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        resolvedAuthHeader: resolveClaudeAuthHeaderMode(
          opts?.baseUrl ?? this.config.claudeCode.baseUrl,
          opts?.authMode ?? this.config.claudeCode.authMode,
        ),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const headers = buildAuthHeaders(creds.authToken, creds.authHeaderMode);
    try {
      const modelsRes = await this.fetchImpl(`${creds.baseUrl}/v1/models`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (modelsRes.ok) {
        const payload = (await modelsRes.json().catch(() => null)) as unknown;
        const discovered = parseModelsPayload(payload);
        return {
          ok: true,
          latencyMs: Date.now() - startedAt,
          httpStatus: modelsRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          discoveredModelsCount: discovered.length,
          message:
            discovered.length > 0
              ? `Kết nối thành công · Tìm thấy ${discovered.length} model từ /v1/models.`
              : "Kết nối thành công (/v1/models OK).",
        };
      }

      if (modelsRes.status === 401 || modelsRes.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          httpStatus: modelsRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          error: `Xác thực thất bại (HTTP ${modelsRes.status}). Kiểm tra lại Auth Token hoặc Auth Header mode (${creds.authHeaderMode}).`,
        };
      }

      // Some gateways do not expose GET /v1/models and return 404/405/501.
      // Fall back to a minimal non-streaming POST /v1/messages probe.
      if (modelsRes.status === 404 || modelsRes.status === 405 || modelsRes.status === 501) {
        const probeModel = opts?.model?.trim() || this.getDefaultModel();
        const msgRes = await this.fetchImpl(`${creds.baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: probeModel,
            max_tokens: 1,
            messages: [{ role: "user", content: "ping" }],
          }),
          signal: AbortSignal.timeout(TEST_MESSAGE_TIMEOUT_MS),
        });
        const latencyMs = Date.now() - startedAt;
        if (msgRes.ok) {
          return {
            ok: true,
            latencyMs,
            httpStatus: msgRes.status,
            resolvedAuthHeader: creds.authHeaderMode,
            message: `Kết nối thành công qua /v1/messages (${probeModel}).`,
          };
        }
        if (msgRes.status === 401 || msgRes.status === 403) {
          return {
            ok: false,
            latencyMs,
            httpStatus: msgRes.status,
            resolvedAuthHeader: creds.authHeaderMode,
            error: `Xác thực thất bại (HTTP ${msgRes.status}). Kiểm tra lại Auth Token hoặc Auth Header mode (${creds.authHeaderMode}).`,
          };
        }
        const errBody = await msgRes.text().catch(() => "");
        return {
          ok: false,
          latencyMs,
          httpStatus: msgRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          error: extractApiErrorMessage(errBody, msgRes.status),
        };
      }

      const errBody = await modelsRes.text().catch(() => "");
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        httpStatus: modelsRes.status,
        resolvedAuthHeader: creds.authHeaderMode,
        error: extractApiErrorMessage(errBody, modelsRes.status),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        resolvedAuthHeader: creds.authHeaderMode,
        error: `Không kết nối được ${creds.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async generateSessionTitle(params: {
    prompt: string;
    attachedContext?: AttachedContext[];
    sessionModel: string;
    signal?: AbortSignal;
  }): Promise<{ title: string; model: string }> {
    const creds = this.getTurnCredentials();
    if (!creds) {
      throw new SessionTitleError("Claude Code is not configured.");
    }
    const prepared = buildCodexTitlePrompt(params.prompt, params.attachedContext);
    if (!prepared) {
      throw new SessionTitleError("No prompt text or readable attachments to title.");
    }

    const models = this.getModels();
    const haiku = models.find((m) => /haiku|fast|lite|flash/i.test(m.id));
    const model = haiku?.id || params.sessionModel || this.getDefaultModel();

    const content: Array<Record<string, unknown>> = [{ type: "text", text: prepared.text }];
    for (const imgPath of prepared.imagePaths) {
      try {
        const mime = IMAGE_EXT_MIMES[path.extname(imgPath).toLowerCase()];
        if (!mime) continue;
        const data = fs.readFileSync(imgPath).toString("base64");
        content.push({
          type: "image",
          source: { type: "base64", media_type: mime, data },
        });
      } catch {
        // Ignore unreadable image
      }
    }

    const timeoutSignal = AbortSignal.timeout(TITLE_TIMEOUT_MS);
    const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;

    const res = await this.fetchImpl(`${creds.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        ...buildAuthHeaders(creds.authToken, creds.authHeaderMode),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 64,
        temperature: 0.3,
        system: TITLE_SYSTEM_INSTRUCTION,
        messages: [{ role: "user", content }],
      }),
      signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new SessionTitleError(extractApiErrorMessage(errBody, res.status));
    }

    const payload = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    const rawText = Array.isArray(payload.content)
      ? payload.content
          .filter((b) => b?.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("")
      : "";

    const title = validateGeneratedTitle(rawText);
    return { title, model };
  }
}
