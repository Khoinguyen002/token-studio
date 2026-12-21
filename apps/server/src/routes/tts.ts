import type { Hono } from "hono";
import {
  PlanTtsBodySchema,
  SynthesizeTtsBodySchema,
  TestTtsBodySchema,
  TtsProviderIdSchema,
  UpdateTtsConfigBodySchema,
} from "@studio/protocol";
import { TtsServiceError, type SynthesizeResult } from "../tts/service.js";
import type { ServerDeps } from "./deps.js";

function handleTtsError(err: unknown): { status: number; body: { error: string; code?: string } } {
  if (err instanceof TtsServiceError) {
    return {
      status: err.status,
      body: { error: err.message, code: err.code },
    };
  }
  return {
    status: 500,
    body: {
      error: err instanceof Error ? err.message : String(err),
      code: "TTS_ERROR",
    },
  };
}

export function registerTtsRoutes(app: Hono, deps: ServerDeps): void {
  const { ttsService, repo } = deps;

  app.get("/api/tts/config", (c) => {
    return c.json(ttsService.getStatus());
  });

  app.patch("/api/tts/config", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = UpdateTtsConfigBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message || "Cấu hình TTS không hợp lệ." },
        400,
      );
    }
    try {
      const updated = ttsService.updateConfig(parsed.data);
      return c.json(updated);
    } catch (err) {
      const { status, body } = handleTtsError(err);
      return c.json(body, status as 400);
    }
  });

  app.get("/api/tts/voices", async (c) => {
    const rawProvider = c.req.query("provider");
    const parsedProvider = rawProvider ? TtsProviderIdSchema.safeParse(rawProvider) : null;
    const provider = parsedProvider?.success ? parsedProvider.data : undefined;
    const voices = await ttsService.listVoices(provider);
    return c.json({ voices });
  });

  app.post("/api/tts/test", async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = TestTtsBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message || "Tham số test giọng không hợp lệ." },
        400,
      );
    }
    try {
      const result = await ttsService.testVoice(parsed.data);
      return new Response(new Uint8Array(result.audio), {
        status: 200,
        headers: {
          "Content-Type": result.contentType,
          "Content-Length": String(result.audio.length),
          "Cache-Control": "no-store",
          "X-TTS-Provider": result.provider,
          "X-TTS-Voice": result.voice,
          "X-TTS-Tier": result.tier,
          "X-TTS-Chars": String(result.chars),
          "X-TTS-Cached": "0",
          "X-TTS-Latency-Ms": String(result.latencyMs),
        },
      });
    } catch (err) {
      const { status, body } = handleTtsError(err);
      return c.json(body, status as 400);
    }
  });

  app.post("/api/tts/plan", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = PlanTtsBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message || "Thiếu nội dung cần đọc." },
        400,
      );
    }

    let rawText = parsed.data.text ?? "";
    if (!rawText && parsed.data.sessionId && parsed.data.turnId) {
      const turn = repo.getTurnById(parsed.data.sessionId, parsed.data.turnId);
      if (!turn) {
        return c.json({ error: "Không tìm thấy turn cần đọc.", code: "TURN_NOT_FOUND" }, 404);
      }
      rawText = turn.text ?? "";
    }

    try {
      const plan = ttsService.planPlayback({
        rawText,
        voice: parsed.data.voice,
        speakingRate: parsed.data.speakingRate,
      });
      return c.json(plan);
    } catch (err) {
      const { status, body } = handleTtsError(err);
      return c.json(body, status as 400);
    }
  });

  app.post("/api/tts/synthesize", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = SynthesizeTtsBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message || "Thiếu nội dung cần đọc." },
        400,
      );
    }

    try {
      let result: SynthesizeResult;
      if (parsed.data.planId !== undefined && parsed.data.chunkIndex !== undefined) {
        result = await ttsService.synthesizePlanChunk({
          planId: parsed.data.planId,
          chunkIndex: parsed.data.chunkIndex,
        });
      } else {
        let rawText = parsed.data.text ?? "";
        if (!rawText && parsed.data.sessionId && parsed.data.turnId) {
          const turn = repo.getTurnById(parsed.data.sessionId, parsed.data.turnId);
          if (!turn) {
            return c.json({ error: "Không tìm thấy turn cần đọc.", code: "TURN_NOT_FOUND" }, 404);
          }
          rawText = turn.text ?? "";
        }
        result = await ttsService.synthesize({
          rawText,
          voice: parsed.data.voice,
          speakingRate: parsed.data.speakingRate,
        });
      }
      const headers: Record<string, string> = {
        "Content-Type": result.contentType,
        "Content-Length": String(result.audio.length),
        "Cache-Control": "private, max-age=3600",
        "X-TTS-Provider": result.provider,
        "X-TTS-Voice": result.voice,
        "X-TTS-Tier": result.tier,
        "X-TTS-Chars": String(result.chars),
        "X-TTS-Cached": result.cached ? "1" : "0",
        "X-TTS-Latency-Ms": String(result.latencyMs),
      };
      if (result.fallbackFrom) {
        headers["X-TTS-Fallback-From"] = result.fallbackFrom;
      }
      return new Response(new Uint8Array(result.audio), {
        status: 200,
        headers,
      });
    } catch (err) {
      const { status, body } = handleTtsError(err);
      return c.json(body, status as 400);
    }
  });

  app.delete("/api/tts/cache", (c) => {
    const cache = ttsService.clearCache();
    return c.json({ ok: true, cache });
  });
}
