#!/usr/bin/env bash
# Token Studio — Interactive Production VPS Setup Script (Ubuntu / Debian)
# Configures: Node.js + pnpm + Codex CLI, /etc/token-studio/env (0600),
#             systemd service, HTTPS (Cloudflare Origin Cert or Let's Encrypt),
#             and Nginx reverse proxy with WebSocket + SSE + Cloudflare Access JWT verification.
#
# Usage on VPS:
#   sudo bash /opt/token-studio/deploy/setup-vps.sh

set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Please run this script with sudo: sudo bash $0" >&2
  exit 1
fi

BOLD=$'\033[1m'
GREEN=$'\033[0;32m'
YELLOW=$'\033[0;33m'
RED=$'\033[0;31m'
NC=$'\033[0m'

info()  { echo "${BOLD}[info]${NC} $*"; }
ok()    { echo "${GREEN}[ok]${NC} $*"; }
warn()  { echo "${YELLOW}[warn]${NC} $*"; }
fail()  { echo "${RED}[error]${NC} $*" >&2; exit 1; }

echo "${BOLD}=== Token Studio — Production VPS Setup ===${NC}"
echo ""

# ---------- 1. Interactive configuration ----------
DEFAULT_DOMAIN="agent.dounus.id.vn"
SCRIPT_PARENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -f "${SCRIPT_PARENT_DIR}/package.json" ]]; then
  DEFAULT_APP_DIR="${SCRIPT_PARENT_DIR}"
else
  DEFAULT_APP_DIR="/home/admin/token-studio"
fi
DEFAULT_USER="${SUDO_USER:-$(id -un)}"
[[ "$DEFAULT_USER" == "root" ]] && DEFAULT_USER="studio"
DEFAULT_PORT="4310"

read -rp "Production domain [${DEFAULT_DOMAIN}]: " DOMAIN
DOMAIN="${DOMAIN:-$DEFAULT_DOMAIN}"

read -rp "App directory [${DEFAULT_APP_DIR}]: " APP_DIR
APP_DIR="${APP_DIR:-$DEFAULT_APP_DIR}"

# Guard against choosing a different user when APP_DIR lives inside a 0700 home directory
PARENT_HOME_OWNER=""
if [[ "$APP_DIR" =~ ^/home/([^/]+)/ ]]; then
  PARENT_HOME_OWNER="${BASH_REMATCH[1]}"
  DEFAULT_USER="$PARENT_HOME_OWNER"
fi

read -rp "Linux user to run Token Studio [${DEFAULT_USER}]: " APP_USER
APP_USER="${APP_USER:-$DEFAULT_USER}"

if [[ -n "$PARENT_HOME_OWNER" && "$APP_USER" != "$PARENT_HOME_OWNER" ]]; then
  HOME_PERMS="$(stat -c '%a' "/home/${PARENT_HOME_OWNER}" 2>/dev/null || echo '700')"
  if [[ "$HOME_PERMS" == "700" ]]; then
    warn "/home/${PARENT_HOME_OWNER} has mode 700, so user '${APP_USER}' cannot enter '${APP_DIR}'."
    warn "Switching service user to '${PARENT_HOME_OWNER}' (or move app to /opt/token-studio if you want a separate user)."
    APP_USER="$PARENT_HOME_OWNER"
  fi
fi

read -rp "Local server port (bound to 127.0.0.1) [${DEFAULT_PORT}]: " STUDIO_PORT
STUDIO_PORT="${STUDIO_PORT:-$DEFAULT_PORT}"

ENV_DIR="/etc/token-studio"
ENV_FILE="${ENV_DIR}/env"
DATA_DIR="/var/lib/token-studio"

