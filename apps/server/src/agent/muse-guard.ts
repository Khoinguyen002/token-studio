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
  "auth.json",
  "credentials.json",
  "authorized_keys",
  "known_hosts",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".pgpass",
  "shadow",
  "passwd",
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

const REDACTED_MARKER_RE = /\[REDACTED(?:_[A-Z]+)?\]/;

const PRIVATE_KEY_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?-----END PGP PRIVATE KEY BLOCK-----/g,
];

const TOKEN_REPLACEMENTS: Array<{ regex: RegExp; replace: string }> = [
  { regex: /(?<![A-Za-z0-9_-])sk-studio-proxy-[A-Za-z0-9_-]{8,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])sk-sp-[A-Za-z0-9_-]{8,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{16,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])muse_mcp_[A-Za-z0-9_-]{16,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{20,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{20,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_-])/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])LTAI[A-Za-z0-9]{12,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])(?:sf|sfn|sfj|sfw|knode|knc)_[A-Za-z0-9_-]{12,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_-])(?:ts-(?:conv|sub|mcp)|(?:node|ext)-mcp)-[A-Za-z0-9_-]{16,}/g, replace: "[REDACTED_SECRET]" },
  { regex: /hatch_sess=[A-Za-z0-9._~%+/-]{16,}/g, replace: "hatch_sess=[REDACTED_SECRET]" },
  { regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g, replace: "Bearer [REDACTED_TOKEN]" },
  { regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: "[REDACTED_JWT]" },
  { regex: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]{1,64}):([^/\s@]{3,128})@/g, replace: "$1:[REDACTED]@" },
];

const SECRET_KEY_NAME =
  "(?:(?:api|access|refresh|auth|session|bearer|client|private|signing|webhook|bot|proxy|db|database|redis|smtp|jwt|otp)[_-]?(?:key|token|secret|pass|password|pwd)|password|passwd|secret_key|private_key|client_secret|access_token|refresh_token|api_key|hatch_sess)";

const QUOTED_ASSIGN_RE = new RegExp(
  `((?:^|[^A-Za-z0-9_])["']?(?:[A-Za-z0-9_.-]*[_-])?${SECRET_KEY_NAME}["']?\\s*[:=]\\s*)(["'\`])([^"'\`\\r\\n]{8,})\\2`,
  "gi",
);

const UNQUOTED_ASSIGN_RE = new RegExp(
  `^(\\s*(?:export\\s+)?(?:[A-Za-z0-9_]*_)?${SECRET_KEY_NAME}\\s*[:=]\\s*)([^\\s"'#;,)}\\]\`]{8,})(\\s*(?:#.*)?)$`,
  "i",
);

