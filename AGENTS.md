# AGENTS.md — Token Studio

Contract của repo. Codex đọc file này native (project scope). Áp dụng cho **mọi** agent và người.
Đọc hết mục 1 trước khi sửa bất cứ dòng nào.

---

## 0. Sự thật cốt lõi & Kiến trúc Pure Hub

- **100% Pure Hub**: Token Studio là Control Plane / Hub (`127.0.0.1:4310`, service `token-studio`, phía trước là nginx + Cloudflare Access `agent.dounus.id.vn`). UI không còn workspace `VPS (server local)`, không expose host FS (`/api/fs/browse` & `/ws/workspace` trả `410`; mọi `/api/workspace/*`, `/ws/terminal`, `POST /api/projects`, `POST/PATCH /api/sessions` đều bắt buộc gắn `nodeId`).
- **Mọi máy đều là remote node qua `ssh-fleet` (`sf`)**:
  - Kể cả chính con VPS đang host Hub cũng kết nối như 1 node (`VPS-Khoinguyen`, `sf agent` chạy user service với `fs_root=/home/admin`), ngang hàng với Windows PC / Linux laptop / Mac qua `sf hub` (`127.0.0.1:8090` / `ssh.dounus.id.vn`).
  - Hub chỉ dùng đĩa local tại `/var/lib/token-studio` (`studio.db`, `logs/logs.db`, `tasks/`, `attachments/`, `archives/`, `codex-home/`, `codex-openai-home/`, `agy-home/`, và các scratch dir rỗng `conversations/<sessionId>` để spawn engine Hub ở chế độ cách ly).
- **Cầu nối Agent ↔ Node** (hỗ trợ các adapter Hub `codex`, `codex-openai`, `agy-acp` trên node sessions): mỗi turn server dựng 2 HTTP MCP nội bộ (loopback) cho engine:
  - `studio_node` (`/internal/node-mcp`): `node_list`, `node_tree`, `node_glob`, `node_grep`, `node_read`, `node_read_image`, `node_pull_attachment`, `node_edit`, `node_edit_batch`, `node_write`, `node_push_attachment`, `node_mkdir`, `node_delete`, `node_exec` (đi qua `/tunnel/client-fs` & `/tunnel/client-exec`).
  - `studio_tasks` (`/internal/mcp`): `run_background_command` (streaming qua `/tunnel/client-exec`, hỗ trợ `ExecFrameStdin`/`ExecFrameCancel` + `wakeOnPattern`), `manage_task`, `schedule` (timer/cron + auto-wakeup trên Hub).
  - `tools/list` bơm đích danh tên node + OS/shell (`powershell.exe -NoProfile -NonInteractive -Command` trên Windows; `bash` trên Linux/macOS) vào schema mỗi turn.
  - Egress proxy fail-closed: `codex-openai` và `agy-acp` trên Hub đi ra qua VPN Gate (`STUDIO_EGRESS_PROXY_URL`, mặc định `socks5h://127.0.0.1:10808` reverse-tunnel từ máy residential qua `scripts/run-vpn-gate.sh`; bật `STUDIO_EGRESS_PROXY_REQUIRED=true` sẽ chặn rò IP VPS).
- **UI Workspace trên remote node**: File tree + Monaco editor (auto-refresh qua `workspaceRefreshNonce` khi `node_*` mutating tools / turn xong), Remote Git UI (`git-status`, `git-log`, `git-diff`, `GitGraph`), Remote Terminal (`/tunnel/client-shell`), Drawer Background Tasks & Schedules.
- **Runtime**: Node `22.x`/`24.x`, pnpm `10.6.3` (pin trong `packageManager`), Go `1.22.12` (`/home/admin/.local/go/bin/go`) cho `services/sf/` (hiện tại `v1.5.4`), `agy` (`1.5.30`), `codex` (`0.174.0`).
- **Prod phải luôn chạy đúng một commit đã push trên `main`.** Không có ngoại lệ.
- Không đưa code lên prod bằng `rsync` / `scp` / copy tay.
- "Xong" = typecheck pass + test pass (khi chạm server/nodes/sf) + build pass + verify sau restart + báo cáo sha/file/dirty.

---

