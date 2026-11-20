# Token Studio — Architecture Blueprint & Implementation Plan `[REVISED]`

> **Mục tiêu:** Xây dựng một **Personal AI-Native Web IDE & Agent Studio** chạy local (single-user), vượt chuẩn AGY Studio nhờ tích hợp **Code Editor (Monaco) + Git Diff + Real PTY Terminal + Pluggable Agent Engine**, vận hành trên **Alibaba Cloud Model Studio Token Plan** (`sk-sp-...`) thay vì bị khóa vào `agy acp`.
>
> *Bản này đã qua bước phản biện kiến trúc độc lập (Maker-Checker) và tích hợp 6 nhóm gia cố về TS 7/Node 26, Localhost Security, Bidirectional ACP/Claude CLI, Symlink-safe FS, Monaco Undo-safe reload, và Real Python3 PTY Resize.*

---

## 1. Bối cảnh, Nguyên tắc thiết kế & Chính sách Token Plan

### 1.1. Ràng buộc từ Alibaba Cloud Model Studio Token Plan (Verified)
- **Region bắt buộc (Personal Edition):** Singapore (`ap-southeast-1`).
- **API Key:** Dạng `sk-sp-...`, **tuyệt đối chỉ đọc ở backend** (từ `process.env.TOKEN_PLAN_API_KEY` hoặc `~/.config/token-studio/config.json` quyền `0600` nằm **ngoài** mọi git repo — không bao giờ ghi `.env.local` vào workspace hay gửi key đầy đủ về browser).
- **Endpoints chính thức:**
  - OpenAI-compatible: `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`
  - Anthropic-compatible: `https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic`
  - Multimodal (Phase 2 qua Local MCP): `/api/v1/services/aigc/...`, `/api/v1/services/audio/...`, `wss://token-plan.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime`
- **Usage Policy Compliance:** Token Plan chỉ cho phép sử dụng tương tác cá nhân qua các coding/agent tools được hỗ trợ (`claude-code`, `opencode`, `qwen-code`, `codex`, `openclaw`...), không dùng làm multi-user SaaS backend hay unattended batch script.
  - **Giải pháp kiến trúc:** Toàn bộ LLM traffic đi qua các **Agent Adapter bọc CLI/server chính thức** (`ClaudeCodeAdapter`, `OpenCodeAdapter`, `AcpAdapter`, Phase 2 thêm `CodexAdapter`), chỉ bind `127.0.0.1` cho 1 user local.
- **Giới hạn Concurrency & Credits:**
  - Personal tier concurrency: Lite (`1–2`), Essential (`2–3`), Standard (`3–4`), Pro (`6–8`). Backend bắt buộc có `ConcurrencySemaphore` cấu hình qua env `MAX_CONCURRENT_AGENTS` kèm idle watchdog timeout tránh rò rỉ slot.
  - Night discount: `22:00–08:00 UTC+8` (`21:00–07:00 GMT+7`) cho một số model Qwen3.8 / DeepSeek-V4.

### 1.2. Nguyên tắc kiến trúc cốt lõi (Anti-Lock-in)
1. **Tách rời Core IDE khỏi Agent Engine:** File explorer, Monaco Code Editor, Git Diff, File Watcher, PTY Terminal hoạt động độc lập 100%, không phụ thuộc bất kỳ agent CLI nào.
2. **Protocol-First (`@studio/protocol`):** Frontend chỉ giao tiếp qua 1 bộ **Studio Event Protocol** bất biến (TypeScript 7 + Zod). Đổi/thêm adapter ở backend không phải sửa UI.
3. **Good-Enough MVP chạy ngay:** Tận dụng `claude` CLI đã cài sẵn làm adapter sẵn sàng ngay lập tức, kèm `OpenCodeAdapter` (HTTP/SSE) và `AcpAdapter` (bidirectional JSON-RPC stdio) trong cùng registry.

---

## 2. Kiến trúc hệ thống & Toolchain `[REVISED: TS 7.0.2 + Node 26 + Vite 8]`

