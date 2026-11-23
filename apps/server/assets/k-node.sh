#!/usr/bin/env bash
# K Studio — remote node connector (Linux/macOS).
# Outbound HTTPS long-poll only: no inbound ports, no extra packages (bash + curl + coreutils).
# Usage: k-node.sh --url https://HOST [--token knode_...] [--root DIR]
#        k-node.sh --url https://HOST --root DIR --install-service [--token knode_...]
#        k-node.sh --uninstall-service
# First connect bootstraps with a one-time --token; the long-lived credential
# is then persisted to ~/.k-node/credential (0600) and reused on later runs,
# so the OS service can restart without a fresh token from the UI.
set -u

URL=""; TOKEN=""; ROOT="$(pwd)"; INSTALL_SERVICE=0; UNINSTALL_SERVICE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --url)   URL="${2:-}"; shift 2;;
    --token) TOKEN="${2:-}"; shift 2;;
    --root)  ROOT="${2:-}"; shift 2;;
    --install-service) INSTALL_SERVICE=1; shift;;
    --uninstall-service) UNINSTALL_SERVICE=1; shift;;
    *) echo "[k-node] unknown arg: $1" >&2; exit 2;;
  esac
done
URL="${URL%/}"

K_HOME="$HOME/.k-node"
CRED_FILE="$K_HOME/credential"
SCRIPT_COPY="$K_HOME/k-node.sh"
SERVICE_NAME="k-node"

save_credential() {
  mkdir -p "$K_HOME" 2>/dev/null || return 1
  printf '%s\n%s\n' "$1" "$2" > "$CRED_FILE" && chmod 600 "$CRED_FILE" 2>/dev/null
}

uninstall_service() {
  case "$(uname -s)" in
    Linux)
      systemctl --user disable --now "$SERVICE_NAME.service" 2>/dev/null
      rm -f "$HOME/.config/systemd/user/$SERVICE_NAME.service"
      systemctl --user daemon-reload 2>/dev/null
      ;;
    Darwin)
      launchctl unload "$HOME/Library/LaunchAgents/id.vn.dounus.k-node.plist" 2>/dev/null
      rm -f "$HOME/Library/LaunchAgents/id.vn.dounus.k-node.plist"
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
  # The service runs a local copy of this script (refreshed on each install).
  curl -fsSL "$URL/tunnel/k-node.sh" -o "$SCRIPT_COPY" || { echo "[k-node] cannot download script copy" >&2; exit 2; }
  chmod 700 "$SCRIPT_COPY" 2>/dev/null

  # Need a persisted credential; bootstrap once with --token if missing.
  local have_cred=0
  if [ -f "$CRED_FILE" ] && [ "$(sed -n 1p "$CRED_FILE")" = "$URL" ] && [ -n "$(sed -n 2p "$CRED_FILE")" ]; then
    have_cred=1
  fi
  if [ "$have_cred" = 0 ]; then
    [ -n "$TOKEN" ] || { echo "[k-node] no credential yet: run the connect command once, or pass --token" >&2; exit 2; }
    local hdr newtoken code
    hdr="$(curl -sS -m 40 -D - -o /dev/null -H "Authorization: Bearer $TOKEN" "$URL/tunnel/poll" 2>/dev/null)"
    code="$(printf '%s' "$hdr" | head -1 | awk '{print $2}')"
    newtoken="$(printf '%s' "$hdr" | grep -i '^X-K-Token:' | head -1 | sed 's/^[^:]*:[[:space:]]*//' | tr -d '\r')"
    if [ -n "$newtoken" ]; then
      save_credential "$URL" "$newtoken" || { echo "[k-node] cannot write credential" >&2; exit 2; }
      echo "[k-node] credential persisted"
    else
      echo "[k-node] bootstrap failed (HTTP ${code:-?}) — token expired/consumed? Copy a fresh command." >&2
      exit 1
    fi
  fi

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
ExecStart=/bin/bash "%h/.k-node/k-node.sh" --url "$URL" --root "$ROOT"
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT
      systemctl --user daemon-reload || { echo "[k-node] no systemd user bus (headless/SSH session?) — run this from a logged-in desktop session" >&2; exit 2; }
      systemctl --user enable --now "$SERVICE_NAME.service" || { echo "[k-node] cannot start user service (no user systemd bus?)" >&2; exit 2; }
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
    <string>$SCRIPT_COPY</string>
    <string>--url</string><string>$URL</string>
    <string>--root</string><string>$ROOT</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$K_HOME/k-node.log</string>
  <key>StandardErrorPath</key><string>$K_HOME/k-node.log</string>
