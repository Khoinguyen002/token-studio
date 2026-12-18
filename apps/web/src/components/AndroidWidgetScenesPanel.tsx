import {
  ArrowDown,
  ArrowUp,
  Bell,
  Camera,
  ChevronDown,
  Clock,
  DoorOpen,
  ExternalLink,
  Layers,
  Lock,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Save,
  ShieldAlert,
  SlidersHorizontal,
  Smartphone,
  Square,
  Timer,
  Trash2,
  Unlock,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { cn } from "../lib/cn";
import { Button } from "./ui/Button";

type SceneColor = "primary" | "stop" | "emerald" | "amber" | "neutral";
type SceneIcon =
  | "auto"
  | "open"
  | "close"
  | "stop"
  | "percent"
  | "timer"
  | "lock"
  | "unlock"
  | "camera"
  | "app"
  | "bell"
  | "bolt";
type WidgetBgStyle = "transparent" | "glass" | "dark";
type DoorAction = "open" | "close" | "stop" | "percent" | "open_timed" | "lock" | "unlock";

type NotifyTarget =
  | { type: "door"; action: DoorAction; percent?: number; durationSec?: number }
  | { type: "run_scene"; sceneId: string }
  | { type: "open_app"; packageName: string; appLabel?: string }
  | { type: "open_kstudio"; path: string; label?: string }
  | { type: "dismiss" };

interface NotifyActionBtn {
  id: string;
  label: string;
  target: NotifyTarget;
}

type SceneStep =
  | { type: "door"; action: DoorAction; percent?: number; durationSec?: number }
  | { type: "delay"; seconds: number }
  | { type: "notify"; title: string; message: string; actions: NotifyActionBtn[] }
  | { type: "open_app"; packageName: string; appLabel?: string }
  | { type: "open_kstudio"; path: string; label?: string };

interface DoorScene {
  id: string;
  name: string;
  color: SceneColor;
  icon?: SceneIcon;
  showOnWidget: boolean;
  confirm2Tap: boolean;
  steps: SceneStep[];
}

interface DoorSceneConfig {
  version: number;
  widgetBg?: WidgetBgStyle;
  scenes: DoorScene[];
}

interface InstalledAppInfo {
  packageName: string;
  label: string;
}

interface Props {
  defaultPresetPercent: number;
  onToast: (message: string, kind?: "success" | "error" | "info" | "warning") => void;
}

const COLOR_OPTIONS: Array<{ id: SceneColor; label: string; btnClass: string; swatchClass: string }> = [
  {
    id: "primary",
    label: "Vàng cát",
    btnClass: "bg-agy-accent/15 text-agy-accent border-agy-accent/40",
    swatchClass: "bg-agy-accent",
  },
  {
    id: "stop",
    label: "Đỏ hồng",
    btnClass: "bg-rose-500/15 text-rose-300 border-rose-400/40",
    swatchClass: "bg-rose-400",
  },
  {
    id: "emerald",
    label: "Xanh lá",
    btnClass: "bg-emerald-500/15 text-emerald-300 border-emerald-400/40",
    swatchClass: "bg-emerald-400",
  },
  {
    id: "amber",
    label: "Hổ phách",
    btnClass: "bg-amber-500/15 text-amber-300 border-amber-400/40",
    swatchClass: "bg-amber-400",
  },
  {
    id: "neutral",
    label: "Trung tính",
    btnClass: "bg-agy-code text-zinc-200 border-white/[0.14]",
    swatchClass: "bg-zinc-400",
  },
];

const DOOR_ACTION_LABELS: Record<DoorAction, string> = {
  open: "Mở hết",
  close: "Đóng hết",
  stop: "Dừng khẩn cấp",
  percent: "Mở theo %",
  open_timed: "Mở X giây rồi dừng",
  lock: "Khóa cửa",
  unlock: "Mở khóa cửa",
};

const DELAY_PRESETS = [
  { label: "5s", seconds: 5 },
  { label: "15s", seconds: 15 },
  { label: "30s", seconds: 30 },
  { label: "1p", seconds: 60 },
  { label: "3p", seconds: 180 },
  { label: "5p", seconds: 300 },
];

const WIDGET_BG_OPTIONS: Array<{ id: WidgetBgStyle; label: string }> = [
  { id: "transparent", label: "Trong suốt" },
  { id: "glass", label: "Kính mờ" },
  { id: "dark", label: "Tối đặc" },
];

const KSTUDIO_TAB_PRESETS: Array<{ path: string; label: string; shortLabel: string }> = [
  { path: "/smart-home?tab=camera", label: "Camera Smart Home", shortLabel: "Camera" },
  { path: "/smart-home", label: "Công tắc & Cửa cuốn", shortLabel: "Công tắc" },
  { path: "/smart-home?section=widget", label: "Cấu hình Widget", shortLabel: "Cấu hình Widget" },
];

const ICON_OPTIONS: Array<{ id: SceneIcon; label: string }> = [
  { id: "auto", label: "Tự động" },
  { id: "open", label: "Mở lên" },
  { id: "close", label: "Đóng xuống" },
  { id: "stop", label: "Dừng" },
  { id: "percent", label: "% Cửa" },
  { id: "timer", label: "Hẹn giờ" },
  { id: "camera", label: "Camera" },
  { id: "app", label: "Mở App" },
  { id: "bell", label: "Thông báo" },
  { id: "lock", label: "Khóa" },
  { id: "unlock", label: "Mở khóa" },
  { id: "bolt", label: "Tự động hóa" },
];

function resolveSceneIconKey(scene: DoorScene): Exclude<SceneIcon, "auto"> {
  if (scene.icon && scene.icon !== "auto") return scene.icon;
  const firstDoor = scene.steps.find((s) => s.type === "door");
  const openKStudio = scene.steps.find((s) => s.type === "open_kstudio");
  if (openKStudio && openKStudio.type === "open_kstudio" && !firstDoor) {
    const hay = `${openKStudio.path} ${openKStudio.label ?? ""} ${scene.name}`.toLowerCase();
    if (/(cam|camera)/.test(hay)) return "camera";
    return "app";
  }
  const openApp = scene.steps.find((s) => s.type === "open_app");
  if (openApp && openApp.type === "open_app" && !firstDoor) {
    const hay = `${openApp.packageName} ${openApp.appLabel ?? ""} ${scene.name}`.toLowerCase();
    if (/(cam|ezviz|imou|tapo|hik|mihome|hanet|delivery)/.test(hay)) return "camera";
    return "app";
  }
  if (firstDoor && firstDoor.type === "door" && scene.steps.length === 1) {
    if (firstDoor.action === "open_timed") return "timer";
    return firstDoor.action;
  }
  if (scene.steps.some((s) => s.type === "notify") && !firstDoor) return "bell";
  return "bolt";
}

function SceneGlyph({ iconKey, className }: { iconKey: Exclude<SceneIcon, "auto">; className?: string }) {
  const cls = cn("w-4 h-4", className);
  switch (iconKey) {
    case "open":
      return <ArrowUp className={cls} />;
    case "close":
      return <ArrowDown className={cls} />;
    case "stop":
      return <Square className={cls} />;
    case "percent":
      return <SlidersHorizontal className={cls} />;
    case "timer":
      return <Timer className={cls} />;
    case "lock":
      return <Lock className={cls} />;
    case "unlock":
      return <Unlock className={cls} />;
    case "camera":
      return <Camera className={cls} />;
    case "app":
      return <ExternalLink className={cls} />;
    case "bell":
      return <Bell className={cls} />;
    case "bolt":
      return <Zap className={cls} />;
  }
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function buildDefaultConfig(presetPercent: number): DoorSceneConfig {
  const pct = Math.max(1, Math.min(99, Math.round(presetPercent || 40)));
  return {
    version: 1,
    widgetBg: "transparent",
    scenes: [
      {
        id: "default_open",
        name: "Mở",
        color: "primary",
        showOnWidget: true,
        confirm2Tap: true,
        steps: [{ type: "door", action: "open" }],
      },
      {
        id: "default_stop",
        name: "Dừng",
        color: "stop",
        showOnWidget: true,
        confirm2Tap: false,
        steps: [{ type: "door", action: "stop" }],
      },
      {
        id: "default_percent",
        name: `${pct}%`,
        color: "neutral",
        showOnWidget: true,
        confirm2Tap: true,
        steps: [{ type: "door", action: "percent", percent: pct }],
      },
      {
        id: "default_close",
        name: "Đóng",
        color: "neutral",
        showOnWidget: true,
        confirm2Tap: true,
        steps: [{ type: "door", action: "close" }],
      },
      {
        id: "default_timed",
        name: "Mở 10s",
        color: "amber",
        showOnWidget: true,
        confirm2Tap: true,
        steps: [{ type: "door", action: "open_timed", durationSec: 10 }],
      },
    ],
  };
}

function parseSceneConfig(raw: string | undefined, fallbackPct: number): DoorSceneConfig {
  if (!raw) return buildDefaultConfig(fallbackPct);
  try {
    const parsed = JSON.parse(raw) as Partial<DoorSceneConfig>;
    if (!parsed || !Array.isArray(parsed.scenes)) return buildDefaultConfig(fallbackPct);
    const widgetBg: WidgetBgStyle =
      parsed.widgetBg === "glass" || parsed.widgetBg === "dark" || parsed.widgetBg === "transparent"
        ? parsed.widgetBg
        : "transparent";
    return {
      version: typeof parsed.version === "number" ? parsed.version : 1,
      widgetBg,
      scenes: parsed.scenes,
    };
  } catch {
    return buildDefaultConfig(fallbackPct);
  }
}

function describeDoorCmd(cmd: { action: DoorAction; percent?: number; durationSec?: number }): string {
  if (cmd.action === "percent") return `Mở ${cmd.percent ?? 40}%`;
  if (cmd.action === "open_timed") return `Mở ${cmd.durationSec ?? 10}s`;
  return DOOR_ACTION_LABELS[cmd.action] ?? cmd.action;
}

function describeStepChip(step: SceneStep): string {
  switch (step.type) {
    case "door":
      return describeDoorCmd(step);
    case "delay":
      return step.seconds >= 60 && step.seconds % 60 === 0
        ? `Chờ ${step.seconds / 60}p`
        : `Chờ ${step.seconds}s`;
    case "notify":
      return `Hỏi "${step.title || "Thông báo"}" (${step.actions.length} nút)`;
    case "open_app":
      return `Mở ${step.appLabel || step.packageName || "App"}`;
    case "open_kstudio":
      return `Mở ${step.label || (step.path.includes("tab=camera") ? "K Studio · Camera" : "K Studio")}`;
  }
}

function sceneNeedsDelayedOverlay(scene: DoorScene): boolean {
  let sawDelay = false;
  let launchCount = 0;
  for (const s of scene.steps) {
    if (s.type === "delay") sawDelay = true;
    if (s.type === "open_app" || s.type === "open_kstudio") {
      launchCount += 1;
      if (sawDelay || launchCount >= 2) return true;
    }
  }
  return false;
}

function isValidKStudioPath(raw: string): boolean {
  const p = raw.trim();
  if (!p.startsWith("/") || p.startsWith("//") || p.length > 200) return false;
  if (p.includes("\\") || /[\x00-\x1f\x7f]/.test(p)) return false;
  return true;
}

function configHasOpenKStudio(cfg: DoorSceneConfig): boolean {
  return cfg.scenes.some((scene) =>
    scene.steps.some(
      (st) =>
        st.type === "open_kstudio" ||
        (st.type === "notify" && st.actions.some((btn) => btn.target.type === "open_kstudio")),
    ),
  );
}

function KStudioTargetPicker({
  path,
  label,
  onChange,
}: {
  path: string;
  label: string;
  onChange: (path: string, label: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {KSTUDIO_TAB_PRESETS.map((preset) => {
          const active = path.trim() === preset.path;
          return (
            <button
              key={preset.path}
              type="button"
              onClick={() => onChange(preset.path, preset.label)}
              className={cn(
                "px-2.5 py-1.5 min-h-[34px] rounded-lg border text-xs transition-colors",
                active
                  ? "bg-agy-accent/15 border-agy-accent/40 text-agy-accent font-medium"
                  : "bg-agy-canvas border-white/[0.08] text-zinc-400 hover:text-zinc-200",
              )}
            >
              {preset.shortLabel}
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input
          type="text"
          maxLength={200}
          value={path}
          onChange={(e) => onChange(e.target.value, label)}
          placeholder="Đường dẫn K Studio (vd: /smart-home?tab=camera)"
          className="w-full px-2.5 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs font-mono text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-agy-accent/50"
        />
        <input
          type="text"
          maxLength={60}
          value={label}
          onChange={(e) => onChange(path, e.target.value)}
          placeholder="Tên hiển thị (vd: Camera Smart Home)"
          className="w-full px-2.5 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-agy-accent/50"
        />
      </div>
    </div>
  );
}

function AppPickerField({
  apps,
  packageName,
  appLabel,
  onSelect,
}: {
  apps: InstalledAppInfo[];
  packageName: string;
  appLabel: string;
  onSelect: (pkg: string, label: string) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return apps.slice(0, 40);
    return apps
      .filter((a) => a.label.toLowerCase().includes(q) || a.packageName.toLowerCase().includes(q))
      .slice(0, 40);
  }, [apps, query]);

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Tìm tên app hoặc package..."
          className="w-full px-2.5 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-agy-accent/50"
        />
        <div className="relative">
          <select
            value={apps.some((a) => a.packageName === packageName) ? packageName : ""}
            onChange={(e) => {
              const pkg = e.target.value;
              const found = apps.find((a) => a.packageName === pkg);
              if (found) onSelect(found.packageName, found.label);
            }}
            className="w-full appearance-none pl-2.5 pr-8 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs text-zinc-100 cursor-pointer focus:outline-none focus:border-agy-accent/50 [color-scheme:dark]"
          >
            <option value="">-- Chọn app ({apps.length}) --</option>
            {filtered.map((a) => (
              <option key={a.packageName} value={a.packageName}>
                {a.label} ({a.packageName})
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input
          type="text"
          value={packageName}
          onChange={(e) => onSelect(e.target.value, appLabel)}
          placeholder="Package name (vd: com.ezviz)"
          className="w-full px-2.5 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs font-mono text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-agy-accent/50"
        />
        <input
          type="text"
          value={appLabel}
          onChange={(e) => onSelect(packageName, e.target.value)}
          placeholder="Tên hiển thị (vd: Camera)"
          className="w-full px-2.5 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-agy-accent/50"
        />
      </div>
    </div>
  );
}

export function AndroidWidgetScenesPanel({ defaultPresetPercent, onToast }: Props) {
  const bridge = typeof window !== "undefined" ? window.TokenStudioAndroid : undefined;
  const hasBridge = Boolean(bridge?.getWidgetScenes && bridge?.saveWidgetScenes);

  const [config, setConfig] = useState<DoorSceneConfig>(() =>
    parseSceneConfig(bridge?.getWidgetScenes?.(), defaultPresetPercent),
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DoorScene | null>(null);
  const [previewSize, setPreviewSize] = useState<"4x1" | "4x2">("4x1");
  const [installedApps, setInstalledApps] = useState<InstalledAppInfo[]>([]);
  const [canOverlay, setCanOverlay] = useState<boolean>(() => bridge?.canDrawOverlays?.() ?? true);
  const [confirmReset, setConfirmReset] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const sectionRef = useRef<HTMLElement | null>(null);
  const scrollTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const [focusHighlight, setFocusHighlight] = useState(false);

  const focusPanel = useCallback(() => {
    if (scrollTimerRef.current !== null) {
      window.clearTimeout(scrollTimerRef.current);
    }
    scrollTimerRef.current = window.setTimeout(() => {
      scrollTimerRef.current = null;
      sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
    setFocusHighlight(true);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setFocusHighlight(false);
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current !== null) {
        window.clearTimeout(scrollTimerRef.current);
      }
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("section") !== "widget") return;
    focusPanel();
    params.delete("section");
    params.delete("tab");
    const nextSearch = params.toString();
    navigate(nextSearch ? `${location.pathname}?${nextSearch}` : location.pathname, {
      replace: true,
    });
  }, [location.pathname, location.search, navigate, focusPanel]);

  useEffect(() => {
    const onOpenUrl = (e: Event) => {
      const raw = String((e as CustomEvent).detail ?? "");
      try {
        const u = new URL(raw, window.location.origin);
        if (u.pathname === "/smart-home" && u.searchParams.get("section") === "widget") {
          focusPanel();
        }
      } catch {
        // ignore invalid url detail
      }
    };
    window.addEventListener("studio-open-url", onOpenUrl);
    return () => window.removeEventListener("studio-open-url", onOpenUrl);
  }, [focusPanel]);

  const refreshDeviceState = useCallback(() => {
    const b = window.TokenStudioAndroid;
    if (!b?.getWidgetScenes) return;
    setConfig(parseSceneConfig(b.getWidgetScenes(), defaultPresetPercent));
    if (b.canDrawOverlays) {
      setCanOverlay(Boolean(b.canDrawOverlays()));
    }
  }, [defaultPresetPercent]);

  useEffect(() => {
    if (!hasBridge) return;
    refreshDeviceState();
    try {
      const rawApps = window.TokenStudioAndroid?.listInstalledApps?.();
      if (rawApps) {
        const parsed = JSON.parse(rawApps) as InstalledAppInfo[];
        if (Array.isArray(parsed)) setInstalledApps(parsed);
      }
    } catch {
      // ignore installed apps parse error
    }
    const onFocus = () => {
      if (window.TokenStudioAndroid?.canDrawOverlays) {
        setCanOverlay(Boolean(window.TokenStudioAndroid.canDrawOverlays()));
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [hasBridge, refreshDeviceState]);

  const commitConfig = useCallback(
    (next: DoorSceneConfig, okMsg?: string) => {
      const b = window.TokenStudioAndroid;
      if (!b?.saveWidgetScenes) return false;
      if (configHasOpenKStudio(next) && !b.supportsOpenKStudio?.()) {
        onToast(
          "App Android đang ở bản cũ chưa hỗ trợ bước Mở tab K Studio — hãy cập nhật APK mới nhất từ bản phát hành android-latest.",
          "warning",
        );
        return false;
      }
      const saved = b.saveWidgetScenes(JSON.stringify(next));
      if (!saved) {
        onToast("Không lưu được ngữ cảnh xuống thiết bị (dữ liệu không hợp lệ).", "error");
        return false;
      }
      const synced = parseSceneConfig(b.getWidgetScenes?.(), defaultPresetPercent);
      setConfig(synced);
      if (okMsg) onToast(okMsg, "success");
      return true;
    },
    [defaultPresetPercent, onToast],
  );

  const widgetScenes = useMemo(
    () => config.scenes.filter((s) => s.showOnWidget),
    [config.scenes],
  );
  const needsOverlayPermission = useMemo(
    () => config.scenes.some(sceneNeedsDelayedOverlay) && !canOverlay,
    [config.scenes, canOverlay],
  );

  if (!hasBridge) {
    return (
      <section
        id="widget-scenes"
        ref={sectionRef}
        className={cn(
          "scroll-mt-4 rounded-2xl border border-white/[0.08] bg-agy-surface p-4 md:p-5 space-y-2 transition-all duration-300",
          focusHighlight && "border-agy-accent/50 ring-1 ring-agy-accent/40",
        )}
      >
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
          <Smartphone className="w-3.5 h-3.5 text-agy-accent" />
          <span>Widget Android & Ngữ cảnh tùy chỉnh</span>
        </div>
        <p className="text-xs text-zinc-400 leading-relaxed">
          Danh sách nút trên Widget và pipeline (Lệnh cửa → Chờ → Thông báo câu hỏi → Mở tab K Studio / App khác)
          được lưu trực tiếp trên điện thoại. Hãy mở trang <code className="agy-code-chip">/smart-home</code>{" "}
          bên trong <strong className="text-zinc-200">ứng dụng Android K Studio</strong> để tùy chỉnh.
        </p>
      </section>
    );
  }

  const moveScene = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= config.scenes.length) return;
    const next = [...config.scenes];
    const item = next[idx]!;
    next[idx] = next[target]!;
    next[target] = item;
    commitConfig({ ...config, scenes: next });
  };

  const toggleSceneField = (id: string, field: "showOnWidget" | "confirm2Tap") => {
    const next = config.scenes.map((s) => (s.id === id ? { ...s, [field]: !s[field] } : s));
    commitConfig({ ...config, scenes: next });
  };

  const deleteScene = (id: string) => {
    if (editingId === id) {
      setEditingId(null);
      setDraft(null);
    }
    const next = config.scenes.filter((s) => s.id !== id);
    commitConfig({ ...config, scenes: next }, "Đã xóa ngữ cảnh & cập nhật Widget");
  };

  const startNewScene = (template: "blank" | "bike" | "kstudio_cam" | "open_kstudio_cam") => {
    const id = makeId("scene");
    let newScene: DoorScene;
    if (template === "bike") {
      const closeTargetId = config.scenes.find((s) =>
        s.steps.length === 1 && s.steps[0]?.type === "door" && s.steps[0].action === "close",
      )?.id;
      newScene = {
        id,
        name: "Dắt xe",
        color: "amber",
        showOnWidget: true,
        confirm2Tap: true,
        steps: [
          { type: "door", action: "open_timed", durationSec: 10 },
          { type: "delay", seconds: 60 },
          {
            type: "notify",
            title: "Dắt xe xong chưa?",
            message: "Chạm để đóng cửa cuốn hoặc bỏ qua.",
            actions: [
              { id: "a1", label: "Đóng cửa", target: { type: "door", action: "close" } },
              ...(closeTargetId
                ? []
                : [{ id: "a2", label: "Mở hết", target: { type: "door" as const, action: "open" as const } }]),
              { id: "a3", label: "Bỏ qua", target: { type: "dismiss" } },
            ],
          },
        ],
      };
    } else if (template === "kstudio_cam") {
      newScene = {
        id,
        name: "Camera",
        color: "emerald",
        icon: "camera",
        showOnWidget: true,
        confirm2Tap: false,
        steps: [
          {
            type: "open_kstudio",
            path: "/smart-home?tab=camera",
            label: "Camera Smart Home",
          },
        ],
      };
    } else if (template === "open_kstudio_cam") {
      newScene = {
        id,
        name: "Mở + Cam",
        color: "primary",
        icon: "camera",
        showOnWidget: true,
        confirm2Tap: true,
        steps: [
          { type: "door", action: "open" },
          {
            type: "open_kstudio",
            path: "/smart-home?tab=camera",
            label: "Camera Smart Home",
          },
        ],
      };
    } else {
      newScene = {
        id,
        name: "Ngữ cảnh mới",
        color: "primary",
        showOnWidget: true,
        confirm2Tap: true,
        steps: [{ type: "door", action: "open" }],
      };
    }
    setEditingId(id);
    setDraft(newScene);
  };

  const saveDraft = () => {
    if (!draft) return;
    const exists = config.scenes.some((s) => s.id === draft.id);
    if (!exists && config.scenes.length >= 24) {
      onToast("Đã đạt tối đa 24 ngữ cảnh trên thiết bị.", "warning");
      return;
    }
    if (!draft.name.trim()) {
      onToast("Nhập tên hiển thị cho ngữ cảnh.", "warning");
      return;
    }
    if (draft.steps.length === 0) {
      onToast("Ngữ cảnh cần ít nhất 1 bước hành động.", "warning");
      return;
    }
    if (draft.steps.length > 20) {
      onToast("Mỗi ngữ cảnh tối đa 20 bước thực thi.", "warning");
      return;
    }
    for (const s of draft.steps) {
      if (s.type === "open_app" && !s.packageName.trim()) {
        onToast("Bước Mở App chưa chọn package ứng dụng.", "warning");
        return;
      }
      if (s.type === "open_kstudio" && !isValidKStudioPath(s.path)) {
        onToast(
          "Bước Mở tab K Studio cần đường dẫn hợp lệ (/..., tối đa 200 ký tự).",
          "warning",
        );
        return;
      }
      if (s.type === "notify") {
        for (const a of s.actions) {
          if (!a.label.trim()) {
            onToast("Nút bấm trong Notification chưa có tên.", "warning");
            return;
          }
          if (a.target.type === "open_app" && !a.target.packageName.trim()) {
            onToast("Nút Mở App trong Notification chưa chọn package.", "warning");
            return;
          }
          if (a.target.type === "open_kstudio" && !isValidKStudioPath(a.target.path)) {
            onToast("Nút Mở tab K Studio trong Notification cần đường dẫn hợp lệ.", "warning");
            return;
          }
        }
      }
    }

    const cleaned: DoorScene = { ...draft, name: draft.name.trim() };
    const nextScenes = exists
      ? config.scenes.map((s) => (s.id === draft.id ? cleaned : s))
      : [...config.scenes, cleaned];
    if (commitConfig({ ...config, scenes: nextScenes }, "Đã lưu ngữ cảnh lên Widget")) {
      setEditingId(null);
      setDraft(null);
    }
  };

  const handleReset = () => {
    if (!confirmReset) {
      setConfirmReset(true);
      window.setTimeout(() => setConfirmReset(false), 4500);
      return;
    }
    setConfirmReset(false);
    const raw = window.TokenStudioAndroid?.resetWidgetScenes?.();
    setEditingId(null);
    setDraft(null);
    setConfig(parseSceneConfig(raw, defaultPresetPercent));
    onToast("Đã khôi phục 5 nút mặc định cho Widget", "success");
  };

  const previewLimit = previewSize === "4x1" ? 4 : 8;
  const previewItems = widgetScenes.slice(0, previewLimit);
  const widgetBg: WidgetBgStyle = config.widgetBg ?? "transparent";

  return (
    <section
      id="widget-scenes"
      ref={sectionRef}
      className={cn(
        "scroll-mt-4 rounded-2xl border border-white/[0.08] bg-agy-surface p-4 md:p-5 space-y-4 transition-all duration-300",
        focusHighlight && "border-agy-accent/50 ring-1 ring-agy-accent/40",
      )}
    >
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-2">
            <Layers className="w-3.5 h-3.5 text-agy-accent" />
            <span>Widget & Ngữ cảnh trên máy ({config.scenes.length})</span>
          </h3>
          <p className="text-[11.5px] text-zinc-500 mt-1">
            Lưu trực tiếp trên điện thoại. Widget <span className="font-mono">4×1</span> hiện tối đa 4 nút,{" "}
            <span className="font-mono">4×2</span> hiện tối đa 8 nút theo thứ tự bên dưới.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Button size="sm" variant="primary" onClick={() => startNewScene("blank")}>
            <Plus className="w-3.5 h-3.5" />
            <span>Thêm ngữ cảnh</span>
          </Button>
          <Button
            size="sm"
            variant={confirmReset ? "danger" : "ghost"}
            onClick={handleReset}
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>{confirmReset ? "Bấm lại để reset" : "Mặc định"}</span>
          </Button>
        </div>
      </div>

      {/* Quick Starter Templates */}
      <div className="flex items-center gap-2 flex-wrap text-xs">
        <span className="text-zinc-500">Tạo nhanh:</span>
        <button
          type="button"
          onClick={() => startNewScene("kstudio_cam")}
          className="px-2.5 py-1 rounded-full bg-agy-code border border-white/[0.1] text-zinc-200 hover:border-agy-accent/40 hover:text-agy-accent transition-colors"
        >
          + Mẫu: Xem Camera (1 chạm)
        </button>
        <button
          type="button"
          onClick={() => startNewScene("open_kstudio_cam")}
          className="px-2.5 py-1 rounded-full bg-agy-accent/15 border border-agy-accent/35 text-agy-accent hover:bg-agy-accent/20 transition-colors"
        >
          + Mẫu: Mở cửa + Xem Cam
        </button>
        <button
          type="button"
          onClick={() => startNewScene("bike")}
          className="px-2.5 py-1 rounded-full bg-amber-500/12 border border-amber-400/25 text-amber-200 hover:bg-amber-500/20 transition-colors"
        >
          + Mẫu: Dắt xe (Mở 10s → Chờ 60s → Hỏi đóng)
        </button>
      </div>

      {/* Overlay Warning for delayed open_app / open_kstudio */}
      {needsOverlayPermission && (
        <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-400/25 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-start gap-2.5 text-xs text-amber-200">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
            <span>
              Có ngữ cảnh <strong className="font-semibold">Mở tab K Studio / Mở App sau bước Chờ (Delay)</strong>. Cấp quyền{" "}
              <em>Hiển thị trên ứng dụng khác</em> để Android tự mở màn hình mà không cần chạm thông báo.
            </span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => window.TokenStudioAndroid?.requestOverlayPermission?.()}
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Cấp quyền</span>
          </Button>
        </div>
      )}

      {/* Visual Widget Slot Preview */}
      <div
        className={cn(
          "rounded-xl border p-3 space-y-2.5 transition-colors",
          widgetBg === "transparent"
            ? "bg-transparent border-dashed border-white/[0.14]"
            : widgetBg === "glass"
              ? "bg-agy-surface/65 border-white/[0.15]"
              : "bg-agy-canvas border-white/[0.08]",
        )}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-zinc-400">
          <span>Xem trước nút trên Widget ({previewItems.length}/{previewLimit})</span>
          <div className="flex items-center gap-2 flex-wrap">
            <div className="inline-flex rounded-lg bg-agy-surface border border-white/[0.08] p-0.5">
              {WIDGET_BG_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() =>
                    commitConfig({ ...config, widgetBg: opt.id }, `Đã đổi nền Widget: ${opt.label}`)
                  }
                  className={cn(
                    "px-2 py-0.5 rounded-md transition-colors",
                    widgetBg === opt.id ? "bg-agy-accent text-zinc-950 font-semibold" : "text-zinc-400",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="inline-flex rounded-lg bg-agy-surface border border-white/[0.08] p-0.5">
              {(["4x1", "4x2"] as const).map((sz) => (
                <button
                  key={sz}
                  type="button"
                  onClick={() => setPreviewSize(sz)}
                  className={cn(
                    "px-2 py-0.5 rounded-md font-mono transition-colors",
                    previewSize === sz ? "bg-agy-accent text-zinc-950 font-semibold" : "text-zinc-400",
                  )}
                >
                  {sz}
                </button>
              ))}
            </div>
          </div>
        </div>
        {previewItems.length === 0 ? (
          <p className="text-xs text-zinc-500 py-2 text-center">
            Chưa bật nút nào hiển thị trên Widget.
          </p>
        ) : (
          <div className="grid grid-cols-4 gap-1.5">
            {previewItems.map((s) => {
              const style = COLOR_OPTIONS.find((c) => c.id === s.color) ?? COLOR_OPTIONS[4]!;
              const iconKey = resolveSceneIconKey(s);
              return (
                <div
                  key={s.id}
                  className={cn(
                    "min-h-[54px] px-1.5 py-1.5 rounded-2xl border flex flex-col items-center justify-center gap-1 text-[11px] font-medium text-center",
                    style.btnClass,
                  )}
                >
                  <SceneGlyph iconKey={iconKey} className="w-4 h-4 shrink-0" />
                  <span className="leading-tight line-clamp-2 text-zinc-100">{s.name}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Inline Editor */}
      {draft && (
        <div className="rounded-xl bg-agy-code border border-agy-accent/35 p-3.5 md:p-4 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-agy-accent">
              {config.scenes.some((s) => s.id === draft.id) ? "Chỉnh sửa ngữ cảnh" : "Tạo ngữ cảnh mới"}
            </h4>
            <button
              type="button"
              onClick={() => {
                setEditingId(null);
                setDraft(null);
              }}
              className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">Tên nút hiển thị</label>
              <input
                type="text"
                maxLength={32}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="VD: Dắt xe, Mở 40%, Cam..."
                className="w-full px-3 py-2 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs text-zinc-100 focus:outline-none focus:border-agy-accent/50"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">Màu nút trên Widget</label>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {COLOR_OPTIONS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setDraft({ ...draft, color: c.id })}
                    className={cn(
                      "px-2.5 py-1.5 rounded-lg border text-[11px] inline-flex items-center gap-1.5 transition-colors",
                      draft.color === c.id
                        ? c.btnClass
                        : "bg-agy-canvas border-white/[0.08] text-zinc-400 hover:text-zinc-200",
                    )}
                  >
                    <span className={cn("w-2 h-2 rounded-full", c.swatchClass)} />
                    <span>{c.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-[11px] text-zinc-400">Icon nút trên Widget</label>
            <div className="flex flex-wrap gap-1.5">
              {ICON_OPTIONS.map((opt) => {
                const selected = (draft.icon ?? "auto") === opt.id;
                const previewKey =
                  opt.id === "auto"
                    ? resolveSceneIconKey({ ...draft, icon: "auto" })
                    : opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setDraft({ ...draft, icon: opt.id })}
                    className={cn(
                      "px-2.5 py-1.5 rounded-lg border text-[11px] inline-flex items-center gap-1.5 transition-colors",
                      selected
                        ? "bg-agy-accent/15 border-agy-accent/40 text-agy-accent"
                        : "bg-agy-canvas border-white/[0.08] text-zinc-400 hover:text-zinc-200",
                    )}
                  >
                    <SceneGlyph iconKey={previewKey} className="w-3.5 h-3.5" />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap gap-4 text-xs text-zinc-300">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.showOnWidget}
                onChange={(e) => setDraft({ ...draft, showOnWidget: e.target.checked })}
                className="accent-agy-accent w-4 h-4"
              />
              <span>Hiện trên Widget màn hình chính</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.confirm2Tap}
                onChange={(e) => setDraft({ ...draft, confirm2Tap: e.target.checked })}
                className="accent-agy-accent w-4 h-4"
              />
              <span>Xác nhận 2 chạm trên Widget</span>
            </label>
          </div>

          {/* Pipeline Steps */}
          <div className="space-y-2.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Pipeline thực thi tuần tự ({draft.steps.length} bước)
            </div>

            {draft.steps.map((step, sIdx) => {
              const updateStep = (nextStep: SceneStep) => {
                const steps = draft.steps.map((st, idx) => (idx === sIdx ? nextStep : st));
                setDraft({ ...draft, steps });
              };
              const moveStep = (dir: -1 | 1) => {
                const target = sIdx + dir;
                if (target < 0 || target >= draft.steps.length) return;
                const steps = [...draft.steps];
                const item = steps[sIdx]!;
                steps[sIdx] = steps[target]!;
                steps[target] = item;
                setDraft({ ...draft, steps });
              };
              const removeStep = () => {
                setDraft({ ...draft, steps: draft.steps.filter((_, idx) => idx !== sIdx) });
              };

              return (
                <div
                  key={sIdx}
                  className="rounded-xl bg-agy-surface border border-white/[0.08] p-3 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
                      <span className="px-1.5 py-0.5 rounded bg-white/[0.06] font-mono text-[10.5px] text-zinc-400">
                        #{sIdx + 1}
                      </span>
                      {step.type === "door" && (
                        <>
                          <DoorOpen className="w-3.5 h-3.5 text-agy-accent" />
                          <span>Lệnh cửa</span>
                        </>
                      )}
                      {step.type === "delay" && (
                        <>
                          <Clock className="w-3.5 h-3.5 text-amber-300" />
                          <span>Chờ (Delay)</span>
                        </>
                      )}
                      {step.type === "notify" && (
                        <>
                          <Bell className="w-3.5 h-3.5 text-coastal-300" />
                          <span>Thông báo câu hỏi (Notification)</span>
                        </>
                      )}
                      {step.type === "open_app" && (
                        <>
                          <ExternalLink className="w-3.5 h-3.5 text-emerald-300" />
                          <span>Mở App khác</span>
                        </>
                      )}
                      {step.type === "open_kstudio" && (
                        <>
                          <Camera className="w-3.5 h-3.5 text-agy-accent" />
                          <span>Mở tab K Studio</span>
                        </>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={sIdx === 0}
                        onClick={() => moveStep(-1)}
                        className="p-1 rounded text-zinc-400 hover:text-zinc-100 disabled:opacity-30"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={sIdx === draft.steps.length - 1}
                        onClick={() => moveStep(1)}
                        className="p-1 rounded text-zinc-400 hover:text-zinc-100 disabled:opacity-30"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={removeStep}
                        className="p-1 rounded text-rose-400 hover:text-rose-300"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {step.type === "door" && (
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="relative">
                        <select
                          value={step.action}
                          onChange={(e) => {
                            const action = e.target.value as DoorAction;
                            updateStep({
                              type: "door",
                              action,
                              percent: action === "percent" ? (step.percent ?? 40) : undefined,
                              durationSec: action === "open_timed" ? (step.durationSec ?? 10) : undefined,
                            });
                          }}
                          className="appearance-none pl-2.5 pr-8 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs text-zinc-100 cursor-pointer focus:outline-none focus:border-agy-accent/50 [color-scheme:dark]"
                        >
                          {(Object.keys(DOOR_ACTION_LABELS) as DoorAction[]).map((act) => (
                            <option key={act} value={act}>
                              {DOOR_ACTION_LABELS[act]}
                            </option>
                          ))}
                        </select>
                        <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                      </div>
                      {step.action === "percent" && (
                        <label className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
                          <span>Mức %:</span>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            value={step.percent ?? 40}
                            onChange={(e) =>
                              updateStep({
                                ...step,
                                percent: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                              })
                            }
                            className="w-20 px-2 py-1 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs font-mono text-zinc-100"
                          />
                        </label>
                      )}
                      {step.action === "open_timed" && (
                        <label className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
                          <span>Số giây (2-60):</span>
                          <input
                            type="number"
                            min={2}
                            max={60}
                            value={step.durationSec ?? 10}
                            onChange={(e) =>
                              updateStep({
                                ...step,
                                durationSec: Math.max(2, Math.min(60, Number(e.target.value) || 10)),
                              })
                            }
                            className="w-20 px-2 py-1 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs font-mono text-zinc-100"
                          />
                        </label>
                      )}
                    </div>
                  )}

                  {step.type === "delay" && (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {DELAY_PRESETS.map((p) => (
                          <button
                            key={p.seconds}
                            type="button"
                            onClick={() => updateStep({ type: "delay", seconds: p.seconds })}
                            className={cn(
                              "px-2.5 py-1 rounded-lg border text-xs font-mono",
                              step.seconds === p.seconds
                                ? "bg-amber-500/20 border-amber-400/35 text-amber-200"
                                : "bg-agy-canvas border-white/[0.08] text-zinc-400",
                            )}
                          >
                            {p.label}
                          </button>
                        ))}
                        <label className="inline-flex items-center gap-1.5 text-xs text-zinc-400 ml-1">
                          <span>Tùy chỉnh (giây):</span>
                          <input
                            type="number"
                            min={1}
                            max={3600}
                            value={step.seconds}
                            onChange={(e) =>
                              updateStep({
                                type: "delay",
                                seconds: Math.max(1, Math.min(3600, Number(e.target.value) || 1)),
                              })
                            }
                            className="w-20 px-2 py-1 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs font-mono text-zinc-100"
                          />
                        </label>
                      </div>
                    </div>
                  )}

                  {step.type === "open_app" && (
                    <AppPickerField
                      apps={installedApps}
                      packageName={step.packageName}
                      appLabel={step.appLabel ?? ""}
                      onSelect={(packageName, appLabel) =>
                        updateStep({ type: "open_app", packageName, appLabel })
                      }
                    />
                  )}

                  {step.type === "open_kstudio" && (
                    <KStudioTargetPicker
                      path={step.path}
                      label={step.label ?? ""}
                      onChange={(path, label) =>
                        updateStep({ type: "open_kstudio", path, label })
                      }
                    />
                  )}

                  {step.type === "notify" && (
                    <div className="space-y-2.5">
                      <input
                        type="text"
                        maxLength={80}
                        value={step.title}
                        onChange={(e) => updateStep({ ...step, title: e.target.value })}
                        placeholder="Tiêu đề thông báo (vd: Dắt xe xong chưa?)"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs text-zinc-100 placeholder:text-zinc-500"
                      />
                      <textarea
                        rows={2}
                        maxLength={240}
                        value={step.message}
                        onChange={(e) => updateStep({ ...step, message: e.target.value })}
                        placeholder="Câu hỏi / nội dung chi tiết..."
                        className="w-full px-2.5 py-1.5 rounded-lg bg-agy-canvas border border-white/[0.1] text-xs text-zinc-100 placeholder:text-zinc-500"
                      />

                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-zinc-400">
                            Nút bấm trên Notification ({step.actions.length}/3 — chạm chạy luôn)
                          </span>
                          {step.actions.length < 3 && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                updateStep({
                                  ...step,
                                  actions: [
                                    ...step.actions,
                                    {
                                      id: makeId("btn"),
                                      label: "Đóng cửa",
                                      target: { type: "door", action: "close" },
                                    },
                                  ],
                                })
                              }
                            >
                              <Plus className="w-3 h-3" />
                              <span>Thêm nút</span>
                            </Button>
                          )}
                        </div>

                        {step.actions.map((btn, bIdx) => {
                          const updateBtn = (nextBtn: NotifyActionBtn) => {
                            const actions = step.actions.map((item, idx) => (idx === bIdx ? nextBtn : item));
                            updateStep({ ...step, actions });
                          };
                          const removeBtn = () => {
                            updateStep({
                              ...step,
                              actions: step.actions.filter((_, idx) => idx !== bIdx),
                            });
                          };
                          return (
                            <div
                              key={btn.id}
                              className="p-2.5 rounded-lg bg-agy-canvas border border-white/[0.08] space-y-2"
                            >
                              <div className="flex items-center gap-2 flex-wrap">
                                <input
                                  type="text"
                                  maxLength={28}
                                  value={btn.label}
                                  onChange={(e) => updateBtn({ ...btn, label: e.target.value })}
                                  placeholder="Nhãn nút"
                                  className="w-32 px-2 py-1 rounded bg-agy-surface border border-white/[0.1] text-xs text-zinc-100"
                                />
                                <div className="relative flex-1 min-w-[140px]">
                                  <select
                                    value={btn.target.type}
                                    onChange={(e) => {
                                      const t = e.target.value as NotifyTarget["type"];
                                      if (t === "door") {
                                        updateBtn({ ...btn, target: { type: "door", action: "close" } });
                                      } else if (t === "run_scene") {
                                        const fallbackScene = config.scenes.find((s) => s.id !== draft.id) ?? draft;
                                        updateBtn({
                                          ...btn,
                                          target: { type: "run_scene", sceneId: fallbackScene.id },
                                        });
                                      } else if (t === "open_app") {
                                        const first = installedApps[0];
                                        updateBtn({
                                          ...btn,
                                          target: {
                                            type: "open_app",
                                            packageName: first?.packageName ?? "",
                                            appLabel: first?.label ?? "",
                                          },
                                        });
                                      } else if (t === "open_kstudio") {
                                        updateBtn({
                                          ...btn,
                                          target: {
                                            type: "open_kstudio",
                                            path: "/smart-home?tab=camera",
                                            label: "Camera Smart Home",
                                          },
                                        });
                                      } else {
                                        updateBtn({ ...btn, target: { type: "dismiss" } });
                                      }
                                    }}
                                    className="w-full appearance-none pl-2.5 pr-8 py-1.5 rounded-lg bg-agy-surface border border-white/[0.1] text-xs text-zinc-100 cursor-pointer focus:outline-none focus:border-agy-accent/50 [color-scheme:dark]"
                                  >
                                    <option value="door">Chạy lệnh cửa</option>
                                    <option value="open_kstudio">Mở tab K Studio</option>
                                    <option value="run_scene">Chạy ngữ cảnh khác</option>
                                    <option value="open_app">Mở App khác</option>
                                    <option value="dismiss">Bỏ qua / Đóng noti</option>
                                  </select>
                                  <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                                </div>
                                <button
                                  type="button"
                                  onClick={removeBtn}
                                  className="p-1 text-rose-400 hover:text-rose-300"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>

                              {btn.target.type === "door" && (
                                <div className="flex items-center gap-2 flex-wrap">
                                  <div className="relative">
                                    <select
                                      value={btn.target.action}
                                      onChange={(e) => {
                                        const action = e.target.value as DoorAction;
                                        updateBtn({
                                          ...btn,
                                          target: {
                                            type: "door",
                                            action,
                                            percent: action === "percent" ? 40 : undefined,
                                            durationSec: action === "open_timed" ? 10 : undefined,
                                          },
                                        });
                                      }}
                                      className="appearance-none pl-2.5 pr-8 py-1.5 rounded-lg bg-agy-surface border border-white/[0.1] text-xs text-zinc-100 cursor-pointer focus:outline-none focus:border-agy-accent/50 [color-scheme:dark]"
                                    >
                                      {(Object.keys(DOOR_ACTION_LABELS) as DoorAction[]).map((act) => (
                                        <option key={act} value={act}>
                                          {DOOR_ACTION_LABELS[act]}
                                        </option>
                                      ))}
                                    </select>
                                    <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                                  </div>
                                  {btn.target.action === "percent" && (
                                    <input
                                      type="number"
                                      min={0}
                                      max={100}
                                      value={btn.target.percent ?? 40}
                                      onChange={(e) =>
                                        updateBtn({
                                          ...btn,
                                          target: {
                                            type: "door",
                                            action: "percent",
                                            percent: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                                          },
                                        })
                                      }
                                      className="w-20 px-2 py-1 rounded bg-agy-surface border border-white/[0.1] text-xs font-mono text-zinc-100"
                                    />
                                  )}
                                  {btn.target.action === "open_timed" && (
                                    <input
                                      type="number"
                                      min={2}
                                      max={60}
                                      value={btn.target.durationSec ?? 10}
                                      onChange={(e) =>
                                        updateBtn({
                                          ...btn,
                                          target: {
                                            type: "door",
                                            action: "open_timed",
                                            durationSec: Math.max(2, Math.min(60, Number(e.target.value) || 10)),
                                          },
                                        })
                                      }
                                      className="w-20 px-2 py-1 rounded bg-agy-surface border border-white/[0.1] text-xs font-mono text-zinc-100"
                                    />
                                  )}
                                </div>
                              )}

                              {btn.target.type === "run_scene" && (
                                <div className="relative w-full">
                                  <select
                                    value={btn.target.sceneId}
                                    onChange={(e) =>
                                      updateBtn({
                                        ...btn,
                                        target: { type: "run_scene", sceneId: e.target.value },
                                      })
                                    }
                                    className="w-full appearance-none pl-2.5 pr-8 py-1.5 rounded-lg bg-agy-surface border border-white/[0.1] text-xs text-zinc-100 cursor-pointer focus:outline-none focus:border-agy-accent/50 [color-scheme:dark]"
                                  >
                                    {(config.scenes.some((s) => s.id === draft.id)
                                      ? config.scenes
                                      : [...config.scenes, draft]
                                    ).map((s) => (
                                      <option key={s.id} value={s.id}>
                                        {s.name}
                                      </option>
                                    ))}
                                  </select>
                                  <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                                </div>
                              )}

                              {btn.target.type === "open_app" && (
                                <AppPickerField
                                  apps={installedApps}
                                  packageName={btn.target.packageName}
                                  appLabel={btn.target.appLabel ?? ""}
                                  onSelect={(packageName, appLabel) =>
                                    updateBtn({
                                      ...btn,
                                      target: { type: "open_app", packageName, appLabel },
                                    })
                                  }
                                />
                              )}

                              {btn.target.type === "open_kstudio" && (
                                <KStudioTargetPicker
                                  path={btn.target.path}
                                  label={btn.target.label ?? ""}
                                  onChange={(path, label) =>
                                    updateBtn({
                                      ...btn,
                                      target: { type: "open_kstudio", path, label },
                                    })
                                  }
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            {/* Add Step Buttons */}
            <div className="flex flex-wrap gap-1.5 pt-1">
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  setDraft({
                    ...draft,
                    steps: [...draft.steps, { type: "door", action: "close" }],
                  })
                }
              >
                <DoorOpen className="w-3.5 h-3.5" />
                <span>+ Lệnh cửa</span>
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  setDraft({
                    ...draft,
                    steps: [...draft.steps, { type: "delay", seconds: 30 }],
                  })
                }
              >
                <Clock className="w-3.5 h-3.5" />
                <span>+ Chờ (Delay)</span>
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  setDraft({
                    ...draft,
                    steps: [
                      ...draft.steps,
                      {
                        type: "notify",
                        title: draft.name || "Cửa cuốn",
                        message: "Bạn muốn thực hiện hành động nào tiếp theo?",
                        actions: [
                          { id: makeId("btn"), label: "Đóng cửa", target: { type: "door", action: "close" } },
                          { id: makeId("btn"), label: "Bỏ qua", target: { type: "dismiss" } },
                        ],
                      },
                    ],
                  })
                }
              >
                <Bell className="w-3.5 h-3.5" />
                <span>+ Notification hỏi</span>
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  setDraft({
                    ...draft,
                    steps: [
                      ...draft.steps,
                      {
                        type: "open_kstudio",
                        path: "/smart-home?tab=camera",
                        label: "Camera Smart Home",
                      },
                    ],
                  })
                }
              >
                <Camera className="w-3.5 h-3.5" />
                <span>+ Mở tab K Studio</span>
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  const first = installedApps[0];
                  setDraft({
                    ...draft,
                    steps: [
                      ...draft.steps,
                      {
                        type: "open_app",
                        packageName: first?.packageName ?? "",
                        appLabel: first?.label ?? "",
                      },
                    ],
                  });
                }}
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>+ Mở App khác</span>
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/[0.08]">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setEditingId(null);
                setDraft(null);
              }}
            >
              Hủy
            </Button>
            <Button size="sm" variant="primary" onClick={saveDraft}>
              <Save className="w-3.5 h-3.5" />
              <span>Lưu lên Widget</span>
            </Button>
          </div>
        </div>
      )}

      {/* Scene List */}
      <div className="space-y-2">
        {config.scenes.map((scene, idx) => {
          const style = COLOR_OPTIONS.find((c) => c.id === scene.color) ?? COLOR_OPTIONS[4]!;
          const widgetSlot = scene.showOnWidget
            ? widgetScenes.findIndex((w) => w.id === scene.id) + 1
            : 0;
          return (
            <div
              key={scene.id}
              className="rounded-xl bg-agy-code border border-white/[0.07] p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={cn("w-2.5 h-2.5 rounded-full shrink-0", style.swatchClass)} />
                  <span className="text-sm font-semibold text-zinc-100 truncate">{scene.name}</span>
                  {widgetSlot > 0 ? (
                    <span className="px-1.5 py-0.5 rounded-full bg-emerald-400 text-zinc-950 text-[10px] font-mono font-medium">
                      Widget #{widgetSlot}
                    </span>
                  ) : (
                    <span className="px-1.5 py-0.5 rounded-full bg-zinc-700 text-zinc-100 text-[10px]">
                      Chỉ chạy ngầm
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => toggleSceneField(scene.id, "confirm2Tap")}
                    className={cn(
                      "px-2 py-0.5 rounded-full border text-[10px]",
                      scene.confirm2Tap
                        ? "bg-amber-500/12 border-amber-400/25 text-amber-200"
                        : "bg-white/[0.04] border-white/[0.08] text-zinc-400",
                    )}
                  >
                    {scene.confirm2Tap ? "2 chạm" : "1 chạm"}
                  </button>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveScene(idx, -1)}
                    title="Lên"
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] disabled:opacity-30"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === config.scenes.length - 1}
                    onClick={() => moveScene(idx, 1)}
                    title="Xuống"
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] disabled:opacity-30"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleSceneField(scene.id, "showOnWidget")}
                    className={cn(
                      "px-2 py-1 rounded-lg text-[11px] border transition-colors",
                      scene.showOnWidget
                        ? "bg-agy-accent/15 border-agy-accent/35 text-agy-accent"
                        : "bg-agy-surface border-white/[0.08] text-zinc-400",
                    )}
                  >
                    {scene.showOnWidget ? "Ghim" : "Ẩn"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const ok = window.TokenStudioAndroid?.runWidgetScene?.(scene.id);
                      if (ok) onToast(`Đang chạy ngữ cảnh "${scene.name}"`, "info");
                    }}
                    title="Chạy thử"
                    className="p-1.5 rounded-lg text-emerald-300 hover:bg-emerald-500/15"
                  >
                    <Play className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingId(scene.id);
                      setDraft(JSON.parse(JSON.stringify(scene)) as DoorScene);
                    }}
                    title="Sửa"
                    className="p-1.5 rounded-lg text-zinc-300 hover:bg-white/[0.06]"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteScene(scene.id)}
                    title="Xóa"
                    className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
                {scene.steps.map((st, sIdx) => (
                  <span key={sIdx} className="inline-flex items-center gap-1.5">
                    {sIdx > 0 && <span className="text-zinc-600">→</span>}
                    <span className="px-2 py-0.5 rounded-full bg-zinc-700 text-zinc-100 text-[11px]">
                      {describeStepChip(st)}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
