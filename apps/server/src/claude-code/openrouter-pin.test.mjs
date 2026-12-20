import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import {
  buildOpenRouterProviderPayload,
  describeOpenRouterProviderRouting,
  sanitizeOpenRouterProviderRouting,
} from "@studio/protocol";
import { Hono } from "hono";
import { parseOpenRouterEndpointsPayload } from "../../dist/claude-code/providers/openrouter.js";
import { ClaudeCodeService } from "../../dist/claude-code/service.js";
import { invalidateStoredConfigCache } from "../../dist/config.js";
import { LoggerBus } from "../../dist/logging/bus.js";
import {
  applyOpenRouterProviderRouting,
  LlmProxyManager,
} from "../../dist/logging/llm-proxy.js";
import { LogStore } from "../../dist/logging/store.js";
import { OpenAiCompatService } from "../../dist/openai-compat/service.js";

test("OpenRouter provider routing helpers sanitize, format, and build wire payload", () => {
  assert.equal(sanitizeOpenRouterProviderRouting(null), undefined);
  assert.equal(sanitizeOpenRouterProviderRouting({ order: [], only: ["   "] }), undefined);

  const sanitized = sanitizeOpenRouterProviderRouting({
    order: [" fireworks/spot/flex ", "cloudflare", "FIREWORKS/SPOT/FLEX", "bad tag!"],
    only: ["fireworks/spot/flex", "cloudflare"],
    allowFallbacks: false,
  });
  assert.deepEqual(sanitized, {
    order: ["fireworks/spot/flex", "cloudflare"],
    only: ["fireworks/spot/flex", "cloudflare"],
    allowFallbacks: false,
  });

  const payload = buildOpenRouterProviderPayload(sanitized);
  assert.deepEqual(payload, {
    order: ["fireworks/spot/flex", "cloudflare"],
    only: ["fireworks/spot/flex", "cloudflare"],
    allow_fallbacks: false,
  });

  assert.equal(
    describeOpenRouterProviderRouting(sanitized),
    "fireworks/spot/flex → cloudflare",
  );
  assert.equal(
    describeOpenRouterProviderRouting({ order: ["fireworks/spot/flex"], allowFallbacks: true }),
    "fireworks/spot/flex (fallback)",
  );
});

test("applyOpenRouterProviderRouting injects only for OpenRouter pinned models without clobbering", () => {
  const routingByModel = {
    "deepseek/deepseek-v4.1-flash-1214": {
      order: ["fireworks/spot/flex", "cloudflare"],
      only: ["fireworks/spot/flex", "cloudflare"],
      allowFallbacks: false,
    },
  };

  // Injects for pinned OpenRouter model (case-insensitive)
  const hit = applyOpenRouterProviderRouting(
    { model: "DeepSeek/DeepSeek-V4.1-Flash-1214", messages: [] },
    { providerId: "openrouter", upstreamHostname: "openrouter.ai", routingByModel },
  );
  assert.equal(hit.mutated, true);
  assert.deepEqual(hit.body.provider, {
    order: ["fireworks/spot/flex", "cloudflare"],
    only: ["fireworks/spot/flex", "cloudflare"],
    allow_fallbacks: false,
  });

  // Does not inject for unpinned model
  const missModel = applyOpenRouterProviderRouting(
    { model: "anthropic/claude-sonnet-5.5", messages: [] },
    { providerId: "openrouter", upstreamHostname: "openrouter.ai", routingByModel },
  );
  assert.equal(missModel.mutated, false);

  // Does not inject for non-OpenRouter provider/host
  const missProvider = applyOpenRouterProviderRouting(
    { model: "deepseek/deepseek-v4.1-flash-1214", messages: [] },
    { providerId: "alibaba", upstreamHostname: "token-plan.ap-southeast-1.maas.aliyuncs.com", routingByModel },
  );
  assert.equal(missProvider.mutated, false);

  // Does not clobber explicit provider object
  const explicit = applyOpenRouterProviderRouting(
    { model: "deepseek/deepseek-v4.1-flash-1214", provider: { only: ["siliconflow/fp8"] } },
    { providerId: "openrouter", upstreamHostname: "openrouter.ai", routingByModel },
  );
  assert.equal(explicit.mutated, false);
  assert.deepEqual(explicit.body.provider, { only: ["siliconflow/fp8"] });
});

