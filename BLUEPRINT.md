# Token Studio — Blueprint (bối cảnh thiết kế)

> Tài liệu này giữ bối cảnh và ràng buộc gốc. Kiến trúc hiện tại là **Pure Hub + remote node** — xem [`AGENTS.md`](./AGENTS.md) mục 0. Nội dung dưới đây không thay thế AGENTS.md; khi mâu thuẫn, AGENTS.md và code thắng.

## Mục tiêu gốc

Personal AI-Native Web IDE & Agent Studio (single-user): Code Editor (Monaco) + Git Diff + PTY Terminal + Pluggable Agent Engine, vận hành trên Alibaba Cloud Model Studio Token Plan thay vì khóa vào một agent CLI duy nhất.

## Ràng buộc Token Plan

- Region (Personal Edition): Singapore (`ap-southeast-1`).
- API key `sk-sp-...` chỉ đọc ở backend (env hoặc config `0600` ngoài git repo); không ghi vào workspace, không gửi key đầy đủ về browser.
- Endpoints: OpenAI-compatible `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`, Anthropic-compatible `https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic`.
- Chỉ dùng tương tác cá nhân qua coding/agent tools được hỗ trợ; không làm multi-user SaaS backend hay unattended batch.
- Concurrency theo tier: Lite `1–2`, Essential `2–3`, Standard `3–4`, Pro `6–8` — backend giữ `ConcurrencySemaphore` + idle watchdog tránh rò slot.
- Night discount `22:00–08:00 UTC+8` cho một số model.
- Hệ quả kiến trúc: LLM traffic đi qua adapter bọc CLI/server chính thức, không gọi thẳng bằng key ở client.

## Nguyên tắc còn áp dụng

1. **Core IDE độc lập Agent Engine:** file explorer, Monaco, Git, terminal chạy được không phụ thuộc agent CLI nào.
2. **Protocol-first:** streaming agent qua `StudioEvent` protocol, REST cho cấu hình/quản lý (`packages/protocol` là source of truth cho interface/event — không copy vào doc). Đổi/thêm adapter không phải sửa UI.
3. **Adapter bọc CLI chính thức:** chuẩn hoá output về `StudioEvent`; xử lý song công permission request (không bỏ qua gây deadlock); abort phải kill cả process group.

## Bất biến bảo mật

- HTTP/WS: kiểm `Host`; mutating route kiểm `Origin` khi có; xác thực Studio token hoặc Cloudflare Access, thiếu/sai đều bị chặn.
- Secret chỉ ở backend, file config `0600` ngoài git repo; API trả client chỉ `configured` + preview rút gọn.
- FS boundary symlink-safe (realpath, chặn escape), giới hạn kích thước file/diff đọc qua API.
- File editing có optimistic locking (`expectedHash`, `409` khi disk đã đổi) và chống self-write echo.
- Monaco reload file chưa sửa phải giữ Undo stack.

## Toolchain

TypeScript `^7.0.2`, pnpm `10.6.3`, Node.js >= 22, Vite + Tailwind cho web, `tsc -b` cho Node packages. Cấu trúc monorepo: xem [`README.md`](./README.md).

Roadmap phase cũ (MVP/Phase 2) đã hoàn thành hoặc thay thế bởi kiến trúc Pure Hub nên đã gỡ khỏi tài liệu này.
