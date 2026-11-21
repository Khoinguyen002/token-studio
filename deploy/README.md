# Deploying Token Studio to `agent.dounus.id.vn`

## 1. Clone repo on VPS (first time)
```bash
ssh vps 'git clone https://github.com/Khoinguyen002/token-studio.git /home/admin/token-studio'
```

> Prod must always run a pushed commit on `main` — never `rsync`/`scp` a local working tree (see [AGENTS.md](../AGENTS.md) §3/§4).

## 2. First-time setup on VPS (interactive)
```bash
ssh -t vps 'sudo bash /home/admin/token-studio/deploy/setup-vps.sh'
```
The script will prompt for:
- Domain (`agent.dounus.id.vn`), install directory, service user, local port (`4310`).
- `TOKEN_PLAN_API_KEY` (hidden input, stored in `/etc/token-studio/env` with `chmod 600`).
- Cloudflare Access verification (`STUDIO_CF_ACCESS_TEAM_DOMAIN`, `STUDIO_CF_ACCESS_AUD`, optional `STUDIO_CF_ACCESS_ALLOWED_EMAILS`).
- HTTPS certificate mode:
  1. **Cloudflare Origin Certificate** (recommended when behind Cloudflare Orange Cloud + SSL/TLS Full Strict).
  2. **Let's Encrypt via Certbot** (`--nginx`).

## 3. Cloudflare & Cloudflare Access Setup
1. **DNS**: Add `A` record `agent.dounus.id.vn` -> `<VPS IP>` with **Proxied (Orange Cloud)** enabled.
2. **SSL/TLS**: Set mode to **Full (strict)**.
3. **Zero Trust -> Access -> Applications -> Self-hosted**:
   - Application domain: `agent.dounus.id.vn`
   - Policy: `Allow` -> `Emails` -> your personal email only.
   - Copy **Application Audience (AUD) Tag** and your **Team Domain** (`<team>.cloudflareaccess.com`) into `/etc/token-studio/env`, then `sudo systemctl restart token-studio`.
4. **Hardening (recommended)**: Restrict inbound port `443` on VPS firewall to Cloudflare IPv4/IPv6 ranges (or enable Cloudflare Authenticated Origin Pulls) so direct IP traffic cannot reach nginx.

## 4. Subsequent updates
Follow the git-based deploy workflow in [AGENTS.md](../AGENTS.md) §3 (push from local → fast-forward & build on VPS).

## 5. How Backend Cloudflare Access Verification Works
When `STUDIO_AUTH_MODE=cf-access` is active:
- Every `/api/*` HTTP request and `/ws/*` WebSocket upgrade is cryptographically verified by `CloudflareAccessVerifier` (`apps/server/src/auth/cf-access.ts`).
- Reads `Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie.
- Verifies RS256 signature against `https://<teamDomain>/cdn-cgi/access/certs` (cached JWKS + auto-refresh on key rotation), checks `iss`, `aud`, `exp`/`nbf`, and optional `STUDIO_CF_ACCESS_ALLOWED_EMAILS`.
- **Fail-closed**: if `STUDIO_CF_ACCESS_TEAM_DOMAIN` or `STUDIO_CF_ACCESS_AUD` is missing, CF Access requests are rejected (`401`) rather than trusting spoofable plaintext headers.
