#!/usr/bin/env bash
# Sync Token Studio source to VPS over SSH (`ssh vps`) and optionally rebuild & restart.
#
# Usage (from local Mac repo root):
#   bash deploy/push-to-vps.sh                  # Sync files only
#   bash deploy/push-to-vps.sh --deploy         # Sync + remote pnpm install/build + systemctl restart
#   VPS_HOST=vps REMOTE_DIR=/opt/token-studio bash deploy/push-to-vps.sh --deploy

set -euo pipefail

VPS_HOST="${VPS_HOST:-vps}"
REMOTE_DIR="${REMOTE_DIR:-/home/admin/token-studio}"
LOCAL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DO_DEPLOY=0

for arg in "$@"; do
  case "$arg" in
    --deploy|--restart) DO_DEPLOY=1 ;;
    -h|--help)
      echo "Usage: bash deploy/push-to-vps.sh [--deploy]"
      echo "Env overrides: VPS_HOST=vps REMOTE_DIR=/home/admin/token-studio"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

echo "[sync] Syncing ${LOCAL_DIR} -> ${VPS_HOST}:${REMOTE_DIR}..."
ssh "$VPS_HOST" "mkdir -p '${REMOTE_DIR}'"

if ssh "$VPS_HOST" "command -v rsync >/dev/null 2>&1"; then
  rsync -az --delete \
    --exclude 'node_modules' \
    --exclude 'dist' \
    --exclude '*.tsbuildinfo' \
    --exclude '.DS_Store' \
    --exclude '.git' \
    --exclude '.env' \
    --exclude '.env.*' \
    "${LOCAL_DIR}/" "${VPS_HOST}:${REMOTE_DIR}/"
else
  echo "[sync] Remote rsync not found — falling back to tar-over-ssh..."
  COPYFILE_DISABLE=1 tar -czf - \
    --exclude='node_modules' \
    --exclude='dist' \
    --exclude='*.tsbuildinfo' \
    --exclude='.DS_Store' \
    --exclude='.git' \
    --exclude='.env' \
    --exclude='.env.*' \
    -C "${LOCAL_DIR}" . | ssh "$VPS_HOST" "tar -xzf - -C '${REMOTE_DIR}'"
fi

echo "[ok] Sync completed."

if (( DO_DEPLOY == 1 )); then
  echo "[deploy] Installing dependencies, building, and restarting token-studio on ${VPS_HOST}..."
  ssh -t "$VPS_HOST" "bash -lc 'cd \"${REMOTE_DIR}\" && pnpm install --frozen-lockfile && pnpm build && sudo systemctl restart token-studio && sudo systemctl status token-studio --no-pager -l | head -n 15'"
  echo "[ok] Remote deploy completed."
else
  echo "Next on VPS:"
  echo "  First-time setup : ssh -t ${VPS_HOST} 'sudo bash ${REMOTE_DIR}/deploy/setup-vps.sh'"
  echo "  Subsequent deploy: bash deploy/push-to-vps.sh --deploy"
fi
