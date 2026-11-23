#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SF_DIR="${ROOT_DIR}/services/sf"
OUT_DIR="${1:-${SF_RELEASES_DIR:-${SF_DIR}/dist}}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

if [[ -n "${SF_VERSION:-}" ]]; then
  VERSION="$SF_VERSION"
elif [[ -f "${SF_DIR}/VERSION" ]]; then
  VERSION="$(tr -d ' \t\r\n' < "${SF_DIR}/VERSION")"
else
  VERSION="dev"
fi
VERSION="${VERSION:-dev}"

if ! command -v go >/dev/null 2>&1; then
  if [[ -x "${HOME}/.local/go/bin/go" ]]; then
    export PATH="${HOME}/.local/go/bin:${PATH}"
  else
    echo "ERROR: Go toolchain not found in PATH" >&2
    exit 1
  fi
fi

LDFLAGS="-s -w -X ssh-fleet/internal/version.Version=${VERSION}"

build_target() {
  local goos="$1"
  local goarch="$2"
  local name="$3"
  (cd "$SF_DIR" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
    go build -trimpath -ldflags="$LDFLAGS" -o "${OUT_DIR}/${name}" ./cmd/sf)
}

echo "Building sf ${VERSION} -> ${OUT_DIR} ..."
build_target linux   amd64 sf-linux-amd64
build_target linux   arm64 sf-linux-arm64
build_target darwin  amd64 sf-darwin-amd64
build_target darwin  arm64 sf-darwin-arm64
build_target windows amd64 sf-windows-amd64.exe

(
  cd "$OUT_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum sf-linux-amd64 sf-linux-arm64 sf-darwin-amd64 sf-darwin-arm64 sf-windows-amd64.exe > SHA256SUMS.txt.tmp
  else
    shasum -a 256 sf-linux-amd64 sf-linux-arm64 sf-darwin-amd64 sf-darwin-arm64 sf-windows-amd64.exe > SHA256SUMS.txt.tmp
  fi
  mv -f SHA256SUMS.txt.tmp SHA256SUMS.txt
)

printf '%s\n' "$VERSION" > "${OUT_DIR}/VERSION"

HOST_OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
HOST_ARCH_RAW="$(uname -m)"
case "$HOST_ARCH_RAW" in
  x86_64|amd64) HOST_ARCH="amd64" ;;
  arm64|aarch64) HOST_ARCH="arm64" ;;
  *) HOST_ARCH="" ;;
esac

if [[ -n "$HOST_ARCH" && -f "${OUT_DIR}/sf-${HOST_OS}-${HOST_ARCH}" ]]; then
  cp -f "${OUT_DIR}/sf-${HOST_OS}-${HOST_ARCH}" "${OUT_DIR}/sf"
  chmod +x "${OUT_DIR}/sf"
fi

ls -lh "${OUT_DIR}"
