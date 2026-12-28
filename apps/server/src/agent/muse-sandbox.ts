import { z } from "zod";
import type { RedactContext } from "../logging/redact.js";
import { shellQuote } from "../nodes/git.js";
import { redactMuseText } from "./muse-guard.js";

export const DEFAULT_MUSE_SANDBOX_IMAGE = "studio-muse-sandbox:node22";
export const MUSE_SANDBOX_DEFAULT_TIMEOUT_SEC = 90;
export const MUSE_SANDBOX_MAX_TIMEOUT_SEC = 180;
export const MUSE_SANDBOX_MAX_OUTPUT_CHARS = 24_000;
export const MUSE_SANDBOX_MAX_MASK_MOUNTS = 200;

export const MuseSandboxExecArgs = z.object({
  bin: z.enum(["npm", "pnpm"]),
  args: z.array(z.string().min(1).max(512)).min(1).max(32),
  cwd: z.string().max(4096).optional(),
  timeoutSec: z.number().int().min(5).max(MUSE_SANDBOX_MAX_TIMEOUT_SEC).optional(),
});

export type MuseSandboxExecInput = z.infer<typeof MuseSandboxExecArgs>;

const BANNED_SUBCOMMANDS = new Set([
  "login",
  "adduser",
  "logout",
  "publish",
  "unpublish",
  "token",
  "access",
  "owner",
  "org",
  "team",
  "profile",
  "star",
  "unstar",
  "deprecate",
  "dist-tag",
]);

const BANNED_CONFIG_ACTIONS = new Set(["set", "delete", "edit"]);

const PATH_ESCAPE_FLAGS = new Set([
  "--cwd",
  "-C",
  "--dir",
  "--prefix",
  "--store-dir",
  "--cache",
  "--userconfig",
  "--globalconfig",
]);

const VALUE_TAKING_FLAGS = new Set([
  ...PATH_ESCAPE_FLAGS,
  "--filter",
  "-F",
  "--workspace",
  "-w",
  "--loglevel",
  "--reporter",
]);

const BLOCKED_DIR_NAMES = [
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
] as const;

const WRITE_PROTECTED_DIR_NAMES = [
  ".agents",
  ".claude",
  ".cursor",
  ".vscode",
  ".husky",
] as const;

const BLOCKED_FILE_BASENAMES = [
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
] as const;

const ALLOWED_ENV_TEMPLATES = [
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
] as const;

const BLOCKED_FILE_PREFIXES = [
  "id_rsa.",
  "id_ed25519.",
  "id_ecdsa.",
  "id_dsa.",
  "muse-auth.json.tmp-",
  "muse-mcp.token.tmp-",
  "muse-accounts.json.tmp-",
  "muse-action-id.json.tmp-",
] as const;

const BLOCKED_EXTENSIONS = [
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
] as const;

export function resolveMuseSandboxImage(): string {
  const configured = process.env.STUDIO_MUSE_SANDBOX_IMAGE?.trim();
  return configured || DEFAULT_MUSE_SANDBOX_IMAGE;
}

function isUnsafePathFlagValue(rawVal: string): boolean {
  const val = rawVal.trim();
  if (!val) return true;
  if (val.includes("\0") || val.includes("\r") || val.includes("\n")) return true;
  const normalized = val.replace(/\\/g, "/");
  if (normalized.startsWith("/")) {
    if (normalized === "/workspace" || normalized.startsWith("/workspace/")) {
      return normalized.split("/").includes("..");
    }
    return true;
  }
  if (/^[A-Za-z]:/.test(normalized)) return true;
  return normalized.split("/").includes("..");
}