const PLACEHOLDER_RE =
  /^(?:<[^>]+>|your[_-]|example|placeholder|changeme|replace[_-]|dummy|test[_-]?|xxx+|\[REDACTED)/i;

const NON_LITERAL_PREFIX_RE =
  /^(?:\$|process\.|env\.|req\.|this\.|os\.|import\.meta|config\.|ctx\.|opts\.|params\.|args\.|get[A-Z]|load[A-Z]|read[A-Z]|String\(|Buffer\.)/;

const TYPE_KEYWORD_RE = /^(?:string|number|boolean|undefined|null|unknown|never|any|void|true|false|optional|required)$/i;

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

  const ext = path.posix.extname(base).toLowerCase();
  if (ext && BLOCKED_EXTENSIONS.has(ext)) return true;

  return false;
}

export function containsRedactedMarker(s: string): boolean {
  return REDACTED_MARKER_RE.test(s);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactAssignmentsInLine(line: string): { line: string; count: number } {
  let count = 0;
  let out = line.replace(QUOTED_ASSIGN_RE, (full, prefix: string, quote: string, val: string) => {
    const trimmed = val.trim();
    if (trimmed.length < 8) return full;
    if (PLACEHOLDER_RE.test(trimmed)) return full;
    if (NON_LITERAL_PREFIX_RE.test(trimmed)) return full;
    if (TYPE_KEYWORD_RE.test(trimmed)) return full;
    count += 1;
    return `${prefix}${quote}[REDACTED_SECRET]${quote}`;
  });

  if (count === 0) {
    out = out.replace(UNQUOTED_ASSIGN_RE, (full, prefix: string, val: string, suffix: string) => {
      if (PLACEHOLDER_RE.test(val)) return full;
      if (NON_LITERAL_PREFIX_RE.test(val)) return full;
      if (TYPE_KEYWORD_RE.test(val)) return full;
      // Ignore code expressions containing calls or property access on identifiers
      if (/\(/.test(val) || /\?\./.test(val) || /^[a-z][a-zA-Z0-9]*\.[a-zA-Z]/.test(val)) return full;
      // Ignore plain TypeScript type annotations / bare lowercase words without digits/symbols
      if (/^[a-zA-Z]+$/.test(val) && !prefix.trim().startsWith("export ") && !/^[A-Z0-9_]+\s*=/.test(prefix.trim())) {
        return full;
      }
      count += 1;
      return `${prefix}[REDACTED_SECRET]${suffix}`;
    });
  }

  return { line: out, count };
}

export function redactMuseText(
  text: string,
  redactContext?: RedactContext,
): { text: string; redactedCount: number; redactedLines: number[] } {
  if (!text) return { text: "", redactedCount: 0, redactedLines: [] };

  let out = text;
  let redactedCount = 0;

  // Layer A: Exact live secrets from Hub redactContext (longest first)
  const exactSecrets = redactContext?.getExactSecrets() ?? [];
  const filteredExact = exactSecrets
    .filter((entry) => typeof entry.value === "string" && entry.value.length >= 8)
    .sort((a, b) => b.value.length - a.value.length);

  for (const entry of filteredExact) {
    const re = new RegExp(escapeRegExp(entry.value), "g");
    out = out.replace(re, () => {
      redactedCount += 1;
      return "[REDACTED_SECRET]";
    });
  }

  // Layer B: Private key blocks (multiline)
  for (const re of PRIVATE_KEY_PATTERNS) {
    out = out.replace(re, () => {
      redactedCount += 1;
      return "[REDACTED_PRIVATE_KEY]";
    });
  }

  // Layer B2: Known token prefixes, Bearer tokens, JWTs, credentialed URLs
  for (const { regex, replace } of TOKEN_REPLACEMENTS) {
    out = out.replace(regex, (...args) => {
      redactedCount += 1;
      if (replace.includes("$1")) {
        return replace.replace("$1", String(args[1] ?? ""));
      }
      return replace;
    });
  }

  // Layer C: Structured key-value assignment redaction (line-by-line)
  const origLines = text.split("\n");
  const curLines = out.split("\n");
  const redactedLines: number[] = [];

  for (let i = 0; i < curLines.length; i += 1) {
    const lineRes = redactAssignmentsInLine(curLines[i]!);
    if (lineRes.count > 0) {
      redactedCount += lineRes.count;
      curLines[i] = lineRes.line;
    }
  }

  // Compute 1-based redacted line numbers relative to original text
  if (redactedCount > 0) {
    const maxCheck = Math.min(origLines.length, curLines.length);
    for (let i = 0; i < maxCheck; i += 1) {
      if (origLines[i] !== curLines[i]) {
        redactedLines.push(i + 1);
      }
    }
    // If multiline private key collapsed lines, ensure at least line 1 is recorded if needed
    if (redactedLines.length === 0 && origLines.length !== curLines.length) {
      for (let i = 0; i < curLines.length; i += 1) {
        if (REDACTED_MARKER_RE.test(curLines[i]!)) {
          redactedLines.push(i + 1);
        }
      }
    }
  }

  return {
    text: curLines.join("\n"),
    redactedCount,
    redactedLines,
  };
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

export function stripBlockedGitDiffSections(
  diffText: string,
  redactContext?: RedactContext,
): { diff: string; omittedFiles: number; redactedCount: number } {
  if (!diffText) return { diff: "", omittedFiles: 0, redactedCount: 0 };

  const chunks = diffText.split(/(?=^diff --git )/m);
  let omittedFiles = 0;
  const kept: string[] = [];

  for (const chunk of chunks) {
    if (!chunk) continue;
    const headerMatch = /^diff --git a\/(.+?) b\/(.+?)\r?\n/.exec(chunk);
    if (headerMatch) {
      const pathA = headerMatch[1] ?? "";
      const pathB = headerMatch[2] ?? "";
      if (isBlockedMusePath(pathA) || isBlockedMusePath(pathB)) {
        omittedFiles += 1;
        kept.push("# [omitted sensitive file]\n");
        continue;
      }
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