## 1. Trước khi sửa & Quy trình Git (bắt buộc)

```bash
git fetch -q origin
git status --porcelain
git diff --stat
git log --oneline -3
git rev-parse HEAD origin/main
```

Xử lý theo tình huống:

| Tình huống | Phải làm |
|---|---|
| Có file dirty **không phải của m** | Báo danh sách file + tóm tắt hunk, **chờ quyết định**. Không tự commit, revert, gộp, hay format lại file đó |
| `HEAD` ≠ `origin/main` | Báo ngay. Không tự push, không tự merge, không `reset --hard` |
| Disk khác commit (file đã từng commit mà mất, nội dung lùi về bản cũ) | **Dừng**. Báo kèm bằng chứng: đường dẫn, `git log --oneline -- <path>`, sha |
| Có `??` untracked lạ | Nêu tên. Không tự `git add` |

Lý do: repo này từng bị 2 phiên agent ghi đè chéo lên cùng working tree, và từng deploy code chưa commit → mất code.

**Quy ước Git bắt buộc:**
- Commit message theo **Conventional Commits** (`feat(...):`, `fix(...):`, `chore(...):`, `docs(...):`).
- Chỉ stage tường minh các file thuộc scope (`git add <path> [<path> ...]`). Cấm `git add -A` / `git commit -a`.
- Chạy per-package typecheck + test liên quan trước khi commit & push lên `main`; không `push --force` hay `reset --hard`.

---

## 2. Trường hợp A — Đứng trên VPS (agent chạy trực tiếp hoặc qua node VPS)

Dấu hiệu: đang đứng tại `/home/admin/token-studio` (hoặc qua `sf` node `VPS-Khoinguyen` với `fs_root=/home/admin`), `systemctl --user is-active token-studio` = `active`.

**Thứ tự bắt buộc:**

1. **Sửa code** trong scope được giao.
2. **Build libs + Typecheck + Test** (chạy trước khi commit/push; `pnpm typecheck` ở root đã chạy `build:libs` + per-package `typecheck`):
   ```bash
   pnpm typecheck
   # Hoặc chạy riêng từng package:
   pnpm run build:libs
   pnpm --filter @studio/protocol typecheck
   pnpm --filter @studio/adapters typecheck
   pnpm --filter @studio/server typecheck
   pnpm --filter @studio/web typecheck
   # Nếu chạm server/nodes/tasks/db:
   node --test apps/server/src/nodes/nodes.test.mjs
   node --test apps/server/src/tasks/tasks.test.mjs
   # Nếu chạm Go (services/sf/**):
   pnpm test:sf
   ```
3. **Commit + push** — chỉ stage file thuộc scope:
   ```bash
   git add <path> [<path> ...] && git commit -m "..." && git push origin main
   ```
4. **Build**:
   ```bash
   pnpm build
   ```
   = `tsc -b packages/protocol packages/adapters apps/server` + `vite build` (web).
   Cả `pnpm build` và `pnpm --filter @studio/web build` đều chạy `prebuild` (`scripts/guard-prod-build.mjs`): trên VPS sẽ tự **chặn build (`exit 1`)** nếu working tree còn dirty hoặc `HEAD != origin/main` (chỉ vượt qua bằng `ALLOW_DIRTY_BUILD=1` khi khẩn cấp).
   Build fail → **dừng tại đây**. Không restart. Prod vẫn đang chạy bản cũ, đó là trạng thái an toàn.