test("LlmProxyManager injects OpenRouter provider pin on both Anthropic /v1/messages and OpenAI /responses", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-or-pin-proxy-"));
  const receivedBodies = [];

  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      receivedBodies.push({ url: req.url, body: JSON.parse(raw) });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("/messages")) {
        res.end(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "deepseek/deepseek-v4.1-flash-1214",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            id: "resp_1",
            object: "response",
            status: "completed",
            model: "deepseek/deepseek-v4.1-flash-1214",
            output: [],
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
        );
      }
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddr = upstream.address();
  const upstreamPort = typeof upstreamAddr === "object" && upstreamAddr ? upstreamAddr.port : 0;

  const store = new LogStore({ logsDir: path.join(tmpDir, "logs") });
  const bus = new LoggerBus(store);
  const proxyApp = new Hono();
  const proxyServer = http.createServer(getRequestListener(proxyApp.fetch));
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyAddr = proxyServer.address();
  const proxyPort = typeof proxyAddr === "object" && proxyAddr ? proxyAddr.port : 0;

  const proxyManager = new LlmProxyManager({
    port: proxyPort,
    store,
    bus,
    redactContext: { getExactSecrets: () => [] },
  });
  proxyApp.all("/llm-proxy/*", (c) => proxyManager.handleProxyRequest(c));

  try {
    const abortController = new AbortController();
    const routing = {
      "deepseek/deepseek-v4.1-flash-1214": {
        order: ["fireworks/spot/flex", "cloudflare"],
        only: ["fireworks/spot/flex", "cloudflare"],
        allowFallbacks: false,
      },
    };

    // 1. Anthropic Compat (/v1/messages)
    const anthCfg = proxyManager.issueTurnProxyConfig({
      sessionId: "s-anth",
      turnId: "t-anth",
      traceId: "tr-anth",
      adapterId: "claude-code",
      realApiKey: "sk-or-v1-test",
      providerId: "openrouter",
      profileId: "openrouter",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/api`,
      openRouterProviderRouting: routing,
      turnAbortSignal: abortController.signal,
    });
    const res1 = await fetch(`${anthCfg.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${anthCfg.ephemeralToken}`,
      },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4.1-flash-1214",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res1.status, 200);

    // 2. OpenAI Compat (/responses)
    const oaiCfg = proxyManager.issueTurnProxyConfig({
      sessionId: "s-oai",
      turnId: "t-oai",
      traceId: "tr-oai",
      adapterId: "codex",
      realApiKey: "sk-or-v1-test",
      providerId: "openrouter",
      profileId: "openrouter",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/api/v1`,
      openRouterProviderRouting: routing,
      turnAbortSignal: abortController.signal,
    });
    const res2 = await fetch(`${oaiCfg.openaiBaseUrl}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oaiCfg.ephemeralToken}`,
      },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4.1-flash-1214",
        input: "hi",
      }),
    });
    assert.equal(res2.status, 200);

    assert.equal(receivedBodies.length, 2);
    assert.deepEqual(receivedBodies[0].body.provider, {
      order: ["fireworks/spot/flex", "cloudflare"],
      only: ["fireworks/spot/flex", "cloudflare"],
      allow_fallbacks: false,
    });
    assert.deepEqual(receivedBodies[1].body.provider, {
      order: ["fireworks/spot/flex", "cloudflare"],
      only: ["fireworks/spot/flex", "cloudflare"],
      allow_fallbacks: false,
    });
  } finally {
    proxyManager.disposeAll();
    store.close();
    proxyServer.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseOpenRouterEndpointsPayload preserves zero cache cost and sorts cheapest cache first", () => {
  const parsed = parseOpenRouterEndpointsPayload({
    data: {
      endpoints: [
        {
          tag: "inferact-vllm/openrouter",
          name: "Inferact vLLM",
          provider_name: "Inferact vLLM",
          quantization: "unknown",
          context_length: 1048576,
          max_completion_tokens: 943718,
          uptime_last_1d: 100,
          supports_implicit_caching: true,
          pricing: {
            prompt: "0.000000034",
            input_cache_read: "0.0000000165",
            completion: "0.0000006",
          },
        },
        {
          tag: "fireworks/spot/flex",
          name: "Fireworks",
          provider_name: "Fireworks",
          service_tier: "flex",
          quantization: "unknown",
          context_length: 1048576,
          max_completion_tokens: 943718,
          uptime_last_1d: 100,
          supports_implicit_caching: true,
          pricing: {
            prompt: "0.0000000375",
            input_cache_read: "0",
            completion: "0.0000003",
          },
        },
        {
          tag: "cloudflare",
          name: "Cloudflare",
          provider_name: "Cloudflare",
          context_length: 1048576,
          max_completion_tokens: 943718,
          uptime_last_1d: 100,
          supports_implicit_caching: true,
          pricing: {
            prompt: "0.000000075",
            input_cache_read: "0.0000000001",
            completion: "0.0000003",
          },
        },
      ],
    },
  });

  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].tag, "fireworks/spot/flex");
  assert.equal(parsed[0].cacheReadPerMillion, 0);
  assert.equal(parsed[0].inputPerMillion, 0.0375);
  assert.equal(parsed[0].outputPerMillion, 0.3);
  assert.equal(parsed[0].serviceTier, "flex");
  assert.equal(parsed[0].quantization, null);
  assert.equal(parsed[1].tag, "cloudflare");
  assert.equal(parsed[2].tag, "inferact-vllm/openrouter");
});

