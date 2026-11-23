#!/usr/bin/env bash
# K Studio — remote node connector (Linux/macOS).
# Outbound HTTPS WebSocket (/tunnel/ws) with automatic long-poll fallback (/tunnel/poll).
# Zero extra packages required for long-poll (bash + curl + coreutils); uses Node 22+
# native WebSocket automatically when available for multiplexed low-latency RPC.
# Usage: k-node.sh --url https://HOST [--token knc_...|knode_...] [--root DIR] [--transport auto|ws|poll]
#        k-node.sh --url https://HOST --root DIR --install-service [--token knc_...]
#        k-node.sh --uninstall-service
set -u

URL=""; TOKEN=""; ROOT="$(pwd)"; INSTALL_SERVICE=0; UNINSTALL_SERVICE=0; TRANSPORT="${K_TRANSPORT:-auto}"
while [ $# -gt 0 ]; do
  case "$1" in
    --url)
      [ $# -ge 2 ] || { echo "[k-node] missing value for --url" >&2; exit 2; }
      URL="$2"; shift 2;;
    --token)
      [ $# -ge 2 ] || { echo "[k-node] missing value for --token" >&2; exit 2; }
      TOKEN="$2"; shift 2;;
    --root)
      [ $# -ge 2 ] || { echo "[k-node] missing value for --root" >&2; exit 2; }
      ROOT="$2"; shift 2;;
    --transport)
      [ $# -ge 2 ] || { echo "[k-node] missing value for --transport" >&2; exit 2; }
      TRANSPORT="$2"; shift 2;;
    --install-service) INSTALL_SERVICE=1; shift;;
    --uninstall-service) UNINSTALL_SERVICE=1; shift;;
    *) echo "[k-node] unknown arg: $1" >&2; exit 2;;
  esac
done
URL="${URL%/}"
case "$TRANSPORT" in
  auto|ws|poll) ;;
  *) echo "[k-node] invalid --transport: $TRANSPORT (expected auto|ws|poll)" >&2; exit 2;;
esac

K_HOME="$HOME/.k-node"
CRED_FILE="$K_HOME/credential"
SCRIPT_COPY="$K_HOME/k-node.sh"
SERVICE_NAME="k-node"

POLL_HOST_B64="$(printf '%s' "$(hostname 2>/dev/null || echo unknown)" | base64 | tr -d '\n')"
POLL_PLATFORM="$(uname -s 2>/dev/null || echo unknown)"

xml_esc() {
  local s="$1" q="'"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//$q/&apos;}"
  printf '%s' "$s"
}

systemd_esc() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//%/%%}"
  printf '%s' "$s"
}

build_service_path() {
  local out="" seg="" seen=":" old_ifs="$IFS"
  local candidates="${PATH:-}:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  IFS=":"
  for seg in $candidates; do
    [ -n "$seg" ] || continue
    case "$seen" in
      *":$seg:"*) continue;;
    esac
    seen="${seen}${seg}:"
    out="${out:+$out:}$seg"
  done
  IFS="$old_ifs"
  printf '%s' "$out"
}

save_credential() {
  mkdir -p "$K_HOME" 2>/dev/null || return 1
  chmod 700 "$K_HOME" 2>/dev/null || true
  (
    umask 077
    printf '%s\n%s\n' "$1" "$2" > "$CRED_FILE"
  ) && chmod 600 "$CRED_FILE" 2>/dev/null
}

write_auth_cfg() {
  local tok="$1" cfg="$2"
  (
    umask 077
    local esc="${tok//\\/\\\\}"
    esc="${esc//\"/\\\"}"
    printf 'header = "Authorization: Bearer %s"\n' "$esc" > "$cfg"
  ) && chmod 600 "$cfg" 2>/dev/null
}

write_raw_token() {
  local tok="$1" tf="$2"
  (
    umask 077
    printf '%s' "$tok" > "$tf"
  ) && chmod 600 "$tf" 2>/dev/null
}

# Exchange a one-time connect token (knc_...) for a long-lived node token via
# POST /tunnel/bootstrap (never holds 25s). Updates TOKEN and persists CRED_FILE.
bootstrap_token() {
  local raw_tok="$1" btmp code newtoken
  btmp="$(mktemp -d "${TMPDIR:-/tmp}/k-node-boot.XXXXXX")" || return 1
  write_auth_cfg "$raw_tok" "$btmp/auth.cfg" || { rm -rf "$btmp"; return 1; }
  code="$(curl -sS -m 20 -X POST -K "$btmp/auth.cfg" \
    -H "X-K-Platform: $POLL_PLATFORM" \
    -H "X-K-Host: $POLL_HOST_B64" \
    -o "$btmp/body" -w '%{http_code}' \
    "$URL/tunnel/bootstrap" 2>"$btmp/err")"
  case "$code" in
    200)
      newtoken="$(sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$btmp/body" | head -1)"
      rm -rf "$btmp"
      if [ -z "$newtoken" ]; then
        echo "[k-node] bootstrap failed — server returned no credential" >&2
        return 1
      fi
      if save_credential "$URL" "$newtoken"; then
        echo "[k-node] credential persisted to $CRED_FILE"
      else
        echo "[k-node] warning: cannot persist credential to $CRED_FILE" >&2
      fi
      TOKEN="$newtoken"
      USED_SAVED=0
      return 0
      ;;
    301|302|307|308)
      rm -rf "$btmp"
      echo "[k-node] HTTP $code redirect — /tunnel is still behind Cloudflare Access." >&2
      echo "[k-node] Add a Bypass application for path 'tunnel' on this domain, then retry." >&2
      return 1
      ;;
    429)
      rm -rf "$btmp"
      echo "[k-node] bootstrap rate limited (HTTP 429) — wait a moment and retry." >&2
      return 1
      ;;
    401|403)
      rm -rf "$btmp"
      echo "[k-node] bootstrap rejected (HTTP $code) — token expired/consumed? Copy a fresh command." >&2
      return 1
      ;;
    *)
      local errline=""
      errline="$(head -1 "$btmp/err" 2>/dev/null)"
      rm -rf "$btmp"
      echo "[k-node] bootstrap failed (HTTP ${code:-0}${errline:+: $errline})" >&2
      return 1
      ;;
  esac
}

