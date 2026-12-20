/**
 * Utilities for cleaning agent markdown output into natural, listenable text
 * and splitting long texts into UTF-8-safe sentence chunks for TTS providers.
 */

export interface CleanSpeechOptions {
  /** Replace fenced code blocks with a brief spoken placeholder instead of reading code verbatim. */
  stripCodeBlocks?: boolean;
  /** Maximum characters to keep (protects against accidental huge pastes). Default 12,000. */
  maxChars?: number;
}

/**
 * Convert markdown-formatted agent output into clean, natural prose suitable for TTS.
 */
export function cleanMarkdownForSpeech(
  raw: string,
  opts: CleanSpeechOptions = {},
): string {
  const stripCodeBlocks = opts.stripCodeBlocks ?? true;
  const maxChars = opts.maxChars ?? 12_000;
  if (!raw || typeof raw !== "string") return "";

  let text = raw.replace(/\r\n?/g, "\n");

  // 1. Fenced code blocks (```...``` or ~~~...~~~)
  if (stripCodeBlocks) {
    text = text.replace(/```[\s\S]*?```/g, "\n");
    text = text.replace(/~~~[\s\S]*?~~~/g, "\n");
  } else {
    text = text.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, "\n$1\n");
    text = text.replace(/~~~[a-zA-Z0-9_-]*\n?([\s\S]*?)~~~/g, "\n$1\n");
  }

  // 2. Remove HTML comments and standalone HTML tags
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<\/?[a-zA-Z][^>\n]*>/g, " ");

  // 3. Markdown images ![alt](url) -> drop or keep alt if short
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_m, alt: string) => {
    const cleanAlt = alt.trim();
    return cleanAlt && cleanAlt.length <= 60 ? cleanAlt : " ";
  });

  // 4. Markdown links [label](url) -> keep readable label (drop raw URL)
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string) => {
    const trimmed = label.trim();
    // If label itself is just a URL or file path with slashes, keep basename or skip
    if (/^https?:\/\//i.test(trimmed)) return "";
    return trimmed;
  });

  // 5. Strip raw URLs (http/https/wss/file://)
  text = text.replace(/\b(?:https?|wss?|file):\/\/[^\s)\]>]+/gi, "");

  // 6. Strip markdown table separator rows (|---|---|) and turn table pipes into commas/pauses
  text = text.replace(/^[ \t]*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?[ \t]*$/gm, "");
  text = text.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_m, row: string) =>
    row
      .split("|")
      .map((cell) => cell.trim())
      .filter(Boolean)
      .join(", "),
  );

  // 7. Strip headings, blockquotes, horizontal rules, bullet markers
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  text = text.replace(/^[ \t]*>[ \t]?/gm, "");
  text = text.replace(/^[ \t]*(?:[-*_]\s*){3,}$/gm, "");
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, "");
  text = text.replace(/^[ \t]*\d+[.)][ \t]+/gm, "");

  // 8. Unwrap inline formatting (`code`, **bold**, *italic*, ~~strike~~)
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const trimmed = code.trim();
    // Skip very long paths/hashes inside inline code so TTS doesn't spell out paths
    if (trimmed.length > 80 || (/[/\\]/.test(trimmed) && trimmed.split(/[/\\]/).length >= 4)) {
      const parts = trimmed.split(/[/\\]/).filter(Boolean);
      return parts[parts.length - 1] ?? "";
    }
    return trimmed;
  });
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  text = text.replace(/__([^_\n]+)__/g, "$1");
  text = text.replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/g, "$1$2");
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1$2");
  text = text.replace(/~~([^~\n]+)~~/g, "$1");

  // 9. Normalize arrows / decorative punctuation & collapse whitespace
  text = text.replace(/[→➔➜]/g, ", ");
  text = text.replace(/[•·]/g, ", ");
  text = text.replace(/\n{2,}/g, "\n");
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .map((line) => (/[.!?:;…]$/.test(line) ? line : `${line}.`))
    .join(" ");

  text = text.replace(/\s+([.,!?;:])/g, "$1").replace(/[ \t]{2,}/g, " ").trim();

  if (text.length > maxChars) {
    // Cut at last sentence boundary before maxChars if possible
    const slice = text.slice(0, maxChars);
    const lastEnd = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
    text = lastEnd > maxChars * 0.6 ? slice.slice(0, lastEnd + 1).trim() : slice.trim();
  }

  return text;
}

/**
 * Split text into UTF-8 byte-bounded chunks at natural sentence/clause boundaries.
 * Google Cloud TTS caps each request at 5,000 UTF-8 bytes; default target is 3,200 bytes.
 */
export function splitTextIntoUtf8Chunks(text: string, maxBytes = 3_200): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) {
    return [trimmed];
  }

  // Split into sentences preserving punctuation
  const sentences = trimmed
    .split(/(?<=[.!?…\n])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";

  const pushOversized = (piece: string) => {
    const words = piece.split(/\s+/).filter(Boolean);
    let buf = "";
    for (const w of words) {
      const candidate = buf ? `${buf} ${w}` : w;
      if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
        buf = candidate;
      } else {
        if (buf) chunks.push(buf);
        // If single word still exceeds maxBytes, hard-slice by code points
        if (Buffer.byteLength(w, "utf8") > maxBytes) {
          let part = "";
          for (const ch of w) {
            if (Buffer.byteLength(part + ch, "utf8") > maxBytes) {
              if (part) chunks.push(part);
              part = ch;
            } else {
              part += ch;
            }
          }
          buf = part;
        } else {
          buf = w;
        }
      }
    }
    if (buf) chunks.push(buf);
  };

  for (const s of sentences) {
    const sBytes = Buffer.byteLength(s, "utf8");
    if (sBytes > maxBytes) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      pushOversized(s);
      continue;
    }

    const candidate = current ? `${current} ${s}` : s;
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = s;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

/**
 * Count Unicode code points (matches Google Cloud TTS character billing).
 */
export function countTtsCharacters(text: string): number {
  return Array.from(text).length;
}
