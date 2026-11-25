import { useCallback, useEffect, useRef, useState } from "react";

export interface ClipboardImageSuggestion {
  file: File;
  /** Object URL để hiện thumbnail (được revoke khi chip đóng). */
  url: string;
  /**
   * Lúc app phát hiện ảnh trong clipboard — KHÔNG phải lúc chụp màn hình.
   * Clipboard API không trả timestamp nên đây là mốc gần nhất có thể biết.
   */
  detectedAt: number;
}

/** Chip tự biến mất sau 10s kể từ lúc phát hiện ảnh. */
const SUGGEST_TTL_MS = 10_000;
const POLL_MS = 2500;

async function readClipboardImageFile(): Promise<File | null> {
  const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (!clip?.read) return null;
  const items = await clip.read();
  for (const item of items) {
    const type = item.types.find((t) => t.startsWith("image/"));
    if (!type) continue;
    const blob = await item.getType(type);
    if (!blob || blob.size === 0) continue;
    const ext = type === "image/jpeg" ? "jpg" : type === "image/webp" ? "webp" : (type.split("/")[1] ?? "png");
    return new File([blob], `clipboard-${Date.now()}.${ext}`, { type });
  }
  return null;
}

async function fileHash(file: File): Promise<string> {
  try {
    const buf = await file.arrayBuffer();
    if (globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest("SHA-256", buf);
      return Array.from(new Uint8Array(digest).slice(0, 12))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    return `${file.size}:${file.type}`;
  } catch {
    return `${file.size}:${file.type}`;
  }
}

/**
 * Gợi ý dán ảnh vừa copy/chụp vào composer.
 *
 * Cơ chế thật của web: Clipboard API không có event "clipboard changed", và
 * `navigator.clipboard.read()` cần quyền `clipboard-read` (+ user activation ở
 * lần đầu). Nên hook này:
 *  - Chỉ bắt đầu dò sau khi tab được focus lại (vd: chụp màn hình xong quay về)
 *    hoặc sau khi có thao tác của người dùng;
 *  - Poll nhẹ mỗi 2.5s khi tab đang focus;
 *  - Mỗi ảnh mới (hash khác) hiện chip gợi ý, tự hết hạn sau 10s;
 *  - Ảnh đã gợi ý/bỏ qua/dán rồi thì không gợi ý lại trong phiên trang.
 */
export function useClipboardImageSuggest(enabled: boolean) {
  const [suggestion, setSuggestion] = useState<ClipboardImageSuggestion | null>(null);
  const suggestionRef = useRef<ClipboardImageSuggestion | null>(null);
  const hashRef = useRef<string | null>(null);
  const seenRef = useRef<Set<string>>(new Set());
  const busyRef = useRef(false);
  const armedRef = useRef(false);
  const needGestureRef = useRef(false);
  const deniedRef = useRef(false);
  const expireTimerRef = useRef<number | null>(null);

  const clear = useCallback((markSeen: boolean) => {
    if (expireTimerRef.current !== null) {
      window.clearTimeout(expireTimerRef.current);
      expireTimerRef.current = null;
    }
    const current = suggestionRef.current;
    if (current) URL.revokeObjectURL(current.url);
    if (markSeen && hashRef.current) seenRef.current.add(hashRef.current);
    suggestionRef.current = null;
    hashRef.current = null;
    setSuggestion(null);
  }, []);

  const check = useCallback(async () => {
    if (!enabled || deniedRef.current || busyRef.current) return;
    busyRef.current = true;
    try {
      const file = await readClipboardImageFile();
      if (!file) return;
      const hash = await fileHash(file);
      if (seenRef.current.has(hash)) return;
      if (hashRef.current === hash) return;
      clear(false);
      const url = URL.createObjectURL(file);
      const next: ClipboardImageSuggestion = { file, url, detectedAt: Date.now() };
      suggestionRef.current = next;
      hashRef.current = hash;
      setSuggestion(next);
      expireTimerRef.current = window.setTimeout(() => {
        expireTimerRef.current = null;
        clear(true);
      }, SUGGEST_TTL_MS);
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      if (name === "NotAllowedError" || name === "SecurityError") {
        // Chưa có quyền: lần tương tác kế tiếp sẽ thử lại (Chrome hỏi quyền 1 lần).
        needGestureRef.current = true;
      } else {
        deniedRef.current = true;
      }
    } finally {
      busyRef.current = false;
    }
  }, [enabled, clear]);

  // Quyền bị chặn hẳn thì thôi, khỏi dò.
  useEffect(() => {
    if (!enabled) return;
    const perms = navigator.permissions as Permissions | undefined;
    if (!perms?.query) return;
    let cancelled = false;
    perms
      .query({ name: "clipboard-read" as PermissionName })
      .then((status) => {
        if (!cancelled && status.state === "denied") deniedRef.current = true;
      })
      .catch(() => {
        // Trình duyệt/WebView không hỗ trợ tên quyền này — bỏ qua.
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      clear(true);
      return;
    }
    let disposed = false;
    const runCheck = () => {
      if (!disposed) void check();
    };
    const armSoon = (delay = 350) => {
      armedRef.current = true;
      window.setTimeout(runCheck, delay);
    };
    const onFocus = () => armSoon();
    const onVisibility = () => {
      if (document.visibilityState === "visible") armSoon();
    };
    // Đang thiếu quyền thì cần user activation để Chrome bật prompt.
    const onGesture = () => {
      if (needGestureRef.current) {
        needGestureRef.current = false;
        armSoon(0);
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          clear(true);
          return;
        }
      }
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pointerdown", onGesture, true);
    window.addEventListener("keydown", onGesture, true);
    window.addEventListener("paste", onPaste, true);
    const poll = window.setInterval(() => {
      if (!armedRef.current) return;
      if (!document.hasFocus() || document.visibilityState !== "visible") return;
      void check();
    }, POLL_MS);

    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointerdown", onGesture, true);
      window.removeEventListener("keydown", onGesture, true);
      window.removeEventListener("paste", onPaste, true);
      window.clearInterval(poll);
    };
  }, [enabled, check, clear]);

  // Unmount: nhả object URL.
  useEffect(() => {
    return () => {
      const current = suggestionRef.current;
      if (current) URL.revokeObjectURL(current.url);
    };
  }, []);

  const accept = useCallback((): File | null => {
    const current = suggestionRef.current;
    if (!current) return null;
    clear(true);
    return current.file;
  }, [clear]);

  const dismiss = useCallback(() => clear(true), [clear]);

  return { suggestion, accept, dismiss };
}