### 2.1. Chiến lược TypeScript 7.0.2 trên Monorepo
TS 7 (native compiler) bỏ `moduleResolution: "node"`, `baseUrl`, và đặt `types: []` mặc định. Để chạy sạch không đụng lỗi Node 26 `strip-types`:
- **Node packages (`@studio/protocol`, `@studio/adapters`, `@studio/server`):** Kế thừa `tsconfig.base.json` (`"module": "nodenext"`, `"moduleResolution": "nodenext"`, `"target": "es2024"`, `"rootDir": "./src"`, `"outDir": "./dist"`, `"composite": true`, `"types": ["node"]`), biên dịch chuẩn bằng `tsc -b` (TS 7.0.2). Export `package.json` trỏ vào `./dist/index.js` và `./dist/index.d.ts`.
- **Web app (`@studio/web`):** `tsconfig.json` riêng dùng `"module": "esnext"`, `"moduleResolution": "bundler"`, `"jsx": "react-jsx"`, `"types": ["vite/client"]`, build/dev bằng Vite 8 + Tailwind v4.
- **Dev workflow:** `tsc -b --watch` biên dịch siêu nhanh (native TS 7) song song với `node --watch apps/server/dist/index.js` + `vite`.

```text
┌───────────────────────────────────────────────────────────────────────────┐
│  apps/web (React 19 + Vite 8 + Tailwind v4 + Monaco + xterm.js)           │
│  ┌──────────────┬──────────────────────────────┬────────────────────────┐ │
│  │ File Tree    │ Monaco Code Editor & Diff    │ Agent Studio Panel     │ │
│  │ + Git Status │ (Multi-tab, Cmd+S, Conflict) │ - Adapter & Model Pick │ │
│  │              ├──────────────────────────────┤ - Thinking + Tool Logs │ │
│  │              │ Real PTY Terminal (xterm.js) │ - Attach Active File   │ │
│  └──────────────┴──────────────────────────────┴────────────────────────┘ │
└─────────────────────────────▲───────────────────────▲─────────────────────┘
                              │ HTTP REST + Token     │ WebSocket + Origin/Token
┌─────────────────────────────▼───────────────────────▼─────────────────────┐
│  apps/server (Node.js 26 + TS 7 + Hono + ws) — Bind 127.0.0.1 only       │
│  ┌──────────────────────────────┐  ┌────────────────────────────────────┐ │
│  │ Workspace & IDE Services     │  │ Agent Orchestrator                 │ │
│  │ - Symlink-safe FS + Hash lock│  │ - Session Store (cwd-bound resume) │ │
│  │ - Chokidar (debounced/ignore)│  │ - ConcurrencySemaphore + Watchdog  │ │
│  │ - Git Status / Diff (capped) │  │ - AdapterRegistry                  │ │
│  │ - Python3 Real PTY + Resize  │  │   ├─ ClaudeCodeAdapter (ready)     │ │
│  └──────────────────────────────┘  │   ├─ OpenCodeAdapter (HTTP/SSE)    │ │
│                                    │   └─ AcpAdapter (Bidirectional RPC)│ │
│                                    └────────────────────────────────────┘ │
└─────────────────────────────────────────────────────┬─────────────────────┘
                                                      │ Env: sk-sp-... (from ~/.config/token-studio)
                                                      ▼
                                  Alibaba Cloud Model Studio (ap-southeast-1)
```

### 2.2. Cấu trúc Monorepo (`pnpm` workspaces)

```text
/
├── BLUEPRINT.md                  # Tài liệu kiến trúc & roadmap này
├── package.json                  # Workspace scripts (dev, build, typecheck)
├── pnpm-workspace.yaml
├── tsconfig.base.json            # Shared strict TypeScript 7 Node config
├── tsconfig.json                 # Project references root cho `tsc -b`
├── .env.example                  # Mẫu cấu hình env (không commit key thật)
├── packages/
│   ├── protocol/                 # @studio/protocol: Shared types, Zod schemas, Model Catalog
│   └── adapters/                 # @studio/adapters: ConcurrencySemaphore + ClaudeCode + OpenCode + ACP
└── apps/
    ├── server/                   # @studio/server: Hono + ws + Symlink-safe FS + Git + Python3 PTY + Sessions
    │   └── scripts/pty_bridge.py # ~55 dòng Python3 PTY helper hỗ trợ real TIOCSWINSZ resize trên macOS
    └── web/                      # @studio/web: React 19 + Vite 8 + Tailwind v4 + Monaco + xterm.js
```

