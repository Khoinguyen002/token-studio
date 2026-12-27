# Token Studio

**AI-Native Web IDE & Multi-Agent Control Plane** — browser workspace điều phối coding agent trên máy local/remote, built with React, TypeScript, Hono, WebSockets và Go fleet agent (`sf`).

## Key Features

- **Agent streaming:** WebSocket realtime, tool-call batching, slash-token input, session orchestration.
- **Code & Git:** Monaco editor, file tree, resizable panels, Git commit graph, diff.
- **Terminal:** PTY thật trong browser, resize trực tiếp.
- **Document previews:** PDF, DOCX, XLSX, ảnh, text/code.
- **Agent adapters:** Claude Code, OpenCode, Codex, ACP — interface thống nhất, concurrency semaphore.
- **Remote fleet (`services/sf`):** Go agent nối máy Linux/macOS/Windows về Hub.
- **Background tasks & MCP:** cron/schedule, wakeup dispatcher, MCP proxy, Web Push/FCM.
- **Security:** Cloudflare Access JWT (fail-closed), symlink-safe FS boundary, secret redaction trong log/LLM proxy.

## Monorepo

```text
token-studio/
├── apps/
│   ├── web/        # React 19 + Vite + Tailwind + Monaco + xterm.js
│   ├── server/     # Hono API, WebSocket hub, SQLite, MCP proxy
│   └── android/    # Android companion client
├── packages/
│   ├── protocol/   # Shared types & event schemas
│   └── adapters/   # CLI/ACP agent adapters
├── services/sf/    # Go fleet agent & hub transport
├── deploy/         # VPS setup & Cloudflare Access guide
└── scripts/        # Dev runner, build guard, tracing
```

Stack: React 19, TypeScript, Vite, Tailwind CSS, Monaco, xterm.js · Node.js, Hono, `ws`, Zod · Go (`services/sf`) · pnpm workspaces, `tsc -b`, Node native tests.

## Local Development

Prerequisites: Node.js >= 22, pnpm 10+. Go 1.22+ chỉ cần khi build/test `services/sf`.

```bash
pnpm install
cp .env.example .env
pnpm typecheck
pnpm dev
```

## Build & Test

```bash
pnpm build
node --test apps/web/src/**/*.test.mjs apps/server/src/**/*.test.mjs
pnpm test:sf
```

Kiến trúc hiện tại và quy trình vận hành: xem [`AGENTS.md`](./AGENTS.md). Bối cảnh thiết kế gốc: [`BLUEPRINT.md`](./BLUEPRINT.md).

## License

[MIT](./LICENSE)