# Preserve existing values on re-run if present
EXISTING_API_KEY=""
EXISTING_AUTH_TOKEN=""
EXISTING_CF_TEAM=""
EXISTING_CF_AUD=""
EXISTING_CF_EMAILS=""
EXISTING_SF_HUB_URL=""
EXISTING_SF_HUB_TOKEN=""
EXISTING_SF_HUB_PUBLIC_URL=""
EXISTING_SF_CF_CLIENT_ID=""
EXISTING_SF_CF_CLIENT_SECRET=""
EXISTING_SF_RELEASES_DIR=""
if [[ -f "$ENV_FILE" ]]; then
  info "Found existing ${ENV_FILE} — press Enter on any prompt to keep current value."
  EXISTING_API_KEY="$(grep -E '^TOKEN_PLAN_API_KEY=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_AUTH_TOKEN="$(grep -E '^STUDIO_AUTH_TOKEN=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_CF_TEAM="$(grep -E '^STUDIO_CF_ACCESS_TEAM_DOMAIN=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_CF_AUD="$(grep -E '^STUDIO_CF_ACCESS_AUD=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_CF_EMAILS="$(grep -E '^STUDIO_CF_ACCESS_ALLOWED_EMAILS=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_SF_HUB_URL="$(grep -E '^SF_HUB_URL=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_SF_HUB_TOKEN="$(grep -E '^SF_HUB_TOKEN=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_SF_HUB_PUBLIC_URL="$(grep -E '^SF_HUB_PUBLIC_URL=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_SF_CF_CLIENT_ID="$(grep -E '^SF_CF_CLIENT_ID=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_SF_CF_CLIENT_SECRET="$(grep -E '^SF_CF_CLIENT_SECRET=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  EXISTING_SF_RELEASES_DIR="$(grep -E '^SF_RELEASES_DIR=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
fi

echo ""
echo "${BOLD}--- Alibaba Cloud Token Plan API Key ---${NC}"
if [[ -n "$EXISTING_API_KEY" ]]; then
  read -rsp "TOKEN_PLAN_API_KEY (hidden, Enter to keep existing): " INPUT_API_KEY
else
  read -rsp "TOKEN_PLAN_API_KEY (hidden, leave blank to configure later in UI): " INPUT_API_KEY
fi
echo ""
TOKEN_PLAN_API_KEY="${INPUT_API_KEY:-$EXISTING_API_KEY}"

echo ""
echo "${BOLD}--- Cloudflare Access JWT Verification (Defense-in-Depth) ---${NC}"
echo "Get these from Cloudflare Zero Trust -> Access -> Applications -> Your App:"
read -rp "CF Access Team Domain (e.g. myteam.cloudflareaccess.com) [${EXISTING_CF_TEAM}]: " CF_TEAM
CF_TEAM="${CF_TEAM:-$EXISTING_CF_TEAM}"
CF_TEAM="${CF_TEAM#https://}"
CF_TEAM="${CF_TEAM#http://}"
CF_TEAM="${CF_TEAM%%/*}"

read -rp "CF Access Application Audience (AUD) Tag [${EXISTING_CF_AUD}]: " CF_AUD
CF_AUD="${CF_AUD:-$EXISTING_CF_AUD}"

read -rp "Allowed Email(s), comma-separated (optional extra lock) [${EXISTING_CF_EMAILS}]: " CF_EMAILS
CF_EMAILS="${CF_EMAILS:-$EXISTING_CF_EMAILS}"

AUTH_MODE="cf-access"
if [[ -z "$CF_TEAM" || -z "$CF_AUD" ]]; then
  warn "CF Team Domain or AUD tag was left blank!"
  warn "Backend will stay FAIL-CLOSED for CF Access until STUDIO_CF_ACCESS_TEAM_DOMAIN & STUDIO_CF_ACCESS_AUD are set in ${ENV_FILE}."
fi

echo ""
echo "${BOLD}--- HTTPS Certificate Mode ---${NC}"
echo "  1) Cloudflare Origin Certificate (paste PEM — Recommended with CF Proxy Full Strict)"
echo "  2) Let's Encrypt via Certbot (--nginx)"
echo "  3) Reuse existing TLS certificate path on VPS (e.g. wildcard *.dounus.id.vn cert)"
echo "  4) Skip TLS cert setup for now"
read -rp "Choose HTTPS mode [1]: " HTTPS_MODE
HTTPS_MODE="${HTTPS_MODE:-1}"

# ---------- 2. Ensure service user & directories ----------
if ! id "$APP_USER" >/dev/null 2>&1; then
  info "Creating system user '${APP_USER}'..."
  useradd -m -s /bin/bash "$APP_USER"
fi

APP_USER_HOME="$(getent passwd "$APP_USER" | cut -d: -f6)"
USER_LOCAL_BIN="${APP_USER_HOME}/.local/bin"
export PATH="${USER_LOCAL_BIN}:/usr/local/bin:${PATH}"

mkdir -p "$ENV_DIR" "$DATA_DIR"
chown -R "${APP_USER}:${APP_USER}" "$DATA_DIR"
chmod 700 "$DATA_DIR"

# ---------- 3. Install system dependencies (Node >= 22.13, pnpm, nginx, codex) ----------
info "Updating apt package index and installing base tools..."
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg nginx git rsync

NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]')"
  if (( NODE_MAJOR > 22 || (NODE_MAJOR == 22 && NODE_MINOR >= 13) )); then
    NEED_NODE=0
    ok "Node.js $(node -v) already satisfies >= 22.13 (node:sqlite supported)."
  fi
fi

if (( NEED_NODE == 1 )); then
  info "Installing Node.js 24 LTS via NodeSource..."
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y -qq nodejs
  ok "Installed Node.js $(node -v)."
fi

if ! command -v pnpm >/dev/null 2>&1; then
  info "Installing pnpm..."
  corepack enable || npm install -g pnpm@10
  corepack prepare pnpm@10.6.3 --activate || true
fi
ok "pnpm $(pnpm -v) ready."

if ! command -v codex >/dev/null 2>&1; then
  info "Installing @openai/codex CLI globally..."
  npm install -g @openai/codex
fi
ok "codex CLI: $(command -v codex)"

# ---------- 4. Write hardened environment file (0600) ----------
STUDIO_AUTH_TOKEN="${EXISTING_AUTH_TOKEN:-$(openssl rand -hex 24)}"
SF_HUB_URL="${EXISTING_SF_HUB_URL:-http://127.0.0.1:8090}"
SF_HUB_TOKEN="${EXISTING_SF_HUB_TOKEN}"
SF_HUB_PUBLIC_URL="${EXISTING_SF_HUB_PUBLIC_URL}"

cat > "$ENV_FILE" <<EOF
NODE_ENV=production
STUDIO_PORT=${STUDIO_PORT}
STUDIO_CONFIG_DIR=${DATA_DIR}
STUDIO_WORKSPACE_ROOT=${APP_DIR}
STUDIO_AUTH_MODE=${AUTH_MODE}
STUDIO_ALLOWED_HOSTS=${DOMAIN}
STUDIO_CF_ACCESS_TEAM_DOMAIN=${CF_TEAM}
STUDIO_CF_ACCESS_AUD=${CF_AUD}
STUDIO_CF_ACCESS_ALLOWED_EMAILS=${CF_EMAILS}
STUDIO_AUTH_TOKEN=${STUDIO_AUTH_TOKEN}
TOKEN_PLAN_API_KEY=${TOKEN_PLAN_API_KEY}
SF_HUB_URL=${SF_HUB_URL}
SF_HUB_TOKEN=${SF_HUB_TOKEN}
SF_HUB_PUBLIC_URL=${SF_HUB_PUBLIC_URL}
EOF
if [[ -n "$EXISTING_SF_CF_CLIENT_ID" ]]; then
  printf 'SF_CF_CLIENT_ID=%s\n' "$EXISTING_SF_CF_CLIENT_ID" >> "$ENV_FILE"
fi
if [[ -n "$EXISTING_SF_CF_CLIENT_SECRET" ]]; then
  printf 'SF_CF_CLIENT_SECRET=%s\n' "$EXISTING_SF_CF_CLIENT_SECRET" >> "$ENV_FILE"
fi
if [[ -n "$EXISTING_SF_RELEASES_DIR" ]]; then
  printf 'SF_RELEASES_DIR=%s\n' "$EXISTING_SF_RELEASES_DIR" >> "$ENV_FILE"
else
  printf '# SF_RELEASES_DIR=%s/services/sf/dist\n' "$APP_DIR" >> "$ENV_FILE"
fi

chown "${APP_USER}:${APP_USER}" "$ENV_FILE"
chmod 600 "$ENV_FILE"
ok "Wrote hardened env file at ${ENV_FILE} (mode 600)."

# ---------- 5. Install dependencies & build monorepo ----------
if [[ ! -f "${APP_DIR}/package.json" ]]; then
  fail "package.json not found in ${APP_DIR}. Clone the git repository first (see deploy/README.md)!"
fi

chown -R "${APP_USER}:${APP_USER}" "$APP_DIR"
info "Installing dependencies and building Token Studio in ${APP_DIR}..."
su - "$APP_USER" -c "export PATH='${USER_LOCAL_BIN}:/usr/local/bin:'\"\$PATH\" && cd '${APP_DIR}' && pnpm install --frozen-lockfile && pnpm build"
ok "Build complete."

# ---------- 6. HTTPS Certificates & Nginx Reverse Proxy ----------
SSL_CERT=""
SSL_KEY=""

if [[ "$HTTPS_MODE" == "1" ]]; then
  CF_SSL_DIR="/etc/ssl/cloudflare"
  mkdir -p "$CF_SSL_DIR"
  chmod 700 "$CF_SSL_DIR"
  SSL_CERT="${CF_SSL_DIR}/${DOMAIN}.pem"
  SSL_KEY="${CF_SSL_DIR}/${DOMAIN}.key"

  if [[ -f "$SSL_CERT" && -f "$SSL_KEY" ]]; then
    read -rp "Existing Cloudflare Origin cert found at ${SSL_CERT}. Overwrite? [y/N]: " OVERWRITE_CERT
  else
    OVERWRITE_CERT="y"
  fi

  if [[ "${OVERWRITE_CERT,,}" == "y" ]]; then
    read_pem_block() {
      local out_file="$1"
      : > "$out_file"
      while IFS= read -r line; do
        printf '%s\n' "$line" >> "$out_file"
        if [[ "$line" == *"-----END "* ]]; then
          break
        fi
      done
    }
    echo ""
    echo "${BOLD}Paste Cloudflare Origin Certificate PEM${NC} (tự kết thúc khi thấy -----END CERTIFICATE-----):"
    read_pem_block "$SSL_CERT"
    echo ""
    echo "${BOLD}Paste Cloudflare Origin Private Key PEM${NC} (tự kết thúc khi thấy -----END PRIVATE KEY-----):"
    read_pem_block "$SSL_KEY"
    chmod 644 "$SSL_CERT"
    chmod 600 "$SSL_KEY"
    openssl x509 -in "$SSL_CERT" -noout >/dev/null 2>&1 || fail "Invalid certificate PEM in ${SSL_CERT} (must contain -----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----)."
    openssl pkey -in "$SSL_KEY" -noout >/dev/null 2>&1 || fail "Invalid private key PEM in ${SSL_KEY} (must contain -----BEGIN PRIVATE KEY----- ... -----END PRIVATE KEY-----)."
    ok "Saved & validated Cloudflare Origin Certificate (${SSL_CERT} & ${SSL_KEY})."
  fi
elif [[ "$HTTPS_MODE" == "2" ]]; then
  apt-get install -y -qq certbot python3-certbot-nginx
  SSL_CERT="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"
  SSL_KEY="/etc/letsencrypt/live/${DOMAIN}/privkey.pem"
elif [[ "$HTTPS_MODE" == "3" ]]; then
  DEFAULT_EXISTING_CERT="/home/${APP_USER}/agy-web-studio/nginx/ssl/fullchain.pem"
  DEFAULT_EXISTING_KEY="/home/${APP_USER}/agy-web-studio/nginx/ssl/privkey.pem"
  read -rp "Existing SSL cert path [${DEFAULT_EXISTING_CERT}]: " SSL_CERT
  SSL_CERT="${SSL_CERT:-$DEFAULT_EXISTING_CERT}"
  read -rp "Existing SSL key path [${DEFAULT_EXISTING_KEY}]: " SSL_KEY
  SSL_KEY="${SSL_KEY:-$DEFAULT_EXISTING_KEY}"
  [[ -f "$SSL_CERT" && -f "$SSL_KEY" ]] || fail "SSL cert or key file not found."
fi

NGINX_SITE="/etc/nginx/sites-available/${DOMAIN}"
NGINX_LINK="/etc/nginx/sites-enabled/${DOMAIN}"

write_nginx_https_config() {
  local cert_path="$1"
  local key_path="$2"
  cat > "$NGINX_SITE" <<EOF
# Token Studio — ${DOMAIN}
# Proxies HTTPS + WebSockets + SSE to 127.0.0.1:${STUDIO_PORT}

map \$http_upgrade \$connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name ${DOMAIN};

    ssl_certificate     ${cert_path};
    ssl_certificate_key ${key_path};
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;

    # Security headers
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;
    add_header Referrer-Policy "same-origin" always;

    # Allow pasted screenshots & file uploads up to 25 MB
    client_max_body_size 25m;

    # Block internal loopback-only bridges at the reverse-proxy layer
    location ^~ /internal/ {
        return 404;
    }
    location ^~ /llm-proxy/ {
        return 404;
    }

    # WebSocket endpoints (/ws/agent, /ws/workspace, /ws/terminal, /ws/logs)
    location /ws/ {
        proxy_pass http://127.0.0.1:${STUDIO_PORT};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Cf-Access-Jwt-Assertion \$http_cf_access_jwt_assertion;
        proxy_set_header Cf-Access-Authenticated-User-Email \$http_cf_access_authenticated_user_email;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }

    # HTTP API + SSE + Production Static UI
    location / {
        proxy_pass http://127.0.0.1:${STUDIO_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Cf-Access-Jwt-Assertion \$http_cf_access_jwt_assertion;
        proxy_set_header Cf-Access-Authenticated-User-Email \$http_cf_access_authenticated_user_email;
        proxy_read_timeout 700s;
        proxy_send_timeout 700s;
        proxy_buffering off;
    }
}
EOF
}

if [[ "$HTTPS_MODE" == "1" || "$HTTPS_MODE" == "3" ]]; then
  write_nginx_https_config "$SSL_CERT" "$SSL_KEY"
  ln -sf "$NGINX_SITE" "$NGINX_LINK"
  nginx -t || fail "Nginx config test failed — check ${SSL_CERT} and ${SSL_KEY}."
  systemctl reload nginx
  ok "Nginx HTTPS reverse proxy active for https://${DOMAIN}"
elif [[ "$HTTPS_MODE" == "2" ]]; then
  # Bootstrap minimal HTTP site for Certbot HTTP-01 challenge first
  cat > "$NGINX_SITE" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};

    location / {
        proxy_pass http://127.0.0.1:${STUDIO_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
    }
}
EOF
  ln -sf "$NGINX_SITE" "$NGINX_LINK"
  nginx -t && systemctl reload nginx
  info "Running certbot for ${DOMAIN} (ensure DNS points directly to VPS IP for HTTP-01)..."
  certbot certonly --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email || \
    certbot certonly --nginx -d "$DOMAIN"
  write_nginx_https_config "$SSL_CERT" "$SSL_KEY"
  nginx -t && systemctl reload nginx
  ok "Let's Encrypt HTTPS active for https://${DOMAIN}"
