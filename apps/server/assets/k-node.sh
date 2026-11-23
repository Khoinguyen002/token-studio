#!/usr/bin/env bash
# K Studio — remote node connector (Linux/macOS).
# Outbound HTTPS long-poll only: no inbound ports, no extra packages (bash + curl + coreutils).
# Usage: k-node.sh --url https://HOST --token knode_... [--root DIR]
set -u

URL=""; TOKEN=""; ROOT="$(pwd)"
while [ $# -gt 0 ]; do
  case "$1" in
    --url)   URL="${2:-}"; shift 2;;
    --token) TOKEN="${2:-}"; shift 2;;
    --root)  ROOT="${2:-}"; shift 2;;
    *) echo "[k-node] unknown arg: $1" >&2; exit 2;;
  esac
done
if [ -z "$URL" ] || [ -z "$TOKEN" ]; then
  echo "usage: k-node.sh --url https://HOST --token knode_... [--root DIR]" >&2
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
trap 'rm -rf "$TMP"' EXIT INT TERM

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
        echo "[k-node] one-time token consumed — switched to node credential"
      fi
      [ "$CODE" = 204 ] && continue
      ;;
    401|403)
      echo "[k-node] auth rejected (HTTP $CODE) — check the token" >&2; exit 1;;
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
