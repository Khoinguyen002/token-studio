import {
  Check,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Play,
} from "lucide-react";
import { memo, useState, type ReactNode } from "react";
import { buildApiAssetUrl } from "../lib/api";
import { appendDownloadParam, mediaKindFromName, previewKindFromName } from "../lib/media";
import type { PreviewImageItem } from "./chat/ImagePreviewModal";
import { createInlineMarkdownRegex, parseFileUriLink } from "./markdown-links";
import {
  buildNestedLists,
  matchListLine,
  measureLeadingIndent,
  type ParsedListBlock,
  type RawListEntry,
} from "./markdown-lists";
import { Button } from "./ui/Button";

interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
  /** "thinking" renders reasoning prose: smaller, muted, mono, 6px paragraph rhythm. */
  variant?: "chat" | "thinking";
  onOpenFile?: (ref: string) => void;
  /** Resolve local (non-URL) media paths against session attachments / workspace. */
  onOpenMediaRef?: (ref: string, alt?: string) => void;
  onPreviewImages?: (images: PreviewImageItem[], index: number) => void;
}

function CodeBlock({
  lang,
  code,
  compact = false,
}: {
  lang: string;
  code: string;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      className={`${compact ? "my-1.5 rounded-lg" : "my-2.5 rounded-xl"} max-w-full border border-white/[0.07] bg-agy-code overflow-hidden`}
    >
      <div
        className={`${compact ? "px-2.5 py-1 text-[10.5px]" : "px-3 py-1.5 text-[11px]"} bg-white/[0.025] border-b border-white/[0.06] flex items-center justify-between font-mono text-zinc-400`}
      >
        <span>{lang || "code"}</span>
        <Button
          size="sm"
          onClick={handleCopy}
          className="-mr-1.5 gap-1.5 text-zinc-400 hover:text-zinc-100 sm:gap-1"
        >
          {copied ? (
            <>
              <Check aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3 text-emerald-400" />
              <span className="text-emerald-400">Copied</span>
            </>
          ) : (
            <>
              <Copy aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
              <span>Copy</span>
            </>
          )}
        </Button>
      </div>
      <pre
        role="region"
        tabIndex={0}
        aria-label="Khối mã nguồn"
        className={`${compact ? "p-2.5 text-[11.5px] leading-[1.5]" : "p-3 text-[12px] md:text-[12.5px] leading-[1.52]"} overflow-x-auto overscroll-x-contain font-mono text-zinc-200`}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderPlainSegment(text: string, fadeKeyPrefix?: string): ReactNode {
  if (!fadeKeyPrefix || !text) return text;
  const parts = text.match(/\S+\s*|\s+/g);
  if (!parts || parts.length === 0) return text;
  return parts.map((word, idx) => (
    <span key={`${fadeKeyPrefix}-w-${idx}`} className="agy-ink-in">
      {word}
    </span>
  ));
}

const FILE_EXT_RE =
  /\.(tsx?|jsx?|mjs|cjs|css|scss|less|json|jsonc|md|markdown|mdx|html?|sql|sh|bash|zsh|py|rb|rs|go|java|kt|swift|c|h|cpp|hpp|cs|php|yml|yaml|toml|ini|cfg|conf|env|txt|xml|svg|png|jpe?g|gif|webp|avif|bmp|ico|mp4|m4v|webm|mov|ogv|mkv|mp3|m4a|wav|ogg|oga|flac|aac|db|sqlite3?|lock|log|csv|tsv|proto|graphql|vue|svelte|astro)$/i;
const SPECIAL_FILE_RE = /^(Dockerfile|Makefile|LICENSE)$/;
const DOTFILE_RE = /^\.[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PASCAL_RE = /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/;

/** Detect inline code that looks like a workspace file reference (path, filename, component name). */
function fileRefFromCode(raw: string): string | null {
  const t = raw.trim();
  if (!t || t.length > 200 || /\s/.test(t)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return null; // URLs are not files
  if (t.includes("..")) return null;
  // Reject template placeholders, globs, and illegal filename characters (e.g. `p<spid>.png`, `*.ts`, `{id}.json`).
  if (/[<>|"*?{}]/.test(t)) return null;
  const ref = t.replace(/^\.\//, "");
  const base = ref.split("/").pop() ?? "";
  const looksLikeFile =
    FILE_EXT_RE.test(base) || SPECIAL_FILE_RE.test(base) || DOTFILE_RE.test(base);
  if (ref.includes("/")) return looksLikeFile ? ref : null;
  if (looksLikeFile) return ref;
  // Bare PascalCase identifier (component/class name): resolved against the tree on click
  if (PASCAL_RE.test(ref) && ref.length >= 4) return ref;
  return null;
}

const INTERNAL_ATTACHMENT_IMG_RE =
  /^\/api\/sessions\/[A-Za-z0-9_-]+\/attachments\/[A-Za-z0-9._%-]+$/;

function isInternalAttachmentImageUrl(raw: string): boolean {
  return !raw.includes("..") && INTERNAL_ATTACHMENT_IMG_RE.test(raw);
}

const INTERNAL_ATTACHMENT_LINK_RE =
  /^\/api\/sessions\/[A-Za-z0-9_-]+\/attachments\/[A-Za-z0-9._%-]+(?:\?download=1)?$/;

function isInternalAttachmentLinkUrl(raw: string): boolean {
  return !raw.includes("..") && INTERNAL_ATTACHMENT_LINK_RE.test(raw);
}

function extractMarkdownImages(content: string): PreviewImageItem[] {
  const out: PreviewImageItem[] = [];
  const seen = new Set<string>();
  const stripped = content
    .replace(/```[a-zA-Z0-9_-]*\n[\s\S]*?```/g, "")
    .replace(/```[a-zA-Z0-9_-]*\n[\s\S]*$/g, "");
  const re = /!\[([^\]]*)\]\(([^\s)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const rawUrl = m[2] ?? "";
    if (!isInternalAttachmentImageUrl(rawUrl)) continue;
    const src = buildApiAssetUrl(rawUrl);
    if (seen.has(src)) continue;
    seen.add(src);
    out.push({
      src,
      name: (m[1] ?? "").trim() || rawUrl.split("/").pop() || "Image",
      kind: mediaKindFromName(rawUrl) ?? "image",
    });
  }
  return out;
}

function renderInline(
  text: string,
  fadeKeyPrefix?: string,
  onOpenFile?: (ref: string) => void,
  onOpenImage?: (url: string, alt: string) => void,
  variant: "chat" | "thinking" = "chat",
): ReactNode[] {
  const tokens: ReactNode[] = [];
  const regex = createInlineMarkdownRegex();
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const slice = text.slice(lastIndex, match.index);
      const tokenIdx = key++;
      tokens.push(
        fadeKeyPrefix ? (
          <span key={`p-${tokenIdx}`}>
            {renderPlainSegment(slice, `${fadeKeyPrefix}-p${tokenIdx}`)}
          </span>
        ) : (
          slice
        ),
      );
    }
    const raw = match[0];
    const tokenIdx = key++;
    const fadeCls = fadeKeyPrefix ? " agy-ink-in" : "";
    if (raw.startsWith("`")) {
      const inner = raw.slice(1, -1);
      const fileRef = onOpenFile ? fileRefFromCode(inner) : null;
      const chipCls = `agy-code-chip px-1.5 py-[0.5px] rounded-[5px] font-mono ${
        variant === "thinking" ? "text-[11px]" : "text-[12px] md:text-[12.5px]"
      } [overflow-wrap:anywhere] ${fadeCls.trim()}`;
      tokens.push(
        fileRef && onOpenFile ? (
          <button
            type="button"
            key={`c-${tokenIdx}`}
            onClick={() => onOpenFile(fileRef)}
            title={`Mở ${fileRef} trong Workspace Editor`}
            className={`${chipCls} inline text-left align-baseline cursor-pointer underline decoration-dotted decoration-current underline-offset-2 transition-[filter] hover:brightness-125`}
          >
            {inner}
          </button>
        ) : (
          <code key={`c-${tokenIdx}`} className={chipCls}>
            {inner}
          </code>
        ),
      );
    } else if (raw.startsWith("**")) {
      tokens.push(
        <strong key={`b-${tokenIdx}`} className={`font-semibold text-zinc-100${fadeCls}`}>
          {renderInline(
            raw.slice(2, -2),
            fadeKeyPrefix ? `${fadeKeyPrefix}-b${tokenIdx}` : undefined,
            onOpenFile,
            onOpenImage,
            variant,
          )}
        </strong>,
      );
    } else if (raw.startsWith("*")) {
      tokens.push(
        <em key={`e-${tokenIdx}`} className={`italic text-zinc-200${fadeCls}`}>
          {renderInline(
            raw.slice(1, -1),
            fadeKeyPrefix ? `${fadeKeyPrefix}-e${tokenIdx}` : undefined,
            onOpenFile,
            onOpenImage,
            variant,
          )}
        </em>,
      );
    } else if (raw.startsWith("![")) {
      const imgAlt = (match[2] ?? "").trim();
      const imgUrl = match[3] ?? "";
      const inlineAttachmentKind = isInternalAttachmentImageUrl(imgUrl)
        ? (mediaKindFromName(imgUrl) ?? "image")
        : null;
      if (inlineAttachmentKind === "image") {
        const resolved = buildApiAssetUrl(imgUrl);
        tokens.push(
          onOpenImage ? (
            <button
              key={`img-${tokenIdx}`}
              type="button"
              onClick={() => onOpenImage(imgUrl, imgAlt)}
              title="Phóng to ảnh"
              className="my-1.5 inline-block max-w-full rounded-xl border border-white/[0.1] bg-agy-code/60 overflow-hidden align-middle transition-colors hover:border-amber-200/45 cursor-zoom-in"
            >
              <img
                src={resolved}
                alt={imgAlt || "Image"}
                loading="lazy"
                decoding="async"
                className="block max-h-[320px] max-w-full w-auto h-auto object-contain"
              />
            </button>
          ) : (
            <img
              key={`img-${tokenIdx}`}
              src={resolved}
              alt={imgAlt || "Image"}
              loading="lazy"
              decoding="async"
              className="my-1.5 inline-block max-h-[320px] max-w-full w-auto h-auto rounded-xl border border-white/[0.1] bg-agy-code/60 object-contain align-middle"
            />
          ),
        );
      } else if (inlineAttachmentKind !== null) {
        tokens.push(
          <button
            key={`img-media-${tokenIdx}`}
            type="button"
            onClick={() => onOpenImage?.(imgUrl, imgAlt)}
            title={`Xem ${imgUrl}`}
            className={`my-1 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-white/[0.1] bg-agy-code/60 px-2 py-1 align-baseline font-mono text-[11.5px] text-coastal-200 transition-colors hover:border-amber-200/45 hover:text-zinc-100 cursor-pointer${fadeCls}`}
          >
            <Play aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{imgAlt || imgUrl.split("/").pop()}</span>
          </button>,
        );
      } else if (/^https?:\/\//i.test(imgUrl)) {
        tokens.push(
          <a
            key={`img-a-${tokenIdx}`}
            href={imgUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`text-amber-200/90 hover:text-amber-100 underline decoration-amber-200/35 underline-offset-2 transition-colors${fadeCls}`}
          >
            {imgAlt || imgUrl}
          </a>,
        );
      } else if (onOpenImage && mediaKindFromName(imgUrl) && !/[<>|"*?{}]/.test(imgUrl)) {
        const MediaIcon = mediaKindFromName(imgUrl) === "image" ? ImageIcon : Play;
        tokens.push(
          <button
            key={`img-local-${tokenIdx}`}
            type="button"
            onClick={() => onOpenImage(imgUrl, imgAlt)}
            title={`Xem ${imgUrl}`}
            className={`my-1 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-white/[0.1] bg-agy-code/60 px-2 py-1 align-baseline font-mono text-[11.5px] text-coastal-200 transition-colors hover:border-amber-200/45 hover:text-zinc-100 cursor-zoom-in${fadeCls}`}
          >
            <MediaIcon aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{imgAlt || imgUrl}</span>
          </button>,
        );
      } else {
        tokens.push(raw);
      }
    } else if (match[4] && match[5]) {
      const fileUri = parseFileUriLink(match[5]);
      if (fileUri) {
        const cleanLabel = match[4].replace(/^`([^`]+)`$/, "$1");
        tokens.push(
          onOpenFile ? (
            <button
              key={`f-${tokenIdx}`}
              type="button"
              onClick={() => onOpenFile(fileUri.ref)}
              title={`Mở ${fileUri.displayPath}`}
              className={`inline text-left align-baseline cursor-pointer text-amber-200/95 hover:text-amber-100 underline decoration-amber-300/45 decoration-dotted underline-offset-2 transition-colors${fadeCls}`}
            >
              <FileText aria-hidden="true" className="inline w-3.5 h-3.5 mr-1 -mt-0.5 text-amber-300/90" />
              {cleanLabel}
            </button>
          ) : (
            <span
              key={`f-${tokenIdx}`}
              title={fileUri.displayPath}
              className={`text-zinc-200 underline decoration-white/25 decoration-dotted underline-offset-2${fadeCls}`}
            >
              {cleanLabel}
            </span>
          ),
        );
      } else if (isInternalAttachmentLinkUrl(match[5])) {
        const rawUrl = match[5];
        const pathOnly = rawUrl.split("?")[0] ?? rawUrl;
        let storedName = pathOnly.split("/").pop() ?? "file";
        try {
          storedName = decodeURIComponent(storedName);
        } catch {
          // keep raw basename if percent-encoding is malformed
        }
        const downloadName = storedName.replace(/^[0-9a-f]{8}-/, "") || storedName;
        const cleanLabel = match[4].replace(/^`([^`]+)`$/, "$1");
        if (!rawUrl.includes("download=1") && onOpenImage) {
          const kind = previewKindFromName(downloadName) ?? "binary";
          const Icon =
            kind === "image"
              ? ImageIcon
              : kind === "video" || kind === "audio"
                ? Play
                : kind === "spreadsheet"
                  ? FileSpreadsheet
                  : FileText;
          tokens.push(
            <button
              key={`att-${tokenIdx}`}
              type="button"
              onClick={() => onOpenImage(rawUrl, downloadName)}
              title={`Xem ${downloadName}`}
              className={`my-0.5 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-white/[0.1] bg-agy-code/60 px-2 py-0.5 align-baseline font-mono text-[11.5px] text-zinc-200 transition-colors hover:border-amber-200/45 hover:text-zinc-100 cursor-pointer${fadeCls}`}
            >
              <Icon
                aria-hidden="true"
                className={`w-3.5 h-3.5 shrink-0 ${
                  kind === "video" || kind === "audio" ? "text-coastal-300" : "text-amber-300"
                }`}
              />
              <span className="truncate">{cleanLabel}</span>
            </button>,
          );
        } else {
          const resolvedHref = buildApiAssetUrl(
            rawUrl.includes("?") ? rawUrl : `${rawUrl}?download=1`,
          );
          tokens.push(
            <a
              key={`att-${tokenIdx}`}
              href={resolvedHref}
              download={downloadName}
              title={`Tải xuống ${downloadName}`}
              className={`my-0.5 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-white/[0.1] bg-agy-code/60 px-2 py-0.5 align-baseline font-mono text-[11.5px] text-zinc-200 no-underline transition-colors hover:border-amber-200/45 hover:text-zinc-100${fadeCls}`}
            >
              <Download aria-hidden="true" className="w-3.5 h-3.5 shrink-0 text-amber-300" />
              <span className="truncate">{match[4]}</span>
            </a>,
          );
        }
      } else {
        tokens.push(
          <a
            key={`a-${tokenIdx}`}
            href={match[5]}
            target="_blank"
            rel="noopener noreferrer"
            className={`text-amber-200/90 hover:text-amber-100 underline decoration-amber-200/35 underline-offset-2 transition-colors${fadeCls}`}
          >
            {match[4]}
          </a>,
        );
      }
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    const slice = text.slice(lastIndex);
    const tokenIdx = key++;
    tokens.push(
      fadeKeyPrefix ? (
        <span key={`p-${tokenIdx}`}>
          {renderPlainSegment(slice, `${fadeKeyPrefix}-p${tokenIdx}`)}
        </span>
      ) : (
        slice
      ),
    );
  }
  return tokens;
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  return /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

type ParsedTextBlock =
  | { kind: "hr" }
  | { kind: "image"; alt: string; url: string }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "heading"; level: number; text: string }
  | ParsedListBlock
  | { kind: "quote"; text: string }
  | { kind: "para"; text: string };

export function parseTextBlocks(text: string): ParsedTextBlock[] {
  const lines = text.split("\n");
  const blocks: ParsedTextBlock[] = [];
  let rawListEntries: RawListEntry[] = [];
  let minListIndent = Infinity;
  let rootListOrdered = false;
  let paraLines: string[] = [];
  let quoteLines: string[] = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    blocks.push({ kind: "para", text: paraLines.join("\n") });
    paraLines = [];
  };

  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    blocks.push({ kind: "quote", text: quoteLines.join("\n") });
    quoteLines = [];
  };

  const flushList = () => {
    if (rawListEntries.length === 0) return;
    blocks.push(...buildNestedLists(rawListEntries));
    rawListEntries = [];
    minListIndent = Infinity;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    const quoteMatch = /^\s{0,3}> ?(.*)$/.exec(line);
    if (quoteMatch && !(rawListEntries.length > 0 && measureLeadingIndent(line) >= minListIndent + 2)) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1]!);
      continue;
    }

    flushQuote();

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flushPara();
      flushList();
      blocks.push({ kind: "hr" });
      continue;
    }

    const imgLineMatch = /^\s*!\[([^\]]*)\]\(([^\s)]+)\)\s*$/.exec(line);
    if (imgLineMatch && isInternalAttachmentImageUrl(imgLineMatch[2]!)) {
      flushPara();
      flushList();
      blocks.push({ kind: "image", alt: imgLineMatch[1]!.trim(), url: imgLineMatch[2]! });
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      flushPara();
      flushList();
      const headers = parseTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim().includes("|")) {
        rows.push(parseTableRow(lines[i]!));
        i++;
      }
      i--;
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushPara();
      flushList();
      blocks.push({ kind: "heading", level: headingMatch[1]!.length, text: headingMatch[2]! });
      continue;
    }

    const listEntry = matchListLine(line);
    if (listEntry) {
      flushPara();
      if (rawListEntries.length > 0) {
        if (listEntry.indent < minListIndent + 2 && listEntry.ordered !== rootListOrdered) {
          flushList();
        }
      }
      if (rawListEntries.length === 0) {
        minListIndent = listEntry.indent;
        rootListOrdered = listEntry.ordered;
      } else if (listEntry.indent < minListIndent) {
        minListIndent = listEntry.indent;
      }
      rawListEntries.push(listEntry);
      continue;
    }

    if (line.trim() === "") {
      flushPara();
      // CommonMark keeps a list together across blank lines ("loose list").
      // Only close it when the next non-blank line is not a continuation of this list.
      if (rawListEntries.length > 0) {
        const next = lines.slice(i + 1).find((l) => l.trim() !== "");
        const nextEntry = next ? matchListLine(next) : null;
        const nextIndent = next ? measureLeadingIndent(next) : 0;
        const isIndentedContinuation =
          Boolean(next) &&
          !nextEntry &&
          nextIndent >= minListIndent + 2 &&
          !/^[ \t]*#{1,4}\s+/.test(next!) &&
          !/^[ \t]*([-*_])\1{2,}\s*$/.test(next!);
        if (
          !isIndentedContinuation &&
          (!nextEntry ||
            (nextEntry.indent < minListIndent + 2 && nextEntry.ordered !== rootListOrdered))
        ) {
          flushList();
        }
      }
      continue;
    }

    // Keep indented continuation lines attached to the active list item instead of
    // splitting the list and breaking parent <ol> numbering.
    if (rawListEntries.length > 0) {
      const lineIndent = measureLeadingIndent(line);
      if (lineIndent >= minListIndent + 2) {
        const last = rawListEntries[rawListEntries.length - 1]!;
        last.text = `${last.text}\n${line.trim()}`;
        continue;
      }
    }

    flushList();
    paraLines.push(line);
  }

  flushPara();
  flushList();
  flushQuote();
  return blocks;
}