else
  warn "Skipped Nginx TLS setup (mode 3). You can re-run this script anytime to configure HTTPS."
fi

# ---------- 7. Install & start systemd service ----------
NODE_BIN="$(command -v node)"
SERVICE_FILE="/etc/systemd/system/token-studio.service"

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Token Studio — Personal AI Agent Workspace
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
Environment="PATH=${USER_LOCAL_BIN}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${APP_DIR}/apps/server/dist/index.js
Restart=on-failure
RestartSec=3
TimeoutStopSec=15
KillSignal=SIGTERM
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable token-studio.service
systemctl restart token-studio.service
ok "Started token-studio.service"

# ---------- 8. Local health verification ----------
sleep 2
if curl -fsS -H "x-studio-token: ${STUDIO_AUTH_TOKEN}" "http://127.0.0.1:${STUDIO_PORT}/api/health" >/dev/null 2>&1; then
  ok "Health check passed on http://127.0.0.1:${STUDIO_PORT}/api/health"
else
  warn "Health check did not respond yet. Check logs with: journalctl -u token-studio -n 50 --no-pager"
fi

echo ""
echo "${BOLD}=== Setup Complete ===${NC}"
echo "  Domain       : https://${DOMAIN}"
echo "  Service      : systemctl status token-studio"
echo "  Logs         : journalctl -u token-studio -f"
echo "  Trace CLI    : sudo -u ${APP_USER} STUDIO_CONFIG_DIR=${DATA_DIR} pnpm --dir ${APP_DIR} trace"
echo "  Env file     : ${ENV_FILE} (chmod 600)"
echo ""
echo "${BOLD}Cloudflare Checklist (do on Cloudflare Dashboard):${NC}"
echo "  1. DNS: A record '${DOMAIN}' -> <VPS IP> (Proxied / Orange Cloud ON)"
echo "  2. SSL/TLS: Set encryption mode to 'Full (strict)'"
echo "  3. Network: Ensure 'WebSockets' is enabled (ON by default)"
echo "  4. Zero Trust -> Access -> Applications -> Add Self-hosted App:"
echo "     - Domain: ${DOMAIN}"
echo "     - Policy: Allow only your email"
echo "     - Copy 'Application Audience (AUD) Tag' & Team Domain into ${ENV_FILE} (if not entered above)"
echo "  5. Firewall (recommended): Restrict VPS port 443 to Cloudflare IP ranges so nobody can bypass CF Access."
