import type {
  HunonicDoorCommandBody,
  HunonicDoorDevice,
  HunonicEventEntry,
  HunonicSnapshot,
} from "@studio/protocol";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Clock,
  DoorOpen,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Radio,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Timer,
  Unlock,
  UserRound,
  Video,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useVisualViewport } from "../hooks/useVisualViewport";
import { api, buildWsUrl, initClientToken } from "../lib/api";
import { cn } from "../lib/cn";
import { AndroidWidgetScenesPanel } from "./AndroidWidgetScenesPanel";
import { SmartHomeCameraCard, type CameraStreamPhase } from "./SmartHomeCameraCard";
import {
  ToastViewport,
  type NotifyFn,
  type ToastItem,
  type ToastVariant,
} from "./ToastViewport";
import { Button } from "./ui/Button";
import { SlidingTabList } from "./ui/SlidingTabIndicator";

const LAST_NODE_STORAGE_KEY = "token_studio_last_node";
const CONFIRM_2TAP_STORAGE_KEY = "token_studio_hunonic_confirm2tap";

function useLocalToastQueue() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) =>
      prev.map((t) => (t.id === id ? { ...t, closing: true } : t)),
    );
    if (timersRef.current.has(id)) return;
    const timer = window.setTimeout(() => {
      timersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 180);
    timersRef.current.set(id, timer);
  }, []);

  const showToast: NotifyFn = useCallback(
    (message: string, variant: ToastVariant = "info") => {
      const trimmed = message.trim();
      if (!trimmed) return;
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const ttl = variant === "error" ? 6500 : variant === "warning" ? 5200 : 3800;
      setToasts((prev) => {
        if (prev.some((t) => !t.closing && t.message === trimmed && t.variant === variant)) {
          return prev;
        }
        const next = [...prev, { id, message: trimmed, variant, durationMs: ttl }];
        return next.length > 5 ? next.slice(next.length - 5) : next;
      });
    },
    [],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const t of timers.values()) window.clearTimeout(t);
      timers.clear();
    };
  }, []);

  return { toasts, showToast, dismissToast };
}

function formatClock(ts: number | null | undefined): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleTimeString("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatRelativeAgo(ts: number | null | undefined, nowMs: number): string {
  if (!ts) return "Chưa có dữ liệu";
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 5) return "Vừa xong";
  if (sec < 60) return `${sec}s trước`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}p trước`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h trước`;
  return new Date(ts).toLocaleDateString("vi-VN");
}

function describeDoorStatus(door: HunonicDoorDevice): {
  label: string;
  tone: "emerald" | "amber" | "coastal" | "zinc";
} {
  if (door.motion === "opening") {
    return { label: "Đang mở lên...", tone: "amber" };
  }
  if (door.motion === "closing") {
    return { label: "Đang đóng xuống...", tone: "coastal" };
  }
  if (door.position === 0) {
    return { label: "Đóng hoàn toàn", tone: "emerald" };
  }
  if (door.position === 100) {
    return { label: "Mở hoàn toàn", tone: "amber" };
  }
  if (door.position !== null) {
    return { label: `Đang mở ${door.position}%`, tone: "coastal" };
  }
  return { label: "Chờ cập nhật", tone: "zinc" };
}

const TONE_BADGE: Record<"emerald" | "amber" | "coastal" | "zinc", string> = {
  emerald: "bg-emerald-500/12 text-emerald-300 border-emerald-400/25",
  amber: "bg-amber-500/15 text-amber-200 border-amber-400/25",
  coastal: "bg-agy-secondary-surface text-coastal-200 border-agy-secondary/35",
  zinc: "bg-white/[0.05] text-zinc-400 border-white/[0.08]",
};

type SmartHomeTab = "controls" | "camera";

function resolveSmartHomeTab(search: string): SmartHomeTab {
  const params = new URLSearchParams(search);
  if (params.get("section") === "widget") return "controls";
  if (params.get("tab") === "camera") return "camera";
  return "controls";
}

function useArmedDoorAction(
  doorId: string,
  confirm2Tap: boolean,
  disabled: boolean,
  onCommand: (deviceId: string, body: HunonicDoorCommandBody) => Promise<void>,
) {
  const [armedAction, setArmedAction] = useState<"open" | "close" | null>(null);
  const armTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (armTimerRef.current !== null) window.clearTimeout(armTimerRef.current);
    };
  }, []);

  const clearArmed = useCallback(() => {
    if (armTimerRef.current !== null) {
      window.clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
    setArmedAction(null);
  }, []);

  useEffect(() => {
    clearArmed();
  }, [clearArmed, doorId, disabled]);

  const handlePrimaryMove = useCallback(
    (action: "open" | "close") => {
      if (confirm2Tap && armedAction !== action) {
        clearArmed();
        setArmedAction(action);
        armTimerRef.current = window.setTimeout(() => {
          setArmedAction(null);
          armTimerRef.current = null;
        }, 3500);
        return;
      }
      clearArmed();
      void onCommand(doorId, { action });
    },
    [armedAction, clearArmed, confirm2Tap, doorId, onCommand],
  );

  const handleImmediateStop = useCallback(() => {
    clearArmed();
    void onCommand(doorId, { action: "stop" });
  }, [clearArmed, doorId, onCommand]);

  return { armedAction, handlePrimaryMove, handleImmediateStop };
}

