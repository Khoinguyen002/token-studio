# Token Studio

**AI-Native Web IDE & Multi-Agent Control Plane** built with React, TypeScript, Hono, WebSockets, and a Go fleet agent (`sf`).

Token Studio provides a unified browser workspace for orchestrating coding agents across local and remote machines — combining real-time agent streaming, Monaco code editing, Git history visualization, interactive PTY terminals, and rich in-browser document previews inside a type-safe `pnpm` monorepo.

---

## Key Features

### Frontend Workspace (`apps/web`)
- **Real-Time Agent Streaming:** Live WebSocket streaming (`ws`) with smooth token rendering (`useSmoothStream`), tool-call activity batching, slash-token input (`SlashTokenInput`), and session orchestration (`useStudioSessions`).
- **Integrated Code & Git Workspace:** Monaco Editor (`@monaco-editor/react`), file tree explorer, resizable panels, and interactive Git commit graph (`GitGraph`).
- **Interactive PTY Terminal:** Browser-based terminal powered by `@xterm/xterm` + fit addon with live resize support.
- **In-Browser Document Previews:** Native preview modals for **PDF** (`pdfjs-dist`), **DOCX** (`docx-preview`), **XLSX** (`xlsx-parser` with unit tests), images, and plain-text/code artifacts.
- **Resilient UI Engineering:** Error boundaries, `lazyWithRetry` code splitting, visual viewport adaptation for mobile/PWA, click-guard deduplication, and real-time log inspection (`LogInspectorModal`).

### Control Plane, Adapters & Security (`apps/server`, `packages/*`, `services/sf`)
- **Pluggable Agent Adapters (`@studio/adapters`):** Unified streaming interface with concurrency semaphore for `Claude Code`, `OpenCode`, `Codex`, and `ACP` runtimes.
- **Shared Typed Contracts (`@studio/protocol`):** End-to-end TypeScript protocol definitions shared across web client, server, and adapters.
- **Remote Fleet Orchestration (`services/sf`):** Lightweight Go fleet service connecting remote Linux/macOS nodes to the hub, verified with `go test -race` and `go vet`.
- **Background Tasks & MCP Integration:** Built-in cron/schedule manager, wakeup dispatcher, MCP server proxy, and Web Push / FCM notifications.
- **Security by Design:** Fail-closed Cloudflare Access RS256 JWT/JWKS verification (`cf-access.ts`), symlink-safe filesystem boundary guards (`workspace/security.ts`), and automated secret redaction in the logging/LLM proxy (`logging/redact.ts`).

---

## Monorepo Architecture

```text
token-studio/
├── apps/
│   ├── web/            # React 19, TypeScript, Vite, Tailwind CSS, Monaco, xterm.js, PDF/DOCX/XLSX previews
│   ├── server/         # Hono API, WebSocket hub, SQLite persistence, MCP proxy, CF Access JWT auth
│   └── android/        # Companion Android client wrapper
├── packages/
│   ├── protocol/       # Shared TypeScript protocol & event schemas
│   └── adapters/       # Pluggable CLI/ACP agent adapters + concurrency control
├── services/
│   └── sf/             # Go fleet agent & E2EE vault/hub transport
├── deploy/             # Production VPS setup & Cloudflare Access deployment guide
└── scripts/            # Dev runner, production build guard, and tracing utilities
```

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS, React Router, Monaco Editor, xterm.js, Motion, `pdfjs-dist`, `docx-preview`
- **Backend:** Node.js, Hono, WebSockets (`ws`), Zod, Web Push
- **Fleet / Systems:** Go (`services/sf`)
- **Tooling & Quality:** `pnpm` Workspaces, TypeScript Project References (`tsc -b`), Node native unit tests (`.test.mjs`), Go race detector (`go test -race`)

---

## Local Development

### Prerequisites
- Node.js >= 22 & `pnpm` 10+
- Go 1.22+ *(optional, only needed to build/test `services/sf`)*

### Quick Start

```bash
# 1. Install dependencies
pnpm install

# 2. Configure environment
cp .env.example .env

# 3. Run typecheck across all workspace packages
pnpm typecheck

# 4. Start dev servers (libs + server + web)
pnpm dev
```

### Build & Test

```bash
# Full production build (with prebuild safety guard)
pnpm build

# Run TypeScript unit tests (web & server)
node --test apps/web/src/**/*.test.mjs apps/server/src/**/*.test.mjs

# Run Go fleet service tests with race detector
pnpm test:sf
```

---

## License

[MIT](./LICENSE)