uninstall_service() {
  case "$(uname -s)" in
    Linux)
      systemctl --user disable --now "$SERVICE_NAME.service" 2>/dev/null
      rm -f "$HOME/.config/systemd/user/$SERVICE_NAME.service"
      systemctl --user daemon-reload 2>/dev/null
      ;;
    Darwin)
      local plist="$HOME/Library/LaunchAgents/id.vn.dounus.k-node.plist"
      launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || launchctl unload "$plist" 2>/dev/null
      rm -f "$plist"
      ;;
    *) echo "[k-node] unsupported OS for services" >&2; exit 2;;
  esac
  echo "[k-node] service removed (credential kept at $CRED_FILE)"
}

install_service() {
  [ -n "$URL" ] || { echo "[k-node] --url required" >&2; exit 2; }
  ROOT="$(cd "$ROOT" 2>/dev/null && pwd -P)" || { echo "[k-node] root dir not found" >&2; exit 2; }
  command -v curl >/dev/null 2>&1 || { echo "[k-node] curl is required" >&2; exit 2; }
  mkdir -p "$K_HOME" || exit 2
  chmod 700 "$K_HOME" 2>/dev/null || true

  curl -fsSL "$URL/tunnel/k-node.sh" -o "$SCRIPT_COPY" || { echo "[k-node] cannot download script copy" >&2; exit 2; }
  chmod 700 "$SCRIPT_COPY" 2>/dev/null

  USED_SAVED=0
  if [ -n "$TOKEN" ]; then
    bootstrap_token "$TOKEN" || exit 1
  else
    if ! [ -f "$CRED_FILE" ] || [ "$(sed -n 1p "$CRED_FILE")" != "$URL" ] || [ -z "$(sed -n 2p "$CRED_FILE")" ]; then
      echo "[k-node] no credential yet: run with --token (Copy a connect command in the studio)" >&2
      exit 2
    fi
  fi

  local svc_path
  svc_path="$(build_service_path)"

  case "$(uname -s)" in
    Linux)
      command -v systemctl >/dev/null 2>&1 || { echo "[k-node] systemctl not found" >&2; exit 2; }
      mkdir -p "$HOME/.config/systemd/user"
      cat > "$HOME/.config/systemd/user/$SERVICE_NAME.service" <<UNIT
[Unit]
Description=K Studio remote node tunnel
After=network-online.target
Wants=network-online.target

[Service]
Environment="PATH=$(systemd_esc "$svc_path")"
ExecStart=/bin/bash "%h/.k-node/k-node.sh" --url "$(systemd_esc "$URL")" --root "$(systemd_esc "$ROOT")"
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT
      systemctl --user daemon-reload || { echo "[k-node] no systemd user bus (headless/SSH session?) — run this from a logged-in desktop session" >&2; exit 2; }
      systemctl --user enable --now "$SERVICE_NAME.service" || { echo "[k-node] cannot start user service (no user systemd bus?)" >&2; exit 2; }
      systemctl --user restart "$SERVICE_NAME.service" 2>/dev/null || true
      loginctl enable-linger "$USER" 2>/dev/null || echo "[k-node] note: enable-linger failed — service starts at login, not boot"
      echo "[k-node] systemd user service installed + running: $SERVICE_NAME.service"
      echo "[k-node] logs: journalctl --user -u $SERVICE_NAME -f"
      ;;
    Darwin)
      local plist="$HOME/Library/LaunchAgents/id.vn.dounus.k-node.plist"
      mkdir -p "$HOME/Library/LaunchAgents"
      cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>id.vn.dounus.k-node</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(xml_esc "$SCRIPT_COPY")</string>
    <string>--url</string><string>$(xml_esc "$URL")</string>
    <string>--root</string><string>$(xml_esc "$ROOT")</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(xml_esc "$svc_path")</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$(xml_esc "$K_HOME")/k-node.log</string>
  <key>StandardErrorPath</key><string>$(xml_esc "$K_HOME")/k-node.log</string>
</dict>
</plist>
PLIST
      launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || launchctl unload "$plist" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null || launchctl load "$plist" || { echo "[k-node] launchctl load failed" >&2; exit 2; }
      echo "[k-node] launchd agent installed + running: id.vn.dounus.k-node"
      echo "[k-node] logs: tail -f $K_HOME/k-node.log"
      ;;
    *) echo "[k-node] unsupported OS" >&2; exit 2;;
  esac
  echo "[k-node] uninstall: bash $SCRIPT_COPY --uninstall-service"
  echo "[k-node] note: one credential per machine/URL — connecting a new node replaces the old one"
}

if [ "$UNINSTALL_SERVICE" = 1 ]; then uninstall_service; exit 0; fi
if [ "$INSTALL_SERVICE" = 1 ]; then install_service; exit 0; fi

if [ -z "$URL" ]; then
  echo "usage: k-node.sh --url https://HOST [--token knc_...|knode_...] [--root DIR] [--transport auto|ws|poll]" >&2
  exit 2
fi

USED_SAVED=0
if [ -n "$TOKEN" ]; then
  case "$TOKEN" in
    knc_*)
      bootstrap_token "$TOKEN" || exit 1
      ;;
  esac
elif [ -f "$CRED_FILE" ] && [ "$(sed -n 1p "$CRED_FILE")" = "$URL" ]; then
  TOKEN="$(sed -n 2p "$CRED_FILE")"
  [ -n "$TOKEN" ] && USED_SAVED=1
