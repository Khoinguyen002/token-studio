import { Bell, BellOff, Monitor, ScrollText, Send, Smartphone } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { InlineConfirm } from "./ui/InlineConfirm";
import { api } from "../lib/api";
import {
  disableWebPush,
  enableWebPush,
  getAndroidFcmToken,
  getWebPushSubscription,
  isAndroidApp,
  registerAndroidFcm,
  webPushSupported,
} from "../lib/notifications";
import { Button } from "./ui/Button";

type Config = Awaited<ReturnType<typeof api.notifConfig>>;
type Ips = Awaited<ReturnType<typeof api.notifAccessIps>>["items"];

interface Props {
  onToast: (message: string, kind?: "success" | "error" | "info") => void;
}

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <label className="flex items-center justify-between gap-3 text-xs text-zinc-300 cursor-pointer">
      <span>{label}</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="accent-agy-accent w-4 h-4"
      />
    </label>
  );
}

export function NotificationsSettingsTab({ onToast }: Props) {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [ips, setIps] = useState<Ips>([]);
  const [currentIp, setCurrentIp] = useState<string>("");
  const [currentEmail, setCurrentEmail] = useState<string | null>(null);
  const [thisEndpoint, setThisEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeEndpoint, setRemoveEndpoint] = useState<string | null>(null);
  const removeTrigger = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      const android = isAndroidApp();
      const [c, i, sub] = await Promise.all([
        api.notifConfig(),
        api.notifAccessIps(),
        android ? Promise.resolve(null) : getWebPushSubscription().catch(() => null),
      ]);
      setCfg(c);
      setIps(i.items);
      setCurrentIp(i.currentIp);
      setCurrentEmail(i.currentEmail);
      setThisEndpoint(android ? getAndroidFcmToken() : (sub?.endpoint ?? null));
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không tải được cấu hình thông báo", "error");
    }
  }, [onToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const android = isAndroidApp();
  const supported = webPushSupported();
  const thisDevice = thisEndpoint ? cfg?.devices.find((d) => d.endpoint === thisEndpoint) : undefined;

  const run = async (fn: () => Promise<void>, okMsg?: string) => {
    setBusy(true);
    try {
      await fn();
      if (okMsg) onToast(okMsg, "success");
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Thao tác thất bại", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="p-3.5 rounded-xl bg-agy-surface/75 border border-white/[0.07] space-y-3">
        <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
          <Bell aria-hidden="true" className="w-3.5 h-3.5 text-amber-400" />
          <span>Thông báo đẩy</span>
        </div>
        <p className="text-[11.5px] text-zinc-500 leading-relaxed">
          Chỉ gửi khi không có cửa sổ K Studio nào đang được focus (riêng cảnh báo cửa cuốn mở luôn gửi ngay).
        </p>
        {android ? (
          !thisEndpoint ? (
            <p className="text-xs text-amber-300">
              Ứng dụng Android chưa có FCM token (APK chưa kèm Firebase config hoặc đang khởi tạo).
            </p>
          ) : thisDevice ? (
            <p className="text-xs text-zinc-400">
              Ứng dụng Android đã đăng ký FCM cho thiết bị này.
            </p>
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const ok = await registerAndroidFcm();
                  if (!ok) throw new Error("Không lấy được FCM token");
                }, "Đã đăng ký lại thiết bị Android")
              }
            >
              <Smartphone aria-hidden="true" className="w-3.5 h-3.5" /> Đăng ký lại trên thiết bị này
            </Button>
          )
        ) : !supported ? (
          <p className="text-xs text-zinc-500">
            Trình duyệt không hỗ trợ Web Push (iOS cần cài PWA lên Màn hình chính).
          </p>
        ) : thisDevice ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void run(disableWebPush, "Đã tắt thông báo trên trình duyệt này")}
          >
            <BellOff aria-hidden="true" className="w-3.5 h-3.5" /> Tắt trên trình duyệt này
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => void run(enableWebPush, "Đã bật thông báo")}
          >
            <Bell aria-hidden="true" className="w-3.5 h-3.5" /> Bật trên trình duyệt này
          </Button>
        )}
        <div>
          <Button
            size="sm"
            variant="coastal"
            disabled={busy || !cfg || cfg.devices.length === 0}
            onClick={() =>
              void run(async () => {
                const r = await api.notifTest();
                if (r.sent === 0) throw new Error("Không có thiết bị nào nhận được");
              }, "Đã gửi thông báo thử")
            }
          >
            <Send aria-hidden="true" className="w-3.5 h-3.5" /> Gửi thông báo thử
          </Button>
        </div>
        {cfg && !cfg.fcmEnabled && (
          <p className="text-[11px] text-zinc-500">
            FCM (Android) chưa cấu hình: đặt service account tại{" "}
            <code className="agy-code-chip">/var/lib/token-studio/fcm-service-account.json</code>.
          </p>
        )}
      </div>

      <div className="space-y-2">
        <div className="text-xs font-medium text-zinc-300">Thiết bị đã đăng ký</div>
        {cfg?.devices.length ? (
          cfg.devices.map((d) => (
            <div
              key={d.id}
              className="p-3 rounded-xl bg-agy-surface/75 border border-white/[0.07] space-y-2"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-2 text-zinc-200 min-w-0">
                  {d.kind === "fcm" ? (
                    <Smartphone aria-hidden="true" className="w-3.5 h-3.5 text-coastal-400 shrink-0" />
                  ) : (
                    <Monitor aria-hidden="true" className="w-3.5 h-3.5 text-coastal-400 shrink-0" />
                  )}
                  <span className="truncate">{d.label || d.kind}</span>
                  {thisEndpoint && d.endpoint === thisEndpoint && (
                    <span className="text-[10px] text-amber-300">(thiết bị này)</span>
                  )}
                </span>
                <Button
                  aria-label={`Xoá thiết bị ${d.label || d.kind}`}
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={(e) => {
                    removeTrigger.current = e.currentTarget;
                    setRemoveEndpoint(d.endpoint);
                  }}
                >
                  Xoá
                </Button>
              </div>
              {removeEndpoint === d.endpoint && (
                <InlineConfirm
                  message={`Xoá “${d.label || d.kind}” khỏi danh sách nhận thông báo?`}
                  confirmLabel="Xoá"
                  danger
                  busy={busy}
                  onCancel={() => {
                    setRemoveEndpoint(null);
                    removeTrigger.current?.focus();
                  }}
                  onConfirm={() => {
                    setRemoveEndpoint(null);
                    void run(() => api.notifUnsubscribe(d.endpoint).then(() => undefined));
                  }}
                />
              )}
              <Toggle
                label="Agent trả lời xong / lỗi"
                checked={d.prefs.turn}
                onChange={(v) => void run(() => api.notifPrefs(d.endpoint, { turn: v }).then(() => undefined))}
              />
              <Toggle
                label="Node online / offline"
                checked={d.prefs.node}
                onChange={(v) => void run(() => api.notifPrefs(d.endpoint, { node: v }).then(() => undefined))}
              />
            </div>
          ))
        ) : (
          <p className="text-xs text-zinc-500">Chưa có thiết bị nào.</p>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
          <ScrollText aria-hidden="true" className="w-3.5 h-3.5 text-amber-400" /> Nhật ký IP truy cập
        </div>
        <div className="rounded-xl bg-agy-surface/75 border border-white/[0.07] divide-y divide-white/[0.06]">
          {ips.length === 0 && <p className="p-3 text-xs text-zinc-500">Chưa có dữ liệu.</p>}
          {ips.map((r) => {
            const isCurrent =
              r.ip === currentIp && (!currentEmail || r.email === currentEmail);
            return (
              <div key={`${r.email}|${r.ip}`} className="p-3 text-[11.5px] space-y-0.5">
                <div className="flex items-center justify-between gap-2 text-zinc-200">
                  <span className="font-mono flex flex-wrap items-center gap-1.5">
                    {r.ip}
                    {r.country ? ` · ${r.country}` : ""}
                    {isCurrent && (
                      <span className="text-[10px] font-sans text-amber-300">(thiết bị này)</span>
                    )}
                  </span>
                  <span className="tabular-nums text-zinc-500 shrink-0">{r.hits}×</span>
                </div>
                <div className="text-zinc-500 truncate">{r.email}</div>
                {r.userAgent && (
                  <div className="text-zinc-500 truncate">{r.userAgent}</div>
                )}
                <div className="text-zinc-500">
                  Lần đầu {new Date(r.firstSeen).toLocaleString()} · gần nhất{" "}
                  {new Date(r.lastSeen).toLocaleString()}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
