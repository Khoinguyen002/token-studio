import {
  Camera,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Compass,
  Crosshair,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Square,
  Trash2,
  Video,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  api,
  buildWsUrl,
  type CameraPtzDirection,
  type CameraPtzMoveBody,
  type CameraPtzStatus,
  type CameraSummary,
  type CamerasStatusSnapshot,
} from "../lib/api";
import { cn } from "../lib/cn";
import { Button } from "./ui/Button";

export type CameraStreamPhase = "idle" | "connecting" | "live" | "paused" | "error";
type StreamPhase = CameraStreamPhase;
type StreamQuality = "hd" | "sd";

interface Props {
  onToast: (message: string, kind?: "success" | "error" | "info" | "warning") => void;
  onPhaseChange?: (phase: CameraStreamPhase) => void;
}

interface LogicalCamera {
  id: string;
  name: string;
  hdSrc: string;
  sdSrc: string | null;
  codecs: string[];
  sdCodecs: string[];
  ptz: boolean;
}

const QUALITY_STORAGE_KEY = "token_studio_camera_quality";
const PTZ_STEP_OPTIONS = [
  { label: "Nhỏ", value: 0.06 },
  { label: "Vừa", value: 0.12 },
  { label: "Lớn", value: 0.22 },
] as const;

function readInitialQuality(): StreamQuality {
  try {
    return localStorage.getItem(QUALITY_STORAGE_KEY) === "sd" ? "sd" : "hd";
  } catch {
    return "hd";
  }
}

function groupLogicalCameras(raw: CameraSummary[]): LogicalCamera[] {
  const byId = new Map(raw.map((c) => [c.id, c]));
  const result: LogicalCamera[] = [];
  for (const cam of raw) {
    if (cam.id.endsWith("_sd") && byId.has(cam.id.slice(0, -3))) {
      continue;
    }
    const sdPartner = byId.get(`${cam.id}_sd`);
    result.push({
      id: cam.id,
      name: cam.name,
      hdSrc: cam.id,
      sdSrc: sdPartner ? sdPartner.id : null,
      codecs: cam.codecs,
      sdCodecs: sdPartner ? sdPartner.codecs : cam.codecs,
      ptz: Boolean(cam.ptz),
    });
  }
  return result;
}

type ExtendedWindow = Window & {
  ManagedMediaSource?: typeof MediaSource;
};

type ExtendedVideoElement = HTMLVideoElement & {
  disableRemotePlayback?: boolean;
};

const VIDEO_MSE_CODECS = [
  "avc1.640029",
  "avc1.64002A",
  "avc1.640033",
  "hvc1.1.6.L153.B0",
];

const AUDIO_MSE_CODECS = [
  "mp4a.40.2",
  "mp4a.40.5",
  "flac",
  "opus",
];

const TRANSPARENT_POSTER =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const MAX_RETRIES = 5;

function getSupportedMseCodecs(msClass: typeof MediaSource, wantAudio: boolean): string[] {
  const supported = VIDEO_MSE_CODECS.filter((c) =>
    msClass.isTypeSupported(`video/mp4; codecs="${c}"`),
  );
  if (
    !supported.includes("hvc1.1.6.L153.B0") &&
    msClass.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"')
  ) {
    supported.push("hvc1.1.6.L120.90");
  }
  if (supported.length > 0 && wantAudio) {
    for (const c of AUDIO_MSE_CODECS) {
      if (msClass.isTypeSupported(`video/mp4; codecs="${c}"`)) {
        supported.push(c);
      }
    }
  }
  return supported;
}