fi

if [ -z "$TOKEN" ]; then
  echo "[k-node] no token: Copy a connect command in the studio (or run once with --token)" >&2
  exit 2
fi
command -v curl >/dev/null 2>&1 || { echo "[k-node] curl is required" >&2; exit 2; }
ROOT="$(cd "$ROOT" 2>/dev/null && pwd -P)" || { echo "[k-node] root dir not found" >&2; exit 2; }
[ "$ROOT" = "/" ] || ROOT="${ROOT%/}"

if stat -c %Y . >/dev/null 2>&1; then STAT_GNU=1; else STAT_GNU=0; fi
if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then FIND_PRINTF=1; else FIND_PRINTF=0; fi
if printf '' | xargs -0 -r true >/dev/null 2>&1; then XARGS_R="-r"; else XARGS_R=""; fi
if command -v rg >/dev/null 2>&1; then HAS_RG=1; else HAS_RG=0; fi
if printf 'a\n' | grep -F -n --exclude-dir=node_modules 'a' >/dev/null 2>&1; then GREP_EXCLUDE=1; else GREP_EXCLUDE=0; fi
HAS_NODE_WS=0
if command -v node >/dev/null 2>&1 && node -e 'process.exit(typeof WebSocket==="function"?0:1)' >/dev/null 2>&1; then
  HAS_NODE_WS=1
fi

fsize() { if [ "$STAT_GNU" = 1 ]; then stat -c %s "$1" 2>/dev/null; else stat -f %z "$1" 2>/dev/null; fi; }
fmtime() { if [ "$STAT_GNU" = 1 ]; then stat -c %Y "$1" 2>/dev/null; else stat -f %m "$1" 2>/dev/null; fi; }
if printf 'YWI=' | base64 -d >/dev/null 2>&1; then
  b64d() { printf '%s' "$1" | base64 -d 2>/dev/null; }
elif printf 'YWI=' | base64 --decode >/dev/null 2>&1; then
  b64d() { printf '%s' "$1" | base64 --decode 2>/dev/null; }
else
  b64d() { printf '%s' "$1" | base64 -D 2>/dev/null; }
fi

# Lexical check + normalization into REL_NORM (rejects /, \, drive letters, ..).
safe_rel() {
  local p="$1" seg="" out="" old_ifs="$IFS"
  case "$p" in
    /*|*\\*) return 1;;
    [A-Za-z]:*) return 1;;
  esac
  case "/$p/" in
    */../*) return 1;;
  esac
  IFS="/"
  for seg in $p; do
    [ -n "$seg" ] || continue
    [ "$seg" = "." ] && continue
    [ "$seg" = ".." ] && { IFS="$old_ifs"; return 1; }
    out="${out:+$out/}$seg"
  done
  IFS="$old_ifs"
  REL_NORM="$out"
  return 0
}

canon_path() {
  local p="$1" dir="" base="" link=""
  if command -v realpath >/dev/null 2>&1; then
    realpath "$p" 2>/dev/null && return 0
  fi
  while [ -L "$p" ]; do
    link="$(readlink "$p" 2>/dev/null)" || return 1
    case "$link" in
      /*) p="$link";;
      *) p="$(dirname "$p")/$link";;
    esac
  done
  if [ -d "$p" ]; then
    (cd "$p" 2>/dev/null && pwd -P) && return 0
  fi
  dir="$(dirname "$p")"
  base="$(basename "$p")"
  dir="$(cd "$dir" 2>/dev/null && pwd -P)" || return 1
  printf '%s/%s\n' "${dir%/}" "$base"
}

resolve_inside_root() {
  local raw="$1" allow_root="$2"
  REL_NORM=""
  RESOLVED_PATH=""
  safe_rel "$raw" || return 1
  if [ -z "$REL_NORM" ]; then
    [ "$allow_root" = 1 ] || return 1
    RESOLVED_PATH="$ROOT"
    return 0
  fi

  local cand="${ROOT%/}/$REL_NORM" cur="" missing="" b="" real_cur=""
  cur="$cand"
  while [ "$cur" != "$ROOT" ] && [ ! -e "$cur" ] && [ ! -L "$cur" ]; do
    [ "$cur" = "/" ] && break
    b="$(basename "$cur")"
    missing="$b${missing:+/$missing}"
    cur="$(dirname "$cur")"
  done

  if [ -L "$cur" ] && [ ! -e "$cur" ]; then
    return 1
  fi

  real_cur="$(canon_path "$cur")" || return 1
  [ "$real_cur" = "/" ] || real_cur="${real_cur%/}"
  if [ "$ROOT" != "/" ]; then
    case "$real_cur" in
      "$ROOT"|"$ROOT"/*) ;;
      *) return 1;;
    esac
  fi

  RESOLVED_PATH="${real_cur%/}${missing:+/$missing}"
  [ -n "$RESOLVED_PATH" ] || RESOLVED_PATH="/"
  return 0
}

kill_tree() {
  local pid="$1" sig="$2" child=""
  if command -v pgrep >/dev/null 2>&1; then
    for child in $(pgrep -P "$pid" 2>/dev/null); do
      kill_tree "$child" "$sig"
    done
  elif command -v pkill >/dev/null 2>&1; then
    pkill -"$sig" -P "$pid" 2>/dev/null || true
  fi
  kill -"$sig" "$pid" 2>/dev/null || true
}

TMP="$(mktemp -d "${TMPDIR:-/tmp}/k-node.XXXXXX")" || exit 2
AUTH_CFG="$TMP/auth.cfg"
RAW_TOK_FILE="$TMP/token.raw"
write_auth_cfg "$TOKEN" "$AUTH_CFG" || { rm -rf "$TMP"; exit 2; }
write_raw_token "$TOKEN" "$RAW_TOK_FILE" || { rm -rf "$TMP"; exit 2; }

WS_ACTIVE_PID=""
cleanup() {
  local jp="" ws_pid=""
  if [ -f "$TMP/ws.pid" ]; then
    ws_pid="$(cat "$TMP/ws.pid" 2>/dev/null || true)"
    [ -n "$ws_pid" ] && kill_tree "$ws_pid" TERM
  fi
  for jp in $(jobs -p 2>/dev/null); do
    kill_tree "$jp" TERM
  done
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

hdr() { grep -i "^$1:" "$TMP/hdr" 2>/dev/null | head -1 | sed 's/^[^:]*:[[:space:]]*//' | tr -d '\r'; }

post_result() {
  local id="$1" st="$2" ex="$3" mt="$4" outfile="$5"
  local attempt=1 code="" resfile="" ws_pid=""
  if [ -f "$TMP/ws.pid" ]; then
    ws_pid="$(cat "$TMP/ws.pid" 2>/dev/null)"
    if [ -n "$ws_pid" ] && kill -0 "$ws_pid" 2>/dev/null; then
      resfile="$TMP/ws-res-${id}.out"
      if cp -f "$outfile" "$resfile" 2>/dev/null; then
        if printf 'RES|%s|%s|%s|%s|%s\n' "$id" "$st" "$ex" "$mt" "$resfile" >&3 2>/dev/null; then
          return 0
        fi
        rm -f "$resfile" 2>/dev/null
      fi
    fi
  fi

  set -- -H "X-K-Id: $id" -H "X-K-Status: $st"
  [ -n "$ex" ] && set -- "$@" -H "X-K-Exit: $ex"
  [ -n "$mt" ] && set -- "$@" -H "X-K-Mtime: $mt"
  while [ "$attempt" -le 3 ]; do
    code="$(curl -sS -m 60 -o /dev/null -w '%{http_code}' \
      -K "$AUTH_CFG" "$@" \
      --data-binary @"$outfile" "$URL/tunnel/result" 2>/dev/null)"
    case "$code" in
      2??) return 0;;
      400|401|403|404|413) return 1;;
    esac
    [ "$attempt" -lt 3 ] && sleep "$attempt"
    attempt=$((attempt + 1))
  done
  return 1
}