export function validateMuseSandboxArgs(
  _bin: "npm" | "pnpm",
  args: readonly string[],
): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(args) || args.length === 0 || args.length > 32) {
    return { ok: false, error: "args must contain 1..32 items." };
  }

  for (const arg of args) {
    if (typeof arg !== "string" || !arg || /[\r\n\0]/.test(arg)) {
      return { ok: false, error: "Sandbox arguments must be non-empty strings without CR, LF, or NUL." };
    }
  }

  let commandWord: string | null = null;
  let expectingConfigAction = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;

    // Check --flag=value form for path-escape flags
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && arg.startsWith("-")) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (PATH_ESCAPE_FLAGS.has(flag) && isUnsafePathFlagValue(val)) {
        return {
          ok: false,
          error: `Flag ${flag} cannot escape /workspace; use the cwd parameter instead.`,
        };
      }
      continue;
    }

    if (arg.startsWith("-C") && arg.length > 2 && isUnsafePathFlagValue(arg.slice(2))) {
      return {
        ok: false,
        error: "Flag -C cannot escape /workspace; use the cwd parameter instead.",
      };
    }

    if (PATH_ESCAPE_FLAGS.has(arg)) {
      const next = args[i + 1];
      if (next === undefined || isUnsafePathFlagValue(next)) {
        return {
          ok: false,
          error: `Flag ${arg} requires a relative path inside /workspace; use the cwd parameter instead.`,
        };
      }
      i += 1;
      continue;
    }

    if (VALUE_TAKING_FLAGS.has(arg)) {
      i += 1;
      continue;
    }

    if (arg.startsWith("-")) continue;

    const lower = arg.toLowerCase();
    if (commandWord === null) {
      commandWord = lower;
      if (BANNED_SUBCOMMANDS.has(lower)) {
        return {
          ok: false,
          error: `Subcommand "${arg}" is blocked in offline Muse Docker sandbox.`,
        };
      }
      if (lower === "config") {
        expectingConfigAction = true;
      }
      continue;
    }

    if (expectingConfigAction) {
      expectingConfigAction = false;
      if (BANNED_CONFIG_ACTIONS.has(lower)) {
        return {
          ok: false,
          error: `Subcommand "config ${arg}" is blocked in offline Muse Docker sandbox.`,
        };
      }
    }
  }

  return { ok: true };
}

function buildBashCasePattern(items: readonly string[]): string {
  return items.map((s) => shellQuote(s, false)).join("|");
}

function buildBashPrefixCheck(items: readonly string[]): string {
  return items.map((s) => `[[ "$base_lc" == ${shellQuote(s, false)}* ]]`).join(" || ");
}

function buildBashExtCheck(items: readonly string[]): string {
  return items.map((s) => `[[ "$base_lc" == *${shellQuote(s, false)} ]]`).join(" || ");
}

