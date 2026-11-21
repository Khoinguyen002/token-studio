#!/usr/bin/env bash
# Disabled per AGENTS.md §3/§4: rsync working-tree deployments overwrite commits and cause code loss.

set -euo pipefail

cat >&2 <<'EOF'
[BLOCKED] deploy/push-to-vps.sh (rsync) is permanently disabled per AGENTS.md.
Rsyncing a local working tree overwrites commits on VPS and deletes files not present locally.

Use git-based deployment instead:
  1. Commit and push from local:
       git push origin main
  2. Pull and build on VPS:
       ssh vps 'cd /home/admin/token-studio && git fetch -q origin && git merge --ff-only origin/main && pnpm install --frozen-lockfile && pnpm build && sudo systemctl restart token-studio && systemctl is-active token-studio'
     (For web-only changes, `pnpm --filter @studio/web build` is sufficient without restarting.)
EOF
exit 1