run_exec_job() {
  local id="$1" wd="$2" jdir="$3" tsec="$4" cmd_pid="" wd_pid="" drain_pid="" exitcode="" outsz="" dw=0
  if ! mkfifo "$jdir/pipe" 2>/dev/null; then
    printf 'failed to create exec pipe\n' > "$jdir/out"
    post_result "$id" "error" "" "" "$jdir/out" || true
    rm -rf "$jdir"
    return
  fi
  (
    exec < "$jdir/pipe"
    head -c 1048577 > "$jdir/out"
    cat > /dev/null
  ) &
  drain_pid=$!
  (
    exec > "$jdir/pipe" 2>&1
    cd "$wd" && exec bash "$jdir/body"
  ) < /dev/null &
  cmd_pid=$!
  printf '%s\n' "$cmd_pid" > "$jdir/pid"
  if [ -f "$jdir/cancelled" ]; then
    kill_tree "$cmd_pid" TERM
  fi
  (
    sleep "$tsec"
    if kill -0 "$cmd_pid" 2>/dev/null; then
      : > "$jdir/timedout"
      kill_tree "$cmd_pid" TERM
      sleep 1
      kill_tree "$cmd_pid" KILL
    fi
  ) &
  wd_pid=$!

  wait "$cmd_pid" 2>/dev/null
  exitcode=$?
  kill_tree "$wd_pid" TERM
  wait "$wd_pid" 2>/dev/null || true

  if kill -0 "$drain_pid" 2>/dev/null; then
    dw=0
    while [ "$dw" -lt 10 ] && kill -0 "$drain_pid" 2>/dev/null; do
      sleep 0.1 2>/dev/null || sleep 1
      dw=$((dw + 1))
    done
    kill_tree "$drain_pid" TERM
  fi
  wait "$drain_pid" 2>/dev/null || true

  outsz="$(fsize "$jdir/out")"
  if [ "${outsz:-0}" -gt 1048576 ]; then
    head -c 1048576 "$jdir/out" > "$jdir/out2" && mv "$jdir/out2" "$jdir/out"
    printf '\n[k-node] output truncated at 1MB\n' >> "$jdir/out"
  fi
  if [ -f "$jdir/cancelled" ]; then
    exitcode=130
    printf '\n[k-node] command cancelled\n' >> "$jdir/out"
  elif [ -f "$jdir/timedout" ]; then
    exitcode=124
    printf '\n[k-node] command timed out after %ss\n' "$tsec" >> "$jdir/out"
  fi
  echo "[k-node] $(date +%H:%M:%S) exec . (exit=$exitcode)"
  post_result "$id" "ok" "$exitcode" "" "$jdir/out" || echo "[k-node] failed to post result for exec"
  rm -rf "$jdir"
}

run_glob_op() {
  local dir="$1" pat="$2" out_file="$3"
  local mode="rel" sub="$pat" count=0 rel=""
  case "$pat" in
    */*)
      case "$pat" in
        \*\*/?*)
          sub="${pat#**/}"
          case "$sub" in
            */*) mode="anypath";;
            *) mode="base";;
          esac
          ;;
        *) mode="rel"; sub="$pat";;
      esac
      ;;
    *) mode="base"; sub="$pat";;
  esac
  # Collapse ** segments to * for shell case matching.
  while :; do
    case "$sub" in
      *\*\*/*) sub="${sub%%\*\*/*}*${sub#*\*\*/}";;
      *\*\**) sub="${sub%%\*\**}*${sub#*\*\*}";;
      *) break;;
    esac
  done

  : > "$out_file"
  ( cd "$dir" && find . -mindepth 1 \
      \( -name node_modules -o -name .git -o -name dist -o -name .pnpm-store \
         -o -name .next -o -name .turbo -o -name coverage \) -prune \
      -o -type f -print 2>/dev/null ) | while IFS= read -r rel; do
    rel="${rel#./}"
    [ -n "$rel" ] || continue
    case "$mode" in
      base)
        case "${rel##*/}" in
          $sub) printf '%s\n' "$rel"; count=$((count + 1));;
        esac
        ;;
      anypath)
        case "/$rel" in
          */$sub) printf '%s\n' "$rel"; count=$((count + 1));;
        esac
        ;;
      rel)
        case "$rel" in
          $sub) printf '%s\n' "$rel"; count=$((count + 1));;
        esac
        ;;
    esac
    [ "$count" -ge 500 ] && break
  done > "$out_file"
}