function renderTextBlocks(
  text: string,
  blockKeyPrefix: string,
  fadeTail: boolean,
  variant: "chat" | "thinking",
  onOpenFile?: (ref: string) => void,
  onOpenImage?: (url: string, alt: string) => void,
): ReactNode[] {
  const thinking = variant === "thinking";
  const blocks = parseTextBlocks(text);
  const fadeStartIdx = fadeTail ? Math.max(0, blocks.length - 2) : blocks.length;

  return blocks.map((block, bIdx) => {
    const key = `${blockKeyPrefix}-b-${bIdx}`;
    const fadePrefix = bIdx >= fadeStartIdx ? key : undefined;

    if (block.kind === "hr") {
      return <hr key={key} className={`${thinking ? "my-2" : "my-3"} border-white/[0.08]`} />;
    }

    if (block.kind === "image") {
      const resolvedSrc = buildApiAssetUrl(block.url);
      const blockMediaKind = mediaKindFromName(block.url) ?? "image";
      if (blockMediaKind !== "image") {
        const MediaIcon = blockMediaKind === "video" ? Play : ImageIcon;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onOpenImage?.(block.url, block.alt)}
            title={`Xem ${block.url}`}
            className="my-1.5 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-white/[0.1] bg-agy-code/60 px-2.5 py-1.5 font-mono text-[11.5px] text-coastal-200 transition-colors hover:border-amber-200/45 hover:text-zinc-100 cursor-pointer"
          >
            <MediaIcon aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{block.alt || block.url.split("/").pop()}</span>
          </button>
        );
      }
      const imageNode = (
        <img
          src={resolvedSrc}
          alt={block.alt || "Image"}
          loading="lazy"
          decoding="async"
          className="block max-h-[420px] max-w-full w-auto h-auto object-contain"
        />
      );
      return (
        <figure key={key} className="my-2.5 max-w-full">
          {onOpenImage ? (
            <button
              type="button"
              onClick={() => onOpenImage(block.url, block.alt)}
              title="Phóng to ảnh"
              className="block max-w-full rounded-xl border border-white/[0.1] bg-agy-code/60 overflow-hidden transition-colors hover:border-amber-200/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300/50 cursor-zoom-in text-left"
            >
              {imageNode}
            </button>
          ) : (
            <div className="inline-block max-w-full rounded-xl border border-white/[0.1] bg-agy-code/60 overflow-hidden">
              {imageNode}
            </div>
          )}
          {block.alt ? (
            <figcaption className="mt-1 text-[11.5px] text-zinc-400">
              {block.alt}
            </figcaption>
          ) : null}
        </figure>
      );
    }

    if (block.kind === "table") {
      return (
        <div
          key={key}
          role="region"
          tabIndex={0}
          aria-label="Bảng dữ liệu"
          className="my-2.5 overflow-x-auto overscroll-x-contain rounded-xl border border-white/[0.08] bg-agy-code/60"
        >
          {/* min-width per column: wide tables scroll sideways instead of
              squeezing cells until inline code breaks per character. */}
          <table
            className="w-full text-left border-collapse text-[12.5px]"
            style={{ minWidth: `${block.headers.length * 112}px` }}
          >
            <thead>
              <tr className="border-b border-white/[0.08] bg-white/[0.03]">
                {block.headers.map((h, idx) => (
                  <th scope="col" key={idx} className="px-2.5 py-1.5 font-semibold text-zinc-200 whitespace-nowrap">
                    {renderInline(h, undefined, onOpenFile, onOpenImage, variant)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {block.rows.map((r, rIdx) => (
                <tr key={rIdx} className="hover:bg-white/[0.02]">
                  {block.headers.map((_, cIdx) => (
                    <td
                      key={cIdx}
                      className="min-w-[6.5rem] max-w-[18rem] px-2.5 py-1.5 text-zinc-300 align-top [overflow-wrap:break-word]"
                    >
                      {renderInline(
                        r[cIdx] ?? "",
                        fadePrefix && rIdx === block.rows.length - 1
                          ? `${fadePrefix}-r${rIdx}c${cIdx}`
                          : undefined,
                        onOpenFile,
                        onOpenImage,
                        variant,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    if (block.kind === "heading") {
      const cls = thinking
        ? "text-[12.5px] font-semibold text-zinc-300 mt-2 mb-1"
        : block.level === 1
          ? "text-[15.5px] md:text-[16.5px] font-semibold tracking-tight text-zinc-100 mt-3 mb-1.5"
          : block.level === 2
            ? "text-[14.5px] md:text-[15px] font-semibold tracking-tight text-zinc-100 mt-2.5 mb-1"
            : "text-[13.5px] md:text-[14px] font-semibold text-zinc-200 mt-2 mb-1";
      const Heading = `h${Math.min(Math.max(1, block.level) + 1, 6)}` as "h2" | "h3" | "h4" | "h5" | "h6";
      return (
        <Heading key={key} className={cls}>
          {renderInline(block.text, fadePrefix, onOpenFile, onOpenImage, variant)}
        </Heading>
      );
    }

    if (block.kind === "list") {
      const renderList = (
        listBlock: ParsedListBlock,
        listKey: string,
        depth: number,
        ulDepth: number,
        allowFade: boolean,
      ): ReactNode => {
        const Tag = listBlock.ordered ? "ol" : "ul";
        const lastItemIdx = listBlock.items.length - 1;
        const listStyle = listBlock.ordered
          ? "list-decimal"
          : ulDepth === 0
            ? "list-disc"
            : ulDepth === 1
              ? "list-[circle]"
              : "list-[square]";
        const spacingCls =
          depth === 0
            ? thinking
              ? "my-1.5 pl-4 space-y-0.5"
              : "my-1.5 pl-5 space-y-1"
            : thinking
              ? "mt-0.5 pl-4 space-y-0.5"
              : "mt-1 pl-5 space-y-1";
        return (
          <Tag
            key={listKey}
            start={
              listBlock.ordered && listBlock.start && listBlock.start > 1
                ? listBlock.start
                : undefined
            }
            className={`${spacingCls} ${listStyle} marker:text-zinc-500`}
          >
            {listBlock.items.map((item, idx) => {
              const itemLines = item.text.split("\n");
              return (
                <li key={idx} className={thinking ? "leading-[1.55]" : "leading-[1.7]"}>
                  {itemLines.map((ln, lnIdx) => (
                    <span key={lnIdx}>
                      {lnIdx > 0 && <br />}
                      {renderInline(
                        ln,
                        allowFade &&
                          fadePrefix &&
                          idx >= lastItemIdx - 1 &&
                          lnIdx === itemLines.length - 1
                          ? `${listKey}-li${idx}`
                          : undefined,
                        onOpenFile,
                        onOpenImage,
                        variant,
                      )}
                    </span>
                  ))}
                  {item.children.map((childList, cIdx) =>
                    renderList(
                      childList,
                      `${listKey}-li${idx}-sub${cIdx}`,
                      depth + 1,
                      listBlock.ordered ? ulDepth : ulDepth + 1,
                      allowFade && idx >= lastItemIdx - 1 && cIdx === item.children.length - 1,
                    ),
                  )}
                </li>
              );
            })}
          </Tag>
        );
      };
      return renderList(block, key, 0, 0, true);
    }

    if (block.kind === "quote") {
      return (
        <blockquote
          key={key}
          className={`my-1.5 pl-3 pr-2.5 py-1 border-l-2 rounded-r-lg [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 ${
            thinking
              ? "border-amber-200/25 text-zinc-400/90 bg-amber-200/[0.02] leading-[1.55]"
              : "border-amber-200/35 text-zinc-200/95 bg-amber-200/[0.025] leading-[1.7]"
          }`}
        >
          {renderTextBlocks(
            block.text,
            `${key}-q`,
            Boolean(fadePrefix),
            variant,
            onOpenFile,
            onOpenImage,
          )}
        </blockquote>
      );
    }

    return (
      <p
        key={key}
        className={`whitespace-pre-wrap ${
          thinking ? "my-1.5 first:mt-0 last:mb-0 leading-[1.55]" : "my-1.5 leading-[1.75]"
        }`}
      >
        {renderInline(block.text, fadePrefix, onOpenFile, onOpenImage, variant)}
      </p>
    );
  });
}

type ThinkingSegment =
  | { kind: "prose"; text: string }
  | { kind: "code"; lang: string; code: string };

/** Split reasoning into prose and fenced code. Only ``` at the start of a line
 *  toggles a fence: reasoning often quotes "```" inline, and a loose regex cut
 *  the block there. An unclosed fence (still streaming) yields a code segment. */
function splitThinkingSegments(content: string): ThinkingSegment[] {
  const out: ThinkingSegment[] = [];
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let prose: string[] = [];
  let code: string[] | null = null;
  let lang = "";

  const flushProse = () => {
    const text = prose.join("\n");
    if (text.trim()) out.push({ kind: "prose", text });
    prose = [];
  };

  for (const line of lines) {
    if (code) {
      // A fence only closes on a bare ``` line — "```tsx" inside code stays code.
      if (/^\s*```\s*$/.test(line)) {
        out.push({ kind: "code", lang, code: code.join("\n") });
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    // Anchored: a prose line that merely starts with ``` (e.g. "```inline text")
    // is not a fence opener.
    const open = /^\s*```\s*([a-zA-Z0-9_+-]*)\s*$/.exec(line);
    if (open) {
      flushProse();
      lang = open[1] ?? "";
      code = [];
      continue;
    }
    prose.push(line);
  }
  if (code) out.push({ kind: "code", lang, code: code.join("\n") });
  flushProse();
  return out;
}

/** Chat path: character-level fence regex (existing behaviour). */
function renderChatSegments(
  content: string,
  variant: "chat" | "thinking",
  streaming: boolean,
  onOpenFile?: (ref: string) => void,
  onOpenImage?: (url: string, alt: string) => void,
): ReactNode[] {
  const segments: ReactNode[] = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let segIdx = 0;

  while ((match = fenceRegex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push(
        ...renderTextBlocks(
          content.slice(lastIndex, match.index),
          `seg-${segIdx++}`,
          false,
          variant,
          onOpenFile,
          onOpenImage,
        ),
      );
    }
    segments.push(
      <CodeBlock
        key={`code-${segIdx++}`}
        lang={match[1] ?? ""}
        code={match[2] ?? ""}
        compact={variant === "thinking"}
      />,
    );
    lastIndex = fenceRegex.lastIndex;
  }

  if (lastIndex < content.length) {
    const tail = content.slice(lastIndex);
    // Render an in-progress unclosed code fence as a CodeBlock immediately so streaming never jumps
    const unclosedFence = /^([\s\S]*?)```([a-zA-Z0-9_-]*)\n([\s\S]*)$/.exec(tail);
    if (unclosedFence) {
      if (unclosedFence[1]) {
        segments.push(
          ...renderTextBlocks(
            unclosedFence[1],
            `seg-${segIdx++}`,
            false,
            variant,
            onOpenFile,
            onOpenImage,
          ),
        );
      }
      segments.push(
        <CodeBlock
          key={`code-open-${segIdx++}`}
          lang={unclosedFence[2] ?? ""}
          code={unclosedFence[3] ?? ""}
          compact={variant === "thinking"}
        />,
      );
    } else {
      segments.push(
        ...renderTextBlocks(tail, `seg-${segIdx++}`, streaming, variant, onOpenFile, onOpenImage),
      );
    }
  }
  return segments;
}

/** Thinking path: line-aware fences so an inline "```" quoted in reasoning
 *  stays prose instead of cutting the block. */
function renderThinkingSegments(
  content: string,
  variant: "chat" | "thinking",
  onOpenFile?: (ref: string) => void,
  onOpenImage?: (url: string, alt: string) => void,
): ReactNode[] {
  const segments: ReactNode[] = [];
  let segIdx = 0;
  for (const seg of splitThinkingSegments(content)) {
    if (seg.kind === "code") {
      segments.push(
        <CodeBlock key={`code-${segIdx++}`} lang={seg.lang} code={seg.code} compact />,
      );
      continue;
    }
    segments.push(
      ...renderTextBlocks(
        seg.text,
        `seg-${segIdx++}`,
        false,
        variant,
        onOpenFile,
        onOpenImage,
      ),
    );
  }
  return segments;
}

export const MarkdownView = memo(function MarkdownView({
  content,
  streaming = false,
  variant = "chat",
  onOpenFile,
  onOpenMediaRef,
  onPreviewImages,
}: MarkdownViewProps) {
  if (!content) return null;

  const thinking = variant === "thinking";

  const gallery = onPreviewImages ? extractMarkdownImages(content) : [];
  const handleOpenImage =
    onPreviewImages || onOpenMediaRef
      ? (url: string, alt: string) => {
          // Local path (e.g. `![](.../s9006.png)`) → let ChatCanvas resolve it
          // against attachments / workspace instead of building a dead URL.
          if (!isInternalAttachmentImageUrl(url) && !/^https?:\/\//i.test(url)) {
            onOpenMediaRef?.(url, alt);
            return;
          }
          if (!onPreviewImages) return;
          const resolved = buildApiAssetUrl(url);
          const idx = gallery.findIndex((item) => item.src === resolved);
          const isInternalAtt = isInternalAttachmentImageUrl(url);
          const fallbackKind = isInternalAtt
            ? (previewKindFromName(url) ?? "binary")
            : (mediaKindFromName(url) ?? "image");
          const fallbackName = isInternalAtt
            ? (url.split("?")[0]?.split("/").pop()?.replace(/^[0-9a-f]{8}-/i, "") ?? "File")
            : "Image";
          if (idx >= 0) {
            onPreviewImages(gallery, idx);
          } else {
            onPreviewImages(
              [
                {
                  src: resolved,
                  downloadSrc: isInternalAtt ? buildApiAssetUrl(appendDownloadParam(url)) : undefined,
                  name: alt || fallbackName,
                  kind: fallbackKind,
                },
              ],
              0,
            );
          }
        }
      : undefined;

  const segments = thinking
    ? renderThinkingSegments(content, variant, onOpenFile, handleOpenImage)
    : renderChatSegments(content, variant, streaming, onOpenFile, handleOpenImage);

  return (
    <div
      className={
        thinking
          ? "font-mono text-[12px] text-zinc-400/90 leading-[1.55] break-words [&_strong]:text-zinc-300 [&_em]:text-zinc-300"
          : "text-[13.5px] md:text-[14px] text-zinc-100/95 tracking-[-0.006em] break-words"
      }
    >
      {segments}
    </div>
  );
});
