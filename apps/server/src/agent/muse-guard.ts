import path from "node:path";
import type { RedactContext } from "../logging/redact.js";

const BLOCKED_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".infisical",
  "secrets",
  "credentials",
  "codex-home",
  "codex-openai-home",
  "agy-home",
  "claude-home",
  "muse-profiles",
  "ssh-fleet",
  "infisical",
  "vault",
]);

const ALLOWED_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

const BLOCKED_BASENAMES = new Set([
  "runtime.token",
  "muse-mcp.token",
  "muse-auth.json",
  "muse-accounts.json",
  "muse-action-id.json",
  "config.json",
  "auth.json",
  "credentials.json",
  "authorized_keys",
  "known_hosts",
  "ssh-fleet-hub.service",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".pgpass",
  ".envrc",
  "shadow",
  "passwd",
  "studio.db",
  "studio.db-wal",
  "studio.db-shm",
  "logs.db",
  "logs.db-wal",
  "logs.db-shm",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

const BLOCKED_BASENAME_PREFIXES = [
  "id_rsa.",
  "id_ed25519.",
  "id_ecdsa.",
  "id_dsa.",
  "muse-auth.json.tmp-",
  "muse-mcp.token.tmp-",
  "muse-accounts.json.tmp-",
  "muse-action-id.json.tmp-",
];

const BLOCKED_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
  ".ovpn",
  ".pkcs8",
  ".age",
  ".gpg",
  ".asc",
]);

const REDACTED_MARKER_RE = /\[REDACTED(?:_[A-Z0-9_]+)?\]/;
const MAX_LINE_SCAN_CHARS = 16_384;
const STREAM_HOLD_TAIL_CHARS = 160;
const MAX_PEM_BUFFER_CHARS = 16_384;
const MAX_YAML_LINE_BUFFER_CHARS = 16_384;

const BLOCKED_PATH_PATTERNS: RegExp[] = [
  /(?:^|\/)etc\/token-studio\/env(?:$|\/)/i,
  /(?:^|\/)proc\/[^/]+\/environ$/i,
  /(?:^|\/)run\/user\/\d+\/infisical(?:$|\/)/i,
];

const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/;
const PEM_END_RE = /-----END (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/;

const PRIVATE_KEY_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?-----END PGP PRIVATE KEY BLOCK-----/g,
];

const SINGLE_LINE_PEM_RE =
  /-----(?:BEGIN|END) (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g;

const TOKEN_REPLACEMENTS: Array<{ regex: RegExp; replace: string }> = [
  { regex: /(?<![A-Za-z0-9_-])sk-studio-proxy-[A-Za-z0-9_-]{8,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])sk-sp-[A-Za-z0-9_-]{8,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{16,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])muse_mcp_[A-Za-z0-9_-]{16,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<=leaseToken\s*:\s*)[a-fA-F0-9]{16,}/g, replace: "[REDACTED_MUSE_LEASE]" },
  { regex: /("leaseToken"\s*:\s*")[a-fA-F0-9]{16,}(")/g, replace: "$1[REDACTED_MUSE_LEASE]$2" },
  { regex: /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{20,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{20,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_-])/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])LTAI[A-Za-z0-9]{12,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])(?:sf|sfn|sfj|sfw|knode|knc)_[A-Za-z0-9_-]{12,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])(?:ts-(?:conv|sub|mcp|todo|widget|extmcp|skills|hq)|(?:node|ext)-mcp)-[A-Za-z0-9_-]{16,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /hatch_sess=[A-Za-z0-9._~%+/-]{16,}/g, replace: "hatch_sess=[REDACTED_SECRET]" },
  { regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g, replace: "Bearer [REDACTED_TOKEN]" },
  { regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: "[REDACTED_JWT]" },
  { regex: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]{1,64}):([^/\s@]{1,256})@/g, replace: "$1:[REDACTED]@" },
];

const SECRET_KEY_NAME =
  "(?:(?:api|access|refresh|auth|session|bearer|client|private|signing|webhook|bot|proxy|db|database|redis|smtp|jwt|otp)[_-]?(?:key|token|secret|pass|password|pwd)|password|passwd|secret_key|private_key|client_secret|access_token|refresh_token|api_key|hatch_sess|cvv)";