function DoorCard({
  door,
  connected,
  nowMs,
  confirm2Tap,
  busyAction,
  onCommand,
  onCancelTimer,
}: {
  door: HunonicDoorDevice;
  connected: boolean;
  nowMs: number;
  confirm2Tap: boolean;
  busyAction: string | null;
  onCommand: (deviceId: string, body: HunonicDoorCommandBody) => Promise<void>;
  onCancelTimer: (deviceId: string) => Promise<void>;
}) {
  const [sliderPercent, setSliderPercent] = useState<number>(door.presetPercent ?? 40);
  const controlsDisabled = door.blocked || !connected || busyAction !== null;
  const { armedAction, handlePrimaryMove, handleImmediateStop } = useArmedDoorAction(
    door.id,
    confirm2Tap,
    door.blocked || !connected,
    onCommand,
  );

  const statusMeta = describeDoorStatus(door);
  const posKnown = door.position !== null;
  const displayPos = door.position ?? 50;
  const curtainHeightPct = Math.max(4, Math.min(100, 100 - displayPos));
  const timedRemainingSec =
    door.activeTimedStopAt && door.activeTimedStopAt > nowMs
      ? Math.max(1, Math.ceil((door.activeTimedStopAt - nowMs) / 1000))
      : null;

  const presetPct = door.presetPercent ?? 40;

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-agy-surface overflow-hidden shadow-[0_18px_50px_rgba(0,0,0,0.45)]">
      {/* Device Header */}
      <div className="px-4 py-3.5 md:px-5 border-b border-white/[0.06] flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-base font-semibold text-zinc-100 truncate">{door.name}</h2>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-white/[0.05] border border-white/[0.08] text-zinc-300">
              {door.rootType}
            </span>
            {door.locked === true && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/25 text-amber-200">
                <Lock className="w-3 h-3" />
                <span>Đã khóa</span>
              </span>
            )}
            {door.blocked && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-rose-500/15 border border-rose-400/25 text-rose-300">
                Bị khóa quyền
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-400 mt-0.5 truncate">
            {[door.homeName, door.roomName, door.version ? `FW ${door.version}` : ""]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>

        <Button
          variant="secondary"
          size="sm"
          disabled={controlsDisabled}
          onClick={() => void onCommand(door.id, { action: "query" })}
          title="Hỏi vị trí cửa hiện tại (sdr=9)"
          className="shrink-0"
        >
          <RefreshCw
            className={cn("w-3.5 h-3.5", busyAction === `${door.id}:query` && "animate-spin")}
          />
          <span className="hidden xs:inline">Đọc vị trí</span>
        </Button>
      </div>

      {/* Hero Rolling Shutter Visualizer */}
      <div className="p-4 md:p-5 space-y-4">
        <div className="rounded-2xl bg-agy-code border border-white/[0.08] p-4 md:p-5 flex flex-col sm:flex-row items-center gap-5">
          {/* Animated Shutter Door Frame */}
          <div className="relative w-36 h-36 sm:w-40 sm:h-40 shrink-0 rounded-xl border border-white/[0.12] bg-agy-canvas overflow-hidden flex flex-col justify-between shadow-inner">
            {/* Top motor housing */}
            <div className="h-3 bg-agy-elevated border-b border-white/[0.08] z-10 flex items-center justify-center">
              <div className="w-10 h-0.5 rounded-full bg-white/15" />
            </div>

            {/* Door opening space + shutter curtain */}
            <div className="relative flex-1 w-full overflow-hidden">
              <div
                style={{ height: `${curtainHeightPct}%` }}
                className={cn(
                  "absolute inset-x-0 top-0 transition-[height] duration-700 ease-out border-b-2 flex flex-col justify-end overflow-hidden",
                  posKnown
                    ? "bg-agy-surface border-agy-accent/70"
                    : "bg-agy-surface/45 border-zinc-600/60",
                )}
              >
                <div
                  className="w-full h-full opacity-55"
                  style={{
                    backgroundImage:
                      "repeating-linear-gradient(to bottom, transparent 0px, transparent 9px, rgba(255,255,255,0.07) 9px, rgba(255,255,255,0.07) 10px)",
                  }}
                />
              </div>

              {!posKnown && (
                <div className="absolute inset-0 flex items-center justify-center px-2 text-center">
                  <span className="text-[11px] font-medium text-zinc-400 bg-agy-canvas/85 px-2 py-0.5 rounded-full border border-white/[0.08]">
                    Chưa rõ %
                  </span>
                </div>
              )}
            </div>

            {/* Ground rail */}
            <div className="h-1.5 bg-white/[0.08] border-t border-white/[0.08] z-10" />
          </div>

          {/* Telemetry Readout */}
          <div className="flex-1 w-full text-center sm:text-left space-y-2.5">
            <div className="flex items-center justify-center sm:justify-start gap-2">
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border",
                  TONE_BADGE[statusMeta.tone],
                )}
              >
                {(door.motion === "opening" || door.motion === "closing") && (
                  <span className="w-1.5 h-1.5 rounded-full bg-current animate-ping" />
                )}
                <span>{statusMeta.label}</span>
              </span>
            </div>

            <div className="flex items-baseline justify-center sm:justify-start gap-2">
              <span className="text-4xl md:text-5xl font-semibold tracking-tight tabular-nums text-zinc-100">
                {door.position !== null ? `${door.position}%` : "—"}
              </span>
              <span className="text-xs text-zinc-500">mở cửa</span>
            </div>

            <div className="flex items-center justify-center sm:justify-start gap-3 text-xs text-zinc-400 flex-wrap">
              <span className="inline-flex items-center gap-1">
                <Clock className="w-3.5 h-3.5 text-zinc-500" />
                <span>{formatRelativeAgo(door.lastEventAt, nowMs)}</span>
              </span>
              {door.lastEventAt && (
                <span className="font-mono text-[11px] text-zinc-500">
                  {formatClock(door.lastEventAt)}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Active Timed Auto-Stop Countdown */}
        {timedRemainingSec !== null && (
          <div className="rounded-xl border border-amber-400/25 bg-amber-500/10 px-3.5 py-2.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-amber-200">
              <Timer className="w-4 h-4 shrink-0 text-amber-300 animate-pulse" />
              <span>
                Đang chạy hẹn giờ: tự gửi lệnh <strong>Dừng</strong> sau{" "}
                <strong className="font-mono tabular-nums">{timedRemainingSec}s</strong>
              </span>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void onCancelTimer(door.id)}
            >
              Hủy hẹn giờ
            </Button>
          </div>
        )}

        {/* Primary 3-Button Deck */}
        <div className="grid grid-cols-3 gap-2 sm:gap-2.5">
          <Button
            variant={armedAction === "open" ? "destructive" : "primary"}
            size="lg"
            fullWidth
            disabled={controlsDisabled}
            onClick={() => handlePrimaryMove("open")}
            className="gap-1.5 px-2.5 sm:px-4 text-xs sm:text-[13.5px] font-semibold"
          >
            {busyAction === `${door.id}:open` ? (
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            ) : (
              <ArrowUp className="w-4 h-4 shrink-0" />
            )}
            <span>{armedAction === "open" ? "Xác nhận?" : "Mở cửa"}</span>
          </Button>

          {/* STOP is always immediate 1-tap, never delayed by confirmation */}
          <Button
            variant="secondary"
            size="lg"
            fullWidth
            disabled={door.blocked || !connected || busyAction === `${door.id}:stop`}
            onClick={handleImmediateStop}
            className="gap-1.5 px-2.5 sm:px-4 text-xs sm:text-[13.5px] font-semibold"
          >
            {busyAction === `${door.id}:stop` ? (
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            ) : (
              <Square className="w-3.5 h-3.5 fill-current shrink-0" />
            )}
            <span>Dừng</span>
          </Button>

          <Button
            variant={armedAction === "close" ? "destructive" : "coastal"}
            size="lg"
            fullWidth
            disabled={controlsDisabled}
            onClick={() => handlePrimaryMove("close")}
            className="gap-1.5 px-2.5 sm:px-4 text-xs sm:text-[13.5px] font-semibold"
          >
            {busyAction === `${door.id}:close` ? (
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            ) : (
              <ArrowDown className="w-4 h-4 shrink-0" />
            )}
            <span>{armedAction === "close" ? "Xác nhận?" : "Đóng cửa"}</span>
          </Button>
        </div>

        {/* Presets & Percent Slider */}
        <div className="rounded-xl border border-white/[0.07] bg-agy-code/70 p-3.5 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-300">
              <SlidersHorizontal className="w-3.5 h-3.5 text-agy-accent" />
              <span>Kịch bản nhanh & Mở theo %</span>
            </span>
            <span className="text-[11px] font-mono text-zinc-500">sdr=20 / timed</span>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              variant="subtle"
              size="sm"
              disabled={controlsDisabled}
              onClick={() => void onCommand(door.id, { action: "percent", percent: presetPct })}
            >
              Mở {presetPct}%
            </Button>
            <Button
              variant="subtle"
              size="sm"
              disabled={controlsDisabled}
              onClick={() => void onCommand(door.id, { action: "percent", percent: 20 })}
            >
              Mở 20%
            </Button>
            <Button
              variant="subtle"
              size="sm"
              disabled={controlsDisabled}
              onClick={() => void onCommand(door.id, { action: "open_timed", durationSec: 10 })}
              className="gap-1.5"
            >
              <Timer className="w-3.5 h-3.5 text-agy-accent" />
              <span>Mở 10 giây</span>
            </Button>
            <Button
              variant="subtle"
              size="sm"
              disabled={controlsDisabled}
              onClick={() => void onCommand(door.id, { action: "open_timed", durationSec: 5 })}
              className="gap-1.5"
            >
              <Timer className="w-3.5 h-3.5 text-agy-secondary" />
              <span>Mở 5 giây</span>
            </Button>
          </div>

          <div className="flex items-center gap-3 pt-0.5">
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={sliderPercent}
              onChange={(e) => setSliderPercent(Number(e.target.value))}
              aria-label="Chọn phần trăm mở cửa"
              className="flex-1 h-2 rounded-full bg-agy-elevated accent-agy-accent cursor-pointer"
            />
            <span className="w-11 text-right text-xs font-mono tabular-nums text-zinc-200">
              {sliderPercent}%
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={controlsDisabled}
              onClick={() => void onCommand(door.id, { action: "percent", percent: sliderPercent })}
            >
              Chạy tới {sliderPercent}%
            </Button>
          </div>

          <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={controlsDisabled}
                onClick={() => void onCommand(door.id, { action: "lock" })}
                className="gap-1.5 border border-white/[0.07]"
              >
                <Lock className="w-3.5 h-3.5 text-amber-300" />
                <span>Khóa cửa</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={controlsDisabled}
                onClick={() => void onCommand(door.id, { action: "unlock" })}
                className="gap-1.5 border border-white/[0.07]"
              >
                <Unlock className="w-3.5 h-3.5 text-emerald-300" />
                <span>Mở khóa</span>
              </Button>
            </div>

            {armedAction && (
              <span className="text-[11px] text-amber-300">
                Bấm lại nút để xác nhận {armedAction === "open" ? "Mở" : "Đóng"} (hoặc bấm Dừng)
              </span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function QuickDoorStrip({
  doors,
  door,
  onSelectDoor,
  connected,
  confirm2Tap,
  busyAction,
  onCommand,
  onOpenControls,
}: {
  doors: HunonicDoorDevice[];
  door: HunonicDoorDevice;
  onSelectDoor: (doorId: string) => void;
  connected: boolean;
  confirm2Tap: boolean;
  busyAction: string | null;
  onCommand: (deviceId: string, body: HunonicDoorCommandBody) => Promise<void>;
  onOpenControls: () => void;
}) {
  const moveBlocked = door.blocked || !connected || door.locked === true;
  const { armedAction, handlePrimaryMove, handleImmediateStop } = useArmedDoorAction(
    door.id,
    confirm2Tap,
    moveBlocked,
    onCommand,
  );
  const statusMeta = describeDoorStatus(door);
  const moveDisabled = moveBlocked || busyAction !== null;
  const stopDisabled = door.blocked || !connected || busyAction === `${door.id}:stop`;

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-agy-surface px-3.5 py-3 space-y-2.5">
      {doors.length > 1 && (
        <div className="flex items-center gap-1.5 flex-wrap">
          {doors.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => onSelectDoor(d.id)}
              className={cn(
                "px-2.5 py-1 rounded-full text-[11px] border transition-colors",
                d.id === door.id
                  ? "bg-agy-accent/15 text-agy-accent border-agy-accent/35 font-medium"
                  : "bg-agy-code text-zinc-400 border-white/[0.08] hover:text-zinc-200",
              )}
            >
              {d.name}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-semibold text-zinc-100 truncate">{door.name}</span>
            <span
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium border",
                TONE_BADGE[statusMeta.tone],
              )}
            >
              <span>{statusMeta.label}</span>
            </span>
            {door.locked === true && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] bg-amber-500/15 border border-amber-400/25 text-amber-200">
                <Lock className="w-3 h-3" />
                <span>Đã khóa</span>
              </span>
            )}
            {door.blocked && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] bg-rose-500/15 border border-rose-400/25 text-rose-300">
                Bị khóa quyền
              </span>
            )}
          </div>
          {armedAction ? (
            <p className="text-[11px] text-amber-300 mt-0.5">
              Bấm lại nút để xác nhận {armedAction === "open" ? "Mở" : "Đóng"}
            </p>
          ) : door.locked === true ? (
            <button
              type="button"
              onClick={onOpenControls}
              className="mt-0.5 text-[11px] text-amber-200/80 hover:text-agy-accent transition-colors"
            >
              Mở khóa ở tab Công tắc →
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenControls}
              className="mt-0.5 text-[11px] text-zinc-400 hover:text-agy-accent transition-colors"
            >
              Chi tiết công tắc →
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
        <Button
          variant={armedAction === "open" ? "destructive" : "primary"}
          size="sm"
          disabled={moveDisabled}
          onClick={() => handlePrimaryMove("open")}
          className="gap-1"
        >
          {busyAction === `${door.id}:open` ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          ) : (
            <ArrowUp className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>{armedAction === "open" ? "Xác nhận?" : "Mở"}</span>
        </Button>

        <Button
          variant="secondary"
          size="sm"
          disabled={stopDisabled}
          onClick={handleImmediateStop}
          className="gap-1"
        >
          {busyAction === `${door.id}:stop` ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          ) : (
            <Square className="w-3 h-3 fill-current shrink-0" />
          )}
          <span>Dừng</span>
        </Button>

        <Button
          variant={armedAction === "close" ? "destructive" : "coastal"}
          size="sm"
          disabled={moveDisabled}
          onClick={() => handlePrimaryMove("close")}
          className="gap-1"
        >
          {busyAction === `${door.id}:close` ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          ) : (
            <ArrowDown className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>{armedAction === "close" ? "Xác nhận?" : "Đóng"}</span>
        </Button>
        </div>
      </div>
    </section>
  );
}