5. **Restart** (bắt buộc khi chạm server/packages/env/unit):
   - Kiểm trước `activeSessions` để không giết turn đang chạy dở (kể cả session ở node khác):
     ```bash
     curl -fsS http://127.0.0.1:4310/api/health
     ```
     **Lưu ý auth:** `/api/health` đi qua middleware auth của `/api/*` (`x-studio-token` hoặc Cloudflare Access). Khi prod đã cấu hình auth, curl trần từ shell trả **401**. Agent không được đọc token/config → dùng fallback **read-only DB** (status turn được flush ngay mỗi `turn_status`, phản ánh live state):
     ```bash
     node -e 'const{DatabaseSync}=require("node:sqlite");const db=new DatabaseSync("/var/lib/token-studio/studio.db",{readOnly:true});console.log(db.prepare("SELECT t.id,t.session_id,t.seq,t.status,s.title FROM turns t JOIN sessions s ON s.id=t.session_id WHERE t.status IN (?,?)").all("queued","running"));db.close();'
     ```
   - Khi `activeSessions` rỗng (hoặc được user xác nhận):
     - Nếu chạm `apps/server/**` / `packages/**` / `token-studio` env:
       ```bash
       # Nếu có đổi secret/env trên Infisical Cloud, refresh infisical-agent trước:
       # systemctl --user restart infisical-agent
       systemctl --user restart token-studio
       ```
       Deploy từ trong app: turn duy nhất đang chạy thường là **turn của chính agent deploy** — restart sẽ giết nó (`status='error'`). Phải nêu rõ và chờ user xác nhận. Quy trình: restart là **hành động cuối** của turn (agent chết ngay sau đó); user reload browser; **turn mới** chạy verify 3 lệnh ở bước 6 + `PRAGMA user_version` rồi báo cáo. Không dùng script detached.
     - Nếu chạm `services/sf/**` (`sf` Go): build lại bằng `pnpm build:sf /home/admin/.config/ssh-fleet/hub-data/releases` (chỉ tăng `services/sf/VERSION` trước khi commit nếu release), cài binary mới ra `/home/admin/.local/bin/sf` (atomic `install -m 0755`), rồi `systemctl --user restart ssh-fleet-hub ssh-fleet-agent` (lưu ý: sẽ ngắt các tunnel đang nối — nếu đang chạy qua node VPS phải cảnh báo và chờ xác nhận). Các node từ xa tự cập nhật qua nút Update trong UI (`/dl/*`).
   Vì sao phải restart: node giữ module cũ trong RAM, `apps/server/dist` mới chỉ có trên đĩa; migration DB + `recoverInterruptedTurns()` chỉ chạy lúc boot.
   Downtime `token-studio` ~1–2s (khi restart user service); turn đang chạy bị đánh `status='error'`.
6. **Verify** — 3 lệnh này, dán output vào báo cáo:
   ```bash
   systemctl --user is-active token-studio infisical-agent
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4310/     # phải là 200
   journalctl --user -u token-studio -n 15 --no-pager | tail -5        # phải thấy "Server listening"
   ```
   Nếu có restart `ssh-fleet-*`, kiểm thêm:
   ```bash
   systemctl --user is-active ssh-fleet-hub ssh-fleet-agent
   curl -fsS http://127.0.0.1:8090/health
   /home/admin/.local/bin/sf --version
   ```
7. **Báo cáo**: commit sha, file đã sửa, kết quả test/verify, phần còn dirty ngoài scope.

### Sửa ở đâu thì cần gì

| Thay đổi | Build | Restart |
|---|---|---|
| `apps/web/**` (UI thuần) | `pnpm --filter @studio/web build` | ❌ — node serve `apps/web/dist` read-from-disk mỗi request, chỉ cần user reload browser. **Nhưng FE mới live ngay trên prod** |
| `apps/server/**`, `packages/**` | `pnpm build` | ✅ `systemctl --user restart token-studio` |
| `apps/server/src/db/database.ts` (migration) | `pnpm build` | ✅ — migration chạy lúc boot (`VACUUM INTO` backup trước nếu migrate dữ liệu lớn; có sẵn helper `migrateLocalWorkspaceToNode` / `SF_MIGRATE_LOCAL_TO_NODE_ID`) |
| `services/sf/**` (Go hub/agent) | `pnpm test:sf && pnpm build:sf /home/admin/.config/ssh-fleet/hub-data/releases` | ✅ atomic copy `/home/admin/.local/bin/sf` + `systemctl --user restart ssh-fleet-hub ssh-fleet-agent` |
| `.env` (Infisical) / unit file / nginx | — | ✅ — `systemctl --user restart infisical-agent && systemctl --user restart token-studio` (và phải nêu rõ đây là cấu hình prod) |

Nếu chỉ đổi web: bỏ bước 5, nhưng vẫn phải verify (`curl` 200 + xác nhận `index.html` trỏ tới bundle mới).

---

## 3. Trường hợp B — m ở máy khác (laptop/Mac), deploy lên VPS