run_grep_op() {
  local target="$1" spec="$2" pat="$3" out_file="$4"
  local cs="0" rx="0" maxn="100" uglob="" old_ifs="$IFS"
  IFS=":"
  set -f
  # shellcheck disable=SC2086
  set -- $spec
  set +f
  IFS="$old_ifs"
  cs="${1:-0}"; rx="${2:-0}"; maxn="${3:-100}"; uglob="${4:-}"
  case "$maxn" in
    ''|*[!0-9]*) maxn=100;;
    *)
      [ "$maxn" -lt 1 ] && maxn=1
      [ "$maxn" -gt 200 ] && maxn=200
      ;;
  esac

  : > "$out_file"
  if [ -d "$target" ]; then
    if [ "$HAS_RG" = 1 ]; then
      set -- --no-heading --line-number --with-filename --color=never --max-filesize=2M --max-columns=500 --max-columns-preview
      [ "$rx" = 1 ] || set -- "$@" -F
      [ "$cs" = 1 ] || set -- "$@" -i
      set -- "$@" -g '!node_modules/**' -g '!.git/**' -g '!dist/**' -g '!.pnpm-store/**' -g '!.next/**' -g '!.turbo/**' -g '!coverage/**'
      [ -n "$uglob" ] && set -- "$@" -g "$uglob"
      ( cd "$target" && rg "$@" -- "$pat" . 2>/dev/null ) | head -n "$maxn" | sed 's|^\./||' > "$out_file"
    elif [ "$GREP_EXCLUDE" = 1 ]; then
      set -- -rnI
      [ "$rx" = 1 ] || set -- "$@" -F
      [ "$cs" = 1 ] || set -- "$@" -i
      set -- "$@" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=.pnpm-store --exclude-dir=.next --exclude-dir=.turbo --exclude-dir=coverage
      [ -n "$uglob" ] && set -- "$@" --include="$uglob"
      ( cd "$target" && grep "$@" -- "$pat" . 2>/dev/null ) | head -n "$maxn" | cut -c 1-520 | sed 's|^\./||' > "$out_file"
    else
      set -- -nIH
      [ "$rx" = 1 ] || set -- "$@" -F
      [ "$cs" = 1 ] || set -- "$@" -i
      ( cd "$target" && find . -mindepth 1 \
          \( -name node_modules -o -name .git -o -name dist -o -name .pnpm-store \
             -o -name .next -o -name .turbo -o -name coverage \) -prune \
          -o -type f -exec grep "$@" -- "$pat" {} + 2>/dev/null ) | head -n "$maxn" | cut -c 1-520 | sed 's|^\./||' > "$out_file"
    fi
  elif [ -f "$target" ]; then
    local fdir fbase
    fdir="$(dirname "$target")"
    fbase="$(basename "$target")"
    if [ "$HAS_RG" = 1 ]; then
      set -- --no-heading --line-number --with-filename --color=never --max-filesize=2M --max-columns=500 --max-columns-preview
      [ "$rx" = 1 ] || set -- "$@" -F
      [ "$cs" = 1 ] || set -- "$@" -i
      ( cd "$fdir" && rg "$@" -- "$pat" "$fbase" 2>/dev/null ) | head -n "$maxn" > "$out_file"
    else
      set -- -nIH
      [ "$rx" = 1 ] || set -- "$@" -F
      [ "$cs" = 1 ] || set -- "$@" -i
      ( cd "$fdir" && grep "$@" -- "$pat" "$fbase" 2>/dev/null ) | head -n "$maxn" | cut -c 1-520 > "$out_file"
    fi
  fi
}