const EXPLICIT_SHORT_KEY_RE =
  /(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret|cvv|hatch_sess)\s*["']?\s*[:=]/i;

const QUOTED_ASSIGN_RE = new RegExp(
  `((?:^|[^A-Za-z0-9_])["']?(?:[A-Za-z0-9_.-]*[_-])?${SECRET_KEY_NAME}["']?\\s*[:=]\\s*)(["'\`])([^"'\`\\r\\n]{6,})\\2`,
  "gi",
);

const UNQUOTED_ASSIGN_RE = new RegExp(
  `^(\\s*(?:export\\s+)?(?:[A-Za-z0-9_]*_)?${SECRET_KEY_NAME}\\s*[:=]\\s*)([^\\s"'#;,)}\\]\`]{6,})(\\s*(?:#.*)?)$`,
  "i",
);

const YAML_BLOCK_HEADER_RE = new RegExp(
  `^(\\s*)(?:[A-Za-z0-9_.-]*[_-])?${SECRET_KEY_NAME}\\s*:\\s*[|>][-+]?\\s*$`,
  "i",
);

const PLACEHOLDER_RE =
  /^(?:<[^>]+>|your[_-]|example|placeholder|changeme|replace[_-]|dummy|test[_-]?|xxx+|\[REDACTED)/i;

const NON_LITERAL_PREFIX_RE =
  /^(?:\$|process\.|env\.|req\.|this\.|os\.|import\.meta|config\.|ctx\.|opts\.|params\.|args\.|get[A-Z]|load[A-Z]|read[A-Z]|String\(|Buffer\.)/;

const TYPE_KEYWORD_RE =
  /^(?:string|number|boolean|undefined|null|unknown|never|any|void|true|false|optional|required)$/i;

export function isBlockedMusePath(relPath: string): boolean {
  if (typeof relPath !== "string") return true;
  if (!relPath || /[\x00-\x1f\x7f]/.test(relPath)) return true;

  let normalized = relPath.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return true;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (!normalized || normalized === ".") return true;

  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === ".." || seg === ".") return true;
    if (seg.includes(":") || /[.\s]$/.test(seg)) return true;
    if (BLOCKED_SEGMENTS.has(seg.toLowerCase())) return true;
  }

  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  if (!base) return true;

  if (base === ".env" || (base.startsWith(".env.") && !ALLOWED_ENV_TEMPLATES.has(base))) {
    return true;
  }
  if (BLOCKED_BASENAMES.has(base)) return true;
  if (BLOCKED_BASENAME_PREFIXES.some((prefix) => base.startsWith(prefix))) return true;
  if (base.startsWith("service-account") && base.endsWith(".json")) return true;
  if (base.includes("kubeconfig")) return true;
  if (BLOCKED_PATH_PATTERNS.some((re) => re.test(normalized))) return true;

  const ext = path.posix.extname(base).toLowerCase();
  if (ext && BLOCKED_EXTENSIONS.has(ext)) return true;

  return false;
}

const WRITE_PROTECTED_SEGMENTS = new Set([
  ".agents",
  ".claude",
  ".cursor",
  ".vscode",
  ".husky",
]);

export function isWriteProtectedMusePath(relPath: string): boolean {
  if (typeof relPath !== "string" || !relPath) return false;
  let normalized = relPath.replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  const segments = normalized
    .split("/")
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (WRITE_PROTECTED_SEGMENTS.has(seg)) return true;
    if (seg === ".github" && (segments[i + 1] === "workflows" || segments[i + 1] === "actions")) {
      return true;
    }
    if (seg === "scripts" && (segments[i + 1] ?? "").startsWith("deploy")) {
      return true;
    }
  }
  return false;
}