1. Clone & cài:
   ```bash
   git clone https://github.com/Khoinguyen002/token-studio.git && cd token-studio
   pnpm install --frozen-lockfile
   ```
2. Dev local: `pnpm dev` (build libs + server + vite). Chạy `pnpm run build:libs` + typecheck/test trước khi push.
3. Deploy: **push trước, rồi để VPS pull**.
   - Nếu chỉ sửa `apps/web/**` (UI thuần):
     ```bash
     ssh vps 'cd /home/admin/token-studio \
       && git fetch -q origin \
       && git merge --ff-only origin/main \
       && pnpm install --frozen-lockfile \
       && pnpm --filter @studio/web build'
     ```
   - Nếu sửa `apps/server/**` hoặc `packages/**`:
     1) Kiểm active turns trước bằng DB read-only query (`turns WHERE status IN ('queued','running')` — xem mục 2 bước 5); còn turn đang chạy thì **dừng, hỏi user**.
     2) Pull, build, restart và chạy verify 3 lệnh:
     ```bash
     ssh vps 'cd /home/admin/token-studio \
       && git fetch -q origin \
       && git merge --ff-only origin/main \
       && pnpm install --frozen-lockfile \
       && pnpm build \
       && systemctl --user restart token-studio \
       && systemctl --user is-active token-studio \
       && curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4310/ \
       && journalctl --user -u token-studio -n 15 --no-pager | tail -5'
     ```
   - Nếu sửa `services/sf/**` (Go):
     ```bash
     ssh vps 'cd /home/admin/token-studio \
       && git fetch -q origin \
       && git merge --ff-only origin/main \
       && pnpm test:sf \
       && pnpm build:sf /home/admin/.config/ssh-fleet/hub-data/releases \
       && install -m 0755 /home/admin/.config/ssh-fleet/hub-data/releases/sf /home/admin/.local/bin/sf \
       && systemctl --user restart ssh-fleet-hub ssh-fleet-agent \
       && systemctl --user is-active ssh-fleet-hub ssh-fleet-agent \
       && curl -fsS http://127.0.0.1:8090/health \
       && /home/admin/.local/bin/sf --version'
     ```
   `--ff-only` chặn trường hợp VPS có commit lạ mà m không biết. Fail → **dừng, báo**, không `reset --hard`.
   `--frozen-lockfile` chặn lockfile drift giữa máy m và VPS.

**Cấm tuyệt đối:** `rsync`/`scp` mã nguồn lên prod. File không thuộc commit sẽ bị mất ở lần pull/build kế tiếp — đây chính là sự cố đã xảy ra.

---

## 4. Cấm (đỏ)

- Sync working tree bằng `rsync`/`scp` (script cũ đã bị xoá) → prod chạy code không thuộc commit nào, không rollback được, xoá file ở máy nguồn là xoá luôn trên prod. Chỉ `deploy/setup-vps.sh` được dùng, và chỉ khi bootstrap máy mới.
- `git add -A`, `git commit -a`, `git push --force`, `git reset --hard`, `git clean -fd` khi chưa được yêu cầu rõ ràng.
- Stage/commit hunk của người khác.
- Tự build/restart/deploy/commit/push khi chưa được yêu cầu.
- Đọc/in `config.json`, `runtime.token`, `.env`, `/etc/token-studio/env`, `/run/user/1000/infisical/*`, `/var/lib/token-studio/codex-openai-home/auth.json`, `~/.config/ssh-fleet/*`, `~/.config/systemd/user/ssh-fleet-hub.service`, `/proc/*/environ`.
- Mở lại local host FS browser (`/api/fs/browse`), local workspace fallback, hoặc local host PTY trên Hub server (vi phạm ranh giới Pure Hub).

---

## 5. Đường dẫn vận hành & Services

