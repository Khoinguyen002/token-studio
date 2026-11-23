#!/usr/bin/env bash
set -euo pipefail

HUB_URL="${SF_HUB:-}"
TOKEN="${SF_TOKEN:-}"
CF_ID="${SF_CF_CLIENT_ID:-}"
CF_SECRET="${SF_CF_CLIENT_SECRET:-}"

HUB_URL="${HUB_URL%/}"
if [ -z "$HUB_URL" ] || [ -z "$TOKEN" ]; then
  echo "ERROR: SF_HUB and SF_TOKEN environment variables are required." >&2
  exit 1
fi
case "$CF_ID" in \<*) echo "ERROR: replace <CF_CLIENT_ID> placeholder before running." >&2; exit 1 ;; esac
case "$CF_SECRET" in \<*) echo "ERROR: replace <CF_CLIENT_SECRET> placeholder before running." >&2; exit 1 ;; esac

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Linux*)  OS="linux" ;;
  Darwin*) OS="darwin" ;;
  *)
    echo "Unsupported OS: $OS_RAW" >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  x86_64|amd64)   ARCH="amd64" ;;
  arm64|aarch64)  ARCH="arm64" ;;
  *)
    echo "Unsupported architecture: $ARCH_RAW" >&2
    exit 1
    ;;
esac

ASSET="sf-${OS}-${ARCH}"
BIN_URL="${HUB_URL}/dl/${ASSET}"
SUM_URL="${HUB_URL}/dl/SHA256SUMS.txt"

EXISTING_BIN="$(command -v sf 2>/dev/null || true)"
if [ -n "$EXISTING_BIN" ] && [ -w "$(dirname "$EXISTING_BIN")" ]; then
  TARGET="$EXISTING_BIN"
  INSTALL_DIR="$(dirname "$TARGET")"
elif [ -x "${HOME}/.local/bin/sf" ]; then
  INSTALL_DIR="${HOME}/.local/bin"
  TARGET="${INSTALL_DIR}/sf"
elif [ "$(id -u)" -eq 0 ] || [ -w "/usr/local/bin" ]; then
  INSTALL_DIR="/usr/local/bin"
  TARGET="${INSTALL_DIR}/sf"
else
  INSTALL_DIR="${HOME}/.local/bin"
  mkdir -p "$INSTALL_DIR"
  TARGET="${INSTALL_DIR}/sf"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sf-install.XXXXXX")"
STAGED=""
cleanup() {
  rm -rf "$TMP_DIR" ${STAGED:+"$STAGED"}
}
trap cleanup EXIT

TMP_FILE="${TMP_DIR}/${ASSET}"
TMP_SUMS="${TMP_DIR}/SHA256SUMS.txt"
CURL_CFG="${TMP_DIR}/curl.cfg"
(
  umask 077
  {
    printf 'header = "Authorization: Bearer %s"\n' "$TOKEN"
    if [ -n "$CF_ID" ] && [ -n "$CF_SECRET" ]; then
      printf 'header = "CF-Access-Client-Id: %s"\n' "$CF_ID"
      printf 'header = "CF-Access-Client-Secret: %s"\n' "$CF_SECRET"
    fi
  } > "$CURL_CFG"
)

echo "Downloading ${ASSET} from ${BIN_URL}..."
curl -fsSL -K "$CURL_CFG" "$BIN_URL" -o "$TMP_FILE"
curl -fsSL -K "$CURL_CFG" "$SUM_URL" -o "$TMP_SUMS"

if command -v sha256sum >/dev/null 2>&1; then
  GOT_SUM="$(sha256sum "$TMP_FILE" | awk '{print tolower($1)}')"
elif command -v shasum >/dev/null 2>&1; then
  GOT_SUM="$(shasum -a 256 "$TMP_FILE" | awk '{print tolower($1)}')"
else
  echo "ERROR: sha256sum or shasum is required to verify binary integrity." >&2
  exit 1
fi

WANT_SUM="$(awk -v a="$ASSET" '{ f=$2; sub(/^\*/, "", f); sub(/^.*\//, "", f); if (f == a) { print tolower($1); exit } }' "$TMP_SUMS")"
if [ -z "$WANT_SUM" ]; then
  echo "ERROR: checksum for ${ASSET} missing in SHA256SUMS.txt" >&2
  exit 1
fi
if [ "$GOT_SUM" != "$WANT_SUM" ]; then
  echo "ERROR: checksum mismatch for ${ASSET} (got ${GOT_SUM}, want ${WANT_SUM})" >&2
  exit 1
fi

STAGED="${TARGET}.tmp.$$"
cp "$TMP_FILE" "$STAGED"
chmod 0755 "$STAGED"
mv -f "$STAGED" "$TARGET"
STAGED=""
echo "Installed verified sf (${ASSET}) -> ${TARGET}"

if ! command -v sf >/dev/null 2>&1; then
  export PATH="${INSTALL_DIR}:${PATH}"
  echo "Note: add '${INSTALL_DIR}' to your PATH (e.g. export PATH=\"${INSTALL_DIR}:\$PATH\")."
fi

MODE="${1:-join}"
if [ $# -gt 0 ]; then
  shift
fi

case "$MODE" in
  join)
    exec "$TARGET" join "$@"
    ;;
  "")
    exec "$TARGET" join
    ;;
  *)
    exec "$TARGET" "$MODE" "$@"
    ;;
esac