</dict>
</plist>
PLIST
      launchctl unload "$plist" 2>/dev/null
      launchctl load "$plist" || { echo "[k-node] launchctl load failed" >&2; exit 2; }
      echo "[k-node] launchd agent installed + running: id.vn.dounus.k-node"
      echo "[k-node] logs: tail -f $K_HOME/k-node.log"
      ;;
    *) echo "[k-node] unsupported OS" >&2; exit 2;;
  esac
  echo "[k-node] uninstall: bash $SCRIPT_COPY --uninstall-service"
  echo "[k-node] note: one credential per machine/URL — a second node on this machine overwrites it"
}

if [ "$UNINSTALL_SERVICE" = 1 ]; then uninstall_service; exit 0; fi
if [ "$INSTALL_SERVICE" = 1 ]; then install_service; exit 0; fi

if [ -z "$URL" ]; then
  echo "usage: k-node.sh --url https://HOST [--token knode_...] [--root DIR]" >&2
  exit 2
fi
# No explicit token: reuse the persisted credential for this URL.
USED_SAVED=0
if [ -z "$TOKEN" ] && [ -f "$CRED_FILE" ] && [ "$(sed -n 1p "$CRED_FILE")" = "$URL" ]; then
  TOKEN="$(sed -n 2p "$CRED_FILE")"
  [ -n "$TOKEN" ] && USED_SAVED=1
fi
if [ -z "$TOKEN" ]; then
  echo "[k-node] no token: Copy a connect command in the studio (or run once with --token)" >&2
  exit 2
fi
command -v curl >/dev/null 2>&1 || { echo "[k-node] curl is required" >&2; exit 2; }
ROOT="$(cd "$ROOT" 2>/dev/null && pwd -P)" || { echo "[k-node] root dir not found" >&2; exit 2; }
URL="${URL%/}"

if stat -c %Y . >/dev/null 2>&1; then STAT_GNU=1; else STAT_GNU=0; fi
fsize() { if [ "$STAT_GNU" = 1 ]; then stat -c %s "$1" 2>/dev/null; else stat -f %z "$1" 2>/dev/null; fi; }
fmtime() { if [ "$STAT_GNU" = 1 ]; then stat -c %Y "$1" 2>/dev/null; else stat -f %m "$1" 2>/dev/null; fi; }
b64d() { printf '%s' "$1" | base64 --decode 2>/dev/null; }

