import { Download, RefreshCw, ShieldCheck, Smartphone } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, buildApiAssetUrl, type AndroidLatestInfo } from "../lib/api";
import { Button } from "./ui/Button";

interface Props {
  onToast: (message: string, kind?: "success" | "error" | "info") => void;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AndroidAppSettingsTab({ onToast }: Props) {
  const [info, setInfo] = useState<AndroidLatestInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(
    async (forceRefresh = false) => {
      if (forceRefresh) setRefreshing(true);
      else setLoading(true);
      try {
        const res = await api.androidLatest(forceRefresh);
        setInfo(res);
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không kiểm tra được bản APK mới nhất",
          "error",
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onToast],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const handleDownload = () => {
    if (!info?.downloadUrl) return;
    const a = document.createElement("a");
    a.href = buildApiAssetUrl(info.downloadUrl);
    if (info.fileName) a.download = info.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <div className="space-y-5">
      <div className="p-3.5 rounded-xl bg-agy-surface/75 border border-white/[0.07] space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
            <Smartphone aria-hidden="true" className="w-3.5 h-3.5 text-amber-400" />
            <span>Ứng dụng K Studio (Android APK)</span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={loading || refreshing}
            onClick={() => void load(true)}
          >
            <RefreshCw aria-hidden="true" className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
            <span>Làm mới</span>
          </Button>
        </div>

        {loading && !info ? (
          <p role="status" className="text-xs text-zinc-500">Đang kiểm tra bản phát hành mới nhất…</p>
        ) : info?.available ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="tabular-nums text-xs font-semibold text-zinc-100">
                v{info.versionName ?? "1.0.0"} · Build #{info.versionCode ?? "?"}
              </span>
              {info.buildType === "release" ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-400 text-zinc-950 text-[10.5px] font-medium">
                  <ShieldCheck aria-hidden="true" className="w-3 h-3" /> Release (ký cố định)
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400 text-zinc-950 text-[10.5px] font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" /> Debug
                </span>
              )}
              {info.hasFirebase ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-400 text-zinc-950 text-[10.5px] font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" /> FCM bật
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400 text-zinc-950 text-[10.5px] font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" /> Chưa có FCM
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11.5px]">
              <div className="p-2 rounded-lg bg-agy-canvas/60 border border-white/[0.05]">
                <div className="text-zinc-500">Dung lượng</div>
                <div className="tabular-nums text-zinc-200 font-mono">{formatBytes(info.sizeBytes)}</div>
              </div>
              <div className="p-2 rounded-lg bg-agy-canvas/60 border border-white/[0.05]">
                <div className="text-zinc-500">Commit</div>
                <div className="text-zinc-200 font-mono">
                  {info.commitSha ? info.commitSha.slice(0, 7) : "—"}
                </div>
              </div>
              <div className="p-2 rounded-lg bg-agy-canvas/60 border border-white/[0.05]">
                <div className="text-zinc-500">Release Tag</div>
                <div className="text-zinc-200 font-mono truncate">{info.tag}</div>
              </div>
              <div className="p-2 rounded-lg bg-agy-canvas/60 border border-white/[0.05]">
                <div className="text-zinc-500">Cập nhật</div>
                <div className="text-zinc-200 truncate">
                  {info.builtAt || info.updatedAt
                    ? new Date(info.builtAt ?? info.updatedAt!).toLocaleString()
                    : "—"}
                </div>
              </div>
            </div>

            <div>
              <Button size="sm" variant="primary" onClick={handleDownload}>
                <Download aria-hidden="true" className="w-3.5 h-3.5" />
                <span>Tải K Studio (.apk)</span>
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-xs text-zinc-400">
            {info?.reason ?? "Chưa có bản build Android nào được publish."}
          </p>
        )}
      </div>

      <div className="p-3.5 rounded-xl bg-agy-surface/75 border border-white/[0.07] space-y-2 text-[11.5px] text-zinc-400 leading-relaxed">
        <div className="text-xs font-medium text-zinc-300">Lưu ý cài đặt</div>
        <ul className="list-disc pl-4 space-y-1">
          <li>
            Trên Android, cho phép trình duyệt cài{" "}
            <span className="text-zinc-200">Ứng dụng không xác định (Install unknown apps)</span>.
          </li>
          <li>
            Nếu đang cài bản <code className="agy-code-chip">debug</code> cũ thì gỡ 1 lần trước khi cài bản{" "}
            <code className="agy-code-chip">release</code> đầu tiên; từ các bản{" "}
            <code className="agy-code-chip">release</code> sau cài đè trực tiếp không mất đăng nhập.
          </li>
          <li>
            Nếu mở từ trong app Android cũ và bấm tải, Android sẽ mở trình duyệt ngoài để tải về.
          </li>
        </ul>
      </div>
    </div>
  );
}
