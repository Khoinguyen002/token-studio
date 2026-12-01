export interface ParsedFileUri {
  /** Path with optional `:startLine-endLine` suffix for `handleOpenFileRef`. */
  ref: string;
  /** Clean filesystem path without line fragment. */
  displayPath: string;
}

/**
 * Create a fresh global regex matching inline markdown tokens, including
 * `file:///` and `file://localhost/` links alongside `http(s)://` and attachments.
 */
export function createInlineMarkdownRegex(): RegExp {
  return /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|!\[([^\]]*)\]\(([^\s)]+)\)|\[([^\]]+)\]\(((?:https?:\/\/|file:\/\/\/|file:\/\/localhost\/|\/api\/sessions\/[A-Za-z0-9_-]+\/attachments\/)[^\s)]+)\))/g;
}

/** Parse a `file:///` or `file://localhost/` URI (including optional `#L10-L20` fragment). */
export function parseFileUriLink(rawUrl: string): ParsedFileUri | null {
  const trimmed = rawUrl.trim();
  let rest: string;
  if (/^file:\/\/localhost\//i.test(trimmed)) {
    rest = trimmed.slice("file://localhost".length);
  } else if (/^file:\/\/\//i.test(trimmed)) {
    rest = trimmed.slice("file://".length);
  } else {
    return null;
  }

  let hashPart = "";
  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    hashPart = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
  }
  if (!rest) return null;

  try {
    rest = decodeURIComponent(rest);
  } catch {
    // Keep raw path if percent-encoding is malformed
  }

  // Normalize Windows drive URI `/C:/Users/...` -> `C:/Users/...`
  if (/^\/[A-Za-z]:\//.test(rest)) {
    rest = rest.slice(1);
  }

  if (!rest || /[<>|"*?{}\0]/.test(rest)) return null;

  const lineMatch = /^L?(\d+)(?:-L?(\d+))?$/i.exec(hashPart.trim());
  const lineSuffix = lineMatch
    ? `:${lineMatch[1]}${lineMatch[2] ? `-${lineMatch[2]}` : ""}`
    : "";

  return {
    ref: `${rest}${lineSuffix}`,
    displayPath: rest,
  };
}

/**
 * If an absolute node path points inside the active project's relative `projectPath`,
 * return the path relative to that project root.
 */
export function resolveProjectRelFromAbsPath(
  absPath: string,
  projectPath?: string | null,
): string | null {
  const normAbs = absPath.replace(/\\/g, "/");
  const normProj = (projectPath ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normProj) return null;

  const isWin = /^[A-Za-z]:\//.test(normAbs);
  const hay = isWin ? normAbs.toLowerCase() : normAbs;
  const needle = `/${isWin ? normProj.toLowerCase() : normProj}/`;
  const idx = hay.lastIndexOf(needle);
  if (idx < 0) return null;

  const rel = normAbs.slice(idx + needle.length).replace(/^\/+/, "");
  return rel || null;
}

/** Map a file path extension to the artifact modal preview kind. */
export function classifyArtifactKindFromPath(
  filePath: string,
): "image" | "html" | "markdown" | "file" {
  const lower = filePath.toLowerCase();
  if (/\.(png|jpe?g|webp|gif|svg|avif|bmp|ico)$/.test(lower)) return "image";
  if (/\.(html?|htm)$/.test(lower)) return "html";
  if (/\.(md|markdown|mdx)$/.test(lower)) return "markdown";
  return "file";
}