# Relative-path jail: reject absolute paths, drive letters, backslashes and ".." segments.
safe_rel() {
  local p="$1"
  case "$p" in
    /*|*\\*) return 1;;
    [A-Za-z]:*) return 1;;
  esac
  case "/$p/" in
    */../*) return 1;;
  esac
  return 0
}

TMP="$(mktemp -d "${TMPDIR:-/tmp}/k-node.XXXXXX")" || exit 2
trap 'rm -rf "$TMP"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

hdr() { grep -i "^$1:" "$TMP/hdr" 2>/dev/null | head -1 | sed 's/^[^:]*:[[:space:]]*//' | tr -d '\r'; }

echo "[k-node] root=$ROOT"
echo "[k-node] connecting to $URL ..."
CONNECTED=0
POLL_HOST_B64="$(printf '%s' "$(hostname 2>/dev/null || echo unknown)" | base64 | tr -d '\n')"
POLL_PLATFORM="$(uname -s 2>/dev/null || echo unknown)"

while :; do
  CODE=$(curl -sS -m 40 -o "$TMP/body" -D "$TMP/hdr" -w '%{http_code}' \
    -H "Authorization: Bearer $TOKEN" \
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
      # One-time connect token consumed server-side: switch to the long-lived
      # node credential delivered in X-K-Token.
      NEWTOKEN="$(hdr X-K-Token)"
      if [ -n "$NEWTOKEN" ]; then
        TOKEN="$NEWTOKEN"
        USED_SAVED=0
        if save_credential "$URL" "$NEWTOKEN"; then
          echo "[k-node] one-time token consumed — credential persisted to $CRED_FILE"
        else
          echo "[k-node] one-time token consumed — warning: cannot persist credential"
        fi
      fi
      [ "$CODE" = 204 ] && continue
      ;;
    401|403)
      if [ "$USED_SAVED" = 1 ]; then
        rm -f "$CRED_FILE"
        echo "[k-node] saved credential rejected (HTTP $CODE) — removed. Copy a fresh connect command and run again." >&2
      else
        echo "[k-node] auth rejected (HTTP $CODE) — token expired/consumed? Copy a fresh command." >&2
      fi
      exit 1;;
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
  [ -n "$ID" ] || continue

  STATUS="ok"; EXITCODE=""; MTIME=""
  : > "$TMP/out"

  if ! safe_rel "$P" || ! safe_rel "$CWDREL"; then
    STATUS="error"; echo "path rejected (must stay inside node root)" > "$TMP/out"
  else
    TARGET="$ROOT/$P"
    case "$OP" in
      list)
        D="$ROOT/${P:-.}"
        if [ -d "$D" ]; then
          for f in "$D"/* "$D"/.[!.]* "$D"/..?*; do
            [ -e "$f" ] || continue
            name="${f##*/}"
            case "$name" in *$'\t'*|*$'\n'*) continue;; esac
            if [ -d "$f" ]; then t="d"; s=0; else t="f"; s="$(fsize "$f")"; fi
            m="$(fmtime "$f")"
            printf '%s\t%s\t%s\t%s\n' "$t" "${s:-0}" "${m:-0}" "$name" >> "$TMP/out"
          done
        else
          STATUS="error"; echo "not a directory: ${P:-/}" > "$TMP/out"
        fi
        ;;
      read)
        if [ -f "$TARGET" ]; then
          s="$(fsize "$TARGET")"
          if [ "${s:-0}" -gt 2097152 ]; then
            STATUS="error"; echo "file too large (>2MB): $P" > "$TMP/out"
          else
            MTIME="$(fmtime "$TARGET")"
            cat "$TARGET" > "$TMP/out" 2>/dev/null || { STATUS="error"; echo "cannot read: $P" > "$TMP/out"; }
          fi
        else
          STATUS="error"; echo "not a file: $P" > "$TMP/out"
        fi
        ;;
      write)
        if mkdir -p "$(dirname "$TARGET")" 2>/dev/null && cat "$TMP/body" > "$TARGET" 2>/dev/null; then
          :
        else
          STATUS="error"; echo "cannot write: $P" > "$TMP/out"
        fi
        ;;
      mkdir)
        mkdir -p "$TARGET" 2>/dev/null || { STATUS="error"; echo "cannot mkdir: $P" > "$TMP/out"; }
        ;;
      delete)
        if [ -n "$P" ] && [ -e "$TARGET" ]; then
          rm -rf -- "$TARGET" 2>/dev/null || { STATUS="error"; echo "cannot delete: $P" > "$TMP/out"; }
        else
          STATUS="error"; echo "nothing to delete: $P" > "$TMP/out"
        fi
        ;;
      tree)
        D="$ROOT/${P:-.}"
        if [ -d "$D" ]; then
          ( cd "$D" && find . -mindepth 1 -maxdepth 4 \
              \( -name node_modules -o -name .git -o -name dist -o -name .pnpm-store \
                 -o -name .next -o -name .turbo -o -name coverage \) -prune \
              -o -print ) 2>/dev/null | while IFS= read -r rel; do
            rel="${rel#./}"
            [ -n "$rel" ] || continue
            case "$rel" in *$'\t'*) continue;; esac
            f="$D/$rel"
            if [ -d "$f" ]; then t="d"; s=0; else t="f"; s="$(fsize "$f")"; fi
            printf '%s\t%s\t%s\n' "$t" "${s:-0}" "$rel" >> "$TMP/out"
          done
        else
          STATUS="error"; echo "not a directory: ${P:-/}" > "$TMP/out"
        fi
        ;;
      exec)
        WD="$ROOT/${CWDREL:-.}"
        if [ -d "$WD" ]; then
          ( cd "$WD" && bash -c "$(cat "$TMP/body")" ) > "$TMP/out" 2>&1
          EXITCODE=$?
          head -c 1048576 "$TMP/out" > "$TMP/out2" && mv "$TMP/out2" "$TMP/out"
        else
          STATUS="error"; echo "cwd not a directory: ${CWDREL:-/}" > "$TMP/out"
        fi
        ;;
      *)
        STATUS="error"; echo "unknown op: $OP" > "$TMP/out"
        ;;
    esac
  fi

  echo "[k-node] $(date +%H:%M:%S) $OP ${P:-.}${EXITCODE:+ (exit=$EXITCODE)}"
  set -- -H "X-K-Id: $ID" -H "X-K-Status: $STATUS"
  [ -n "$EXITCODE" ] && set -- "$@" -H "X-K-Exit: $EXITCODE"
  [ -n "$MTIME" ] && set -- "$@" -H "X-K-Mtime: $MTIME"
  curl -sS -m 60 -o /dev/null \
    -H "Authorization: Bearer $TOKEN" "$@" \
    --data-binary @"$TMP/out" "$URL/tunnel/result" 2>/dev/null \
    || echo "[k-node] failed to post result for $OP"
done