test("Both ClaudeCodeService and OpenAiCompatService persist, preserve on sync, and clear providerRouting", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-or-pin-svc-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpDir;
  invalidateStoredConfigCache();

  const mockFetch = async (url) => {
    const s = String(url);
    if (s.endsWith("/models")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "deepseek/deepseek-v4.1-flash-1214",
              name: "DeepSeek V4.1 Flash 1214",
              context_length: 1048576,
              pricing: {
                prompt: "0.000000034",
                completion: "0.0000006",
                input_cache_read: "0.0000000165",
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (s.includes("/endpoints")) {
      return new Response(
        JSON.stringify({
          data: {
            endpoints: [
              {
                tag: "fireworks/spot/flex",
                name: "Fireworks",
                provider_name: "Fireworks",
                pricing: { prompt: "0.0000000375", input_cache_read: "0", completion: "0.0000003" },
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const runtimeConfig = {
      claudeCode: {
        profiles: [],
        baseUrl: "",
        baseUrlSource: "none",
        authToken: "",
        authTokenSource: "none",
        authMode: "auto",
        defaultModel: "claude-sonnet-4-6",
        models: [],
      },
      openAiCompat: {
        profiles: [],
        baseUrl: "",
        baseUrlSource: "none",
        apiKey: "",
        apiKeySource: "none",
        defaultModel: "qwen4-max-preview",
        models: [],
      },
    };

    const ccSvc = new ClaudeCodeService({
      config: runtimeConfig,
      claudeHomeDir: path.join(tmpDir, "claude-home"),
      profilesRoot: path.join(tmpDir, "claude-profiles"),
      fetchImpl: mockFetch,
    });
    const oaiSvc = new OpenAiCompatService({
      config: runtimeConfig,
      codexHomeDir: path.join(tmpDir, "codex-home"),
      profilesRoot: path.join(tmpDir, "codex-profiles"),
      fetchImpl: mockFetch,
    });

    const pin = {
      order: ["fireworks/spot/flex", "cloudflare"],
      only: ["fireworks/spot/flex", "cloudflare"],
      allowFallbacks: false,
    };

    // 1. ClaudeCodeService create -> sync -> pin -> sync (preserves!) -> clear
    await ccSvc.createProfile({
      id: "openrouter",
      label: "OpenRouter",
      providerId: "openrouter",
      baseUrl: "https://openrouter.ai/api",
      authToken: "sk-or-v1-test",
    });
    await ccSvc.syncProfileModels("openrouter");
    const ccModels = ccSvc.getModels("openrouter");
    await ccSvc.updateProfile("openrouter", {
      models: ccModels.map((m) => ({ ...m, providerRouting: pin })),
    });
    assert.deepEqual(ccSvc.getModels("openrouter")[0].providerRouting, pin);
    assert.deepEqual(ccSvc.getTurnCredentials("openrouter")?.models[0]?.providerRouting, pin);

    await ccSvc.syncProfileModels("openrouter");
    assert.deepEqual(ccSvc.getModels("openrouter")[0].providerRouting, pin);

    const ccEndpoints = await ccSvc.fetchOpenRouterEndpoints({
      model: "deepseek/deepseek-v4.1-flash-1214",
      profileId: "openrouter",
      force: true,
    });
    assert.equal(ccEndpoints.ok, true);
    assert.equal(ccEndpoints.endpoints[0].tag, "fireworks/spot/flex");

    await ccSvc.updateProfile("openrouter", {
      models: ccSvc.getModels("openrouter").map((m) => ({ ...m, providerRouting: null })),
    });
    assert.equal(ccSvc.getModels("openrouter")[0].providerRouting, undefined);

    // 2. OpenAiCompatService create -> sync -> pin -> sync (preserves!) -> clear
    await oaiSvc.createProfile({
      id: "openrouter",
      label: "OpenRouter",
      providerId: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-v1-test",
    });
    await oaiSvc.syncProfileModels("openrouter");
    const oaiModels = oaiSvc.getModels("openrouter");
    await oaiSvc.updateProfile("openrouter", {
      models: oaiModels.map((m) => ({ ...m, providerRouting: pin })),
    });
    assert.deepEqual(oaiSvc.getModels("openrouter")[0].providerRouting, pin);
    assert.deepEqual(oaiSvc.getTurnCredentials("openrouter")?.models[0]?.providerRouting, pin);

    await oaiSvc.syncProfileModels("openrouter");
    assert.deepEqual(oaiSvc.getModels("openrouter")[0].providerRouting, pin);

    const oaiEndpoints = await oaiSvc.fetchOpenRouterEndpoints({
      model: "deepseek/deepseek-v4.1-flash-1214",
      profileId: "openrouter",
      force: true,
    });
    assert.equal(oaiEndpoints.ok, true);
    assert.equal(oaiEndpoints.endpoints[0].tag, "fireworks/spot/flex");

    await oaiSvc.updateProfile("openrouter", {
      models: oaiSvc.getModels("openrouter").map((m) => ({ ...m, providerRouting: null })),
    });
    assert.equal(oaiSvc.getModels("openrouter")[0].providerRouting, undefined);
  } finally {
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    invalidateStoredConfigCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
