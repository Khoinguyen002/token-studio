import { useCallback, useEffect, useRef, useState } from "react";
import { isAndroidApp } from "../lib/notifications";

export interface ClipboardImageSuggestion {
  file: File;
  /** Object URL để hiện thumbnail (được revoke khi chip đóng). */
  url: string;
  /** Mốc app phát hiện ảnh để chạy countdown hiển thị chip. */
  detectedAt: number;
}

export type ClipboardPasteResult = "ok" | "empty" | "denied" | "unsupported";

interface NativeImageEventDetail {
  name?: string;
  mimeType?: string;
  base64?: string;
  capturedAt?: number;
}

/** Chip tự biến mất sau 10s kể từ lúc phát hiện ảnh. */
export const SUGGEST_TTL_MS = 10_000;
const WEB_POLL_MS = 4000;
const HASH_CHUNK_BYTES = 32 * 1024;
const MAX_NATIVE_BASE64_LEN = 22 * 1024 * 1024;

function nativeDetailToFile(raw: unknown): File | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as NativeImageEventDetail;
  if (typeof d.base64 !== "string" || d.base64.length === 0 || d.base64.length > MAX_NATIVE_BASE64_LEN) {
    return null;
  }
  const mime =
    typeof d.mimeType === "string" && d.mimeType.startsWith("image/")
      ? d.mimeType
      : "image/png";
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : (mime.split("/")[1] ?? "png");
  const name =
    typeof d.name === "string" && d.name.trim().length > 0
      ? d.name.trim()
      : `android-image-${Date.now()}.${ext}`;
  try {
    const bin = atob(d.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new File([bytes], name, { type: mime });
  } catch {
    return null;
  }
}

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

/** Hash nhanh: size + type + tối đa 32KB đầu + 32KB cuối để tránh đọc full ảnh 10MB. */
async function fileHash(file: File): Promise<string> {
  const fallback = `${file.size}:${file.type}`;
  try {
    if (!globalThis.crypto?.subtle) return fallback;
    const header = new TextEncoder().encode(`${fallback}:`);
    const headLen = Math.min(file.size, HASH_CHUNK_BYTES);
    const headBuf = new Uint8Array(await file.slice(0, headLen).arrayBuffer());
    let tailBuf = new Uint8Array(0);
    if (file.size > HASH_CHUNK_BYTES) {
      const tailLen = Math.min(file.size - headLen, HASH_CHUNK_BYTES);
      tailBuf = new Uint8Array(await file.slice(file.size - tailLen, file.size).arrayBuffer());
    }
    const combined = new Uint8Array(header.length + headBuf.length + tailBuf.length);
    combined.set(header, 0);
    combined.set(headBuf, header.length);
    combined.set(tailBuf, header.length + headBuf.length);
    const digest = await crypto.subtle.digest("SHA-256", combined);
    return Array.from(new Uint8Array(digest).slice(0, 12))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return fallback;
  }
}

/**
 * Gợi ý dán ảnh vừa copy/chụp vào composer & nhận ảnh trực tiếp từ Android WebView.
 *
 * - Trong K Studio Android app: không poll Web Clipboard API; nhận sự kiện từ
 *   native bridge (`studio-native-image` cho dán bàn phím/Share/nút Dán, và
 *   `studio-native-clipboard-image` cho gợi ý 10s).
 * - Trên web desktop: nghe `focus`/`visibilitychange`/`paste`, chỉ poll nhẹ khi
 *   đã được cấp quyền `clipboard-read`.
 */
