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

const SPEAKABLE_TEXT_RE = /[\p{L}\p{N}]/u;

const STREAMING_ABBREVIATIONS = [
  "e\\.g",
  "i\\.e",
  "PGS",
  "ThS",
  "Prof",
  "Mrs",
  "etc",
  "vs",
  "TS",
  "GS",
  "BS",
  "TP",
  "Mr",
  "Ms",
  "Dr",
  "St",
  "No",
  "Q",
  "P",
];
const STREAMING_ABBREV_RE = new RegExp(
  `(^|[^\\p{L}\\p{N}])(${STREAMING_ABBREVIATIONS.join("|")})\\.(?=\\s)`,
  "giu",
);
const ABBREV_DOT_PLACEHOLDER = "\u0001";
const STREAMING_ABBREV_END_RE = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])(${STREAMING_ABBREVIATIONS.join("|")})\\.$`,
  "iu",
);

function isSpeakableText(text: string): boolean {
  return SPEAKABLE_TEXT_RE.test(text);
}

function endsWithStreamingAbbreviation(text: string): boolean {
  return STREAMING_ABBREV_END_RE.test(text);
}

/**
 * Split into sentence units without breaking after common Vietnamese/English
 * abbreviations (TS., TP., Dr., e.g., etc.) or decimal/version dots like v3.6.
 */
function splitStreamingSentences(text: string): string[] {
  const protectedText = text.replace(
    STREAMING_ABBREV_RE,
    (_match, prefix: string, abbr: string) => `${prefix}${abbr}${ABBREV_DOT_PLACEHOLDER}`,
  );
  return protectedText
    .split(/(?<=[.!?…\n])\s+/)
    .map((s) => s.replace(/\u0001/g, ".").trim())
    .filter((s) => s.length > 0 && isSpeakableText(s));
}

function fitsStreamingLimits(text: string, maxChars: number, maxBytes: number): boolean {
  return countTtsCharacters(text) <= maxChars && Buffer.byteLength(text, "utf8") <= maxBytes;
}

/**
 * Cut a prefix from `piece` bounded by both code points and UTF-8 bytes,
 * preferring clause punctuation, then whitespace, then a hard code-point cut.
 * Returns [head, rest]; always consumes at least one code point.
 */
function cutStreamingPiece(
  piece: string,
  maxChars: number,
  maxBytes: number,
): [string, string] {
  const cps = Array.from(piece);
  if (cps.length === 0) return ["", ""];

  let k = 0;
  let bytes = 0;
  while (k < cps.length) {
    const cp = cps[k]!;
    const cpBytes = Buffer.byteLength(cp, "utf8");
    if (k + 1 > maxChars || bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    k += 1;
  }
  // Ensure forward progress even if maxBytes is smaller than a single code point.
  if (k === 0) k = 1;

  const candidate = cps.slice(0, k).join("");
  if (k >= cps.length) {
    return [candidate.trim(), ""];
  }

  let cutUtf16Len = candidate.length;
  const minClause = Math.floor(candidate.length * 0.35);
  let clauseIdx = -1;
  for (let i = candidate.length - 1; i >= minClause; i -= 1) {
    const ch = candidate[i]!;
    if (ch === "," || ch === ";" || ch === ":" || ch === "—" || ch === "–") {
      clauseIdx = i;
      break;
    }
  }
  if (clauseIdx > 0) {
    cutUtf16Len = clauseIdx + 1;
  } else {
    const minWord = Math.floor(candidate.length * 0.3);
    let spaceIdx = -1;
    for (let i = candidate.length - 1; i >= minWord; i -= 1) {
      if (/\s/.test(candidate[i]!)) {
        if (endsWithStreamingAbbreviation(candidate.slice(0, i).trimEnd())) {
          continue;
        }
        spaceIdx = i;
        break;
      }
    }
    if (spaceIdx > 0) cutUtf16Len = spaceIdx;
  }

  // Hard-cut landed right after an abbreviation: back off before the abbreviation token.
  if (cutUtf16Len === candidate.length) {
    const trimmedCandidate = candidate.trimEnd();
    const match = STREAMING_ABBREV_END_RE.exec(trimmedCandidate);
    if (match) {
      const tokenStart = match.index + match[0].length - (match[1]!.length + 1);
      for (let i = tokenStart - 1; i > 0; i -= 1) {
        if (/\s/.test(candidate[i]!)) {
          cutUtf16Len = i;
          break;
        }
      }
    }
  }

  const head = candidate.slice(0, cutUtf16Len).trim();
  const rest = (candidate.slice(cutUtf16Len) + cps.slice(k).join("")).trim();
  if (!head) {
    return [candidate.trim() || cps[0]!, rest];
  }
  return [head, rest];
}

/**
 * Split cleaned speech text into streaming-playback chunks:
 * - chunk 0 targets ~200 chars (sentence boundary preferred) so playback starts fast,
 * - later chunks group sentences up to ~600 chars to preserve TTS RPM,
 * - every chunk respects `maxChunkBytes` and never splits UTF-8 code points,
 * - short text (<= ~240 chars) stays a single chunk.
 */
export function splitTextForStreamingPlayback(
  text: string,
  opts: {
    firstChunkMaxChars?: number;
    nextChunkMaxChars?: number;
    maxChunkBytes?: number;
  } = {},
): string[] {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return [];

  const firstMax = Math.max(1, Math.floor(opts.firstChunkMaxChars ?? 200));
  const nextMax = Math.max(1, Math.floor(opts.nextChunkMaxChars ?? 600));
  const maxBytes = Math.max(4, Math.floor(opts.maxChunkBytes ?? 3_200));
  const singleChunkLimit = opts.firstChunkMaxChars === undefined ? 240 : firstMax;

  if (fitsStreamingLimits(trimmed, singleChunkLimit, maxBytes)) {
    return isSpeakableText(trimmed) ? [trimmed] : [];
  }

  // Sentence units preserving trailing punctuation; skip punctuation-only fragments.
  const units = splitStreamingSentences(trimmed);

  const chunks: string[] = [];
  const pushChunk = (value: string) => {
    const v = value.trim();
    if (v.length > 0 && isSpeakableText(v)) chunks.push(v);
  };

  let unitIndex = 0;

  // --- First chunk (fast start) ---
  let firstChunk = "";
  let firstDone = false;
  while (unitIndex < units.length && !firstDone) {
    const s = units[unitIndex]!;
    if (firstChunk) {
      const candidate = `${firstChunk} ${s}`;
      if (fitsStreamingLimits(candidate, firstMax, maxBytes)) {
        firstChunk = candidate;
        unitIndex += 1;
        continue;
      }
      pushChunk(firstChunk);
      firstDone = true;
      break;
    }
    if (fitsStreamingLimits(s, firstMax, maxBytes)) {
      firstChunk = s;
      unitIndex += 1;
      continue;
    }
    // Single long sentence: cut a fast-start prefix at a clause/word boundary.
    const [head, rest] = cutStreamingPiece(s, firstMax, maxBytes);
    pushChunk(head);
    if (rest) {
      units[unitIndex] = rest;
    } else {
      unitIndex += 1;
    }
    firstDone = true;
  }
  if (!firstDone && firstChunk) {
    pushChunk(firstChunk);
  }

  // --- Subsequent chunks (grouped sentences ~600 chars) ---
  let current = "";
  while (unitIndex < units.length) {
    const s = units[unitIndex]!;
    if (current) {
      const candidate = `${current} ${s}`;
      if (fitsStreamingLimits(candidate, nextMax, maxBytes)) {
        current = candidate;
        unitIndex += 1;
        continue;
      }
      pushChunk(current);
      current = "";
      continue;
    }
    if (fitsStreamingLimits(s, nextMax, maxBytes)) {
      current = s;
      unitIndex += 1;
      continue;
    }
    const [head, rest] = cutStreamingPiece(s, nextMax, maxBytes);
    pushChunk(head);
    if (rest) {
      units[unitIndex] = rest;
    } else {
      unitIndex += 1;
    }
  }
  if (current) pushChunk(current);

  return chunks;
}

/**
 * Count Unicode code points (matches Google Cloud TTS character billing).
 */
export function countTtsCharacters(text: string): number {
  return Array.from(text).length;
}