| Thứ | Đường dẫn / Unit |
|---|---|
| DB | `/var/lib/token-studio/studio.db` (sqlite, version ở `PRAGMA user_version`, hiện tại `16`) |
| Logs DB | `/var/lib/token-studio/logs/logs.db` (+ `.json.gz` blobs trong `logs/`) |
| Background task logs | `/var/lib/token-studio/tasks/<sessionId>/<taskId>.log` |
| Hub scratch dirs | `/var/lib/token-studio/conversations/<sessionId>` (thư mục rỗng để spawn engine Hub) |
| Config & Env | `/var/lib/token-studio/config.json`, `/run/user/1000/infisical/token-studio/.env` (rendered từ Infisical Cloud) ← chứa secret/token, **không đọc/in** |
| Engine homes | `/var/lib/token-studio/codex-home`, `/var/lib/token-studio/codex-openai-home`, `/var/lib/token-studio/agy-home` |
| Web build | `apps/web/dist` (node serve trực tiếp, không cần root riêng trong nginx) |
| Token Studio & Infisical | `systemd --user` units dưới `admin`: `token-studio.service` (`127.0.0.1:4310`), `infisical-agent.service` — kiểm bằng `systemctl --user cat token-studio` |
| VPN Gate (Egress proxy) | `127.0.0.1:10808` trên VPS (SSH reverse tunnel từ máy residential qua `scripts/run-vpn-gate.sh` / `token-studio-vpn-gate.service`) |
| `sf` Go source & binary | `services/sf/` · binary VPS: `/home/admin/.local/bin/sf` |
| `sf` systemd services | User units dưới `admin`: `ssh-fleet-hub.service` (`127.0.0.1:8090`), `ssh-fleet-agent.service` (`VPS-Khoinguyen`, `fs_root=/home/admin`) |
| `sf hub` releases | `/home/admin/.config/ssh-fleet/hub-data/releases` (hoặc `SF_RELEASES_DIR`): chứa `sf-*`, `SHA256SUMS.txt`, `VERSION` phục vụ qua `/dl/*` (bearer token + CF Service Token, không dùng URL public) |

Migration schema DB tự chạy lúc boot (`openStudioDatabase`), idempotent, tăng `user_version`. Không chạy migration schema tay.
Bộ test chính: `node --test apps/server/src/nodes/nodes.test.mjs`, `node --test apps/server/src/tasks/tasks.test.mjs` (test real `codex` cần binary `codex`), `pnpm test:sf`.

---

## 6. Bẫy đã từng xảy ra — đừng lặp lại

1. Deploy code chưa commit → lần sau pull/reset là mất.
2. Hai agent cùng sửa một working tree → file bị ghi đè chéo, commit của nhau bị revert âm thầm.
3. `rm .env.example` rồi commit → mất template env.
4. Tưởng build web phải restart server. Không cần, nhưng nhớ FE mới **live ngay**.
5. Không chạy `tsc -b --noEmit` trực tiếp trên composite projects (gây TS6310) — dùng `pnpm typecheck` ở root (đã bọc `build:libs` + per-package `typecheck`).
6. `packages/protocol` sửa type mà quên build → `apps/server/dist` vẫn dùng **d.ts + zod cũ** trong `packages/protocol/dist`; zod sẽ strip field mới và lỗi xảy ra **âm thầm** (API trả 200 nhưng field không lưu).
7. Sửa Go code ở `services/sf/` nhưng quên `pnpm build:sf <releases_dir>`, quên cài `/home/admin/.local/bin/sf`, hoặc quên `systemctl --user restart ssh-fleet-hub ssh-fleet-agent` (`pnpm build` ở root chỉ build JS/TS).
8. Reused `tool_call_id` (`item_0`, `proxy-...:ws:...`) giữa các turn hoặc gọi `recordToolCall` 2 lần (`web_search_start` rồi `web_search_done`) → phải luôn scope theo `turn_id` và dedup theo `(turn_id, tool_call_id)` trong `LogStore`.
9. `codex exec resume` giữ nguyên `developer_instructions` từ Turn #1 → thông tin động của node (tên máy + OS/shell `powershell.exe` hay `bash`) phải đưa vào schema `tools/list` (lấy mới mỗi turn) chứ không chỉ đặt trong system prompt.
10. Windows `sf agent` chạy `powershell.exe -NoProfile -NonInteractive -Command` (UTF-8 bật từ `sf v1.4.1`), không phải `cmd.exe`/`bash` — mọi caller dùng `sf.exec` đa nền tảng (như remote Git UI) phải quote arg theo OS (`shellQuote`) và strip `\r`.