export function useClipboardImageSuggest(
  enabled: boolean,
  onDirectAttach?: (files: File[]) => void,
) {
  const [suggestion, setSuggestion] = useState<ClipboardImageSuggestion | null>(null);
  const suggestionRef = useRef<ClipboardImageSuggestion | null>(null);
  const hashRef = useRef<string | null>(null);
  const seenRef = useRef<Set<string>>(new Set());
  const busyRef = useRef(false);
  const armedRef = useRef(false);
  const grantedRef = useRef(false);
  const needGestureRef = useRef(false);
  const deniedRef = useRef(false);
  const disposedRef = useRef(false);
  const enabledRef = useRef(enabled);
  const onDirectAttachRef = useRef(onDirectAttach);
  const expireTimerRef = useRef<number | null>(null);

  enabledRef.current = enabled;
  onDirectAttachRef.current = onDirectAttach;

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

  const applySuggestion = useCallback(
    (file: File, hash: string, detectedAt = Date.now()) => {
      if (disposedRef.current || !enabledRef.current) return;
      if (seenRef.current.has(hash) || hashRef.current === hash) return;
      clear(false);
      const url = URL.createObjectURL(file);
      const next: ClipboardImageSuggestion = { file, url, detectedAt };
      suggestionRef.current = next;
      hashRef.current = hash;
      setSuggestion(next);
      expireTimerRef.current = window.setTimeout(() => {
        expireTimerRef.current = null;
        clear(true);
      }, SUGGEST_TTL_MS);
    },
    [clear],
  );

  const handleDirectFile = useCallback(
    async (file: File) => {
      const hash = await fileHash(file);
      seenRef.current.add(hash);
      if (hashRef.current === hash) {
        clear(true);
      }
      if (!disposedRef.current) {
        onDirectAttachRef.current?.([file]);
      }
    },
    [clear],
  );

  const check = useCallback(
    async (fromGesture = false) => {
      if (!enabledRef.current || deniedRef.current || busyRef.current || disposedRef.current) {
        return;
      }
      busyRef.current = true;
      try {
        const file = await readClipboardImageFile();
        if (!file || disposedRef.current || !enabledRef.current) return;
        const hash = await fileHash(file);
        if (disposedRef.current || !enabledRef.current) return;
        grantedRef.current = true;
        applySuggestion(file, hash, Date.now());
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (name === "NotAllowedError" || name === "SecurityError") {
          if (fromGesture) {
            // Đã gọi ngay trong user gesture mà vẫn bị chặn -> dừng hỏi lại liên tục.
            deniedRef.current = true;
          } else {
            needGestureRef.current = true;
          }
        } else {
          deniedRef.current = true;
        }
      } finally {
        busyRef.current = false;
      }
    },
    [applySuggestion],
  );

  // Android WebView bridge: nghe sự kiện native, không poll Web Clipboard API.
  useEffect(() => {
    if (!isAndroidApp()) return;
    if (!enabled) {
      clear(true);
      return;
    }
    let cancelled = false;

    const onDirect = (e: Event) => {
      const file = nativeDetailToFile((e as CustomEvent).detail);
      if (file) void handleDirectFile(file);
    };

    const onSuggest = (e: Event) => {
      const file = nativeDetailToFile((e as CustomEvent).detail);
      if (!file) return;
      void fileHash(file).then((hash) => {
        if (!cancelled && !disposedRef.current && enabledRef.current) {
          applySuggestion(file, hash, Date.now());
        }
      });
    };

    window.addEventListener("studio-native-image", onDirect);
    window.addEventListener("studio-native-clipboard-image", onSuggest);
    window.TokenStudioAndroid?.onWebImageBridgeReady?.();

    return () => {
      cancelled = true;
      window.removeEventListener("studio-native-image", onDirect);
      window.removeEventListener("studio-native-clipboard-image", onSuggest);
    };
  }, [enabled, clear, applySuggestion, handleDirectFile]);

  // Web desktop: kiểm tra quyền clipboard-read & seed hash ảnh có sẵn lúc mount.
  useEffect(() => {
    if (isAndroidApp() || !enabled) return;
    const perms = navigator.permissions as Permissions | undefined;
    if (!perms?.query) return;
    let cancelled = false;
    perms
      .query({ name: "clipboard-read" as PermissionName })
      .then((status) => {
        if (cancelled || disposedRef.current) return;
        if (status.state === "denied") {
          deniedRef.current = true;
          grantedRef.current = false;
        } else if (status.state === "granted") {
          grantedRef.current = true;
          void readClipboardImageFile()
            .then((file) => (file ? fileHash(file) : null))
            .then((hash) => {
              if (!cancelled && hash) seenRef.current.add(hash);
            })
            .catch(() => undefined);
        }
      })
      .catch(() => {
        // Trình duyệt/WebView không hỗ trợ tên quyền này — bỏ qua.
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  // Web desktop: nghe focus/visibility/paste + poll nhẹ khi đã có quyền.
  useEffect(() => {
    if (isAndroidApp()) return;
    if (!enabled) {
      clear(true);
      return;
    }
    let cancelled = false;
    let armTimer: number | null = null;

    const runCheck = () => {
      if (!cancelled && !disposedRef.current) void check(false);
    };
    const armSoon = (delay = 350) => {
      armedRef.current = true;
      if (armTimer !== null) window.clearTimeout(armTimer);
      armTimer = window.setTimeout(() => {
        armTimer = null;
        runCheck();
      }, delay);
    };
    const onFocus = () => armSoon();
    const onVisibility = () => {
      if (document.visibilityState === "visible") armSoon();
    };
    // Gọi check đồng bộ ngay trong user gesture để giữ transient user activation.
    const onGesture = () => {
      if (needGestureRef.current) {
        needGestureRef.current = false;
        armedRef.current = true;
        void check(true);
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      let sawImage = false;
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          sawImage = true;
          const file = item.getAsFile();
          if (file) {
            void fileHash(file).then((hash) => {
              seenRef.current.add(hash);
            });
          }
        }
      }
      if (sawImage) clear(true);
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pointerdown", onGesture, true);
    window.addEventListener("keydown", onGesture, true);
    window.addEventListener("paste", onPaste, true);
    const poll = window.setInterval(() => {
      if (!grantedRef.current || !armedRef.current) return;
      if (!document.hasFocus() || document.visibilityState !== "visible") return;
      void check(false);
    }, WEB_POLL_MS);

    return () => {
      cancelled = true;
      if (armTimer !== null) window.clearTimeout(armTimer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointerdown", onGesture, true);
      window.removeEventListener("keydown", onGesture, true);
      window.removeEventListener("paste", onPaste, true);
      window.clearInterval(poll);
    };
  }, [enabled, check, clear]);

  // Unmount: dọn timer & nhả object URL.
  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      if (expireTimerRef.current !== null) {
        window.clearTimeout(expireTimerRef.current);
        expireTimerRef.current = null;
      }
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

  const pasteFromClipboard = useCallback(async (): Promise<ClipboardPasteResult> => {
    if (isAndroidApp()) {
      const ok = Boolean(window.TokenStudioAndroid?.requestClipboardImage?.());
      return ok ? "ok" : "empty";
    }
    const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clip?.read) return "unsupported";
    try {
      const file = await readClipboardImageFile();
      grantedRef.current = true;
      deniedRef.current = false;
      if (!file) return "empty";
      await handleDirectFile(file);
      return "ok";
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      if (name === "NotAllowedError" || name === "SecurityError") {
        deniedRef.current = true;
        return "denied";
      }
      return "unsupported";
    }
  }, [handleDirectFile]);

  return { suggestion, accept, dismiss, pasteFromClipboard };
}