handle_cmd() {
  local id="$1" op="$2" p="$3" cwdrel="$4" timeout_raw="$5" body_file="$6"
  local status="ok" exitcode="" mtime="" active_jobs=0 jd="" jdir="" wd=""
  local target="" parent_dir="" wtmp="" del_path="" cpid="" d="" s="" t="" m="" name=""
  local tsec=120 gpat="" pat=""

  [ -n "$id" ] || return 0

  if [ "$op" = "cancel" ]; then
    case "$p" in
      *[!A-Za-z0-9_-]*|"") return 0;;
    esac
    if [ -d "$TMP/job-$p" ]; then
      : > "$TMP/job-$p/cancelled"
      if [ -f "$TMP/job-$p/pid" ]; then
        cpid="$(cat "$TMP/job-$p/pid" 2>/dev/null)"
        if [ -n "$cpid" ]; then
          kill_tree "$cpid" TERM
          ( sleep 1; kill_tree "$cpid" KILL ) &
        fi
      fi
    fi
    return 0
  fi

  if [ "$op" = "exec" ]; then
    case "$id" in
      *[!A-Za-z0-9_-]*|"") return 0;;
    esac
    if ! resolve_inside_root "$cwdrel" 1; then
      printf 'path rejected (must stay inside node root)\n' > "$TMP/out"
      post_result "$id" "error" "" "" "$TMP/out" || echo "[k-node] failed to post result for exec"
      return 0
    fi
    wd="$RESOLVED_PATH"
    if [ ! -d "$wd" ]; then
      printf 'cwd not a directory: %s\n' "${cwdrel:-/}" > "$TMP/out"
      post_result "$id" "error" "" "" "$TMP/out" || echo "[k-node] failed to post result for exec"
      return 0
    fi
    case "$timeout_raw" in
      ''|*[!0-9]*) ;;
      *)
        tsec="$timeout_raw"
        [ "$tsec" -lt 5 ] && tsec=5
        [ "$tsec" -gt 300 ] && tsec=300
        ;;
    esac

    while :; do
      active_jobs=0
      for jd in "$TMP"/job-*; do
        [ -d "$jd" ] && active_jobs=$((active_jobs + 1))
      done
      [ "$active_jobs" -lt 4 ] && break
      sleep 0.2 2>/dev/null || sleep 1
    done

    jdir="$TMP/job-$id"
    mkdir -p "$jdir" && cp -f "$body_file" "$jdir/body" && {
      run_exec_job "$id" "$wd" "$jdir" "$tsec" &
    } || {
      rm -rf "$jdir"
      printf 'failed to schedule exec job\n' > "$TMP/out"
      post_result "$id" "error" "" "" "$TMP/out" || true
    }
    return 0
  fi

  : > "$TMP/out"

  case "$op" in
    list)
      if ! resolve_inside_root "$p" 1; then
        status="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
      elif [ -d "$RESOLVED_PATH" ]; then
        d="$RESOLVED_PATH"
        for f in "$d"/* "$d"/.[!.]* "$d"/..?*; do
          [ -e "$f" ] || continue
          name="${f##*/}"
          case "$name" in *$'\t'*|*$'\n'*) continue;; esac
          if [ -d "$f" ]; then t="d"; s=0; else t="f"; s="$(fsize "$f")"; fi
          m="$(fmtime "$f")"
          printf '%s\t%s\t%s\t%s\n' "$t" "${s:-0}" "${m:-0}" "$name" >> "$TMP/out"
        done
      else
        status="error"; echo "not a directory: ${p:-/}" > "$TMP/out"
      fi
      ;;
    read)
      if ! resolve_inside_root "$p" 0; then
        status="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
      elif [ -f "$RESOLVED_PATH" ]; then
        s="$(fsize "$RESOLVED_PATH")"
        if [ "${s:-0}" -gt 4194304 ]; then
          status="error"; echo "file too large (>4MB): $p" > "$TMP/out"
        else
          mtime="$(fmtime "$RESOLVED_PATH")"
          cat "$RESOLVED_PATH" > "$TMP/out" 2>/dev/null || { status="error"; echo "cannot read: $p" > "$TMP/out"; }
        fi
      else
        status="error"; echo "not a file: $p" > "$TMP/out"
      fi
      ;;
    write)
      if ! resolve_inside_root "$p" 0; then
        status="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
      else
        target="$RESOLVED_PATH"
        parent_dir="$(dirname "$target")"
        if mkdir -p "$parent_dir" 2>/dev/null; then
          wtmp="$(mktemp "$parent_dir/.knode.tmp.XXXXXX" 2>/dev/null)"
          if [ -n "$wtmp" ] && cat "$body_file" > "$wtmp" 2>/dev/null && mv -f "$wtmp" "$target" 2>/dev/null; then
            :
          else
            [ -n "$wtmp" ] && rm -f "$wtmp" 2>/dev/null
            cat "$body_file" > "$target" 2>/dev/null || { status="error"; echo "cannot write: $p" > "$TMP/out"; }
          fi
        else
          status="error"; echo "cannot write: $p" > "$TMP/out"
        fi
      fi
      ;;
    mkdir)
      if ! resolve_inside_root "$p" 0; then
        status="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
      else
        mkdir -p "$RESOLVED_PATH" 2>/dev/null || { status="error"; echo "cannot mkdir: $p" > "$TMP/out"; }
      fi
      ;;
    delete)
      if ! resolve_inside_root "$p" 0; then
        status="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
      else
        del_path="${ROOT%/}/$REL_NORM"
        if [ -e "$del_path" ] || [ -L "$del_path" ]; then
          rm -rf -- "$del_path" 2>/dev/null || { status="error"; echo "cannot delete: $p" > "$TMP/out"; }
        else
          status="error"; echo "nothing to delete: $p" > "$TMP/out"
        fi
      fi
      ;;
    tree)
      if ! resolve_inside_root "$p" 1; then
        status="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
      elif [ -d "$RESOLVED_PATH" ]; then
        d="$RESOLVED_PATH"
        if [ "$FIND_PRINTF" = 1 ]; then
          ( cd "$d" && find . -mindepth 1 -maxdepth 4 \
              \( -name node_modules -o -name .git -o -name dist -o -name .pnpm-store \
                 -o -name .next -o -name .turbo -o -name coverage \) -prune \
              -o -printf '%y\t%s\t%P\n' 2>/dev/null ) | while IFS=$'\t' read -r ft sz rel; do
            [ -n "$rel" ] || continue
            case "$rel" in *$'\n'*) continue;; esac
            if [ "$ft" = "d" ]; then t="d"; s=0; else t="f"; s="$sz"; fi
            printf '%s\t%s\t%s\n' "$t" "${s:-0}" "$rel"
          done > "$TMP/out"
        elif [ "$STAT_GNU" = 0 ]; then
          ( cd "$d" && find . -mindepth 1 -maxdepth 4 \
              \( -name node_modules -o -name .git -o -name dist -o -name .pnpm-store \
                 -o -name .next -o -name .turbo -o -name coverage \) -prune \
              -o -print0 2>/dev/null | xargs -0 stat -f $'%HT\t%z\t%N' 2>/dev/null ) | while IFS=$'\t' read -r ft sz rel; do
            rel="${rel#./}"
            [ -n "$rel" ] || continue
            case "$rel" in *$'\n'*) continue;; esac
            if [ "$ft" = "Directory" ]; then t="d"; s=0; else t="f"; s="$sz"; fi
            printf '%s\t%s\t%s\n' "$t" "${s:-0}" "$rel"
          done > "$TMP/out"
        else
          ( cd "$d" && find . -mindepth 1 -maxdepth 4 \
              \( -name node_modules -o -name .git -o -name dist -o -name .pnpm-store \
                 -o -name .next -o -name .turbo -o -name coverage \) -prune \
              -o -print0 2>/dev/null | xargs -0 $XARGS_R stat -c $'%F\t%s\t%n' 2>/dev/null ) | while IFS=$'\t' read -r ft sz rel; do
            rel="${rel#./}"
            [ -n "$rel" ] || continue
            case "$rel" in *$'\n'*) continue;; esac
            case "$ft" in
              [Dd]irectory*) t="d"; s=0;;
              *) t="f"; s="$sz";;
            esac
            printf '%s\t%s\t%s\n' "$t" "${s:-0}" "$rel"
          done > "$TMP/out"
        fi
      else
        status="error"; echo "not a directory: ${p:-/}" > "$TMP/out"
      fi
      ;;
    glob)
      pat="$(tr -d '\r' < "$body_file" | head -n 1)"
      if ! resolve_inside_root "$p" 1; then
        status="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
      elif [ -z "$pat" ]; then
        status="error"; echo "missing glob pattern" > "$TMP/out"
      elif [ -d "$RESOLVED_PATH" ]; then
        run_glob_op "$RESOLVED_PATH" "$pat" "$TMP/out"
      else
        status="error"; echo "not a directory: ${p:-/}" > "$TMP/out"
      fi
      ;;
    grep)
      gpat="$(cat "$body_file" 2>/dev/null)"
      if ! resolve_inside_root "$p" 1; then
        status="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
      elif [ -z "$gpat" ]; then
        status="error"; echo "missing grep pattern" > "$TMP/out"
      elif [ -e "$RESOLVED_PATH" ]; then
        run_grep_op "$RESOLVED_PATH" "$cwdrel" "$gpat" "$TMP/out"
      else
        status="error"; echo "path not found: ${p:-/}" > "$TMP/out"
      fi
      ;;
    *)
      status="error"; echo "unknown op: $op" > "$TMP/out"
      ;;
  esac

  echo "[k-node] $(date +%H:%M:%S) $op ${p:-.}"
  post_result "$id" "$status" "$exitcode" "$mtime" "$TMP/out" || echo "[k-node] failed to post result for $op"
}

