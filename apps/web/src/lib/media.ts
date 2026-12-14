/** Media and document preview helpers shared by chat badges, the editor drawer and the preview modal. */

export type MediaKind = "image" | "video" | "audio";
export type DocumentPreviewKind = "pdf" | "spreadsheet" | "docx" | "text" | "binary";
export type PreviewFileKind = MediaKind | DocumentPreviewKind;

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|ogv|mkv)$/i;
const AUDIO_EXT_RE = /\.(mp3|m4a|wav|ogg|oga|flac|aac)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const SPREADSHEET_EXT_RE = /\.(xlsx|csv|tsv)$/i;
const WORKSPACE_SPREADSHEET_EXT_RE = /\.xlsx$/i;
const DOCX_EXT_RE = /\.docx$/i;
const MARKDOWN_EXT_RE = /\.(md|markdown|mdx)$/i;
const TEXT_EXT_RE =
  /\.(txt|md|markdown|mdx|json|jsonl|log|yaml|yml|toml|ini|xml|sql|sh|zsh|bash|py|ts|tsx|mts|cts|js|jsx|mjs|cjs|go|rs|java|kt|swift|c|cpp|h|hpp|cs|rb|php|css|scss|graphql|env|html|htm)$/i;
const BINARY_EXT_RE =
  /\.(xls|doc|ppt|pptx|ods|odt|rtf|zip|gz|tar|tgz|rar|7z|exe|dmg|pkg|apk|iso|bin|wasm|sqlite|db)$/i;

/** Strip URL query/hash + directory prefix so "a/b/shot.png?v=1" matches "shot.png". */
export function mediaBaseName(ref: string): string {
  const clean = ref.split("#")[0]!.split("?")[0]!;
  return clean.split(/[\\/]/).pop() ?? "";
}

export function mediaKindFromName(nameOrPath: string): MediaKind | null {
  const base = mediaBaseName(nameOrPath);
  if (!base) return null;
  if (IMAGE_EXT_RE.test(base)) return "image";
  if (VIDEO_EXT_RE.test(base)) return "video";
  if (AUDIO_EXT_RE.test(base)) return "audio";
  return null;
}

export function mediaKindFromMime(mime: string | undefined): MediaKind | null {
  if (!mime) return null;
  const m = mime.toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  return null;
}

export function isMarkdownFile(nameOrPath: string, mimeType?: string): boolean {
  const base = mediaBaseName(nameOrPath);
  if (base && MARKDOWN_EXT_RE.test(base)) return true;
  const m = mimeType?.split(";")[0]?.trim().toLowerCase();
  return m === "text/markdown" || m === "text/x-markdown";
}

export function previewKindFromName(nameOrPath: string): PreviewFileKind | null {
  const media = mediaKindFromName(nameOrPath);
  if (media) return media;
  const base = mediaBaseName(nameOrPath);
  if (!base) return null;
  if (PDF_EXT_RE.test(base)) return "pdf";
  if (SPREADSHEET_EXT_RE.test(base)) return "spreadsheet";
  if (DOCX_EXT_RE.test(base)) return "docx";
  if (TEXT_EXT_RE.test(base)) return "text";
  if (BINARY_EXT_RE.test(base)) return "binary";
  return null;
}

export function previewKindFromMime(mime: string | undefined): PreviewFileKind | null {
  const media = mediaKindFromMime(mime);
  if (media) return media;
  if (!mime) return null;
  const m = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!m) return null;
  if (m === "application/pdf") return "pdf";
  if (
    m === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    m === "text/csv" ||
    m === "text/tab-separated-values"
  ) {
    return "spreadsheet";
  }
  if (m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return "docx";
  }
  if (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/xml" ||
    m === "application/javascript"
  ) {
    return "text";
  }
  if (
    m === "application/vnd.ms-excel" ||
    m === "application/msword" ||
    m === "application/vnd.ms-powerpoint" ||
    m === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    m === "application/vnd.oasis.opendocument.spreadsheet" ||
    m === "application/vnd.oasis.opendocument.text" ||
    m === "application/rtf" ||
    m === "application/zip" ||
    m === "application/gzip" ||
    m === "application/x-tar" ||
    m === "application/octet-stream"
  ) {
    return "binary";
  }
  return null;
}

/**
 * Classification for Workspace File Tree & workspace relative links:
 * text/code/csv/tsv/md/html return null so they open in Monaco Editor.
 */
export function workspacePreviewKindFromName(
  nameOrPath: string,
): Exclude<PreviewFileKind, "text"> | null {
  const media = mediaKindFromName(nameOrPath);
  if (media) return media;
  const base = mediaBaseName(nameOrPath);
  if (!base) return null;
  if (PDF_EXT_RE.test(base)) return "pdf";
  if (WORKSPACE_SPREADSHEET_EXT_RE.test(base)) return "spreadsheet";
  if (DOCX_EXT_RE.test(base)) return "docx";
  if (BINARY_EXT_RE.test(base)) return "binary";
  return null;
}

export function appendDownloadParam(url: string): string {
  const [withoutHash, hash] = url.split("#", 2);
  const base = withoutHash ?? url;
  if (/[?&]download=(?:1|true)(?:&|$)/i.test(base)) {
    return url;
  }
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}download=1${hash !== undefined ? `#${hash}` : ""}`;
}