---

## 7. Sudo / quyền

- Toàn bộ services của Token Studio trên VPS (`token-studio.service`, `infisical-agent.service`, `ssh-fleet-hub.service`, `ssh-fleet-agent.service`) đều là **systemd `--user` units** chạy dưới user `admin` — quản lý bằng `systemctl --user ...`, **không cần `sudo`**.
- Agent **không tự sửa sudoers**, không xin quyền khác. Cần thao tác system-level (vd `nginx`) hoặc quyền mới → báo user thực hiện/grant.
- `admin` vẫn có `(ALL:ALL) ALL` nhưng **có password** → script chạy non-interactive không gọi `sudo`.
- Nếu sau này gom deploy thành 1 script cần quyền root và muốn chạy `sudo` không nhập password:
  - Script **phải** nằm ở thư mục root-owned, vd `/usr/local/sbin/release-token-studio` (root:root, 0755).
  - **Không bao giờ** grant NOPASSWD cho file nằm trong thư mục mà user khác hoặc service ghi được (repo, home, `/tmp`) — đó là privesc thẳng lên root.
  - Dòng sudoers tương ứng:
    ```
    admin ALL=(root) NOPASSWD: /usr/local/sbin/release-token-studio
    ```
  - Đổi path/tên script → phải grant lại, nếu không `sudo -n` sẽ fail và deploy dừng giữa đường.

---

## 8. Design Tokens & UI Contract

Source of truth: `apps/web/src/index.css` (`@theme`) và `apps/web/src/components/ui/Button.tsx`.

### Surfaces & Neutrals (Obsidian Dark)

| Token / Class | Hex | Vai trò |
|---|---|---|
| `agy-canvas` | `#09090b` | App background, modal shell, Monaco editor canvas, PWA `theme-color` |
| `agy-sidebar` | `#131316` | Sidebar, drawers, terminal canvas, tab rails |
| `agy-surface` | `#16161b` | Cards, inputs, secondary buttons, toasts, lightbox bar |
| `agy-elevated` | `#202128` | Popovers, dropdown menus, tooltips, active segmented tabs |
| `agy-code` | `#0d0d10` | Code blocks, tool output blocks |

- **Text**: `zinc-100` (`#f4f4f6`), `zinc-200` / `zinc-300` (body), `zinc-400` / `zinc-500` (secondary), `zinc-600` (muted / disabled).
- **Borders**: `white/[0.06]` (divider), `white/[0.08–0.10]` (surface / popover), `white/[0.12–0.14]` (hover).

### Primary / Brand Accent (Muted Champagne-Stone — vàng sậm)

- `--color-agy-accent`: `#cabca5` — dùng cho `Button variant="primary"`, focus ring (`ring-agy-accent/40`), Monaco/xterm cursor, `GitGraph` main lane.
- `--color-agy-bronze`: `#b6945f` — bronze ấm (tương ứng `lusBronze` của `epiisod`).
- Scale `amber-*` đã được remap toàn bộ trong `@theme` (`50..950`):
  - `50: #f8f6f2` · `100: #f2ede4` · `200: #e0d7c7` · `300: #cabca5` (`= agy-accent`) · `400: #b3a286` · `500: #98866b` · `600: #7c6d56` · `700: #615542` · `800: #473e30` · `900: #2e281f` · `950: #1c1812`.
- Editor / Terminal selection background: `#3a352c`.
- **Không dùng** vàng tươi Tailwind mặc định (`#fbbf24`, `#f5b942`, `#3d3017`).

### Secondary Accent (Muted Coastal Teal — tham khảo `epiisod` `-secondary`)

- `--color-agy-secondary`: `#6ca3b0` (`= coastal-400`) — màu phụ bổ trợ ấm–lạnh cho `agy-accent`, dùng cho `GitGraph` lane 1 / branch ref tags, `LogInspectorModal` (`info` level, `tool_call`/`assistant` badges, `Tools Loaded`), và `Button variant="coastal"`.
- `--color-agy-secondary-deep`: `#3c8493` (`= coastal-500`) — giữ nguyên hex `lusBronze-secondary` của `epiisod`.
- `--color-agy-secondary-surface`: `#172529` (`= coastal-900`) — nền tint dịu cho secondary surface/button/badge.
- Scale `coastal-*` (`50..950`):
  - `50: #f2f8f9` · `100: #dcecef` · `200: #b9d9e0` · `300: #8ec0cb` · `400: #6ca3b0` (`= agy-secondary`) · `500: #3c8493` (`= agy-secondary-deep`) · `600: #326c79` · `700: #295762` · `800: #21434c` · `900: #172529` (`= agy-secondary-surface`) · `950: #0e181b`.

