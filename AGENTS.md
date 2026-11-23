# AGENTS.md — Token Studio

Contract của repo. Codex đọc file này native (project scope). Áp dụng cho **mọi** agent và người.
Đọc hết mục 1 trước khi sửa bất cứ dòng nào.

---

## 0. Sự thật cốt lõi

- Prod chạy tại `/home/admin/token-studio`, service `token-studio` (systemd), `127.0.0.1:4310`, phía trước là nginx + Cloudflare Access (`agent.dounus.id.vn`).
- Node `24.20.0`, pnpm `10.6.3` (pin trong `packageManager`).
- **Prod phải luôn chạy đúng một commit đã push trên `main`.** Không có ngoại lệ.
- Không đưa code lên prod bằng rsync / scp / copy tay.
- "Xong" = typecheck pass + build pass + verify sau restart + báo cáo sha/file/dirty.

---

## 1. Trước khi sửa (bắt buộc)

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

---

## 2. Trường hợp A — m đang đứng trên VPS (agent chạy trực tiếp)

Dấu hiệu: `/home/admin/token-studio/.git` tồn tại, `systemctl is-active token-studio` = `active`.

**Thứ tự bắt buộc:**

1. **Sửa code** trong scope được giao.
2. **Build libs + Typecheck** (chạy trước khi commit/push; `pnpm typecheck` ở root có lỗi TS6310 pre-existing, dùng per-package):
   ```bash
   pnpm run build:libs
   pnpm --filter @studio/protocol typecheck
   pnpm --filter @studio/adapters typecheck
   pnpm --filter @studio/server typecheck
   pnpm --filter @studio/web typecheck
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
   - Kiểm trước `activeSessions` để không giết turn đang chạy dở (kể cả project khác):
     ```bash
     curl -fsS http://127.0.0.1:4310/api/health
     ```
     **Lưu ý auth:** `/api/health` đi qua middleware auth của `/api/*` (cần `x-studio-token` hoặc Cloudflare Access). Khi prod đã cấu hình `authToken`, curl trần từ shell trả **401**. Agent không được đọc token/config → dùng fallback **read-only DB** (status turn được flush ngay mỗi `turn_status`, phản ánh live state):
     ```bash
     node -e 'const{DatabaseSync}=require("node:sqlite");const db=new DatabaseSync("/var/lib/token-studio/studio.db",{readOnly:true});console.log(db.prepare("SELECT t.id,t.session_id,t.seq,t.status,s.title FROM turns t JOIN sessions s ON s.id=t.session_id WHERE t.status IN (?,?)").all("queued","running"));db.close();'
     ```
   - Khi `activeSessions` rỗng (hoặc được user xác nhận):
     ```bash
     sudo systemctl restart token-studio
     ```
     Deploy từ trong app: turn duy nhất đang chạy thường là **turn của chính agent deploy** — restart sẽ giết nó (`status='error'`). Phải nêu rõ và chờ user xác nhận. Quy trình: restart là **hành động cuối** của turn (agent chết ngay sau đó); user reload browser; **turn mới** chạy verify 3 lệnh ở bước 6 + `PRAGMA user_version` rồi báo cáo. Không dùng script detached.
   Vì sao phải restart: node giữ module cũ trong RAM, `apps/server/dist` mới chỉ có trên đĩa; migration DB + `recoverInterruptedTurns()` chỉ chạy lúc boot.
   Downtime ~15–16s; turn đang chạy bị đánh `status='error'`.
6. **Verify** — 3 lệnh này, dán output vào báo cáo:
   ```bash
   systemctl is-active token-studio
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4310/     # phải là 200
   journalctl -u token-studio -n 15 --no-pager | tail -5               # phải thấy "Server listening"
   ```
7. **Báo cáo**: commit sha, file đã sửa, kết quả verify, phần còn dirty ngoài scope.

### Sửa ở đâu thì cần gì

| Thay đổi | Build | Restart |
|---|---|---|
| `apps/web/**` (UI thuần) | `pnpm --filter @studio/web build` | ❌ — node serve `apps/web/dist` read-from-disk mỗi request, chỉ cần user reload browser. **Nhưng FE mới live ngay trên prod** |
| `apps/server/**`, `packages/**` | `pnpm build` | ✅ |
| `apps/server/src/db/database.ts` (migration) | `pnpm build` | ✅ — migration chạy lúc boot |
| `.env` / unit file / nginx | — | ✅ — và phải nêu rõ đây là cấu hình prod |

Nếu chỉ đổi web: bỏ bước 5, nhưng vẫn phải verify (`curl` 200 + xác nhận `index.html` trỏ tới bundle mới).

---

## 3. Trường hợp B — m ở máy khác (laptop/Mac), deploy lên VPS

1. Clone & cài:
   ```bash
   git clone https://github.com/Khoinguyen002/token-studio.git && cd token-studio
   pnpm install --frozen-lockfile
   ```
2. Dev local: `pnpm dev` (build libs + server + vite).
3. Deploy: **push trước, rồi để VPS pull**.
   - Nếu chỉ sửa `apps/web/**` (UI thuần):
     ```bash
     ssh vps 'cd /home/admin/token-studio \
       && git fetch -q origin \
       && git merge --ff-only origin/main \
       && pnpm install --frozen-lockfile \
       && pnpm --filter @studio/web build'
     ```
   - Nếu sửa `apps/server/**` hoặc `packages/**` (kiểm active turns trước khi restart — `/api/health` cần auth nên dùng fallback DB read-only ở bước 5 mục 2; còn turn đang chạy thì **dừng, hỏi user**):
     ```bash
     ssh vps 'cd /home/admin/token-studio \
       && git fetch -q origin \
       && git merge --ff-only origin/main \
       && pnpm install --frozen-lockfile \
       && pnpm build \
       && sudo systemctl restart token-studio \
       && systemctl is-active token-studio'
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
- Đọc/in `config.json`, `runtime.token`, `.env`, `/proc/*/environ`.

---

## 5. Đường dẫn vận hành

| Thứ | Đường dẫn |
|---|---|
| DB | `/var/lib/token-studio/studio.db` (sqlite, version ở `PRAGMA user_version`) |
| Logs DB | `/var/lib/token-studio/logs/logs.db` |
| Config | `/var/lib/token-studio/config.json` ← chứa API key, **không đọc/in** |
| Codex home | `/var/lib/token-studio/codex-home` |
| Web build | `apps/web/dist` (node serve trực tiếp, không cần root riêng trong nginx) |
| Service | `token-studio` — kiểm bằng `systemctl cat token-studio` |
| ssh-fleet (`sf`) | `services/sf/` (Go daemon + CLI); test bằng `pnpm test:sf`, build release `/dl/*` bằng `pnpm build:sf` → `services/sf/dist/` |
| `sf hub` releases | `SF_RELEASES_DIR` (hoặc `<DataDir>/releases`): chứa `sf-*`, `SHA256SUMS.txt`, `VERSION` phục vụ qua `/dl/*` (bearer token + CF Service Token, không dùng URL public) |

Migration DB tự chạy lúc boot (`openDb`), idempotent, tăng `user_version`. Không chạy migration tay.

---

## 6. Bẫy đã từng xảy ra — đừng lặp lại

1. Deploy code chưa commit → lần sau pull/reset là mất.
2. Hai agent cùng sửa một working tree → file bị ghi đè chéo, commit của nhau bị revert âm thầm.
3. `rm .env.example` rồi commit → mất template env.
4. Tưởng build web phải restart server. Không cần, nhưng nhớ FE mới **live ngay**.
5. `pnpm typecheck` ở root báo TS6310 (pre-existing) — dùng typecheck per-package.
6. `packages/protocol` sửa type mà quên build → `apps/server/dist` vẫn dùng **d.ts + zod cũ** trong `packages/protocol/dist`; zod sẽ strip field mới và lỗi xảy ra **âm thầm** (API trả 200 nhưng field không lưu).
7. Sửa Go code ở `services/sf/` nhưng quên chạy `pnpm build:sf` / build lại binary và restart service `sf hub` riêng (khác với `token-studio`, `pnpm build` ở root chỉ build JS/TS).

---

## 7. Sudo / quyền

Hiện tại `admin` chỉ được NOPASSWD đúng 2 lệnh:

```
(root) NOPASSWD: /usr/bin/systemctl restart token-studio
(root) NOPASSWD: /usr/bin/systemctl status token-studio --no-pager -l
```

- Agent **không tự sửa sudoers**, không xin quyền khác. Cần quyền mới → báo user grant.
- `admin` vẫn có `(ALL:ALL) ALL` nhưng **có password** → script chạy non-interactive chỉ dùng được đúng 2 lệnh NOPASSWD ở trên.
- Nếu sau này gom deploy thành 1 script và muốn chạy `sudo` không nhập password:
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
- Scale `amber-*` đã được remap toàn bộ trong `@theme` (`50..950`):
  - `50: #f8f6f2` · `100: #f2ede4` · `200: #e0d7c7` · `300: #cabca5` (`= agy-accent`) · `400: #b3a286` · `500: #98866b` · `600: #7c6d56` · `700: #615542` · `800: #473e30` · `900: #2e281f` · `950: #1c1812`.
- Editor / Terminal selection background: `#3a352c`.
- **Không dùng** vàng tươi Tailwind mặc định (`#fbbf24`, `#f5b942`, `#3d3017`).

### Semantic Status Colors

Chỉ dùng cho **trạng thái**, KHÔNG dùng làm màu brand, feature icon, hay CTA:

- **Success / Online / Running / Git Added**: `emerald-*` (`300`/`400`/`500`) — online dot, terminal connected, API key configured, copied checkmark, valid token, toast success, cache hit ≥70%, HTTP 2xx, git `A`/`?`, task/schedule status `running`/`active` trong bảng status.
- **Error / Destructive / Offline / Git Deleted**: `rose-*` (`200`/`300`/`400`/`500`/`950`) — thống nhất dùng `rose`, **cấm dùng `red-*`**.
- **Warning / Attention**: `amber-*`.

### Quy tắc bắt buộc khi thêm/sửa UI

- Brand/feature icons (VPS, Remote Node, modal headers, attach menu, slash commands, active badges/dots trên sidebar & header, primary Save/confirm actions) phải dùng `agy-accent` / `amber-*` hoặc `zinc-*`. Không tự ý chọn `emerald`, `sky`, `blue`, `indigo`, `violet`, `red`.
- Không hardcode `bg-[#...]` cho surface — dùng token `bg-agy-*`. Chỉ dùng hex trực tiếp trong config JS của Monaco/xterm/SVG canvas và phải khớp đúng hex trong bảng token.
- Ngoại lệ duy nhất cho multi-hue: data-viz / observability cần phân biệt nhiều series (`GitGraph.tsx` lanes 1..7 & ref tags; `LogInspectorModal.tsx` correlation IDs & wire role/level badges).
- **Typography & Controls**: `--font-sans`, `--font-mono`; nút bấm ưu tiên `<Button>` (`apps/web/src/components/ui/Button.tsx`, `rounded-full`, mobile touch targets lớn hơn desktop).
