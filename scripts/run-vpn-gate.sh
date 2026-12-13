#!/usr/bin/env bash
set -euo pipefail

# Starts the local SOCKS5h/HTTP CONNECT egress proxy on 127.0.0.1 and exposes it
# to the VPS Hub over an SSH reverse tunnel (`ssh -R`).
#
# Usage:
#   ./scripts/run-vpn-gate.sh [ssh-target]
#
# Env overrides:
#   VPN_GATE_SSH_TARGET   SSH host alias or user@host (default: "vps")
#   VPN_GATE_LOCAL_PORT   Local proxy port (default: 10808)
#   VPN_GATE_REMOTE_PORT  Remote VPS loopback port (default: 10808)
#   VPN_GATE_USER         Optional proxy auth username
#   VPN_GATE_PASS         Optional proxy auth password

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SSH_TARGET="${1:-${VPN_GATE_SSH_TARGET:-vps}}"
LOCAL_PORT="${VPN_GATE_LOCAL_PORT:-10808}"
REMOTE_PORT="${VPN_GATE_REMOTE_PORT:-10808}"

VPN_GATE_HOST="127.0.0.1" VPN_GATE_PORT="${LOCAL_PORT}" node "${SCRIPT_DIR}/vpn-gate-proxy.mjs" &
PROXY_PID=$!

cleanup() {
  if kill -0 "${PROXY_PID}" 2>/dev/null; then
    kill "${PROXY_PID}" 2>/dev/null || true
    wait "${PROXY_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# Wait briefly for proxy to bind
sleep 0.4
if ! kill -0 "${PROXY_PID}" 2>/dev/null; then
  echo "[vpn-gate] Failed to start local proxy." >&2
  exit 1
fi

echo "[vpn-gate] Opening SSH reverse tunnel -> ${SSH_TARGET} (VPS 127.0.0.1:${REMOTE_PORT} -> local 127.0.0.1:${LOCAL_PORT})"
echo "[vpn-gate] Configure Token Studio Hub with: socks5h://127.0.0.1:${REMOTE_PORT} (or http://127.0.0.1:${REMOTE_PORT})"

while true; do
  if ! kill -0 "${PROXY_PID}" 2>/dev/null; then
    echo "[vpn-gate] Local proxy exited unexpectedly." >&2
    exit 1
  fi
  ssh -N \
    -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=15 \
    -o ServerAliveCountMax=3 \
    -o TCPKeepAlive=yes \
    -R "127.0.0.1:${REMOTE_PORT}:127.0.0.1:${LOCAL_PORT}" \
    "${SSH_TARGET}" || true
  echo "[vpn-gate] SSH tunnel disconnected; reconnecting in 3s..."
  sleep 3
done
