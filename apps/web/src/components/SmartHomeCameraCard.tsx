import {
  Camera,
  Maximize2,
  Pause,
  Play,
  RefreshCw,
  Video,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, buildWsUrl, type CamerasStatusSnapshot } from "../lib/api";
import { cn } from "../lib/cn";
import { Button } from "./ui/Button";

type StreamPhase = "idle" | "connecting" | "live" | "paused" | "error";

interface Props {
  onToast: (message: string, kind?: "success" | "error" | "info" | "warning") => void;
}

type ExtendedWindow = Window & {
  ManagedMediaSource?: typeof MediaSource;
};

type ExtendedVideoElement = HTMLVideoElement & {
  disableRemotePlayback?: boolean;
  webkitEnterFullscreen?: () => void;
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

export function SmartHomeCameraCard({ onToast }: Props) {
  const [gateway, setGateway] = useState<CamerasStatusSnapshot | null>(null);
  const [loadingGateway, setLoadingGateway] = useState(true);
  const [selectedId, setSelectedId] = useState<string>("");
  const [phase, setPhase] = useState<StreamPhase>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [audioUnsupported, setAudioUnsupported] = useState(false);
  const [paused, setPaused] = useState(false);
  const [connectNonce, setConnectNonce] = useState(0);
  const [pageVisible, setPageVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const retryCountRef = useRef(0);
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const loadGateway = useCallback(async (forceReconnect = false) => {
    setLoadingGateway(true);
    try {
      const res = await api.getCameras();
      setGateway(res);
      setSelectedId((prev) => {
        if (prev && res.cameras.some((c) => c.id === prev)) return prev;
        return res.cameras[0]?.id ?? "";
      });
      if (forceReconnect) {
        retryCountRef.current = 0;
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

  const cameras = gateway?.cameras ?? [];
  const activeCamera = cameras.find((c) => c.id === selectedId) ?? cameras[0] ?? null;
  const wantAudio = !muted && !audioUnsupported;

  useEffect(() => {
    if (!gateway?.available || !activeCamera) {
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
    let decodeWatchdog: number | null = null;
    let objectUrl: string | null = null;
    let hasReceivedBinary = false;
    let hasDecodedFrame = false;
    let negotiatedMime = "";
    const queue: ArrayBuffer[] = [];

    const ms = new MediaSourceCtor();
    setPhase("connecting");
    setErrorMessage(null);

    const clearWatchdog = () => {
      if (decodeWatchdog !== null) {
        window.clearTimeout(decodeWatchdog);
        decodeWatchdog = null;
      }
    };

    const scheduleReconnect = (reason: string) => {
      if (disposed || manualClose) return;
      clearWatchdog();
      setPhase("error");
      setErrorMessage(reason);
      if (retryCountRef.current >= MAX_RETRIES) return;
      const delayMs = Math.min(16_000, 2000 * 2 ** retryCountRef.current);
      retryCountRef.current += 1;
      retryTimer = window.setTimeout(() => {
        if (!disposed) {
          setConnectNonce((n) => n + 1);
        }
      }, delayMs);
    };

    const appendNext = () => {
      if (disposed || !sourceBuffer || sourceBuffer.updating || ms.readyState !== "open") {
        return;
      }

      if (sourceBuffer.buffered.length > 0) {
        const start = sourceBuffer.buffered.start(0);
        const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
        if (end - start > 15) {
          try {
            sourceBuffer.remove(start, end - 8);
            return;
          } catch {
            // ignore transient remove errors while updating
          }
        }
      }

      const nextChunk = queue.shift();
      if (!nextChunk) return;

      try {
        sourceBuffer.appendBuffer(nextChunk);
      } catch (err) {
        if (
          err instanceof DOMException &&
          err.name === "QuotaExceededError" &&
          sourceBuffer.buffered.length > 0
        ) {
          queue.unshift(nextChunk);
          const start = sourceBuffer.buffered.start(0);
          const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
          try {
            sourceBuffer.remove(start, Math.max(start, end - 3));
          } catch {
            queue.length = 0;
          }
        } else {
          queue.length = 0;
        }
      }
    };

    const onUpdateEnd = () => {
      if (disposed) return;
      if (video.buffered.length > 0) {
        const start = video.buffered.start(0);
        const end = video.buffered.end(video.buffered.length - 1);
        if (video.currentTime < start || end - video.currentTime > 2.5) {
          try {
            video.currentTime = Math.max(start, end - 0.35);
          } catch {
            // ignore seek error before metadata ready
          }
        }
      }
      if (video.paused && !paused && video.readyState >= 2) {
        void video.play().catch(() => {});
      }
      appendNext();
    };

    const onVideoTryPlay = () => {
      if (disposed) return;
      void video.play().catch(() => {});
    };

    const onVideoLive = () => {
      if (disposed) return;
      hasDecodedFrame = true;
      clearWatchdog();
      retryCountRef.current = 0;
      setPhase("live");
      setErrorMessage(null);
    };

    const onVideoError = () => {
      if (disposed) return;
      clearWatchdog();
      manualClose = true;
      const code = video.error?.code ?? 0;
      const detail = video.error?.message?.trim();
      setPhase("error");
      setErrorMessage(
        `Lỗi giải mã video (code=${code}${detail ? `: ${detail}` : ""}${negotiatedMime ? ` · ${negotiatedMime}` : ""}).`,
      );
      ws?.close();
    };

    video.addEventListener("loadedmetadata", onVideoTryPlay);
    video.addEventListener("canplay", onVideoTryPlay);
    video.addEventListener("loadeddata", onVideoLive);
    video.addEventListener("playing", onVideoLive);
    video.addEventListener("error", onVideoError);

    const onSourceOpen = () => {
      if (disposed) return;
      const wsUrl = buildWsUrl(`/ws/camera?src=${encodeURIComponent(activeCamera.id)}`);
      ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";

      ws.onopen = () => {
        if (disposed || !ws) return;
        ws.send(JSON.stringify({ type: "mse", value: supportedCodecs.join(",") }));
      };

      ws.onmessage = (ev) => {
        if (disposed) return;
        if (typeof ev.data === "string") {
          try {
            const msg = JSON.parse(ev.data) as { type?: string; value?: string };
            if (msg.type === "error") {
              scheduleReconnect(msg.value || "Camera gateway đang ngoại tuyến");
              manualClose = true;
              ws?.close();
              return;
            }
            if (msg.type === "mse" && msg.value) {
              negotiatedMime = msg.value;
              if (!MediaSourceCtor.isTypeSupported(msg.value)) {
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
            }
          } catch {
            // ignore malformed control JSON
          }
          return;
        }

        if (ev.data instanceof ArrayBuffer) {
          if (!hasReceivedBinary) {
            hasReceivedBinary = true;
            decodeWatchdog = window.setTimeout(() => {
              if (disposed || hasDecodedFrame) return;
              if (video.readyState >= 2 || video.videoWidth > 0) {
                onVideoLive();
                return;
              }
              manualClose = true;
              if (wantAudio) {
                setAudioUnsupported(true);
                setMuted(true);
                onToastRef.current(
                  "Camera này không có luồng tiếng RTSP — tự chuyển sang chỉ hình ảnh.",
                  "warning",
                );
                ws?.close();
                return;
              }
              retryCountRef.current = MAX_RETRIES;
              setPhase("error");
              setErrorMessage(
                `Không giải mã được khung hình (${negotiatedMime || "MSE"}, readyState=${video.readyState}).`,
              );
              ws?.close();
            }, wantAudio ? 4500 : 5000);
          }
          if (queue.length > 30) {
            queue.splice(0, queue.length - 10);
          }
          queue.push(ev.data);
          appendNext();
        }
      };

      ws.onerror = () => {
        if (!disposed) {
          scheduleReconnect("Mất kết nối luồng video");
        }
      };

      ws.onclose = () => {
        if (!disposed) {
          scheduleReconnect("Kết nối camera đã đóng");
        }
      };
    };

    ms.addEventListener("sourceopen", onSourceOpen);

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
      if ("srcObject" in video) {
        video.srcObject = null;
      }
      video.removeAttribute("src");
      video.load();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [gateway?.available, activeCamera, paused, pageVisible, connectNonce, wantAudio]);

  const handleToggleMute = () => {
    if (muted && audioUnsupported) {
      onToastRef.current("Camera này không gửi audio qua RTSP (chỉ xem hình).", "info");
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

  const handleReconnect = () => {
    if (!gateway?.available || !activeCamera) {
      void loadGateway(true);
      return;
    }
    retryCountRef.current = 0;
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
    const filename = `${activeCamera?.id ?? "camera"}-${ts}.png`;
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

  const handleFullscreen = () => {
    const stage = stageRef.current;
    const video = videoRef.current as ExtendedVideoElement | null;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.();
      return;
    }
    if (stage?.requestFullscreen) {
      void stage.requestFullscreen().catch(() => {
        video?.webkitEnterFullscreen?.();
      });
      return;
    }
    if (video?.requestFullscreen) {
      void video.requestFullscreen().catch(() => {
        video.webkitEnterFullscreen?.();
      });
      return;
    }
    video?.webkitEnterFullscreen?.();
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

  if (!gateway?.available || cameras.length === 0) {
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

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-3.5 md:p-4 space-y-3">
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
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10.5px] font-medium border",
                  phase === "live"
                    ? "bg-emerald-500/12 text-emerald-300 border-emerald-400/25"
                    : phase === "connecting"
                      ? "bg-amber-500/12 text-amber-200 border-amber-400/25"
                      : phase === "error"
                        ? "bg-rose-500/12 text-rose-300 border-rose-400/25"
                        : "bg-white/[0.04] text-zinc-400 border-white/[0.08]",
                )}
              >
                <span
                  className={cn(
                    "w-1.5 h-1.5 rounded-full",
                    phase === "live"
                      ? "bg-emerald-400 animate-pulse"
                      : phase === "connecting"
                        ? "bg-amber-400 animate-pulse"
                        : phase === "error"
                          ? "bg-rose-400"
                          : "bg-zinc-500",
                  )}
                />
                <span>{badgeLabel}</span>
              </span>
            </div>
            {activeCamera && activeCamera.codecs.length > 0 && (
              <p className="text-[10.5px] font-mono text-zinc-500">
                {activeCamera.codecs.join(" · ")} · MSE
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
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
          <Button
            variant="secondary"
            size="icon-sm"
            onClick={handleFullscreen}
            title="Toàn màn hình"
            aria-label="Toàn màn hình"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {cameras.length > 1 && (
        <div className="flex items-center gap-1.5 flex-wrap">
          {cameras.map((cam) => (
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

      <div
        ref={stageRef}
        className="relative aspect-video w-full rounded-xl bg-black border border-white/[0.08] overflow-hidden"
      >
        <video
          ref={videoRef}
          autoPlay
          muted={muted}
          playsInline
          poster={TRANSPARENT_POSTER}
          className="w-full h-full object-contain"
        />

        {phase !== "live" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-black/65 backdrop-blur-[2px] px-4 text-center">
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
    </section>
  );
}