---

## 3. Chi tiết Interface cốt lõi (`AgentEngine` & `StudioEvent`) `[REVISED]`

```ts
export interface AgentEngine {
  readonly id: AdapterId; // 'claude-code' | 'opencode' | 'acp' | 'codex'
  readonly label: string;
  checkAvailability(): Promise<AdapterStatus>;
  runTurn(input: RunTurnInput, emit: (event: StudioEvent) => void, signal: AbortSignal): Promise<RunTurnResult>;
}
```

Mọi adapter chuẩn hoá output về `StudioEvent`:
- `turn_start` — bắt đầu turn, gắn `sessionId`, `adapterId`, `model`
- `thinking_delta` — luồng suy nghĩ/reasoning (render dạng khối thu gọn giống AGY)
- `text_delta` — luồng markdown trả lời chính
- `tool_call` / `tool_result` — hiển thị tool đang chạy, tham số, kết quả
- `permission_request` — chuẩn bị sẵn cho luồng duyệt tool interactive (Phase 1.5) và ghi log quyết định auto-policy ở MVP
- `usage` — thống kê input/output/cached tokens ước lượng của turn
- `error` / `turn_done` — kết thúc hoặc báo lỗi rõ nguyên nhân

---

## 4. Gia cố Bảo mật, Race Condition & Stability `[REVISED]`

1. **Chống Local RCE / CSRF / DNS Rebinding:**
   - Server **chỉ listen `127.0.0.1`**, bắt buộc kiểm tra `Host` header (`127.0.0.1:<port>` | `localhost:<port>`).
   - Sinh **per-boot Auth Token** (`crypto.randomBytes(24)` hoặc `STUDIO_AUTH_TOKEN`), lưu vào `~/.config/token-studio/runtime.token` (`0600`).
   - Mọi mutating HTTP route (`POST`/`PUT`/`DELETE`) và mọi WebSocket upgrade bắt buộc hợp lệ `Origin` (khi từ browser) **và** mang `x-studio-token` / `Authorization: Bearer <token>` (Vite dev proxy tự đính kèm header từ cùng `STUDIO_AUTH_TOKEN` ở local dev nên UX mượt mà mà vẫn chặn request trái phép).
2. **Bảo mật API Key (`sk-sp-...`):**
   - Lưu runtime settings tại `~/.config/token-studio/config.json` (`0600`), tách hoàn toàn khỏi mọi git repo. API trả về client chỉ gồm `configured: boolean` + `keyPreview: "sk-sp-…xxxx"`.
3. **Symlink-safe Path Jail + Concurrency-safe File Editing:**
   - `resolveSafePath` dùng `fs.realpathSync` trên target (hoặc leo lên thư mục cha gần nhất nếu file mới) để chặn 100% symlink escape.
   - Chặn đọc file > 2MB hoặc file binary (null-byte check 8KB đầu); giới hạn `git diff` tối đa 1MB.
   - **Self-write echo suppression & Optimistic Locking:** `PUT /api/workspace/file` nhận `expectedHash` (trả `409 Conflict` nếu disk đã thay đổi bởi Agent). Backend giữ `recentWrites` (path + SHA-256, TTL 1.5s) để `chokidar` không bắn cảnh báo giả sau khi user bấm `Cmd+S`.
   - Trong Monaco, khi reload file chưa sửa (`!isDirty`), dùng `model.pushEditOperations` thay vì `setValue` để **bảo toàn Undo stack (`Cmd+Z`)**.
   - `chokidar` ignore `node_modules`, `.git`, `dist`, `.pnpm-store` và debounce/batch 100ms.
4. **Đổi `workspaceRoot` an toàn:**
   - Chặn đổi workspace khi đang có agent turn chạy; khi đổi sẽ đóng watcher cũ, hủy terminal/session binding theo `cwd` cũ, và khởi tạo lại watcher mới.