export function buildMuseSandboxDockerCommand(opts: {
  containerName: string;
  image: string;
  bin: "npm" | "pnpm";
  args: readonly string[];
  subCwd: string;
  timeoutSec: number;
}): string {
  const safeTimeout = Math.max(5, Math.min(MUSE_SANDBOX_MAX_TIMEOUT_SEC, Math.floor(opts.timeoutSec)));
  const qName = shellQuote(opts.containerName, false);
  const qImage = shellQuote(opts.image, false);
  const qSubCwd = shellQuote(opts.subCwd, false);
  const qCmdArgs = [opts.bin, ...opts.args].map((a) => shellQuote(a, false)).join(" ");

  const blockedDirPattern = buildBashCasePattern(BLOCKED_DIR_NAMES);
  const writeProtectedDirPattern = buildBashCasePattern(WRITE_PROTECTED_DIR_NAMES);
  const blockedFilePattern = buildBashCasePattern(BLOCKED_FILE_BASENAMES);
  const allowedEnvPattern = buildBashCasePattern(ALLOWED_ENV_TEMPLATES);
  const blockedPrefixCheck = buildBashPrefixCheck(BLOCKED_FILE_PREFIXES);
  const blockedExtCheck = buildBashExtCheck(BLOCKED_EXTENSIONS);

  return [
    "set -euo pipefail",
    `IMAGE=${qImage}`,
    `CNAME=${qName}`,
    `SUB_CWD=${qSubCwd}`,
    `if ! command -v docker >/dev/null 2>&1; then echo "Docker is not installed or unavailable on this node." >&2; exit 127; fi`,
    `if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then echo "Sandbox image '$IMAGE' not found. Build it from deploy/muse-sandbox.Dockerfile." >&2; exit 125; fi`,
    `REAL_PROJ="$(realpath -e -- "$PWD")"`,
    `WORKDIR_IN_CONTAINER="/workspace"`,
    `if [[ -n "$SUB_CWD" ]]; then`,
    `  TARGET_DIR="$(realpath -e -- "$REAL_PROJ/$SUB_CWD")"`,
    `  if [[ "$TARGET_DIR" != "$REAL_PROJ" && "$TARGET_DIR" != "$REAL_PROJ/"* ]]; then`,
    `    echo "Resolved cwd escapes project directory." >&2`,
    `    exit 2`,
    `  fi`,
    `  REL_CWD="\${TARGET_DIR#"$REAL_PROJ"}"`,
    `  WORKDIR_IN_CONTAINER="/workspace\${REL_CWD}"`,
    `fi`,
    `MASK_ARGS=()`,
    `MASK_COUNT=0`,
    `MASKED_DIRS=()`,
    `if [[ -d "$REAL_PROJ/node_modules/.pnpm" && ! -L "$REAL_PROJ/node_modules/.pnpm" ]]; then`,
    `  MASK_ARGS+=(-v "$REAL_PROJ/node_modules/.pnpm:/workspace/node_modules/.pnpm:ro")`,
    `  MASK_COUNT=$((MASK_COUNT + 1))`,
    `fi`,
    `is_under_masked_dir() {`,
    `  local check="$1"`,
    `  local md`,
    `  if (( \${#MASKED_DIRS[@]} == 0 )); then return 1; fi`,
    `  for md in "\${MASKED_DIRS[@]}"; do`,
    `    if [[ "$check" == "$md" || "$check" == "$md/"* ]]; then return 0; fi`,
    `  done`,
    `  return 1`,
    `}`,
    `is_protected_ci_dir() {`,
    `  local p="$1"`,
    `  case "$p" in`,
    `    .github/workflows|.github/actions|*/.github/workflows|*/.github/actions) return 0 ;;`,
    `    *) return 1 ;;`,
    `  esac`,
    `}`,
    `is_protected_deploy_file() {`,
    `  local p="$1"`,
    `  case "$p" in`,
    `    scripts/deploy*|*/scripts/deploy*) return 0 ;;`,
    `    *) return 1 ;;`,
    `  esac`,
    `}`,
    `is_sensitive_filename() {`,
    `  local base_lc="$1"`,
    `  if [[ "$base_lc" == ".env" ]]; then return 0; fi`,
    `  if [[ "$base_lc" == .env.* ]]; then`,
    `    case "$base_lc" in`,
    `      ${allowedEnvPattern}) ;;`,
    `      *) return 0 ;;`,
    `    esac`,
    `  fi`,
    `  case "$base_lc" in`,
    `    ${blockedFilePattern}|*kubeconfig*) return 0 ;;`,
    `  esac`,
    `  if [[ "$base_lc" == service-account*.json ]]; then return 0; fi`,
    `  if (${blockedPrefixCheck}); then return 0; fi`,
    `  if (${blockedExtCheck}); then return 0; fi`,
    `  return 1`,
    `}`,
    `while IFS= read -r -d '' entry; do`,
    `  [[ "$entry" == "$REAL_PROJ" ]] && continue`,
    `  rel="\${entry#"$REAL_PROJ/"}"`,
    `  if is_under_masked_dir "$rel"; then continue; fi`,
    `  rel_lc="\${rel,,}"`,
    `  base="\${rel##*/}"`,
    `  base_lc="\${base,,}"`,
    `  if [[ -L "$entry" ]]; then`,
    `    if [[ "$base_lc" == ".git" ]] || is_protected_ci_dir "$rel_lc" || is_protected_deploy_file "$rel_lc" || is_sensitive_filename "$base_lc"; then`,
    `      echo "Blocked sensitive or protected symlink in workspace: $rel" >&2`,
    `      exit 2`,
    `    fi`,
    `    case "$base_lc" in`,
    `      ${blockedDirPattern}|${writeProtectedDirPattern})`,
    `        echo "Blocked sensitive or protected symlink in workspace: $rel" >&2`,
    `        exit 2`,
    `        ;;`,
    `    esac`,
    `    continue`,
    `  elif [[ "$base_lc" == ".git" ]]; then`,
    `    case "$rel" in *:*) echo "Cannot safely mask .git path containing colon: $rel" >&2; exit 2 ;; esac`,
    `    MASK_COUNT=$((MASK_COUNT + 1))`,
    `    if (( MASK_COUNT > ${MUSE_SANDBOX_MAX_MASK_MOUNTS} )); then echo "Too many sensitive files to mask safely (>${MUSE_SANDBOX_MAX_MASK_MOUNTS})." >&2; exit 2; fi`,
    `    MASK_ARGS+=(-v "$entry:/workspace/$rel:ro")`,
    `    MASKED_DIRS+=("$rel")`,
    `  elif [[ -d "$entry" ]]; then`,
    `    case "$base_lc" in`,
    `      ${blockedDirPattern})`,
    `        case "$rel" in *,*) echo "Cannot safely mask directory containing comma: $rel" >&2; exit 2 ;; esac`,
    `        MASK_COUNT=$((MASK_COUNT + 1))`,
    `        if (( MASK_COUNT > ${MUSE_SANDBOX_MAX_MASK_MOUNTS} )); then echo "Too many sensitive files to mask safely (>${MUSE_SANDBOX_MAX_MASK_MOUNTS})." >&2; exit 2; fi`,
    `        MASK_ARGS+=(--mount "type=tmpfs,dst=/workspace/$rel,readonly,tmpfs-size=1m")`,
    `        MASKED_DIRS+=("$rel")`,
    `        ;;`,
    `      ${writeProtectedDirPattern})`,
    `        case "$rel" in *:*) echo "Cannot safely mask protected directory containing colon: $rel" >&2; exit 2 ;; esac`,
    `        MASK_COUNT=$((MASK_COUNT + 1))`,
    `        if (( MASK_COUNT > ${MUSE_SANDBOX_MAX_MASK_MOUNTS} )); then echo "Too many sensitive files to mask safely (>${MUSE_SANDBOX_MAX_MASK_MOUNTS})." >&2; exit 2; fi`,
    `        MASK_ARGS+=(-v "$entry:/workspace/$rel:ro")`,
    `        MASKED_DIRS+=("$rel")`,
    `        ;;`,
    `      *)`,
    `        if is_protected_ci_dir "$rel_lc"; then`,
    `          case "$rel" in *:*) echo "Cannot safely mask protected directory containing colon: $rel" >&2; exit 2 ;; esac`,
    `          MASK_COUNT=$((MASK_COUNT + 1))`,
    `          if (( MASK_COUNT > ${MUSE_SANDBOX_MAX_MASK_MOUNTS} )); then echo "Too many sensitive files to mask safely (>${MUSE_SANDBOX_MAX_MASK_MOUNTS})." >&2; exit 2; fi`,
    `          MASK_ARGS+=(-v "$entry:/workspace/$rel:ro")`,
    `          MASKED_DIRS+=("$rel")`,
    `        fi`,
    `        ;;`,
    `    esac`,
    `  elif [[ -f "$entry" ]]; then`,
    `    if is_sensitive_filename "$base_lc"; then`,
    `      case "$rel" in *:*) echo "Cannot safely mask file containing colon: $rel" >&2; exit 2 ;; esac`,
    `      MASK_COUNT=$((MASK_COUNT + 1))`,
    `      if (( MASK_COUNT > ${MUSE_SANDBOX_MAX_MASK_MOUNTS} )); then echo "Too many sensitive files to mask safely (>${MUSE_SANDBOX_MAX_MASK_MOUNTS})." >&2; exit 2; fi`,
    `      MASK_ARGS+=(-v "/dev/null:/workspace/$rel:ro")`,
    `    elif is_protected_deploy_file "$rel_lc"; then`,
    `      case "$rel" in *:*) echo "Cannot safely protect deploy file containing colon: $rel" >&2; exit 2 ;; esac`,
    `      MASK_COUNT=$((MASK_COUNT + 1))`,
    `      if (( MASK_COUNT > ${MUSE_SANDBOX_MAX_MASK_MOUNTS} )); then echo "Too many sensitive files to mask safely (>${MUSE_SANDBOX_MAX_MASK_MOUNTS})." >&2; exit 2; fi`,
    `      MASK_ARGS+=(-v "$entry:/workspace/$rel:ro")`,
    `    fi`,
    `  fi`,
    `done < <(find "$REAL_PROJ" -name node_modules -prune -o -name .git -prune -print0 -o -print0)`,
    `wait "$!" || { echo "Workspace security scan failed." >&2; exit 2; }`,
    `cleanup() { docker rm -f "$CNAME" >/dev/null 2>&1 || true; }`,
    `trap cleanup EXIT INT TERM`,
    `DOCKER_USER="$(id -u):$(id -g)"`,
    `if docker info --format '{{json .SecurityOptions}}' 2>/dev/null | grep -q 'name=rootless'; then`,
    `  DOCKER_USER="0:0"`,
    `fi`,
    `rc=0`,
    `timeout -k 5 ${safeTimeout} docker run --rm --init \\`,
    `  --name "$CNAME" \\`,
    `  --label "studio.muse.sandbox=1" \\`,
    `  --network=none \\`,
    `  --read-only \\`,
    `  --cap-drop=ALL \\`,
    `  --security-opt=no-new-privileges:true \\`,
    `  --pids-limit=256 \\`,
    `  --memory=2g \\`,
    `  --memory-swap=2g \\`,
    `  --cpus=2 \\`,
    `  --user "$DOCKER_USER" \\`,
    `  --tmpfs /tmp:rw,nosuid,nodev,size=512m \\`,
    `  -e HOME=/tmp \\`,
    `  -e XDG_CACHE_HOME=/tmp/.cache \\`,
    `  -e npm_config_cache=/tmp/.npm \\`,
    `  -e npm_config_manage_package_manager_versions=false \\`,
    `  -e PNPM_HOME=/tmp/.pnpm \\`,
    `  -e COREPACK_ENABLE_STRICT=0 \\`,
    `  -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \\`,
    `  -e COREPACK_ENABLE_NETWORK=0 \\`,
    `  -e NPM_CONFIG_UPDATE_NOTIFIER=false \\`,
    `  -e CI=true \\`,
    `  -v "$REAL_PROJ:/workspace:rw" \\`,
    `  \${MASK_ARGS[@]+"\${MASK_ARGS[@]}"} \\`,
    `  -w "$WORKDIR_IN_CONTAINER" \\`,
    `  "$IMAGE" \\`,
    `  ${qCmdArgs} || rc=$?`,
    `exit "$rc"`,
  ].join("\n");
}

export function formatMuseSandboxOutput(
  rawOutput: string,
  redactContext?: RedactContext,
): { output: string; truncated: boolean; redactedCount: number } {
  const redacted = redactMuseText(rawOutput ?? "", redactContext);
  const full = redacted.text;
  if (full.length <= MUSE_SANDBOX_MAX_OUTPUT_CHARS) {
    return {
      output: full,
      truncated: false,
      redactedCount: redacted.redactedCount,
    };
  }
  const headChars = 8_000;
  const tailChars = 15_000;
  const omitted = full.length - headChars - tailChars;
  return {
    output: `${full.slice(0, headChars)}\n...[truncated ${omitted} chars]...\n${full.slice(full.length - tailChars)}`,
    truncated: true,
    redactedCount: redacted.redactedCount,
  };
}