function EventIcon({ entry }: { entry: HunonicEventEntry }) {
  if (entry.kind === "command") {
    return <ArrowUp className="w-3.5 h-3.5 text-agy-accent shrink-0" />;
  }
  if (entry.kind === "telemetry") {
    return <Activity className="w-3.5 h-3.5 text-agy-secondary shrink-0" />;
  }
  return <Radio className="w-3.5 h-3.5 text-zinc-400 shrink-0" />;
}

export function SmartHomePage() {
  useVisualViewport();
  const location = useLocation();
  const navigate = useNavigate();
  const activeTab = useMemo(() => resolveSmartHomeTab(location.search), [location.search]);
  const selectTab = useCallback(
    (tab: SmartHomeTab) => {
      navigate(tab === "camera" ? "/smart-home?tab=camera" : "/smart-home", { replace: true });
    },
    [navigate],
  );
  const { toasts, showToast, dismissToast } = useLocalToastQueue();

  const [snapshot, setSnapshot] = useState<HunonicSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [showAuthPanel, setShowAuthPanel] = useState(false);
  const [authMode, setAuthMode] = useState<"password" | "token">("password");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [cameraPhase, setCameraPhase] = useState<CameraStreamPhase>("idle");
  const [quickDoorId, setQuickDoorId] = useState<string>("");
  const cmdSeqRef = useRef(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [confirm2Tap, setConfirm2Tap] = useState(() => {
    try {
      return localStorage.getItem(CONFIRM_2TAP_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });

  const backTarget = useMemo(() => {
    try {
      const last = localStorage.getItem(LAST_NODE_STORAGE_KEY);
      return last ? `/node/${encodeURIComponent(last)}` : "/";
    } catch {
      return "/";
    }
  }, []);

  useEffect(() => {
    document.title = "Smart Home · K Studio";
    initClientToken();
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const fetchInitial = useCallback(async () => {
    try {
      const res = await api.getHunonicStatus();
      setSnapshot(res.snapshot);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không tải được trạng thái Smart Home", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void fetchInitial();
  }, [fetchInitial]);

  useEffect(() => {
    if (!snapshot) return;
    try {
      window.TokenStudioAndroid?.onDoorSnapshot?.(JSON.stringify(snapshot));
    } catch {
      // ignore native bridge errors
    }
  }, [snapshot]);

  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;
      ws = new WebSocket(buildWsUrl("/ws/hunonic"));
      ws.onopen = () => {
        if (disposed) return;
        attempt = 0;
        setWsConnected(true);
      };
      ws.onmessage = (ev) => {
        if (disposed) return;
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; snapshot?: HunonicSnapshot };
          if (msg.type === "snapshot" && msg.snapshot) {
            setSnapshot(msg.snapshot);
            setLoading(false);
          }
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = () => {
        if (disposed) return;
        setWsConnected(false);
        const delay = Math.min(15_000, 1500 * 2 ** Math.min(attempt, 3));
        attempt += 1;
        retryTimer = window.setTimeout(connect, delay);
      };
      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, []);

  const handleToggleConfirm2Tap = () => {
    const next = !confirm2Tap;
    setConfirm2Tap(next);
    try {
      localStorage.setItem(CONFIRM_2TAP_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // ignore
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      if (snapshot?.configured) {
        const res = await api.refreshHunonic();
        setSnapshot(res.snapshot);
        if (res.snapshot.apiStatus === "session_kicked") {
          showToast("Phiên API bị đá (Error 40), MQTT vẫn giữ kết nối.", "warning");
        } else {
          showToast("Đã đồng bộ lại thiết bị Hunonic.", "success");
        }
      } else {
        const res = await api.getHunonicStatus();
        setSnapshot(res.snapshot);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Refresh thất bại", "error");
    } finally {
      setRefreshing(false);
    }
  };

  const handleLoginSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAuthSubmitting(true);
    try {
      const res =
        authMode === "password"
          ? await api.loginHunonic({ mode: "password", phone: phone.trim(), password })
          : await api.loginHunonic({ mode: "token", tokenId: tokenInput.trim() });
      setSnapshot(res.snapshot);
      setPassword("");
      setTokenInput("");
      setShowAuthPanel(false);
      showToast(`Đã kết nối Hunonic (${res.snapshot.doors.length} cửa cuốn).`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Đăng nhập Hunonic thất bại", "error");
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    try {
      const res = await api.logoutHunonic();
      setSnapshot(res.snapshot);
      setShowAuthPanel(false);
      showToast("Đã ngắt kết nối tài khoản Hunonic.", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Đăng xuất thất bại", "error");
    }
  };

  const handleDoorCommand = async (deviceId: string, body: HunonicDoorCommandBody) => {
    const reqSeq = cmdSeqRef.current + 1;
    cmdSeqRef.current = reqSeq;
    const key = `${deviceId}:${body.action}`;
    setBusyAction(key);
    try {
      const res = await api.sendHunonicDoorCommand(deviceId, body);
      if (cmdSeqRef.current === reqSeq || body.action === "stop") {
        setSnapshot(res.snapshot);
      }
      showToast(`Đã gửi lệnh (${res.publishedBrokers} broker PUBACK).`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Gửi lệnh cửa thất bại", "error");
    } finally {
      if (cmdSeqRef.current === reqSeq) {
        setBusyAction(null);
      }
    }
  };

  useEffect(() => {
    if (activeTab !== "camera") {
      setCameraPhase("idle");
    }
  }, [activeTab]);

  const handleCancelTimer = async (deviceId: string) => {
    try {
      const res = await api.cancelHunonicDoorTimer(deviceId);
      setSnapshot(res.snapshot);
      showToast("Đã hủy hẹn giờ tự dừng.", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Hủy hẹn giờ thất bại", "error");
    }
  };

  const configured = Boolean(snapshot?.configured);
  const mqttConnected = Boolean(snapshot?.connected);
  const showLoginCard = !configured || showAuthPanel;
  const primaryDoor = snapshot?.doors[0] ?? null;
  const primaryDoorStatus = primaryDoor ? describeDoorStatus(primaryDoor) : null;
  const quickDoor = useMemo(
    () => snapshot?.doors.find((d) => d.id === quickDoorId) ?? primaryDoor,
    [primaryDoor, quickDoorId, snapshot?.doors],
  );

  return (
    <div className="app-viewport-fixed flex flex-col bg-agy-canvas text-zinc-100 overflow-hidden">
      {/* Header */}
      <header className="shrink-0 bg-agy-sidebar/95 border-b border-white/[0.06] safe-top">
        <div className="max-w-3xl mx-auto px-3.5 md:px-5 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Button
              variant="ghost"
              size="icon-md"
              onClick={() => navigate(backTarget)}
              title="Quay lại Workspace"
              aria-label="Quay lại Workspace"
            >
              <ArrowLeft className="w-4 h-4" />
            </Button>
            <div className="w-8 h-8 rounded-xl bg-amber-500/12 border border-amber-400/25 flex items-center justify-center shrink-0">
              <DoorOpen className="w-4 h-4 text-amber-300" />
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-semibold text-zinc-100 truncate">Smart Home</h1>
              <p className="text-[11px] text-zinc-400 truncate">Hunonic Door · K Studio Hub</p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border",
                mqttConnected
                  ? "bg-emerald-500/10 text-emerald-300 border-emerald-400/20"
                  : configured
                    ? "bg-amber-500/12 text-amber-200 border-amber-400/25"
                    : "bg-white/[0.04] text-zinc-400 border-white/[0.08]",
              )}
            >
              <span
                className={cn(
                  "w-1.5 h-1.5 rounded-full",
                  mqttConnected
                    ? "bg-emerald-400"
                    : configured
                      ? "bg-amber-400 animate-pulse"
                      : "bg-zinc-500",
                )}
              />
              <span>
                {mqttConnected ? "MQTT Live" : configured ? "Đang nối..." : "Chưa kết nối"}
              </span>
            </span>

            <Button
              variant="secondary"
              size="icon-sm"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              title="Làm mới trạng thái thiết bị"
              aria-label="Làm mới trạng thái thiết bị"
            >
              <RefreshCw className={cn("w-3.5 h-3.5", refreshing && "animate-spin")} />
            </Button>

            {configured && (
              <Button
                variant={activeTab === "controls" && showAuthPanel ? "coastal" : "secondary"}
                size="icon-sm"
                onClick={() => {
                  if (activeTab !== "controls") {
                    setShowAuthPanel(true);
                    selectTab("controls");
                  } else {
                    setShowAuthPanel((v) => !v);
                  }
                }}
                title="Quản lý tài khoản Hunonic"
                aria-label="Quản lý tài khoản Hunonic"
              >
                <UserRound className="w-3.5 h-3.5" />
              </Button>
            )}
          </div>
        </div>
      </header>

      {/* Segmented Tab Bar */}
      <nav
        aria-label="Phân khu Smart Home"
        className="shrink-0 bg-agy-sidebar/90 border-b border-white/[0.06]"
      >
        <div className="max-w-2xl mx-auto px-3.5 md:px-5 py-2">
          <SlidingTabList
            role="tablist"
            aria-label="Phân khu Smart Home"
            activeKey={activeTab}
            indicatorClassName="rounded-lg bg-agy-elevated border border-agy-accent/35 shadow-sm"
            className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-agy-code border border-white/[0.08]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "controls"}
              onClick={() => selectTab("controls")}
              className={cn(
                "h-9 px-3 rounded-lg text-xs font-medium flex items-center justify-center gap-2 transition-colors duration-200",
                activeTab === "controls"
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200",
              )}
            >
              <DoorOpen
                className={cn(
                  "w-4 h-4 shrink-0 transition-colors duration-200",
                  activeTab === "controls" ? "text-agy-accent" : "text-zinc-500",
                )}
              />
              <span>Công tắc</span>
              {configured && primaryDoor && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-white/[0.06] text-[10.5px] font-mono tabular-nums text-zinc-300">
                  <span
                    className={cn(
                      "w-1.5 h-1.5 rounded-full",
                      primaryDoorStatus?.tone === "emerald"
                        ? "bg-emerald-400"
                        : primaryDoorStatus?.tone === "amber"
                          ? "bg-amber-400"
                          : primaryDoorStatus?.tone === "coastal"
                            ? "bg-agy-accent"
                            : "bg-zinc-500",
                    )}
                  />
                  <span>
                    {primaryDoor.position !== null
                      ? `${primaryDoor.position}%`
                      : primaryDoor.motion === "opening"
                        ? "Mở"
                        : primaryDoor.motion === "closing"
                          ? "Đóng"
                          : "—"}
                  </span>
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "camera"}
              onClick={() => selectTab("camera")}
              className={cn(
                "h-9 px-3 rounded-lg text-xs font-medium flex items-center justify-center gap-2 transition-colors duration-200",
                activeTab === "camera"
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200",
              )}
            >
              <Video
                className={cn(
                  "w-4 h-4 shrink-0 transition-colors duration-200",
                  activeTab === "camera" ? "text-agy-accent" : "text-zinc-500",
                )}
              />
              <span>Camera</span>
              {activeTab === "camera" && cameraPhase === "live" && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/12 border border-emerald-400/25 text-[10px] text-emerald-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  <span>Live</span>
                </span>
              )}
            </button>
          </SlidingTabList>
        </div>
      </nav>

      {/* Main Content */}
      <main className="flex-1 min-h-0 overflow-y-auto px-3.5 md:px-5 py-4 md:py-6 safe-bottom">
        <div className="max-w-2xl mx-auto space-y-4">
          {activeTab === "camera" ? (
            <>
              <SmartHomeCameraCard onToast={showToast} onPhaseChange={setCameraPhase} />
              {configured && quickDoor && (
                <QuickDoorStrip
                  doors={snapshot?.doors ?? []}
                  door={quickDoor}
                  onSelectDoor={setQuickDoorId}
                  connected={mqttConnected}
                  confirm2Tap={confirm2Tap}
                  busyAction={busyAction}
                  onCommand={handleDoorCommand}
                  onOpenControls={() => selectTab("controls")}
                />
              )}
            </>
          ) : loading && !snapshot ? (
            <div className="rounded-2xl border border-white/[0.08] bg-agy-surface p-8 flex items-center justify-center gap-2.5 text-sm text-zinc-400">
              <Loader2 className="w-4 h-4 animate-spin text-agy-accent" />
              <span>Đang tải trạng thái Hunonic...</span>
            </div>
          ) : (
            <>
              {/* Account / Auth Banner */}
              {configured && snapshot?.apiStatus === "session_kicked" && (
                <div className="rounded-2xl border border-amber-400/25 bg-amber-500/10 p-3.5 flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 text-xs text-amber-200 leading-relaxed">
                    <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-medium">Phiên API Hunonic bị đăng nhập ở nơi khác (Error 40)</p>
                      <p className="text-amber-200/80 mt-0.5">
                        Kết nối MQTT điều khiển vẫn hoạt động bình thường nhờ cache thiết bị. Nên dùng
                        tài khoản phụ riêng cho K Studio để tránh đá phiên.
                      </p>
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setShowAuthPanel(true)}
                    className="shrink-0"
                  >
                    Đăng nhập lại
                  </Button>
                </div>
              )}

              {/* Login / Account Panel */}
              {showLoginCard && (
                <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-4 md:p-5 space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-semibold text-zinc-100">
                        {configured ? "Tài khoản Hunonic" : "Kết nối tài khoản Hunonic"}
                      </h2>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Hub K Studio kết nối trực tiếp Hunonic Cloud & MQTT Broker.
                      </p>
                    </div>
                    {configured && (
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={() => void handleLogout()}
                        className="gap-1.5 border border-rose-500/25"
                      >
                        <LogOut className="w-3.5 h-3.5" />
                        <span>Đăng xuất</span>
                      </Button>
                    )}
                  </div>

                  {configured && snapshot?.account && (
                    <div className="rounded-xl bg-agy-code border border-white/[0.07] px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs">
                      <span className="text-zinc-300">
                        Đang dùng:{" "}
                        <strong className="text-zinc-100">
                          {snapshot.account.userName || `User #${snapshot.account.userId}`}
                        </strong>
                        {snapshot.account.phoneMasked ? ` (${snapshot.account.phoneMasked})` : ""}
                      </span>
                      <span className="font-mono text-[11px] text-zinc-500">
                        UID {snapshot.account.userId ?? "?"}
                      </span>
                    </div>
                  )}

                  <div className="inline-flex p-1 rounded-full bg-agy-code border border-white/[0.08]">
                    <button
                      type="button"
                      onClick={() => setAuthMode("password")}
                      className={cn(
                        "px-3 py-1 rounded-full text-xs font-medium transition-colors",
                        authMode === "password"
                          ? "bg-agy-elevated text-zinc-100"
                          : "text-zinc-400 hover:text-zinc-200",
                      )}
                    >
                      Đăng nhập SĐT
                    </button>
                    <button
                      type="button"
                      onClick={() => setAuthMode("token")}
                      className={cn(
                        "px-3 py-1 rounded-full text-xs font-medium transition-colors",
                        authMode === "token"
                          ? "bg-agy-elevated text-zinc-100"
                          : "text-zinc-400 hover:text-zinc-200",
                      )}
                    >
                      Nhập Token
                    </button>
                  </div>

                  <form onSubmit={(e) => void handleLoginSubmit(e)} className="space-y-3">
                    {authMode === "password" ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label className="block space-y-1">
                          <span className="text-xs text-zinc-400">Số điện thoại Hunonic</span>
                          <input
                            type="tel"
                            required
                            value={phone}
                            onChange={(e) => setPhone(e.target.value)}
                            placeholder="09xxxxxxxx"
                            className="w-full h-9 px-3 rounded-xl bg-agy-code border border-white/[0.09] text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-agy-accent/50"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="text-xs text-zinc-400">Mật khẩu</span>
                          <div className="relative">
                            <input
                              type={showPassword ? "text" : "password"}
                              required
                              value={password}
                              onChange={(e) => setPassword(e.target.value)}
                              placeholder="••••••••"
                              className="w-full h-9 pl-3 pr-9 rounded-xl bg-agy-code border border-white/[0.09] text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-agy-accent/50"
                            />
                            <button
                              type="button"
                              onClick={() => setShowPassword((v) => !v)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300"
                              aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                            >
                              {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                        </label>
                      </div>
                    ) : (
                      <label className="block space-y-1">
                        <span className="text-xs text-zinc-400">Hunonic token_id</span>
                        <div className="relative">
                          <KeyRound className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
                          <input
                            type="password"
                            required
                            value={tokenInput}
                            onChange={(e) => setTokenInput(e.target.value)}
                            placeholder="Dán token_id từ phiên Hunonic..."
                            className="w-full h-9 pl-9 pr-3 rounded-xl bg-agy-code border border-white/[0.09] text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-agy-accent/50"
                          />
                        </div>
                      </label>
                    )}

                    <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
                      <p className="text-[11px] text-zinc-500 max-w-md">
                        Mẹo: dùng 1 tài khoản phụ được share quyền cửa cuốn để không đá phiên app điện
                        thoại (Error 40).
                      </p>
                      <div className="flex items-center gap-2 ml-auto">
                        {configured && (
                          <Button variant="ghost" size="md" onClick={() => setShowAuthPanel(false)}>
                            Đóng
                          </Button>
                        )}
                        <Button variant="primary" size="md" type="submit" disabled={authSubmitting}>
                          {authSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                          <span>{configured ? "Cập nhật phiên" : "Đăng nhập & Kết nối"}</span>
                        </Button>
                      </div>
                    </div>
                  </form>
                </section>
              )}

              {/* Door Cards */}
              {configured && (
                <>
                  <div className="flex items-center justify-between gap-3 px-1">
                    <span className="text-xs text-zinc-400">
                      {snapshot?.account?.userName || snapshot?.account?.phoneMasked
                        ? `Tài khoản: ${snapshot.account.userName ?? ""} ${snapshot.account.phoneMasked ? `(${snapshot.account.phoneMasked})` : ""}`
                        : "Đã kết nối Hunonic"}
                    </span>
                    <button
                      type="button"
                      onClick={handleToggleConfirm2Tap}
                      className={cn(
                        "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border transition-colors",
                        confirm2Tap
                          ? "bg-amber-500/15 text-amber-200 border-amber-400/25"
                          : "bg-agy-surface text-zinc-400 border-white/[0.08] hover:text-zinc-200",
                      )}
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>Xác nhận 2 chạm: {confirm2Tap ? "Bật" : "Tắt"}</span>
                    </button>
                  </div>

                  {snapshot && snapshot.doors.length === 0 ? (
                    <div className="rounded-2xl border border-white/[0.08] bg-agy-surface p-6 text-center space-y-3">
                      <p className="text-sm text-zinc-300">
                        Chưa thấy thiết bị cửa cuốn (`sdoor*`) nào trên tài khoản này.
                      </p>
                      <Button variant="secondary" size="sm" onClick={() => void handleRefresh()}>
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Đồng bộ lại thiết bị</span>
                      </Button>
                    </div>
                  ) : (
                    snapshot?.doors.map((door) => (
                      <DoorCard
                        key={door.id}
                        door={door}
                        connected={mqttConnected}
                        nowMs={nowMs}
                        confirm2Tap={confirm2Tap}
                        busyAction={busyAction}
                        onCommand={handleDoorCommand}
                        onCancelTimer={handleCancelTimer}
                      />
                    ))
                  )}

                  {/* Broker Health & Activity Timeline */}
                  <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-4 md:p-5 space-y-3.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                        MQTT Brokers & Lịch sử gần đây
                      </h3>
                      <span className="text-[11px] font-mono text-zinc-500">
                        Hub WS: {wsConnected ? "live" : "reconnecting"}
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {(snapshot?.brokers ?? []).map((b) => (
                        <div
                          key={b.host}
                          className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-agy-code border border-white/[0.08] text-xs font-mono"
                        >
                          <span
                            className={cn(
                              "w-1.5 h-1.5 rounded-full",
                              b.connected && b.subscribed
                                ? "bg-emerald-400"
                                : b.connected
                                  ? "bg-amber-400"
                                  : "bg-rose-400",
                            )}
                          />
                          <span className="text-zinc-200">{b.host}</span>
                          <span className="text-zinc-500">
                            {b.connected && b.subscribed ? "sub" : b.connected ? "conn" : "off"}
                          </span>
                        </div>
                      ))}
                    </div>

                    <div className="rounded-xl bg-agy-code border border-white/[0.07] divide-y divide-white/[0.05] max-h-72 overflow-y-auto">
                      {(snapshot?.history ?? []).length === 0 ? (
                        <p className="px-3.5 py-4 text-xs text-zinc-500 text-center">
                          Chưa có sự kiện nào được ghi nhận.
                        </p>
                      ) : (
                        (snapshot?.history ?? []).slice(0, 25).map((item) => (
                          <div
                            key={item.id}
                            className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <EventIcon entry={item} />
                              <div className="min-w-0">
                                <p className="text-zinc-200 truncate">{item.summary}</p>
                                {(item.actor || item.broker) && (
                                  <p className="text-[10.5px] text-zinc-500 font-mono truncate">
                                    {[item.actor, item.broker].filter(Boolean).join(" · ")}
                                  </p>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              {item.position !== undefined && item.position !== null && (
                                <span className="px-1.5 py-0.5 rounded-full bg-white/[0.05] text-[10.5px] font-mono tabular-nums text-zinc-300">
                                  {item.position}%
                                </span>
                              )}
                              <span className="text-[10.5px] font-mono tabular-nums text-zinc-500">
                                {formatClock(item.ts)}
                              </span>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </section>
                </>
              )}

              <AndroidWidgetScenesPanel
                defaultPresetPercent={snapshot?.doors[0]?.presetPercent ?? 40}
                onToast={showToast}
              />
            </>
          )}
        </div>
      </main>

      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
