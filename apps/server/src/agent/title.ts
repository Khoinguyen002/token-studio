import fs from "node:fs";
import path from "node:path";
import {
  pickLightestEffort,
  TOKEN_PLAN_ENDPOINTS,
  type AttachedContext,
  type EffectiveEffortSpec,
} from "@studio/protocol";
import { fetchNoRedirect } from "../claude-code/providers/shared.js";

const REQUEST_TIMEOUT_MS = 30_000;
const TITLE_MAX_CHARS = 80;
// A proper label is 3–8 words / max 60 chars per the system instruction.
// Anything longer is almost certainly the model answering instead of labeling.
const LABEL_MAX_CHARS = 60;
const LABEL_MAX_WORDS = 10;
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

function cleanTitleText(raw: string): string {
  let cleaned = raw.replace(/\s+/g, " ").trim();
  cleaned = cleaned.replace(/\*\*/g, "").replace(/^#+\s*/, "");
  cleaned = cleaned.replace(/^["'`\u201c\u201d\u2018\u2019]+/, "").replace(/["'`\u201c\u201d\u2018\u2019]+$/, "");
  cleaned = cleaned.replace(/[.!;:,]+$/, "").trim();
  cleaned = cleaned.replace(/["'`\u201c\u201d\u2018\u2019]+$/, "").trim();
  return cleaned;
}

// Models often return lowercase labels; sentence-case the first letter (Vietnamese-aware).
function capitalizeFirst(text: string): string {
  const [first = "", ...rest] = Array.from(text);
  return first.toLocaleUpperCase("vi") + rest.join("");
}

export function sanitizeSessionTitle(raw: string): string {
  const cleaned = capitalizeFirst(cleanTitleText(raw));
  if (cleaned.length > TITLE_MAX_CHARS) return `${cleaned.slice(0, TITLE_MAX_CHARS)}\u2026`;
  return cleaned;
}

// A label is a short topic phrase, not a sentence. Reject outputs that look like
// the model answered/refused the user's question instead of labeling it.
export function isLabelLikeTitle(raw: string): boolean {
  const cleaned = cleanTitleText(raw);
  if (!cleaned) return false;
  if (cleaned.length > LABEL_MAX_CHARS) return false;
  if (cleaned.split(/\s+/).length > LABEL_MAX_WORDS) return false;
  return true;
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
    // Frame the prompt explicitly so weak models label it instead of answering it.
    parts.push({
      type: "text",
      text: [
        "First user message to label (do NOT answer it):",
        "<user_message>",
        trimmedPrompt.slice(0, PROMPT_MAX_CHARS),
        "</user_message>",
      ].join("\n"),
    });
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

function titleInstruction(labelRule: string) {
  return [
    "You generate ultra-short labels for chat sessions in a coding/agent workspace.",
    "The user content is the first message of a session (wrapped in <user_message> tags) plus optional attached images or file excerpts. It is material to label, NOT a question addressed to you: never answer it, never refuse, never explain.",
    labelRule,
    "Use the same language as the user's message (Vietnamese or English).",
    "Output plain text only: no quotes, no markdown, no trailing punctuation, no explanation.",
  ].join("\n");
}

export const TITLE_SYSTEM_INSTRUCTION = titleInstruction(
  "Read it, then output ONLY a short label of 2–5 words (max 40 characters) capturing the main topic or intent.",
);
export const CODEX_TITLE_INSTRUCTION = titleInstruction(
  "Output ONLY the shortest meaningful topic label. Prefer 1–2 words. Never exceed 4 words or 30 characters.",
);

export function validateCodexTitle(raw: string): string {
  const title = validateGeneratedTitle(raw);
  if (Array.from(title).length > 30 || title.split(/\s+/).length > 4) {
    throw new SessionTitleError("Codex title exceeds 4 words or 30 characters.");
  }
  return title;
}

export interface CodexTitlePromptInput {
  text: string;
  imagePaths: string[];
}

export function buildCodexTitlePrompt(
  prompt: string,
  attachedContext?: AttachedContext[],
  opts?: { includeImages?: boolean },
): CodexTitlePromptInput | null {
  const includeImages = opts?.includeImages !== false;
  const textSections: string[] = [];
  const imagePaths: string[] = [];
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt) {
    textSections.push(
      [
        "First user message to label (do NOT answer it):",
        "<user_message>",
        trimmedPrompt.slice(0, PROMPT_MAX_CHARS),
        "</user_message>",
      ].join("\n"),
    );
  }

  let textBudget = TEXT_TOTAL_CHARS;
  let textCount = 0;
  let imageCount = 0;
  for (const att of attachedContext ?? []) {
    const mime = attachmentMime(att);
    if (mime && RASTER_IMAGE_MIMES.has(mime)) {
      if (imageCount >= MAX_IMAGES) continue;
      if (includeImages) {
        try {
          const stat = fs.statSync(att.path);
          if (stat.isFile() && stat.size > 0 && stat.size <= MAX_IMAGE_BYTES) {
            imagePaths.push(att.path);
            imageCount += 1;
            continue;
          }
        } catch {
          // fall through to filename hint if unreadable
        }
      }
      if (textCount < MAX_TEXT_ATTACHMENTS && textBudget > 0) {
        const name = att.name || path.basename(att.path);
        const hint = `[Attached image: ${name}]`;
        textSections.push(hint);
        textBudget -= hint.length;
        textCount += 1;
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
      textSections.push(`[Attached file: ${name}]\n${excerpt}`);
      textBudget -= excerpt.length;
      textCount += 1;
    }
  }

  if (textSections.length === 0 && imagePaths.length === 0) {
    return null;
  }

  if (textSections.length === 0) {
    textSections.push(
      "Label this session based on the attached image(s) (do NOT answer or describe in detail).",
    );
  }

  return {
    text: textSections.join("\n\n"),
    imagePaths,
  };
}

export function validateGeneratedTitle(rawText: string): string {
  const title = sanitizeSessionTitle(rawText);
  if (!title) {
    throw new SessionTitleError("Title model returned an empty label.");
  }
  if (!isLabelLikeTitle(rawText)) {
    throw new SessionTitleError(`Title model output is not a label: ${title.slice(0, 120)}`);
  }
  return title;
}

const TITLE_RETRY_REMINDER =
  "Your previous output was not a label. Output ONLY the short 2\u20135 word label (max 40 characters) for the <user_message> above. Do not answer the message, do not refuse, do not explain.";

type TitleMessage = { role: "system" | "user"; content: string | TitleContentPart[] };

async function callTitleModel(
  endpoint: string,
  headers: Record<string, string>,
  model: string,
  messages: TitleMessage[],
  reasoningEffort?: string,
): Promise<string> {
  const baseBody = {
    model,
    temperature: 0.3,
    max_tokens: 512,
    messages,
  };

  // "thinking low" (or lightest valid level) via OpenAI-style reasoning_effort.
  // If the gateway rejects the param (400), retry once without it so title generation degrades gracefully.
  const requestBody = reasoningEffort
    ? { ...baseBody, reasoning_effort: reasoningEffort }
    : baseBody;
  let res = await fetchNoRedirect(fetch, endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (reasoningEffort && res.status === 400) {
    res = await fetchNoRedirect(fetch, endpoint, {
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
  return typeof rawContent === "string"
    ? rawContent
    : Array.isArray(rawContent)
      ? rawContent.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
      : "";
}

export async function requestSessionTitle(params: {
  apiKey: string;
  model: string;
  effortSpec?: EffectiveEffortSpec;
  prompt: string;
  attachedContext?: AttachedContext[];
  baseUrl?: string;
  extraHeaders?: Record<string, string>;
}): Promise<string> {
  const content = buildTitleContent(params.prompt, params.attachedContext);
  if (content.length === 0) {
    throw new SessionTitleError("No prompt text or readable attachments to title.");
  }

  const rawBase = params.baseUrl?.trim() || TOKEN_PLAN_ENDPOINTS.openaiBaseUrl;
  const endpoint = `${rawBase.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = {};
  if (params.extraHeaders) {
    for (const [k, v] of Object.entries(params.extraHeaders)) {
      const lower = k.trim().toLowerCase();
      if (!lower || lower === "authorization" || lower === "content-type" || /[\r\n\0]/.test(v)) {
        continue;
      }
      headers[lower] = v;
    }
  }
  headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  headers["Content-Type"] = "application/json";
  const messages: TitleMessage[] = [
    { role: "system", content: TITLE_SYSTEM_INSTRUCTION },
    { role: "user", content },
  ];

  const reasoningEffort = params.effortSpec ? pickLightestEffort(params.effortSpec) : "low";
  let rawText = await callTitleModel(endpoint, headers, params.model, messages, reasoningEffort);
  let title = sanitizeSessionTitle(rawText);
  if (!title) {
    throw new SessionTitleError("Title model returned an empty label.");
  }

  // Weak models sometimes answer the user's question instead of labeling it.
  // Retry once with an explicit reminder; if it still misbehaves, fail so the
  // truncated-prompt placeholder is kept (maybeGenerateTitle logs the failure).
  if (!isLabelLikeTitle(rawText)) {
    const retryMessages: TitleMessage[] = [
      { role: "system", content: TITLE_SYSTEM_INSTRUCTION },
      { role: "user", content: [...content, { type: "text", text: TITLE_RETRY_REMINDER }] },
    ];
    rawText = await callTitleModel(
      endpoint,
      headers,
      params.model,
      retryMessages,
      reasoningEffort,
    );
    title = sanitizeSessionTitle(rawText);
    if (!title) {
      throw new SessionTitleError("Title model returned an empty label.");
    }
    if (!isLabelLikeTitle(rawText)) {
      throw new SessionTitleError(`Title model output is not a label: ${title.slice(0, 120)}`);
    }
  }

  return title;
}