run_ws_session() {
  local ws_url="" ws_rc=10 tag="" f1="" f2="" f3="" f4="" f5="" f6="" line=""
  local cmd_p="" cmd_cwd="" ws_pid=""
  case "$URL" in
    https://*) ws_url="wss://${URL#https://}";;
    http://*) ws_url="ws://${URL#http://}";;
    *) return 10;;
  esac

  rm -f "$TMP/ws-tx" "$TMP/ws-rx" "$TMP/ws.pid"
  mkfifo "$TMP/ws-tx" "$TMP/ws-rx" || return 10
  exec 3<>"$TMP/ws-tx"
  exec 4<>"$TMP/ws-rx"

  K_WS_URL="${ws_url}/tunnel/ws" \
  K_TOK_FILE="$RAW_TOK_FILE" \
  K_PLATFORM="$POLL_PLATFORM" \
  K_HOST_B64="$POLL_HOST_B64" \
  K_TMP="$TMP" \
  K_TX="$TMP/ws-tx" \
  K_RX="$TMP/ws-rx" \
  node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const { K_WS_URL, K_TOK_FILE, K_PLATFORM, K_HOST_B64, K_TMP, K_TX, K_RX } = process.env;
const parentPid = process.ppid;
const tok = fs.readFileSync(K_TOK_FILE, "utf8").trim();
const rxFd = fs.openSync(K_RX, "w");
const txStream = fs.createReadStream(K_TX);
const writeRx = (line) => { try { fs.writeSync(rxFd, line); } catch {} };
let opened = false;
let exited = false;
const done = (rc) => {
  if (exited) return;
  exited = true;
  writeRx(`EXIT|${rc}\n`);
  try { fs.closeSync(rxFd); } catch {}
  process.exit(0);
};
const ws = new WebSocket(K_WS_URL, {
  headers: {
    Authorization: `Bearer ${tok}`,
    "X-K-Platform": K_PLATFORM || "unknown",
    "X-K-Host": K_HOST_B64 || "",
  },
});
const rl = readline.createInterface({ input: txStream, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line) return;
  const parts = line.split("|");
  if (parts[0] === "QUIT") { try { ws.close(1000, "bye"); } catch {} done(0); return; }
  if (parts[0] !== "RES" || parts.length < 6) return;
  const [, id, st, exStr, mtStr, resFile] = parts;
  let b64 = "";
  try { b64 = fs.readFileSync(resFile).toString("base64"); } catch {}
  try { fs.unlinkSync(resFile); } catch {}
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: "result",
      id,
      ok: st === "ok",
      exitCode: exStr !== "" ? Number(exStr) : null,
      mtimeMs: mtStr !== "" ? Number(mtStr) : null,
      body: b64,
    }));
  }
});
ws.onopen = () => { opened = true; writeRx("READY\n"); };
ws.onmessage = (ev) => {
  try {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === "pong") return;
    if (msg.type === "cmd" && msg.id && /^[A-Za-z0-9_-]+$/.test(msg.id)) {
      const bf = path.join(K_TMP, `ws-body-${msg.id}`);
      fs.writeFileSync(bf, msg.body ? Buffer.from(msg.body, "base64") : Buffer.alloc(0));
      const pb = Buffer.from(String(msg.path || ""), "utf8").toString("base64");
      const cb = Buffer.from(String(msg.cwd || ""), "utf8").toString("base64");
      const ts = Number(msg.timeoutSec) || 120;
      writeRx(`CMD|${msg.id}|${msg.op || ""}|${ts}|${pb}|${cb}|${bf}\n`);
    }
  } catch {}
};
ws.onerror = () => {};
ws.onclose = (ev) => {
  if (ev.code === 4001) return done(41);
  if (ev.code === 4009) return done(49);
  return done(opened ? 20 : 10);
};
setInterval(() => {
  if (ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify({ type: "ping" })); } catch {}
  }
}, 20000).unref();
setInterval(() => {
  if (process.ppid !== parentPid) {
    try { ws.close(1000, "parent-gone"); } catch {}
    process.exit(0);
  }
}, 1000).unref();
process.on("SIGTERM", () => { try { ws.close(1000, "sigterm"); } catch {} done(0); });
' &
  ws_pid=$!
  printf '%s\n' "$ws_pid" > "$TMP/ws.pid"

  while :; do
    if ! IFS='|' read -r -t 1 tag f1 f2 f3 f4 f5 f6 <&4; then
      kill -0 "$ws_pid" 2>/dev/null && continue || break
    fi
    case "$tag" in
      READY)
        echo "[k-node] connected OK (ws)"
        ;;
      CMD)
        cmd_p="$(b64d "$f4")"
        cmd_cwd="$(b64d "$f5")"
        handle_cmd "$f1" "$f2" "$cmd_p" "$cmd_cwd" "$f3" "$f6"
        rm -f "$f6" 2>/dev/null
        ;;
      EXIT)
        ws_rc="${f1:-10}"
        break
        ;;
    esac
  done

  rm -f "$TMP/ws.pid"
  printf 'QUIT\n' >&3 2>/dev/null || true
  exec 3>&- 4>&-
  wait "$ws_pid" 2>/dev/null || true
  rm -f "$TMP/ws-tx" "$TMP/ws-rx"
  return "$ws_rc"
}