export function isBlockedMuseNodePath(nodePath: string): boolean {
  if (typeof nodePath !== "string" || !nodePath || /[\x00-\x1f\x7f]/.test(nodePath)) {
    return true;
  }
  const normalized = nodePath.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return true;
  const withoutDrive = normalized.replace(/^[A-Za-z]:\//, "");
  if (!withoutDrive) return true;
  return isBlockedMusePath(withoutDrive);
}

export function containsRedactedMarker(s: string): boolean {
  return REDACTED_MARKER_RE.test(s);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactAssignmentsInLine(line: string): { line: string; count: number } {
  if (line.length > MAX_LINE_SCAN_CHARS) {
    // Still scan bounded prefix to avoid event loop stalls on huge minified lines
    const head = redactAssignmentsInLine(line.slice(0, MAX_LINE_SCAN_CHARS));
    return { line: head.line + line.slice(MAX_LINE_SCAN_CHARS), count: head.count };
  }

  let count = 0;
  let out = line.replace(QUOTED_ASSIGN_RE, (full, prefix: string, quote: string, val: string) => {
    const trimmed = val.trim();
    const minLen = EXPLICIT_SHORT_KEY_RE.test(prefix) ? 6 : 8;
    if (trimmed.length < minLen) return full;
    if (PLACEHOLDER_RE.test(trimmed)) return full;
    if (NON_LITERAL_PREFIX_RE.test(trimmed)) return full;
    if (TYPE_KEYWORD_RE.test(trimmed)) return full;
    count += 1;
    return `${prefix}${quote}[REDACTED_SECRET]${quote}`;
  });

  if (count === 0) {
    out = out.replace(UNQUOTED_ASSIGN_RE, (full, prefix: string, val: string, suffix: string) => {
      const minLen = EXPLICIT_SHORT_KEY_RE.test(prefix) ? 6 : 8;
      if (val.length < minLen) return full;
      if (PLACEHOLDER_RE.test(val)) return full;
      if (NON_LITERAL_PREFIX_RE.test(val)) return full;
      if (TYPE_KEYWORD_RE.test(val)) return full;
      if (/\(/.test(val) || /\?\./.test(val) || /^[a-z][a-zA-Z0-9]*\.[a-zA-Z]/.test(val)) return full;
      if (
        /^[a-zA-Z]+$/.test(val) &&
        !prefix.trim().startsWith("export ") &&
        !/^[A-Z0-9_]+\s*=/.test(prefix.trim()) &&
        !EXPLICIT_SHORT_KEY_RE.test(prefix)
      ) {
        return full;
      }
      count += 1;
      return `${prefix}[REDACTED_SECRET]${suffix}`;
    });
  }

  return { line: out, count };
}

function markLineSpan(target: Set<number>, text: string, startIdx: number, endIdx: number): void {
  let line = 1;
  for (let i = 0; i < startIdx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  const startLine = line;
  for (let i = startIdx; i < endIdx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  for (let ln = startLine; ln <= line; ln += 1) {
    target.add(ln);
  }
}

function collectExactSecrets(redactContext?: RedactContext): string[] {
  const exactSecrets = redactContext?.getExactSecrets() ?? [];
  return exactSecrets
    .map((entry) => entry.value)
    .filter((val): val is string => typeof val === "string" && val.length >= 6)
    .sort((a, b) => b.length - a.length);
}

function redactYamlBlockScalars(
  text: string,
  touchedOrigLines?: Set<number>,
): { text: string; count: number } {
  const lines = text.split("\n");
  let count = 0;
  let i = 0;
  while (i < lines.length) {
    const m = YAML_BLOCK_HEADER_RE.exec(lines[i]!);
    if (!m) {
      i += 1;
      continue;
    }
    const baseIndent = (m[1] ?? "").length;
    let j = i + 1;
    let blockRedacted = false;
    while (j < lines.length) {
      const cur = lines[j]!;
      if (!cur.trim()) {
        j += 1;
        continue;
      }
      const curIndent = /^(\s*)/.exec(cur)?.[1]?.length ?? 0;
      if (curIndent <= baseIndent) break;
      if (!PLACEHOLDER_RE.test(cur.trim())) {
        lines[j] = `${" ".repeat(curIndent)}[REDACTED_SECRET]`;
        touchedOrigLines?.add(j + 1);
        blockRedacted = true;
      }
      j += 1;
    }
    if (blockRedacted) count += 1;
    i = j;
  }
  return { text: lines.join("\n"), count };
}

function runRedactionPipeline(
  text: string,
  redactContext?: RedactContext,
  trackOriginalLines = false,
): { text: string; redactedCount: number; redactedLines: Set<number> } {
  const redactedLines = new Set<number>();
  if (!text) return { text: "", redactedCount: 0, redactedLines };

  let redactedCount = 0;
  const exactValues = collectExactSecrets(redactContext);

  // Track original multiline spans BEFORE line-collapsing replacements
  if (trackOriginalLines) {
    for (const val of exactValues) {
      const re = new RegExp(escapeRegExp(val), "g");
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        markLineSpan(redactedLines, text, m.index, m.index + m[0].length);
      }
    }
    for (const reBase of PRIVATE_KEY_PATTERNS) {
      const re = new RegExp(reBase.source, reBase.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        markLineSpan(redactedLines, text, m.index, m.index + m[0].length);
      }
    }
    {
      const re = new RegExp(SINGLE_LINE_PEM_RE.source, SINGLE_LINE_PEM_RE.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        markLineSpan(redactedLines, text, m.index, m.index + m[0].length);
      }
    }
    for (const { regex } of TOKEN_REPLACEMENTS) {
      const re = new RegExp(regex.source, regex.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        markLineSpan(redactedLines, text, m.index, m.index + m[0].length);
      }
    }
  }

  let out = text;

  // Layer A: Exact live secrets (preserve line count for accurate line-mapped grep/edit checks)
  for (const val of exactValues) {
    const re = new RegExp(escapeRegExp(val), "g");
    out = out.replace(re, (match) => {
      redactedCount += 1;
      return match.includes("\n")
        ? match
            .split("\n")
            .map(() => "[REDACTED_SECRET]")
            .join("\n")
        : "[REDACTED_SECRET]";
    });
  }

  // Layer B: Multiline private key blocks + standalone PEM header/footer lines (preserve line count)
  for (const re of PRIVATE_KEY_PATTERNS) {
    out = out.replace(re, (match) => {
      redactedCount += 1;
      return match
        .split("\n")
        .map(() => "[REDACTED_PRIVATE_KEY]")
        .join("\n");
    });
  }
  out = out.replace(SINGLE_LINE_PEM_RE, () => {
    redactedCount += 1;
    return "[REDACTED_PRIVATE_KEY]";
  });

  // Layer B2: Known token prefixes, Bearer, JWT, credentialed URLs
  for (const { regex, replace } of TOKEN_REPLACEMENTS) {
    out = out.replace(regex, (...args) => {
      redactedCount += 1;
      if (!replace.includes("$")) return replace;
      const captureEnd =
        typeof args[args.length - 1] === "object" ? args.length - 3 : args.length - 2;
      return replace.replace(/\$(\d+)/g, (_, numStr: string) => {
        const idx = Number(numStr);
        return idx >= 1 && idx < captureEnd ? String(args[idx] ?? "") : "";
      });
    });
  }

  // Layer C1: Multiline YAML block scalars on secret keys
  const yamlRes = redactYamlBlockScalars(out, trackOriginalLines ? redactedLines : undefined);
  out = yamlRes.text;
  redactedCount += yamlRes.count;

  // Layer C2: Line-by-line key-value assignments
  const curLines = out.split("\n");
  for (let i = 0; i < curLines.length; i += 1) {
    const lineRes = redactAssignmentsInLine(curLines[i]!);
    if (lineRes.count > 0) {
      redactedCount += lineRes.count;
      curLines[i] = lineRes.line;
      if (trackOriginalLines && text.split("\n").length === curLines.length) {
        redactedLines.add(i + 1);
      }
    }
  }

  return {
    text: curLines.join("\n"),
    redactedCount,
    redactedLines,
  };
}

export function redactMuseText(
  text: string,
  redactContext?: RedactContext,
): { text: string; redactedCount: number; redactedLines: number[] } {
  const res = runRedactionPipeline(text, redactContext, true);
  return {
    text: res.text,
    redactedCount: res.redactedCount,
    redactedLines: [...res.redactedLines].sort((a, b) => a - b),
  };
}

export function computeRedactedLineSet(
  fullText: string,
  redactContext?: RedactContext,
): Set<number> {
  return runRedactionPipeline(fullText, redactContext, true).redactedLines;
}

export function redactObjectDeep(val: unknown, redactContext?: RedactContext, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof val === "string") return redactMuseText(val, redactContext).text;
  if (val === null || val === undefined || typeof val === "number" || typeof val === "boolean") {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => redactObjectDeep(item, redactContext, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const safeKey = redactMuseText(k, redactContext).text;
      out[safeKey] = redactObjectDeep(v, redactContext, depth + 1);
    }
    return out;
  }
  return String(val);
}

export function assertPromptNoSecrets(prompt: string, redactContext?: RedactContext): string {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("Prompt không được để trống.");
  }
  if (prompt.length > 32_000) {
    throw new Error("Prompt vượt quá giới hạn 32.000 ký tự.");
  }
  const { redactedCount } = redactMuseText(prompt, redactContext);
  if (redactedCount > 0) {
    throw new Error("Prompt chứa chuỗi bí mật (API key/token/private key). Hãy xoá trước khi gửi sang Muse.");
  }
  return prompt;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

export function stripBlockedGitDiffSections(
  diffText: string,
  redactContext?: RedactContext,
): { diff: string; omittedFiles: number; redactedCount: number } {
  if (!diffText) return { diff: "", omittedFiles: 0, redactedCount: 0 };

  const chunks = diffText.split(/(?=^diff --git )/m);
  let omittedFiles = 0;
  const kept: string[] = [];

  for (const chunk of chunks) {
    if (!chunk || !chunk.trim()) continue;
    const headerMatch = /^diff --git ("a\/(?:[^"\\]|\\.)+"|a\/.+?) ("b\/(?:[^"\\]|\\.)+"|b\/.+?)\r?\n/.exec(
      chunk,
    );
    if (!headerMatch) {
      // Fail-closed: drop any non-parseable diff chunk that lacks an intact header
      omittedFiles += 1;
      kept.push("# [omitted unparseable diff section]\n");
      continue;
    }
    const rawA = unquoteGitPath(headerMatch[1] ?? "").replace(/^a\//, "");
    const rawB = unquoteGitPath(headerMatch[2] ?? "").replace(/^b\//, "");
    if (isBlockedMusePath(rawA) || isBlockedMusePath(rawB)) {
      omittedFiles += 1;
      kept.push("# [omitted sensitive file]\n");
      continue;
    }
    kept.push(chunk);
  }

  const joined = kept.join("");
  const redacted = redactMuseText(joined, redactContext);
  return {
    diff: redacted.text,
    omittedFiles,
    redactedCount: redacted.redactedCount,
  };
}

/**
 * Stateful streaming redactor: holds incomplete lines, a safety tail for split
 * tokens, multiline YAML secret blocks, and multiline PEM private key blocks
 * across adjacent delta chunks (failing closed when block limits are exceeded).
 */
export class StreamingRedactor {
  private lineBuf = "";
  private inPemBlock = false;
  private pemDropped = false;
  private pemBuffer = "";
  private yamlBlockIndent: number | null = null;
  private readonly redactContext?: RedactContext;

  constructor(redactContext?: RedactContext) {
    this.redactContext = redactContext;
  }

  private processCompleteLine(rawLine: string, out: string[]): void {
    if (this.inPemBlock) {
      const endMatch = PEM_END_RE.exec(rawLine);
      if (endMatch) {
        if (this.pemDropped) {
          const suffix = rawLine.slice(endMatch.index + endMatch[0].length);
          if (suffix) {
            out.push(redactMuseText(suffix, this.redactContext).text);
          }
        } else {
          out.push(redactMuseText(this.pemBuffer + rawLine, this.redactContext).text);
        }
        this.inPemBlock = false;
        this.pemDropped = false;
        this.pemBuffer = "";
        return;
      }
      if (this.pemDropped) return;
      if (this.pemBuffer.length + rawLine.length > MAX_PEM_BUFFER_CHARS) {
        this.pemDropped = true;
        this.pemBuffer = "";
        out.push("[REDACTED_PRIVATE_KEY]\n");
        return;
      }
      this.pemBuffer += rawLine;
      return;
    }

    if (PEM_BEGIN_RE.test(rawLine) && !PEM_END_RE.test(rawLine)) {
      const beginIdx = rawLine.indexOf("-----BEGIN ");
      if (beginIdx > 0) {
        out.push(redactMuseText(rawLine.slice(0, beginIdx), this.redactContext).text);
      }
      this.inPemBlock = true;
      this.pemDropped = false;
      this.pemBuffer = rawLine.slice(beginIdx);
      if (this.pemBuffer.length > MAX_PEM_BUFFER_CHARS) {
        this.pemDropped = true;
        this.pemBuffer = "";
        out.push("[REDACTED_PRIVATE_KEY]\n");
      }
      return;
    }

    if (this.yamlBlockIndent !== null) {
      const lineEnding = rawLine.endsWith("\r\n") ? "\r\n" : rawLine.endsWith("\n") ? "\n" : "";
      const content = lineEnding ? rawLine.slice(0, -lineEnding.length) : rawLine;
      if (!content.trim()) {
        out.push(rawLine);
        return;
      }
      const curIndent = /^(\s*)/.exec(content)?.[1]?.length ?? 0;
      if (curIndent > this.yamlBlockIndent) {
        if (!PLACEHOLDER_RE.test(content.trim())) {
          out.push(`${" ".repeat(curIndent)}[REDACTED_SECRET]${lineEnding}`);
        } else {
          out.push(redactMuseText(rawLine, this.redactContext).text);
        }
        return;
      }
      this.yamlBlockIndent = null;
    }

    const stripped = rawLine.replace(/\r?\n$/, "");
    const ym = YAML_BLOCK_HEADER_RE.exec(stripped);
    if (ym) {
      this.yamlBlockIndent = (ym[1] ?? "").length;
    }
    out.push(redactMuseText(rawLine, this.redactContext).text);
  }

  push(chunk: string): string {
    if (!chunk) return "";
    this.lineBuf += chunk;
    const out: string[] = [];

    let nl: number;
    while ((nl = this.lineBuf.indexOf("\n")) !== -1) {
      const rawLine = this.lineBuf.slice(0, nl + 1);
      this.lineBuf = this.lineBuf.slice(nl + 1);
      this.processCompleteLine(rawLine, out);
    }

    // Bound memory on very long incomplete lines without newlines
    if (this.inPemBlock) {
      const endMatch = PEM_END_RE.exec(this.lineBuf);
      if (endMatch) {
        const endPos = endMatch.index + endMatch[0].length;
        const head = this.lineBuf.slice(0, endPos);
        this.lineBuf = this.lineBuf.slice(endPos);
        if (!this.pemDropped) {
          out.push(redactMuseText(this.pemBuffer + head, this.redactContext).text);
        }
        this.inPemBlock = false;
        this.pemDropped = false;
        this.pemBuffer = "";
      } else if (this.pemDropped) {
        if (this.lineBuf.length > 256) {
          this.lineBuf = this.lineBuf.slice(-128);
        }
      } else if (this.pemBuffer.length + this.lineBuf.length > MAX_PEM_BUFFER_CHARS) {
        this.pemDropped = true;
        this.pemBuffer = "";
        out.push("[REDACTED_PRIVATE_KEY]");
        this.lineBuf = this.lineBuf.slice(-128);
      }
    } else if (this.yamlBlockIndent !== null) {
      if (this.lineBuf.length > MAX_YAML_LINE_BUFFER_CHARS) {
        const curIndent = /^(\s*)/.exec(this.lineBuf)?.[1]?.length ?? 0;
        if (curIndent > this.yamlBlockIndent) {
          out.push(`${" ".repeat(curIndent)}[REDACTED_SECRET]`);
          this.lineBuf = " ".repeat(curIndent);
        }
      }
    } else if (this.lineBuf.length > STREAM_HOLD_TAIL_CHARS * 2) {
      const beginIdx = this.lineBuf.indexOf("-----BEGIN ");
      if (beginIdx !== -1) {
        const afterBegin = this.lineBuf.slice(beginIdx);
        if (PEM_BEGIN_RE.test(afterBegin)) {
          if (beginIdx > 0) {
            out.push(redactMuseText(this.lineBuf.slice(0, beginIdx), this.redactContext).text);
          }
          const endMatch = PEM_END_RE.exec(afterBegin);
          if (endMatch) {
            const endPos = endMatch.index + endMatch[0].length;
            out.push(redactMuseText(afterBegin.slice(0, endPos), this.redactContext).text);
            this.lineBuf = afterBegin.slice(endPos);
          } else {
            this.inPemBlock = true;
            this.pemDropped = false;
            this.pemBuffer = afterBegin;
            this.lineBuf = "";
            if (this.pemBuffer.length > MAX_PEM_BUFFER_CHARS) {
              this.pemDropped = true;
              this.pemBuffer = "";
              out.push("[REDACTED_PRIVATE_KEY]");
              this.lineBuf = afterBegin.slice(-128);
            }
          }
          return out.join("");
        }
        if (this.lineBuf.length <= MAX_PEM_BUFFER_CHARS) {
          return out.join("");
        }
      }
      const cut = this.lineBuf.length - STREAM_HOLD_TAIL_CHARS;
      const safeSpace = this.lineBuf.lastIndexOf(" ", cut);
      const emitEnd = safeSpace > STREAM_HOLD_TAIL_CHARS / 2 ? safeSpace + 1 : cut;
      const candidate = this.lineBuf.slice(0, emitEnd);
      this.lineBuf = this.lineBuf.slice(emitEnd);
      out.push(redactMuseText(candidate, this.redactContext).text);
    }

    return out.join("");
  }

  finish(): string {
    const out: string[] = [];
    if (this.lineBuf) {
      const remaining = this.lineBuf;
      this.lineBuf = "";
      this.processCompleteLine(remaining, out);
    }
    if (this.inPemBlock) {
      if (!this.pemDropped && this.pemBuffer) {
        out.push("[REDACTED_PRIVATE_KEY]");
      }
      this.inPemBlock = false;
      this.pemDropped = false;
      this.pemBuffer = "";
    }
    this.yamlBlockIndent = null;
    return out.join("");
  }
}
