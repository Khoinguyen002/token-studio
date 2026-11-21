import fs from "node:fs";
import path from "node:path";
import { TOKEN_PLAN_ENDPOINTS, type AttachedContext } from "@studio/protocol";

const REQUEST_TIMEOUT_MS = 30_000;
const TITLE_MAX_CHARS = 80;
const PROMPT_MAX_CHARS = 6_000;
const TEXT_EXCERPT_CHARS = 1_500;
const TEXT_TOTAL_CHARS = 4_000;
const MAX_TEXT_ATTACHMENTS = 4;
const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB raw (~5.3 MB base64)

const RASTER_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const IMAGE_EXT_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export class SessionTitleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionTitleError";
  }
}

type TitleContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export function sanitizeSessionTitle(raw: string): string {
  let cleaned = raw.replace(/\s+/g, " ").trim();
  cleaned = cleaned.replace(/\*\*/g, "").replace(/^#+\s*/, "");
  cleaned = cleaned.replace(/^["'`\u201c\u201d\u2018\u2019]+/, "").replace(/["'`\u201c\u201d\u2018\u2019]+$/, "");
  cleaned = cleaned.replace(/[.!;:,]+$/, "").trim();
  if (cleaned.length > TITLE_MAX_CHARS) cleaned = `${cleaned.slice(0, TITLE_MAX_CHARS)}\u2026`;
  return cleaned;
}

function attachmentMime(att: AttachedContext): string | undefined {
  if (att.mimeType) return att.mimeType.toLowerCase();
  return IMAGE_EXT_MIMES[path.extname(att.path).toLowerCase()];
}

function buildTitleContent(
  prompt: string,
  attachedContext?: AttachedContext[],
): TitleContentPart[] {
  const parts: TitleContentPart[] = [];
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt) {
    parts.push({ type: "text", text: trimmedPrompt.slice(0, PROMPT_MAX_CHARS) });
  }

  let textBudget = TEXT_TOTAL_CHARS;
  let textCount = 0;
  let imageCount = 0;
  for (const att of attachedContext ?? []) {
    const mime = attachmentMime(att);
    if (mime && RASTER_IMAGE_MIMES.has(mime)) {
      if (imageCount >= MAX_IMAGES) continue;
      try {
        const buf = fs.readFileSync(att.path);
        if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) continue;
        parts.push({
          type: "image_url",
          image_url: { url: `data:${mime};base64,${buf.toString("base64")}` },
        });
        imageCount += 1;
      } catch {
        // unreadable attachment — skip; title can still be generated from text
      }
      continue;
    }
    if (
      att.selection &&
      att.selection.trim() &&
      textCount < MAX_TEXT_ATTACHMENTS &&
      textBudget > 0
    ) {
      const name = att.name || path.basename(att.path);
      const excerpt = att.selection.trim().slice(0, Math.min(TEXT_EXCERPT_CHARS, textBudget));
      parts.push({ type: "text", text: `[Attached file: ${name}]\n${excerpt}` });
      textBudget -= excerpt.length;
      textCount += 1;
    }
  }
  return parts;
}

const TITLE_SYSTEM_INSTRUCTION = [
  "You generate ultra-short labels for chat sessions in a coding/agent workspace.",
  "Read the user's first message and any attached images or file excerpts, then output ONLY a label of 3\u20138 words (max 60 characters) capturing the main topic or intent.",
  "Use the same language as the user's message (Vietnamese or English).",
  "Output plain text only: no quotes, no markdown, no trailing punctuation, no explanation.",
].join("\n");

export async function requestSessionTitle(params: {
  apiKey: string;
  model: string;
  prompt: string;
  attachedContext?: AttachedContext[];
}): Promise<string> {
  const content = buildTitleContent(params.prompt, params.attachedContext);
  if (content.length === 0) {
    throw new SessionTitleError("No prompt text or readable attachments to title.");
  }

  const endpoint = `${TOKEN_PLAN_ENDPOINTS.openaiBaseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers = {
    Authorization: `Bearer ${params.apiKey.trim()}`,
    "Content-Type": "application/json",
  };
  const baseBody = {
    model: params.model,
    temperature: 0.3,
    max_tokens: 512,
    messages: [
      { role: "system", content: TITLE_SYSTEM_INSTRUCTION },
      { role: "user", content },
    ],
  };

  // "thinking low" via OpenAI-style reasoning_effort. If the gateway rejects the
  // param (400), retry once without it so title generation degrades gracefully.
  let res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...baseBody, reasoning_effort: "low" }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 400) {
    res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(baseBody),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new SessionTitleError(
      `Title model HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 240)}` : ""}`,
    );
  }

  const payload = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };
  const rawContent = payload.choices?.[0]?.message?.content;
  const rawText =
    typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
        : "";
  const title = sanitizeSessionTitle(rawText);
  if (!title) {
    throw new SessionTitleError("Title model returned an empty label.");
  }
  return title;
}