echo "[k-node] root=$ROOT"
echo "[k-node] connecting to $URL (transport=$TRANSPORT) ..."

if [ "$TRANSPORT" != "poll" ] && [ "$HAS_NODE_WS" = 1 ]; then
  while :; do
    run_ws_session
    ws_status=$?
    case "$ws_status" in
      41)
        if [ "$USED_SAVED" = 1 ]; then
          rm -f "$CRED_FILE"
          echo "[k-node] saved credential rejected (WS 4001) — removed. Copy a fresh connect command and run again." >&2
        else
          echo "[k-node] auth rejected (WS 4001) — token revoked/invalid? Copy a fresh command." >&2
        fi
        exit 1;;
      49)
        echo "[k-node] superseded by another connection on this node — backing off 15s (stop duplicate client)" >&2
        sleep 15
        continue;;
      20)
        echo "[k-node] WS connection dropped, reconnecting..."
        sleep 2
        continue;;
      10)
        if [ "$TRANSPORT" = "ws" ]; then
          echo "[k-node] WS connection failed, retrying..."
          sleep 3
          continue
        fi
        echo "[k-node] WS unavailable — falling back to HTTP long-poll"
        break;;
      *)
        sleep 2
        continue;;
    esac
  done
elif [ "$TRANSPORT" = "ws" ]; then
  echo "[k-node] --transport ws requires Node with native WebSocket" >&2
  exit 2
fi

CONNECTED=0
while :; do
  CODE=$(curl -sS -m 40 -o "$TMP/body" -D "$TMP/hdr" -w '%{http_code}' \
    -K "$AUTH_CFG" \
    -H "X-K-Platform: $POLL_PLATFORM" \
    -H "X-K-Host: $POLL_HOST_B64" \
    "$URL/tunnel/poll" 2>"$TMP/curlerr")
  if [ -z "$CODE" ] || [ "$CODE" = "000" ]; then
    [ "$CONNECTED" = 1 ] && echo "[k-node] connection lost, retrying... ($(head -1 "$TMP/curlerr" 2>/dev/null))"
    CONNECTED=0
    sleep 2
    continue
  fi
  case "$CODE" in
    200|204)
      if [ "$CONNECTED" = 0 ]; then echo "[k-node] connected OK"; CONNECTED=1; fi
      [ "$CODE" = 204 ] && continue
      ;;
    401|403)
      if [ "$USED_SAVED" = 1 ]; then
        rm -f "$CRED_FILE"
        echo "[k-node] saved credential rejected (HTTP $CODE) — removed. Copy a fresh connect command and run again." >&2
      else
        echo "[k-node] auth rejected (HTTP $CODE) — token revoked/invalid? Copy a fresh command." >&2
      fi
      exit 1;;
    409)
      echo "[k-node] superseded by another connection on this node — backing off 15s (stop duplicate client)" >&2
      CONNECTED=0
      sleep 15
      continue;;
    429)
      echo "[k-node] rate limited (HTTP 429) — backing off 15s" >&2
      CONNECTED=0
      sleep 15
      continue;;
    301|302|307|308)
      echo "[k-node] HTTP $CODE redirect — /tunnel is still behind Cloudflare Access." >&2
      echo "[k-node] Add a Bypass application for path 'tunnel' on this domain, then retry." >&2
      exit 1;;
    *) sleep 3; continue;;
  esac

  ID="$(hdr X-K-Id)"
  OP="$(hdr X-K-Op)"
  P="$(b64d "$(hdr X-K-Path)")"
  CWDREL="$(b64d "$(hdr X-K-Cwd)")"
  TIMEOUT_RAW="$(hdr X-K-Timeout)"
  handle_cmd "$ID" "$OP" "$P" "$CWDREL" "$TIMEOUT_RAW" "$TMP/body"
done