5. **Chống Hang & Zombie Process cho 3 Adapters:**
   - **`ClaudeCodeAdapter`**: chạy `claude -p --output-format stream-json --verbose --include-partial-messages --permission-mode <mode> --permission-prompts none` (mặc định `acceptEdits`, user chọn được `plan`/`acceptEdits`/`dontAsk`/`bypassPermissions`), xóa `CLAUDECODE` khỏi child env, dùng `detached: true` và kill cả process group (`-pid`) khi abort. `--resume` chỉ dùng khi khớp `cwd`.
   - **`AcpAdapter`**: line-buffered NDJSON (cap 4MB/line), drain `stderr` vào ring buffer, **bắt buộc xử lý song công** request từ agent (`session/request_permission` trả JSON-RPC response theo policy thay vì bỏ qua gây deadlock), gửi `session/cancel` + kill process group `-pid` khi abort.
   - **`OpenCodeAdapter`**: kết nối `opencode serve` qua HTTP REST + SSE kèm idle watchdog timeout (120s), tự gọi `POST /session/{id}/abort` khi hủy/timeout để không rò rỉ slot `ConcurrencySemaphore`.
6. **Real PTY Terminal trên macOS (không vỡ `node-gyp` trên Node 26):**
   - Dùng helper Python 3 (`apps/server/scripts/pty_bridge.py`) tạo PTY thật qua `pty.openpty()` + `fcntl.ioctl(TIOCSWINSZ)`, nhận resize `{cols, rows}` qua control FD 3 tách biệt với stdin → `xterm.js` resize mượt 100% cho `zsh`, `vim`, `htop`, `claude` mà không cần biên dịch C++.

---

## 5. Lộ trình nâng cấp (Roadmap)

- **Phase 1 (MVP — Triển khai ngay):**
  - Monorepo `pnpm` + **TypeScript 7.0.2** (`tsc -b` + Vite 8 + Node 26).
  - Core IDE: File Explorer + Git status/diff + Monaco Editor (multi-tab, diff viewer, conflict detection, Undo-safe live reload) + Real Python3 PTY Terminal (`xterm.js`).
  - Agent Studio: `AgentEngine` registry + 3 adapters (`ClaudeCodeAdapter`, `OpenCodeAdapter`, `AcpAdapter`) + Alibaba Token Plan model picker + Night Discount badge + Concurrency Semaphore + Attach active file/selection.
- **Phase 2 (Enhancements):**
  - **Interactive Permission Modal** nối vào event `permission_request` (duyệt từng lệnh Bash/Edit trực tiếp trên UI).
  - **LSP Bridge (`vscode-ws-jsonrpc`)**: nối `typescript-language-server` / `gopls` vào Monaco và đẩy diagnostics lỗi compile tự động cho Agent.
  - **Local Multimodal MCP Server**: bọc Alibaba Token Plan Image (`qwen-image-3.0-pro`), Video (`wan3.0-video` kèm hộp thoại xác nhận Credits), TTS/ASR/Realtime Voice thành MCP tool + Artifacts Pane.
  - **CodexAdapter (`codex app-server`)**: tận dụng `wire_api = "responses"` cho Built-in Web Search & Code Interpreter.
  - **SQLite Persistence & Git Checkpoint/Revert** + **Subagents / Parallel Sessions UI**.

---

## 6. Kế hoạch xác minh (Verification Plan)

1. `pnpm install` sạch lỗi trên Node v26 + pnpm 10.
2. `pnpm typecheck` bằng **TypeScript 7 (`tsc --version` = 7.0.x)** pass 0 errors trên toàn bộ 4 workspaces.
3. `pnpm build` biên dịch sạch cả Node packages (`tsc -b`) lẫn Vite 8 frontend bundle.
4. Khởi chạy server & web thật, kiểm thử trực tiếp:
   - Bảo mật: từ chối request thiếu token/sai Host, chấp nhận request hợp lệ.
   - Workspace API: tree, read, write + `409 Conflict` hash check, symlink escape blocked, git status/diff.
   - Terminal WS: real PTY echo + resize `cols/rows` không lỗi.
   - Agent Registry API: nhận diện đúng `claude-code` (ready), `opencode` (not installed + install hint), `acp` (configurable), và xử lý lỗi thiếu key sạch sẽ.