export function SmartHomeCameraCard({ onToast, onPhaseChange }: Props) {
  const [gateway, setGateway] = useState<CamerasStatusSnapshot | null>(null);
  const [loadingGateway, setLoadingGateway] = useState(true);
  const [selectedId, setSelectedId] = useState<string>("");
  const [quality, setQuality] = useState<StreamQuality>(readInitialQuality);
  const [videoDims, setVideoDims] = useState<{ w: number; h: number } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [rotated, setRotated] = useState(false);
  const [showOverlayControls, setShowOverlayControls] = useState(true);
  const [phase, setPhase] = useState<StreamPhase>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [audioUnsupported, setAudioUnsupported] = useState(false);
  const [paused, setPaused] = useState(false);
  const [connectNonce, setConnectNonce] = useState(0);
  const [pageVisible, setPageVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  );

  // PTZ state (on-demand only, zero background polling)
  const [ptzStatus, setPtzStatus] = useState<CameraPtzStatus | null>(null);
  const [ptzLoading, setPtzLoading] = useState(false);
  const [ptzBusy, setPtzBusy] = useState<string | null>(null);
  const [ptzStopBusy, setPtzStopBusy] = useState(false);
  const [ptzStep, setPtzStep] = useState<number>(0.12);
  const [showPresetInput, setShowPresetInput] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [managingPresets, setManagingPresets] = useState(false);
  const [showExpandedPtz, setShowExpandedPtz] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const retryCountRef = useRef(0);
  const pushedHistoryRef = useRef(false);
  const ptzInFlightRef = useRef(false);
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onPhaseChangeRef = useRef(onPhaseChange);
  onPhaseChangeRef.current = onPhaseChange;

  useEffect(() => {
    onPhaseChangeRef.current?.(phase);
  }, [phase]);

  const loadGateway = useCallback(async (forceReconnect = false) => {
    setLoadingGateway(true);
    try {
      const res = await api.getCameras();
      setGateway(res);
      const grouped = groupLogicalCameras(res.cameras);
      setSelectedId((prev) => {
        if (prev && grouped.some((c) => c.id === prev)) return prev;
        return grouped[0]?.id ?? "";
      });
      if (forceReconnect) {
        retryCountRef.current = 0;
        setAudioUnsupported(false);
        setErrorMessage(null);
        setPaused(false);
        setConnectNonce((n) => n + 1);
      }
    } catch {
      setGateway({
        available: false,
        gatewayError: "Không tải được danh sách camera từ Hub",
        cameras: [],
      });
    } finally {
      setLoadingGateway(false);
    }
  }, []);

  useEffect(() => {
    void loadGateway(false);
  }, [loadGateway]);

  useEffect(() => {
    const onVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      setPageVisible(visible);
      if (visible) {
        retryCountRef.current = 0;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    const video = videoRef.current as ExtendedVideoElement | null;
    if (video) {
      video.muted = muted;
    }
  }, [muted]);

  useEffect(() => {
    if (!expanded) return;
    pushedHistoryRef.current = true;
    window.history.pushState({ cameraExpanded: true }, "");
    const collapseFromUi = () => {
      setExpanded(false);
      setRotated(false);
      setShowExpandedPtz(false);
      setShowOverlayControls(true);
    };
    const onPopState = () => {
      pushedHistoryRef.current = false;
      collapseFromUi();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (pushedHistoryRef.current) {
          pushedHistoryRef.current = false;
          window.history.back();
        } else {
          collapseFromUi();
        }
      }
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [expanded]);

  const logicalCameras = useMemo(
    () => groupLogicalCameras(gateway?.cameras ?? []),
    [gateway?.cameras],
  );
  const activeCamera =
    logicalCameras.find((c) => c.id === selectedId) ?? logicalCameras[0] ?? null;
  const activeSrc = activeCamera
    ? quality === "sd" && activeCamera.sdSrc
      ? activeCamera.sdSrc
      : activeCamera.hdSrc
    : "";
  const wantAudio = !muted && !audioUnsupported;

  const fetchPtzStatus = useCallback(async (cameraId: string) => {
    setPtzLoading(true);
    try {
      const status = await api.getCameraPtz(cameraId);
      setPtzStatus(status);
    } catch (err) {
      setPtzStatus(null);
      onToastRef.current(
        err instanceof Error ? err.message : "Không tải được trạng thái PTZ.",
        "warning",
      );
    } finally {
      setPtzLoading(false);
    }
  }, []);

  useEffect(() => {
    setPtzStatus(null);
    setPtzBusy(null);
    setShowPresetInput(false);
    setPresetName("");
    setManagingPresets(false);
    setShowExpandedPtz(false);
    if (!gateway?.available || !activeCamera?.ptz) {
      setPtzLoading(false);
      return;
    }
    let cancelled = false;
    setPtzLoading(true);
    void api
      .getCameraPtz(activeCamera.id)
      .then((status) => {
        if (!cancelled) setPtzStatus(status);
      })
      .catch(() => {
        if (!cancelled) setPtzStatus(null);
      })
      .finally(() => {
        if (!cancelled) setPtzLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [gateway?.available, activeCamera?.id, activeCamera?.ptz]);

  const handlePtzMove = useCallback(
    async (body: CameraPtzMoveBody, busyKey: string) => {
      if (!activeCamera?.ptz) return;
      if (busyKey === "stop") {
        setPtzStopBusy(true);
        try {
          await api.moveCameraPtz(activeCamera.id, { action: "stop" });
        } catch (err) {
          onToastRef.current(
            err instanceof Error ? err.message : "Không dừng được camera.",
            "error",
          );
        } finally {
          setPtzStopBusy(false);
        }
        return;
      }

      if (ptzInFlightRef.current) return;
      ptzInFlightRef.current = true;
      setPtzBusy(busyKey);
      try {
        const res = await api.moveCameraPtz(activeCamera.id, body);
        if (res.position) {
          setPtzStatus((prev) =>
            prev
              ? { ...prev, position: res.position }
              : { supported: true, position: res.position, presets: [], maxPresets: 8 },
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Xoay camera thất bại.";
        const status = (err as { status?: number })?.status;
        const lower = msg.toLowerCase();
        const isCooldown = status === 429 || lower.includes("quá nhanh") || lower.includes("chờ chút");
        onToastRef.current(msg, isCooldown ? "warning" : "error");
      } finally {
        ptzInFlightRef.current = false;
        setPtzBusy(null);
      }
    },
    [activeCamera?.id, activeCamera?.ptz],
  );

  const ptzMoveRef = useRef(handlePtzMove);
  ptzMoveRef.current = handlePtzMove;
  const ptzStepRef = useRef(ptzStep);
  ptzStepRef.current = ptzStep;

  useEffect(() => {
    if (!expanded || !activeCamera?.ptz) return;
    const onArrowKey = (e: KeyboardEvent) => {
      if (e.repeat) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const dirMap: Record<string, CameraPtzDirection> = {
        ArrowUp: "up",
        ArrowDown: "down",
        ArrowLeft: "left",
        ArrowRight: "right",
      };
      const dir = dirMap[e.key];
      if (!dir) return;
      e.preventDefault();
      void ptzMoveRef.current({ direction: dir, step: ptzStepRef.current }, dir);
    };
    window.addEventListener("keydown", onArrowKey);
    return () => window.removeEventListener("keydown", onArrowKey);
  }, [expanded, activeCamera?.ptz]);

  const handleGotoPreset = useCallback(
    async (token: string, name: string) => {
      if (!activeCamera?.ptz || ptzInFlightRef.current) return;
      ptzInFlightRef.current = true;
      setPtzBusy(`preset:${token}`);
      try {
        await api.gotoCameraPtzPreset(activeCamera.id, token);
        onToastRef.current(`Đã xoay tới góc "${name}".`, "info");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Không xoay tới góc lưu sẵn.";
        const status = (err as { status?: number })?.status;
        const lower = msg.toLowerCase();
        const isCooldown = status === 429 || lower.includes("quá nhanh") || lower.includes("chờ chút");
        onToastRef.current(msg, isCooldown ? "warning" : "error");
      } finally {
        ptzInFlightRef.current = false;
        setPtzBusy(null);
      }
    },
    [activeCamera?.id, activeCamera?.ptz],
  );

  const handleSavePreset = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!activeCamera?.ptz || ptzInFlightRef.current) return;
    const trimmed = presetName.trim();
    if (!trimmed) {
      onToastRef.current("Nhập tên góc trước khi lưu.", "warning");
      return;
    }
    ptzInFlightRef.current = true;
    setPtzBusy("preset:save");
    try {
      const res = await api.saveCameraPtzPreset(activeCamera.id, { name: trimmed });
      setPtzStatus((prev) => ({
        supported: true,
        position: prev?.position ?? null,
        presets: res.presets,
        maxPresets: prev?.maxPresets ?? 8,
      }));
      setPresetName("");
      setShowPresetInput(false);
      onToastRef.current(`Đã lưu góc "${trimmed}".`, "success");
    } catch (err) {
      onToastRef.current(
        err instanceof Error ? err.message : "Không lưu được góc quay.",
        "error",
      );
    } finally {
      ptzInFlightRef.current = false;
      setPtzBusy(null);
    }
  };

  const handleDeletePreset = async (token: string, name: string) => {
    if (!activeCamera?.ptz || ptzInFlightRef.current) return;
    ptzInFlightRef.current = true;
    setPtzBusy(`preset:del:${token}`);
    try {
      const res = await api.deleteCameraPtzPreset(activeCamera.id, token);
      setPtzStatus((prev) =>
        prev
          ? { ...prev, presets: res.presets }
          : { supported: true, position: null, presets: res.presets, maxPresets: 8 },
      );
      onToastRef.current(`Đã xóa góc "${name}".`, "info");
    } catch (err) {
      onToastRef.current(
        err instanceof Error ? err.message : "Không xóa được góc lưu.",
        "error",
      );
    } finally {
      ptzInFlightRef.current = false;
      setPtzBusy(null);
    }
  };

  useEffect(() => {
    setVideoDims(null);
    if (!gateway?.available || !activeSrc) {
      setPhase("idle");
      return;
    }
    if (paused || !pageVisible) {
      setPhase(paused ? "paused" : "idle");
      return;
    }

    const video = videoRef.current as ExtendedVideoElement | null;
    if (!video) return;

    const extWindow = window as ExtendedWindow;
    const MediaSourceCtor = extWindow.ManagedMediaSource ?? window.MediaSource;
    if (!MediaSourceCtor) {
      setPhase("error");
      setErrorMessage("Trình duyệt không hỗ trợ MediaSource (MSE) để phát trực tiếp.");
      return;
    }

    const supportedCodecs = getSupportedMseCodecs(MediaSourceCtor, wantAudio);
    if (supportedCodecs.length === 0) {
      setPhase("error");
      setErrorMessage("Trình duyệt không hỗ trợ codec video fMP4 (H.264/H.265).");
      return;
    }

    let disposed = false;
    let manualClose = false;
    let ws: WebSocket | null = null;
    let sourceBuffer: SourceBuffer | null = null;
    let retryTimer: number | null = null;
    let connectWatchdog: number | null = null;
    let decodeWatchdog: number | null = null;
    let stallWatchdog: number | null = null;
    let stableTimer: number | null = null;
    let objectUrl: string | null = null;
    let hasReceivedBinary = false;
    let hasDecodedFrame = false;
    let quotaRetries = 0;
    let negotiatedMime = "";
    const queue: ArrayBuffer[] = [];

    const ms = new MediaSourceCtor();
    setPhase("connecting");
    setErrorMessage(null);

    const clearWatchdog = () => {
      if (connectWatchdog !== null) {
        window.clearTimeout(connectWatchdog);
        connectWatchdog = null;
      }
      if (decodeWatchdog !== null) {
        window.clearTimeout(decodeWatchdog);
        decodeWatchdog = null;
      }
      if (stallWatchdog !== null) {
        window.clearTimeout(stallWatchdog);
        stallWatchdog = null;
      }
      if (stableTimer !== null) {
        window.clearTimeout(stableTimer);
        stableTimer = null;
      }
    };

    const scheduleRetryTimer = (delayMs: number) => {
      if (retryTimer !== null || disposed) return;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!disposed) {
          setConnectNonce((n) => n + 1);
        }
      }, delayMs);
    };

    const recoverLiveStream = (fatalReason: string) => {
      if (disposed || manualClose) return;
      clearWatchdog();
      manualClose = true;
      queue.length = 0;
      try {
        ws?.close();
      } catch {
        // ignore
      }
      ws = null;
      if (retryCountRef.current >= MAX_RETRIES) {
        setPhase("error");
        setErrorMessage(fatalReason);
        return;
      }
      const delayMs =
        retryCountRef.current === 0
          ? 500
          : Math.min(8_000, 1000 * 2 ** (retryCountRef.current - 1));
      retryCountRef.current += 1;
      setPhase("connecting");
      setErrorMessage(null);
      scheduleRetryTimer(delayMs);
    };

    const armStallWatchdog = () => {
      if (stallWatchdog !== null) {
        window.clearTimeout(stallWatchdog);
      }
      if (disposed || manualClose) return;
      stallWatchdog = window.setTimeout(() => {
        stallWatchdog = null;
        recoverLiveStream("Luồng video bị đứng, đang kết nối lại...");
      }, 12_000);
    };

    const scheduleReconnect = (reason: string) => {
      if (disposed || manualClose) return;
      clearWatchdog();
      manualClose = true;
      queue.length = 0;
      try {
        ws?.close();
      } catch {
        // ignore
      }
      ws = null;
      setPhase("error");
      setErrorMessage(reason);
      if (retryCountRef.current >= MAX_RETRIES) return;
      const delayMs = Math.min(16_000, 2000 * 2 ** retryCountRef.current);
      retryCountRef.current += 1;
      scheduleRetryTimer(delayMs);
    };

    const appendNext = () => {
      if (disposed || manualClose || !sourceBuffer || sourceBuffer.updating || ms.readyState !== "open") {
        return;
      }

      if (sourceBuffer.buffered.length > 0) {
        const start = sourceBuffer.buffered.start(0);
        const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
        if (end - start > 20) {
          const safeRemoveEnd = Math.min(
            end - 10,
            video.currentTime > start + 4 ? video.currentTime - 4 : start,
          );
          if (safeRemoveEnd - start > 2) {
            try {
              sourceBuffer.remove(start, safeRemoveEnd);
              return;
            } catch {
              // ignore transient remove errors while updating
            }
          }
        }
      }

      const nextChunk = queue.shift();
      if (!nextChunk) return;

      try {
        sourceBuffer.appendBuffer(nextChunk);
        quotaRetries = 0;
      } catch (err) {
        if (
          err instanceof DOMException &&
          err.name === "QuotaExceededError" &&
          sourceBuffer.buffered.length > 0 &&
          quotaRetries < 2
        ) {
          quotaRetries += 1;
          queue.unshift(nextChunk);
          const start = sourceBuffer.buffered.start(0);
          const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
          const safeRemoveEnd = Math.min(
            end - 5,
            Math.max(start, video.currentTime - 4),
          );
          if (safeRemoveEnd - start > 0.5) {
            try {
              sourceBuffer.remove(start, safeRemoveEnd);
              return;
            } catch {
              // fall through to clean live reconnect
            }
          }
          recoverLiveStream("Đang làm mới bộ đệm video...");
        } else {
          recoverLiveStream("Lỗi ghi bộ đệm video, đang kết nối lại...");
        }
      }
    };

    const onUpdateEnd = () => {
      if (disposed || manualClose) return;
      if (video.buffered.length > 0) {
        const lastIdx = video.buffered.length - 1;
        const rangeStart = video.buffered.start(lastIdx);
        const rangeEnd = video.buffered.end(lastIdx);
        const lag = rangeEnd - video.currentTime;
        if (video.currentTime < rangeStart || lag > 1.2) {
          try {
            video.currentTime = Math.max(rangeStart, rangeEnd - 0.15);
            if (video.playbackRate !== 1) video.playbackRate = 1;
          } catch {
            // ignore seek error before metadata ready
          }
        } else if (lag > 0.45) {
          if (video.playbackRate !== 1.08) video.playbackRate = 1.08;
        } else if (lag <= 0.25 && video.playbackRate !== 1) {
          video.playbackRate = 1;
        }
      }
      if (video.paused && !paused && video.readyState >= 2) {
        void video.play().catch((err: unknown) => {
          if (disposed || manualClose) return;
          if (err instanceof DOMException && err.name === "NotAllowedError" && wantAudio) {
            setMuted(true);
            onToastRef.current("Trình duyệt chặn tự phát có tiếng.", "info");
          }
        });
      }
      appendNext();
    };

    const syncDims = () => {
      if (!disposed && !manualClose && video.videoWidth > 0 && video.videoHeight > 0) {
        setVideoDims({ w: video.videoWidth, h: video.videoHeight });
      }
    };

    const onVideoTryPlay = () => {
      if (disposed || manualClose) return;
      syncDims();
      void video.play().catch((err: unknown) => {
        if (disposed || manualClose) return;
        if (err instanceof DOMException && err.name === "NotAllowedError" && wantAudio) {
          setMuted(true);
          onToastRef.current("Trình duyệt chặn tự phát có tiếng.", "info");
        }
      });
    };

    const onVideoLive = () => {
      if (disposed || manualClose) return;
      syncDims();
      hasDecodedFrame = true;
      if (connectWatchdog !== null) {
        window.clearTimeout(connectWatchdog);
        connectWatchdog = null;
      }
      if (decodeWatchdog !== null) {
        window.clearTimeout(decodeWatchdog);
        decodeWatchdog = null;
      }
      if (stableTimer === null && retryCountRef.current > 0) {
        stableTimer = window.setTimeout(() => {
          stableTimer = null;
          if (!disposed && !manualClose) {
            retryCountRef.current = 0;
          }
        }, 8000);
      }
      armStallWatchdog();
      setPhase("live");
      setErrorMessage(null);
    };

    const onVideoError = () => {
      if (disposed || manualClose) return;
      const code = video.error?.code ?? 0;
      const detail = video.error?.message?.trim();
      const reason = `Lỗi giải mã video (code=${code}${detail ? `: ${detail}` : ""}${negotiatedMime ? ` · ${negotiatedMime}` : ""}).`;
      if (!hasDecodedFrame && wantAudio) {
        clearWatchdog();
        manualClose = true;
        setAudioUnsupported(true);
        setMuted(true);
        onToastRef.current(
          "Camera này không có luồng tiếng RTSP — tự chuyển sang chỉ hình ảnh.",
          "warning",
        );
        try {
          ws?.close();
        } catch {
          // ignore
        }
        ws = null;
        return;
      }
      if (hasDecodedFrame && retryCountRef.current < MAX_RETRIES) {
        recoverLiveStream(reason);
        return;
      }
      clearWatchdog();
      manualClose = true;
      setPhase("error");
      setErrorMessage(reason);
      ws?.close();
    };

    video.addEventListener("loadedmetadata", onVideoTryPlay);
    video.addEventListener("canplay", onVideoTryPlay);
    video.addEventListener("resize", syncDims);
    video.addEventListener("loadeddata", onVideoLive);
    video.addEventListener("playing", onVideoLive);
    video.addEventListener("error", onVideoError);

    const onSourceOpen = () => {
      if (disposed || manualClose || ws) return;
      const wsUrl = buildWsUrl(`/ws/camera?src=${encodeURIComponent(activeSrc)}`);
      ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";

      connectWatchdog = window.setTimeout(() => {
        connectWatchdog = null;
        if (!disposed && !manualClose && !hasReceivedBinary) {
          scheduleReconnect("Hết thời gian chờ kết nối camera");
        }
      }, 10_000);

      ws.onopen = () => {
        if (disposed || manualClose || !ws) return;
        ws.send(JSON.stringify({ type: "mse", value: supportedCodecs.join(",") }));
      };

      ws.onmessage = (ev) => {
        if (disposed || manualClose) return;
        if (typeof ev.data === "string") {
          let msg: { type?: string; value?: string };
          try {
            msg = JSON.parse(ev.data) as { type?: string; value?: string };
          } catch {
            return;
          }
          if (msg.type === "error") {
            scheduleReconnect(msg.value || "Camera gateway đang ngoại tuyến");
            return;
          }
          if (msg.type === "mse" && msg.value) {
            negotiatedMime = msg.value;
            if (!MediaSourceCtor.isTypeSupported(msg.value)) {
              clearWatchdog();
              manualClose = true;
              retryCountRef.current = MAX_RETRIES;
              setPhase("error");
              setErrorMessage(
                `Trình duyệt không giải mã được ${msg.value} (camera đang phát H.265/HEVC). Hãy thử Chrome mới hoặc app K Studio.`,
              );
              ws?.close();
              return;
            }
            if (ms.readyState !== "open") return;
            try {
              const sb = ms.addSourceBuffer(msg.value);
              if ("mode" in sb) {
                try {
                  sb.mode = "segments";
                } catch {
                  // some browsers lock mode to segments
                }
              }
              sb.addEventListener("updateend", onUpdateEnd);
              sourceBuffer = sb;
            } catch {
              recoverLiveStream("Không khởi tạo được bộ đệm giải mã MSE.");
            }
          }
          return;
        }

        if (ev.data instanceof ArrayBuffer) {
          if (!hasReceivedBinary) {
            hasReceivedBinary = true;
            if (connectWatchdog !== null) {
              window.clearTimeout(connectWatchdog);
              connectWatchdog = null;
            }
            decodeWatchdog = window.setTimeout(() => {
              if (disposed || manualClose || hasDecodedFrame) return;
              if (video.readyState >= 2 || video.videoWidth > 0) {
                onVideoLive();
                return;
              }
              if (wantAudio) {
                clearWatchdog();
                manualClose = true;
                setAudioUnsupported(true);
                setMuted(true);
                onToastRef.current(
                  "Camera này không có luồng tiếng RTSP — tự chuyển sang chỉ hình ảnh.",
                  "warning",
                );
                ws?.close();
                return;
              }
              clearWatchdog();
              manualClose = true;
              retryCountRef.current = MAX_RETRIES;
              setPhase("error");
              setErrorMessage(
                `Không giải mã được khung hình (${negotiatedMime || "MSE"}, readyState=${video.readyState}).`,
              );
              ws?.close();
            }, wantAudio ? 4500 : 5000);
          } else if (hasDecodedFrame) {
            armStallWatchdog();
          }
          if (queue.length > 90) {
            recoverLiveStream("Đang đồng bộ lại luồng live...");
            return;
          }
          queue.push(ev.data);
          appendNext();
        }
      };

      ws.onerror = () => {
        if (!disposed && !manualClose) {
          scheduleReconnect("Mất kết nối luồng video");
        }
      };

      ws.onclose = () => {
        if (!disposed && !manualClose) {
          scheduleReconnect("Kết nối camera đã đóng");
        }
      };
    };

    ms.addEventListener("sourceopen", onSourceOpen, { once: true });

    if (extWindow.ManagedMediaSource && MediaSourceCtor === extWindow.ManagedMediaSource) {
      video.disableRemotePlayback = true;
      video.srcObject = ms;
    } else {
      objectUrl = URL.createObjectURL(ms);
      video.src = objectUrl;
    }

    return () => {
      disposed = true;
      manualClose = true;
      clearWatchdog();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      ms.removeEventListener("sourceopen", onSourceOpen);
      video.removeEventListener("loadedmetadata", onVideoTryPlay);
      video.removeEventListener("canplay", onVideoTryPlay);
      video.removeEventListener("resize", syncDims);
      video.removeEventListener("loadeddata", onVideoLive);
      video.removeEventListener("playing", onVideoLive);
      video.removeEventListener("error", onVideoError);
      if (sourceBuffer) {
        sourceBuffer.removeEventListener("updateend", onUpdateEnd);
        sourceBuffer = null;
      }
      queue.length = 0;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
      if (ms.readyState === "open") {
        try {
          ms.endOfStream();
        } catch {
          // ignore
        }
      }
      video.pause();
      video.playbackRate = 1;
      if ("srcObject" in video) {
        video.srcObject = null;
      }
      video.removeAttribute("src");
      video.load();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [gateway?.available, activeSrc, paused, pageVisible, connectNonce, wantAudio]);

  const handleToggleMute = () => {
    if (muted && audioUnsupported) {
      onToastRef.current("Camera này không gửi audio qua RTSP (chỉ xem hình).", "info");
      return;
    }
    if (!muted && audioUnsupported) {
      setMuted(true);
      return;
    }
    setMuted((v) => !v);
  };

  const handleTogglePause = () => {
    if (paused) {
      retryCountRef.current = 0;
      setPaused(false);
      setConnectNonce((n) => n + 1);
    } else {
      setPaused(true);
    }
  };

  const handleSelectQuality = (next: StreamQuality) => {
    if (next === quality) return;
    retryCountRef.current = 0;
    setAudioUnsupported(false);
    setErrorMessage(null);
    setPaused(false);
    setQuality(next);
    try {
      localStorage.setItem(QUALITY_STORAGE_KEY, next);
    } catch {
      // ignore storage quota errors
    }
  };

  const handleToggleExpanded = () => {
    if (expanded && pushedHistoryRef.current) {
      pushedHistoryRef.current = false;
      window.history.back();
      return;
    }
    setExpanded((prev) => {
      const next = !prev;
      if (!next) {
        setRotated(false);
        setShowExpandedPtz(false);
      }
      setShowOverlayControls(true);
      return next;
    });
  };

  const handleReconnect = () => {
    if (!gateway?.available || !activeSrc) {
      void loadGateway(true);
      return;
    }
    retryCountRef.current = 0;
    setAudioUnsupported(false);
    setErrorMessage(null);
    setPaused(false);
    setConnectNonce((n) => n + 1);
  };

  const handleSnapshot = () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      onToast("Chưa có khung hình camera để chụp.", "warning");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filename = `${activeSrc || activeCamera?.id || "camera"}-${ts}.png`;
    if (window.TokenStudioAndroid?.saveDataUrlImage) {
      try {
        const dataUrl = canvas.toDataURL("image/png");
        const ok = window.TokenStudioAndroid.saveDataUrlImage(filename, dataUrl);
        onToast(
          ok
            ? `Đã lưu ảnh ${filename} vào Pictures/KStudio`
            : "Không lưu được ảnh vào thư viện máy.",
          ok ? "success" : "error",
        );
      } catch {
        onToast("Không lưu được ảnh trên ứng dụng Android.", "error");
      }
      return;
    }
    const triggerDownload = (href: string, revoke: boolean) => {
      const a = document.createElement("a");
      a.href = href;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (revoke) {
        window.setTimeout(() => URL.revokeObjectURL(href), 1000);
      }
      onToast(`Đã lưu ảnh ${filename}`, "success");
    };

    canvas.toBlob((blob) => {
      if (blob) {
        triggerDownload(URL.createObjectURL(blob), true);
      } else {
        triggerDownload(canvas.toDataURL("image/png"), false);
      }
    }, "image/png");
  };

  if (loadingGateway && !gateway) {
    return (
      <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-xs text-zinc-400">
          <Video className="w-4 h-4 text-agy-accent" />
          <span>Đang kiểm tra Camera gateway (tvbox)...</span>
        </div>
        <RefreshCw className="w-3.5 h-3.5 text-zinc-500 animate-spin" />
      </section>
    );
  }

  if (!gateway?.available || logicalCameras.length === 0) {
    return (
      <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-4 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center shrink-0">
            <Video className="w-4 h-4 text-zinc-400" />
          </div>
          <div className="min-w-0">
            <h2 className="text-xs font-semibold text-zinc-200">Camera cửa cuốn</h2>
            <p className="text-[11px] text-zinc-500 truncate">
              {gateway?.gatewayError || "Chưa có luồng camera hoạt động trên tvbox."}
            </p>
          </div>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void loadGateway(true)}>
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Thử lại</span>
        </Button>
      </section>
    );
  }

  const badgeLabel =
    phase === "live"
      ? "Live"
      : phase === "connecting"
        ? "Đang kết nối..."
        : phase === "paused"
          ? "Tạm dừng"
          : phase === "error"
            ? "Mất kết nối"
            : "Sẵn sàng";

  const effectiveQuality: StreamQuality =
    quality === "sd" && activeCamera?.sdSrc ? "sd" : "hd";
  const resolutionLabel = videoDims
    ? `${videoDims.w}×${videoDims.h}`
    : effectiveQuality === "sd"
      ? "640×360"
      : "2560×1440";
  const activeCodecs =
    effectiveQuality === "sd" ? activeCamera?.sdCodecs : activeCamera?.codecs;
  const codecSummary =
    activeCodecs && activeCodecs.length > 0 ? activeCodecs.join(" · ") : "H265";

  const ptzPresets = ptzStatus?.presets ?? [];
  const ptzMaxPresets = ptzStatus?.maxPresets ?? 8;
  const ptzPos = ptzStatus?.position ?? null;
  const ptzMoveDisabled = ptzBusy !== null;

  const qualitySwitch = activeCamera?.sdSrc ? (
    <div className="inline-flex rounded-lg bg-agy-code border border-white/[0.08] p-0.5 shrink-0">
      {(
        [
          { id: "hd" as const, label: "2K" },
          { id: "sd" as const, label: "SD" },
        ]
      ).map((opt) => (
        <button
          key={opt.id}
          type="button"
          onClick={() => handleSelectQuality(opt.id)}
          className={cn(
            "px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors",
            effectiveQuality === opt.id
              ? "bg-agy-accent text-zinc-950 font-semibold"
              : "text-zinc-400 hover:text-zinc-200",
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  ) : null;

  const renderDpad = (compact = false) => {
    const btnSize = compact ? "icon-sm" : "icon-md";
    const iconCls = compact ? "w-4 h-4" : "w-4 h-4";
    return (
      <div className={cn("grid grid-cols-3", compact ? "gap-1" : "gap-1.5")}>
        <div />
        <Button
          variant="secondary"
          size={btnSize}
          disabled={ptzMoveDisabled}
          onClick={() => void handlePtzMove({ direction: "up", step: ptzStep }, "up")}
          title="Xoay lên"
          aria-label="Xoay lên"
        >
          <ChevronUp className={iconCls} />
        </Button>
        <div />
        <Button
          variant="secondary"
          size={btnSize}
          disabled={ptzMoveDisabled}
          onClick={() => void handlePtzMove({ direction: "left", step: ptzStep }, "left")}
          title="Xoay trái"
          aria-label="Xoay trái"
        >
          <ChevronLeft className={iconCls} />
        </Button>
        <Button
          variant="subtle"
          size={btnSize}
          disabled={ptzMoveDisabled}
          onClick={() => void handlePtzMove({ action: "center" }, "center")}
          title="Về góc giữa"
          aria-label="Về góc giữa"
        >
          <Crosshair className={cn("w-3.5 h-3.5", ptzBusy === "center" && "animate-pulse")} />
        </Button>
        <Button
          variant="secondary"
          size={btnSize}
          disabled={ptzMoveDisabled}
          onClick={() => void handlePtzMove({ direction: "right", step: ptzStep }, "right")}
          title="Xoay phải"
          aria-label="Xoay phải"
        >
          <ChevronRight className={iconCls} />
        </Button>
        <div />
        <Button
          variant="secondary"
          size={btnSize}
          disabled={ptzMoveDisabled}
          onClick={() => void handlePtzMove({ direction: "down", step: ptzStep }, "down")}
          title="Xoay xuống"
          aria-label="Xoay xuống"
        >
          <ChevronDown className={iconCls} />
        </Button>
        <div />
      </div>
    );
  };

  const controlsCluster = (
    <div className="flex items-center gap-1.5 flex-wrap justify-end shrink-0">
      {qualitySwitch}
      <Button
        variant="secondary"
        size="icon-sm"
        onClick={handleTogglePause}
        title={paused ? "Phát tiếp" : "Tạm dừng"}
        aria-label={paused ? "Phát tiếp" : "Tạm dừng"}
      >
        {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
      </Button>
      <Button
        variant="secondary"
        size="icon-sm"
        onClick={handleToggleMute}
        title={muted ? "Bật tiếng" : "Tắt tiếng"}
        aria-label={muted ? "Bật tiếng" : "Tắt tiếng"}
      >
        {muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
      </Button>
      <Button
        variant="secondary"
        size="icon-sm"
        onClick={handleSnapshot}
        title="Chụp ảnh lưu về máy"
        aria-label="Chụp ảnh lưu về máy"
      >
        <Camera className="w-3.5 h-3.5" />
      </Button>
      <Button
        variant="secondary"
        size="icon-sm"
        onClick={handleReconnect}
        title="Kết nối lại camera"
        aria-label="Kết nối lại camera"
      >
        <RefreshCw className={cn("w-3.5 h-3.5", phase === "connecting" && "animate-spin")} />
      </Button>
      {expanded && activeCamera?.ptz && (
        <Button
          variant={showExpandedPtz ? "coastal" : "secondary"}
          size="icon-sm"
          onClick={() => setShowExpandedPtz((v) => !v)}
          title={showExpandedPtz ? "Ẩn điều khiển xoay" : "Hiện điều khiển xoay"}
          aria-label={showExpandedPtz ? "Ẩn điều khiển xoay" : "Hiện điều khiển xoay"}
        >
          <Compass className="w-3.5 h-3.5" />
        </Button>
      )}
      {expanded && (
        <Button
          variant={rotated ? "coastal" : "secondary"}
          size="icon-sm"
          onClick={() => setRotated((v) => !v)}
          title={rotated ? "Trả màn hình dọc" : "Xoay ngang 90°"}
          aria-label={rotated ? "Trả màn hình dọc" : "Xoay ngang 90°"}
        >
          <RotateCw className="w-3.5 h-3.5" />
        </Button>
      )}
      <Button
        variant="secondary"
        size="icon-sm"
        onClick={handleToggleExpanded}
        title={expanded ? "Thu nhỏ" : "Mở rộng toàn màn hình"}
        aria-label={expanded ? "Thu nhỏ" : "Mở rộng toàn màn hình"}
      >
        {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
      </Button>
      {expanded && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={handleToggleExpanded}
          title="Đóng toàn màn hình"
          aria-label="Đóng toàn màn hình"
        >
          <X className="w-4 h-4" />
        </Button>
      )}
    </div>
  );

  const statusPill = (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10.5px] font-medium shrink-0",
        phase === "live"
          ? "bg-emerald-400 text-zinc-950"
          : phase === "connecting"
            ? "bg-amber-400 text-zinc-950"
            : phase === "error"
              ? "bg-rose-500 text-white"
              : "bg-zinc-700 text-zinc-100",
      )}
    >
      <span
        className={cn(
          "w-1.5 h-1.5 rounded-full bg-current opacity-80",
          (phase === "live" || phase === "connecting") && "animate-pulse",
        )}
      />
      <span>{badgeLabel}</span>
    </span>
  );

  const controlsVisibleInExpanded = showOverlayControls || phase !== "live";

  return (
    <section
      className={cn(
        expanded
          ? "fixed inset-0 z-50 bg-black flex flex-col select-none"
          : "rounded-2xl border border-white/[0.08] bg-agy-surface p-3.5 md:p-4 space-y-3",
      )}
    >
      {!expanded && (
        <>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center shrink-0">
                <Video className="w-4 h-4 text-agy-accent" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold text-zinc-100 truncate">
                    {activeCamera?.name ?? "Camera"}
                  </h2>
                  {statusPill}
                </div>
                <p className="text-[10.5px] font-mono text-zinc-500 tabular-nums">
                  {resolutionLabel} · {codecSummary} · MSE
                </p>
              </div>
            </div>

            {controlsCluster}
          </div>

          {logicalCameras.length > 1 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              {logicalCameras.map((cam) => (
                <button
                  key={cam.id}
                  type="button"
                  onClick={() => {
                    retryCountRef.current = 0;
                    setPaused(false);
                    setAudioUnsupported(false);
                    setMuted(true);
                    setSelectedId(cam.id);
                  }}
                  className={cn(
                    "px-2.5 py-1 rounded-full text-xs border transition-colors",
                    activeCamera?.id === cam.id
                      ? "bg-agy-accent/15 text-agy-accent border-agy-accent/35 font-medium"
                      : "bg-agy-code text-zinc-400 border-white/[0.08] hover:text-zinc-200",
                  )}
                >
                  {cam.name}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      <div
        ref={stageRef}
        onClick={(e) => {
          if (!expanded) return;
          if ((e.target as HTMLElement).closest("button")) return;
          if ((e.target as HTMLElement).closest("[data-ptz-overlay]")) return;
          setShowOverlayControls((v) => !v);
        }}
        className={cn(
          "relative overflow-hidden bg-black",
          expanded
            ? "flex-1 min-h-0 w-full flex items-center justify-center"
            : "aspect-video w-full rounded-xl border border-white/[0.08]",
        )}
      >
        {expanded && controlsVisibleInExpanded && (
          <div className="absolute top-0 inset-x-0 z-20 p-3 safe-top flex items-start justify-between gap-2 flex-wrap bg-gradient-to-b from-black/85 via-black/50 to-transparent">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-zinc-100 truncate">
                  {activeCamera?.name ?? "Camera"}
                </h2>
                {statusPill}
              </div>
              <p className="text-[10.5px] font-mono text-zinc-400 tabular-nums">
                {resolutionLabel} · {codecSummary}
              </p>
            </div>
            {controlsCluster}
          </div>
        )}

        <video
          ref={videoRef}
          autoPlay
          muted={muted}
          playsInline
          poster={TRANSPARENT_POSTER}
          style={
            expanded && rotated
              ? {
                  width: "100dvh",
                  height: "100vw",
                  transform: "rotate(90deg)",
                }
              : undefined
          }
          className={cn(
            expanded && rotated
              ? "max-w-none shrink-0 object-contain"
              : "w-full h-full object-contain",
          )}
        />

        {expanded && activeCamera?.ptz && showExpandedPtz && controlsVisibleInExpanded && (
          <>
            {ptzPresets.length > 0 && (
              <div
                data-ptz-overlay
                onClick={(e) => e.stopPropagation()}
                className="absolute left-3 bottom-3 z-20 safe-bottom max-w-[calc(100vw-11rem)] flex items-center gap-1 overflow-x-auto rounded-full bg-agy-surface/90 backdrop-blur-md border border-white/[0.10] p-1"
              >
                {ptzPresets.map((preset) => (
                  <Button
                    key={preset.token}
                    variant="subtle"
                    size="sm"
                    disabled={ptzMoveDisabled}
                    onClick={() => void handleGotoPreset(preset.token, preset.name)}
                    className="shrink-0"
                  >
                    {preset.name}
                  </Button>
                ))}
              </div>
            )}

            <div
              data-ptz-overlay
              onClick={(e) => e.stopPropagation()}
              className="absolute right-3 bottom-3 z-20 safe-bottom rounded-2xl bg-agy-surface/90 backdrop-blur-md border border-white/[0.10] p-2 space-y-1.5"
            >
              {renderDpad(true)}
              <Button
                variant="ghost"
                size="sm"
                fullWidth
                disabled={ptzStopBusy}
                onClick={() => void handlePtzMove({ action: "stop" }, "stop")}
                className="border border-white/[0.08] gap-1"
              >
                <Square className="w-3 h-3 fill-current shrink-0" />
                <span>Dừng</span>
              </Button>
            </div>
          </>
        )}

        {phase !== "live" && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-black/65 backdrop-blur-[2px] px-4 text-center">
            {phase === "connecting" && (
              <>
                <RefreshCw className="w-5 h-5 text-agy-accent animate-spin" />
                <p className="text-xs text-zinc-300">Đang mở luồng camera từ tvbox...</p>
              </>
            )}
            {phase === "paused" && (
              <>
                <p className="text-xs text-zinc-300">Đã tạm dừng phát video</p>
                <Button size="sm" variant="primary" onClick={handleTogglePause}>
                  <Play className="w-3.5 h-3.5" />
                  <span>Xem trực tiếp</span>
                </Button>
              </>
            )}
            {phase === "error" && (
              <>
                <p className="text-xs text-rose-200 max-w-sm leading-relaxed">
                  {errorMessage || "Không nhận được hình ảnh từ camera."}
                </p>
                <Button size="sm" variant="secondary" onClick={handleReconnect}>
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Kết nối lại</span>
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      {!expanded && activeCamera?.ptz && (
        <div className="rounded-xl border border-white/[0.07] bg-agy-code/70 p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 min-w-0">
              <Compass className="w-3.5 h-3.5 text-agy-accent shrink-0" />
              <span className="text-xs font-medium text-zinc-200">Điều khiển góc quay</span>
              {ptzPos && (
                <span className="text-[11px] font-mono text-zinc-500 tabular-nums">
                  x={ptzPos.x.toFixed(2)} · y={ptzPos.y.toFixed(2)}
                </span>
              )}
            </div>

            <div className="inline-flex rounded-lg bg-agy-code border border-white/[0.08] p-0.5 shrink-0">
              {PTZ_STEP_OPTIONS.map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  onClick={() => setPtzStep(opt.value)}
                  className={cn(
                    "px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors",
                    ptzStep === opt.value
                      ? "bg-agy-accent text-zinc-950 font-semibold"
                      : "text-zinc-400 hover:text-zinc-200",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 flex-wrap">
            {renderDpad(false)}

            <div className="flex-1 min-w-[160px] space-y-2">
              <div className="flex items-center gap-2 flex-wrap">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={ptzStopBusy}
                  onClick={() => void handlePtzMove({ action: "stop" }, "stop")}
                  className="border border-white/[0.08] gap-1.5"
                >
                  <Square className="w-3 h-3 fill-current shrink-0" />
                  <span>Dừng ngay</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={ptzLoading}
                  onClick={() => void fetchPtzStatus(activeCamera.id)}
                  title="Đọc lại vị trí và danh sách góc lưu"
                >
                  <RefreshCw className={cn("w-3.5 h-3.5", ptzLoading && "animate-spin")} />
                  <span>Đồng bộ</span>
                </Button>
              </div>
              <p className="text-[11px] text-zinc-500 leading-relaxed">
                Bước xoay giới hạn (RelativeMove) tự dừng trên camera — không spam motor.
              </p>
            </div>
          </div>

          <div className="pt-2.5 border-t border-white/[0.06] space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-[11px] font-medium text-zinc-400">
                Góc lưu sẵn ({ptzPresets.length}/{ptzMaxPresets})
              </span>
              <div className="flex items-center gap-1.5">
                {ptzPresets.length > 0 && (
                  <Button
                    variant={managingPresets ? "coastal" : "ghost"}
                    size="sm"
                    onClick={() => setManagingPresets((v) => !v)}
                  >
                    {managingPresets ? "Xong" : "Quản lý"}
                  </Button>
                )}
                {ptzPresets.length < ptzMaxPresets && (
                  <Button
                    variant="subtle"
                    size="sm"
                    onClick={() => setShowPresetInput((v) => !v)}
                    className="gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Lưu góc</span>
                  </Button>
                )}
              </div>
            </div>

            {showPresetInput && (
              <form onSubmit={(e) => void handleSavePreset(e)} className="flex items-center gap-2">
                <input
                  type="text"
                  maxLength={24}
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="VD: Cửa chính, Bàn làm việc..."
                  className="flex-1 min-w-0 h-8 px-3 rounded-xl bg-agy-canvas border border-white/[0.09] text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-agy-accent/50"
                />
                <Button
                  variant="primary"
                  size="sm"
                  type="submit"
                  disabled={ptzBusy === "preset:save"}
                >
                  Lưu
                </Button>
              </form>
            )}

            {ptzPresets.length === 0 ? (
              <p className="text-[11px] text-zinc-500">
                Chưa có góc lưu sẵn. Xoay tới góc mong muốn rồi bấm “Lưu góc”.
              </p>
            ) : (
              <div className="flex items-center gap-1.5 flex-wrap">
                {ptzPresets.map((preset) => (
                  <div key={preset.token} className="inline-flex items-center gap-0.5">
                    <Button
                      variant="subtle"
                      size="sm"
                      disabled={ptzMoveDisabled}
                      onClick={() => void handleGotoPreset(preset.token, preset.name)}
                    >
                      {preset.name}
                    </Button>
                    {managingPresets && (
                      <Button
                        variant="danger"
                        size="icon-xs"
                        disabled={ptzBusy !== null}
                        onClick={() => void handleDeletePreset(preset.token, preset.name)}
                        title={`Xóa góc ${preset.name}`}
                        aria-label={`Xóa góc ${preset.name}`}
                      >
                        <Trash2 className="w-3 h-3" />
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