### Semantic Status Colors

Chỉ dùng cho **trạng thái**, KHÔNG dùng làm màu brand, feature icon, hay CTA:

- **Success / Online / Running / Git Added**: `emerald-*` (`300`/`400`/`500`) — online dot, terminal connected, API key configured, copied checkmark, valid token, toast success, cache hit ≥70%, HTTP 2xx, git `A`/`?`, task/schedule status `running`/`active` trong bảng status.
- **Error / Destructive / Offline / Git Deleted**: `rose-*` (`200`/`300`/`400`/`500`/`950`) — thống nhất dùng `rose`, **cấm dùng `red-*`**.
- **Warning / Attention**: `amber-*`.
- **Info / Secondary**: `coastal-*` (`300`/`400`/`500`) — **không dùng `sky-*`**.

### Quy tắc bắt buộc khi thêm/sửa UI

- Brand/feature icons (VPS, Remote Node, modal headers, attach menu, slash commands, active badges/dots trên sidebar & header, primary Save/confirm actions) phải dùng `agy-accent` / `amber-*`, `agy-secondary` / `coastal-*`, hoặc `zinc-*`. Không tự ý chọn `emerald`, `sky`, `blue`, `indigo`, `violet`, `red`.
- Không hardcode `bg-[#...]` cho surface — dùng token `bg-agy-*`. Chỉ dùng hex trực tiếp trong config JS của Monaco/xterm/SVG canvas và phải khớp đúng hex trong bảng token.
- Ngoại lệ duy nhất cho multi-hue: data-viz / observability cần phân biệt nhiều series (`GitGraph.tsx` lanes 2..7 & tag refs; `LogInspectorModal.tsx` correlation IDs).
- **Typography & Controls**: `--font-sans`, `--font-mono`; nút bấm ưu tiên `<Button>` (`apps/web/src/components/ui/Button.tsx`, `rounded-full`, mobile touch targets lớn hơn desktop).

### Badge — style SOLID, cùng pill radius với base Button

- Badge được phép dùng cho trạng thái / nhãn / thông số không tương tác (`Hoạt động`, `Mặc định`, `13%`, `tier`, `-20%`, version, count...), **nhưng bắt buộc style solid**:
  - **Nền đặc (opaque)** — không dùng `bg-*/10`, `bg-*/12`, `bg-*/15` hay nền trong suốt kiểu tint.
  - **Không viền** (`border` / `ring` trang trí) — badge solid không cần border.
  - **Radius `rounded-full`** — giống base `<Button>` (`apps/web/src/components/ui/Button.tsx`), không dùng `rounded`, `rounded-md`, `rounded-lg` cho badge.
  - Text màu tương phản trên nền đặc (`text-zinc-950`/`text-white`/`text-zinc-100`), `font-medium` (hoặc `font-semibold`), kích thước gọn (`px-1.5 py-px text-[10px]` hoặc `px-2 py-0.5 text-[11px]`).
- Bảng màu solid gợi ý (theo Semantic Status Colors):
  - Success/running/online: `bg-emerald-400 text-zinc-950`
  - Warning/attention: `bg-amber-400 text-zinc-950`
  - Error/offline: `bg-rose-500 text-white`
  - Info/secondary: `bg-coastal-500 text-white`
  - Neutral/disabled: `bg-zinc-700 text-zinc-100`
- Có thể giữ dot trạng thái bên trong badge solid; dot dùng `bg-current opacity-80` để tự tương phản (pulse nếu live/running).
- **Ngoại lệ (không phải badge):** phần tử tương tác (button, tab, segmented control, chip chọn được) giữ affordance hiện có; inline code / key / command (`<code>`, `/skill`, MCP server) giữ style chip code.
