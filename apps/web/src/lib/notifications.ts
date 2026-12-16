import { api, getClientToken } from "./api";

declare global {
  interface Window {
    /** Injected by the K Studio Android app (WebView bridge). */
    TokenStudioAndroid?: {
      getFcmToken?: () => string;
      getDeviceLabel?: () => string;
      onWebImageBridgeReady?: () => void;
      onDoorSnapshot?: (snapshotJson: string) => void;
      getWidgetScenes?: () => string;
      saveWidgetScenes?: (configJson: string) => boolean;
      resetWidgetScenes?: () => string;
      runWidgetScene?: (sceneId: string) => boolean;
      listInstalledApps?: () => string;
      canDrawOverlays?: () => boolean;
      requestOverlayPermission?: () => void;
      supportsOpenKStudio?: () => boolean;
      saveDataUrlImage?: (filename: string, dataUrl: string) => boolean;
    };
    __onFcmToken?: (token: string) => void;
  }
}

const CLIENT_ID_KEY = "token_studio_client_id";
const HEARTBEAT_MS = 20_000;

function clientId(): string {
  let id = sessionStorage.getItem(CLIENT_ID_KEY);
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem(CLIENT_ID_KEY, id);
  }
  return id;
}

export function isAndroidApp(): boolean {
  return typeof window !== "undefined" && Boolean(window.TokenStudioAndroid);
}

export function getAndroidFcmToken(): string | null {
  return window.TokenStudioAndroid?.getFcmToken?.()?.trim() || null;
}

export function webPushSupported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function urlBase64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const padded = (b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const view = new Uint8Array(a);
  for (let i = 0; i < view.length; i++) {
    if (view[i] !== b[i]) return false;
  }
  return true;
}

export async function getWebPushSubscription(): Promise<PushSubscription | null> {
  if (!webPushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

export async function enableWebPush(): Promise<void> {
  if (!webPushSupported()) throw new Error("Trình duyệt này không hỗ trợ Web Push");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Quyền thông báo bị từ chối");
  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const cfg = await api.notifConfig();
  const appKey = urlBase64ToUint8Array(cfg.vapidPublicKey);
  let existing = await reg.pushManager.getSubscription();
  if (existing && !sameBytes(existing.options?.applicationServerKey, appKey)) {
    await existing.unsubscribe().catch(() => undefined);
    existing = null;
  }
  const sub =
    existing ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: appKey,
    }));
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
    throw new Error("Subscription không hợp lệ");
  }
  await api.notifSubscribe({
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    label: navigator.userAgent.slice(0, 100),
  });
}

export async function disableWebPush(): Promise<void> {
  const sub = await getWebPushSubscription();
  if (!sub) return;
  await api.notifUnsubscribe(sub.endpoint).catch(() => undefined);
  await sub.unsubscribe();
}

async function registerAndroidToken(token: string): Promise<void> {
  const label = window.TokenStudioAndroid?.getDeviceLabel?.() || "Android app";
  await api.notifRegisterFcm(token, label);
}

export async function registerAndroidFcm(): Promise<boolean> {
  const token = getAndroidFcmToken();
  if (!token) return false;
  await registerAndroidToken(token);
  return true;
}

/** Called once at app start: SW registration, focus heartbeat, Android FCM token bridge. */
export function initNotifications(): void {
  if ("serviceWorker" in navigator && window.isSecureContext) {
    void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    navigator.serviceWorker.addEventListener("message", (e) => {
      const data = e.data as { type?: string; url?: string } | undefined;
      if (data?.type === "studio-open-url" && data.url) {
        window.dispatchEvent(new CustomEvent("studio-open-url", { detail: data.url }));
      }
    });
  }

  const id = clientId();
  let timer: number | null = null;
  const isFocused = () => document.visibilityState === "visible" && document.hasFocus();
  const beat = () => void api.notifPresence(id, isFocused()).catch(() => undefined);
  const sync = () => {
    beat();
    if (isFocused() && timer === null) timer = window.setInterval(beat, HEARTBEAT_MS);
    if (!isFocused() && timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("focus", sync);
  window.addEventListener("blur", sync);
  window.addEventListener("pagehide", () => {
    const token = getClientToken();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["x-studio-token"] = token;
    void fetch("/api/notifications/presence", {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId: id, focused: false }),
      keepalive: true,
    }).catch(() => undefined);
  });
  sync();

  if (window.TokenStudioAndroid) {
    window.__onFcmToken = (t) => {
      if (t) void registerAndroidToken(t).catch(() => undefined);
    };
    const initialToken = getAndroidFcmToken();
    if (initialToken) void registerAndroidToken(initialToken).catch(() => undefined);
  }
}
