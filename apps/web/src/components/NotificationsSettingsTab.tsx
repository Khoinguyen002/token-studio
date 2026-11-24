import { Bell, BellOff, Send, ShieldAlert, Smartphone, Monitor } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import {
  disableWebPush,
  enableWebPush,
  getWebPushSubscription,
  isAndroidApp,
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
        className="accent-[#cabca5] w-4 h-4"
      />
    </label>
  );
}

export function NotificationsSettingsTab({ onToast }: Props) {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [ips, setIps] = useState<Ips>([]);
  const [currentIp, setCurrentIp] = useState<string>("");
  const [thisEndpoint, setThisEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [c, i, sub] = await Promise.all([
        api.notifConfig(),
        api.notifAccessIps(),
        getWebPushSubscription().catch(() => null),
      ]);
      setCfg(c);
      setIps(i.items);
      setCurrentIp(i.currentIp);
      setThisEndpoint(sub?.endpoint ?? null);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không tải được cấu hình thông báo", "error");
    }
  }, [onToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const android = isAndroidApp();
  const supported = webPushSupported();
  const thisDevice = cfg?.devices.find((d) => d.endpoint === thisEndpoint);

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
          <Bell className="w-3.5 h-3.5 text-amber-400" />
          <span>Thông báo đẩy</span>
        </div>
        <p className="text-[11.5px] text-zinc-500 leading-relaxed">
          Chỉ gửi khi không có cửa sổ K Studio nào đang được focus. Cảnh báo IP lạ luôn được gửi.
        </p>
        {android ? (
          <p className="text-xs text-zinc-400">
            Ứng dụng Android tự đăng ký FCM. Thiết bị này đã được tính vào danh sách bên dưới.
          </p>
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
            <BellOff className="w-3.5 h-3.5" /> Tắt trên trình duyệt này
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => void run(enableWebPush, "Đã bật thông báo")}
          >
            <Bell className="w-3.5 h-3.5" /> Bật trên trình duyệt này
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
            <Send className="w-3.5 h-3.5" /> Gửi thông báo thử
          </Button>
        </div>
        {cfg && !cfg.fcmEnabled && (
          <p className="text-[11px] text-zinc-600">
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
                    <Smartphone className="w-3.5 h-3.5 text-coastal-400 shrink-0" />
                  ) : (
                    <Monitor className="w-3.5 h-3.5 text-coastal-400 shrink-0" />
                  )}
                  <span className="truncate">{d.label || d.kind}</span>
                  {d.endpoint === thisEndpoint && (
                    <span className="text-[10px] text-amber-300">(thiết bị này)</span>
                  )}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run(() => api.notifUnsubscribe(d.endpoint).then(() => undefined))}
                >
                  Xoá
                </Button>
              </div>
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
          <p className="text-xs text-zinc-600">Chưa có thiết bị nào.</p>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
          <ShieldAlert className="w-3.5 h-3.5 text-amber-400" /> Nhật ký IP truy cập
        </div>
        <div className="rounded-xl bg-agy-surface/75 border border-white/[0.07] divide-y divide-white/[0.06]">
          {ips.length === 0 && <p className="p-3 text-xs text-zinc-600">Chưa có dữ liệu.</p>}
          {ips.map((r) => (
            <div key={`${r.email}|${r.ip}`} className="p-3 text-[11.5px] space-y-0.5">
              <div className="flex items-center justify-between gap-2 text-zinc-200">
                <span className="font-mono flex flex-wrap items-center gap-1.5">
                  {r.ip}
                  {r.country ? ` · ${r.country}` : ""}
                  {r.ip === currentIp && (
                    <span className="text-[10px] font-sans text-emerald-300">(thiết bị này)</span>
                  )}
                  {r.verified ? (
                    <span className="text-[10px] font-sans text-zinc-500">đã xác minh</span>
                  ) : (
                    <span className="text-[10px] font-sans text-amber-300">chưa xác minh</span>
                  )}
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  <span className="text-zinc-500">{r.hits}×</span>
                  <Button
                    size="sm"
                    variant={r.verified ? "ghost" : "secondary"}
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => api.notifVerifyIp(r.email, r.ip, !r.verified).then(() => undefined),
                        r.verified ? "Đã bỏ xác minh IP" : "Đã xác minh IP",
                      )
                    }
                  >
                    {r.verified ? "Bỏ xác minh" : "Xác minh"}
                  </Button>
                </span>
              </div>
              <div className="text-zinc-500 truncate">{r.email}</div>
              <div className="text-zinc-600">
                Lần đầu {new Date(r.firstSeen).toLocaleString()} · gần nhất{" "}
                {new Date(r.lastSeen).toLocaleString()}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
