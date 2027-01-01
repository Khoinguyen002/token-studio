import { Camera, Check, Loader2, RotateCcw, SwitchCamera, VideoOff, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { ModalShell } from "../ModalShell";
import { Button } from "../ui/Button";

interface CameraCaptureModalProps {
  open: boolean;
  onClose: () => void;
  /** Receives the captured photo as a JPEG File, ready for onAddFiles. */
  onCapture: (file: File) => void;
  /** Escape hatch when the camera is unavailable/denied: open the image picker. */
  onUploadFallback?: () => void;
}

type Phase = "starting" | "live" | "captured" | "error";

function cameraErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Chưa được cấp quyền camera. Cấp quyền trong trình duyệt rồi thử lại, hoặc upload ảnh có sẵn.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "Không tìm thấy camera trên thiết bị này. Upload ảnh có sẵn thay thế nhé.";
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return "Camera đang được ứng dụng khác sử dụng. Đóng ứng dụng đó rồi thử lại.";
  }
  return "Không mở được camera. Thử lại hoặc upload ảnh có sẵn.";
}

function captureFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `camera-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.jpg`
  );
}

/**
 * Direct camera capture for the composer (desktop webcam path; touch devices
 * and the Android app use the native camera via `<input capture>` instead).
 * Live preview -> capture to canvas -> still preview with retake/confirm.
 * The stream is stopped as soon as a still is taken or the modal closes, so
 * the camera indicator never stays on behind a preview.
 */
export function CameraCaptureModal({ open, onClose, onCapture, onUploadFallback }: CameraCaptureModalProps) {
  const [phase, setPhase] = useState<Phase>("starting");
  const [errorMsg, setErrorMsg] = useState("");
  // Null = browser default camera. Flip cycles explicit deviceIds because
  // facingMode alone does not reliably switch between desktop webcams.
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [cameraIds, setCameraIds] = useState<string[]>([]);
  const [still, setStill] = useState<{ url: string; file: File } | null>(null);
  // Bumped to restart the stream (retake / retry / flip) without toggling open.
  const [streamNonce, setStreamNonce] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stillUrlRef = useRef<string | null>(null);

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const clearStill = useCallback(() => {
    if (stillUrlRef.current) URL.revokeObjectURL(stillUrlRef.current);
    stillUrlRef.current = null;
    setStill(null);
  }, []);

  // Reset to a fresh live session every time the modal opens. The stream
  // effect below already restarts on `open`; only a leftover "captured"
  // phase (which makes it skip) needs the extra nonce bump to re-run it
  // after the reset lands — bumping unconditionally would open the camera
  // twice per open.
  useEffect(() => {
    if (!open) return;
    clearStill();
    setErrorMsg("");
    setPhase("starting");
    if (phase === "captured") setStreamNonce((n) => n + 1);
    // phase is read as-of the open transition only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, clearStill]);

  useEffect(() => {
    if (!open || phase === "captured") return;
    let cancelled = false;
    setPhase((p) => (p === "error" ? p : "starting"));
    navigator.mediaDevices
      .getUserMedia({
        audio: false,
        video: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "environment" } }),
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      })
      .then(async (stream) => {
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        if (!cancelled) setPhase("live");
        // Device list is only reliable after permission is granted.
        navigator.mediaDevices
          .enumerateDevices()
          .then((devices) => {
            if (!cancelled) {
              setCameraIds(
                devices.filter((d) => d.kind === "videoinput").map((d) => d.deviceId),
              );
            }
          })
          .catch(() => undefined);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // A pinned device that vanished/broke: drop the pin so the effect
        // re-runs once against the default camera instead of erroring out.
        if (deviceId) {
          setDeviceId(null);
          return;
        }
        setErrorMsg(cameraErrorMessage(err));
        setPhase("error");
      });
    return () => {
      cancelled = true;
      stopStream();
    };
    // phase is read only to skip the stream while a still is shown; the
    // restart triggers are open/deviceId/streamNonce.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, deviceId, streamNonce, stopStream]);

  // Release the still preview URL on unmount.
  useEffect(() => clearStill, [clearStill]);

  const handleCapture = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) return;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, 0, 0);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          setErrorMsg("Chụp ảnh thất bại. Thử lại nhé.");
          setPhase("error");
          return;
        }
        const file = new File([blob], captureFileName(), { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        stillUrlRef.current = url;
        setStill({ url, file });
        setPhase("captured");
        stopStream();
      },
      "image/jpeg",
      0.92,
    );
  }, [stopStream]);

  const handleRetake = useCallback(() => {
    clearStill();
    setPhase("starting");
    setStreamNonce((n) => n + 1);
  }, [clearStill]);

  const handleFlip = useCallback(() => {
    if (cameraIds.length < 2) return;
    const currentId = streamRef.current?.getVideoTracks()[0]?.getSettings().deviceId;
    const idx = currentId ? cameraIds.indexOf(currentId) : -1;
    setDeviceId(cameraIds[(idx + 1) % cameraIds.length] ?? null);
  }, [cameraIds]);

  const handleRetry = useCallback(() => {
    setErrorMsg("");
    setPhase("starting");
    setStreamNonce((n) => n + 1);
  }, []);

  const handleConfirm = useCallback(() => {
    if (!still) return;
    onCapture(still.file);
  }, [still, onCapture]);

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="Chụp ảnh bằng camera"
      panelClassName="sm:max-w-lg bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 px-4 sm:px-5 pt-1 sm:pt-3.5 pb-3 border-b border-white/[0.06] shrink-0">
        <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <Camera aria-hidden="true" className="w-4 h-4 text-agy-accent" />
          <span>Chụp ảnh</span>
        </div>
        <Button size="icon-md" onClick={onClose} aria-label="Đóng camera">
          <X aria-hidden="true" className="w-5 h-5 sm:w-4 sm:h-4" />
        </Button>
      </div>

      <div className="relative aspect-video bg-black shrink-0 overflow-hidden">
        {phase === "error" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <VideoOff aria-hidden="true" className="w-8 h-8 text-zinc-500" />
            <p className="text-[13px] leading-relaxed text-zinc-400 max-w-xs">{errorMsg}</p>
          </div>
        ) : still ? (
          <img
            src={still.url}
            alt="Ảnh vừa chụp"
            className="absolute inset-0 w-full h-full object-cover"
          />
        ) : (
          <>
            <video
              ref={videoRef}
              autoPlay
              muted
              playsInline
              className={cn(
                "absolute inset-0 w-full h-full object-cover transition-opacity duration-200",
                phase === "live" ? "opacity-100" : "opacity-0",
              )}
            />
            {phase === "starting" && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 text-zinc-400">
                <Loader2 aria-hidden="true" className="w-6 h-6 animate-spin" />
                <span className="text-xs">Đang mở camera…</span>
              </div>
            )}
          </>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 px-4 sm:px-5 py-3.5 shrink-0">
        {phase === "error" ? (
          <>
            <Button variant="ghost" size="md" onClick={onClose}>
              Đóng
            </Button>
            <div className="flex items-center gap-2">
              {onUploadFallback && (
                <Button variant="secondary" size="md" onClick={onUploadFallback}>
                  Upload ảnh thay thế
                </Button>
              )}
              <Button variant="primary" size="md" onClick={handleRetry}>
                Thử lại
              </Button>
            </div>
          </>
        ) : phase === "captured" ? (
          <>
            <Button variant="secondary" size="md" onClick={handleRetake}>
              <RotateCcw aria-hidden="true" className="w-3.5 h-3.5" />
              Chụp lại
            </Button>
            <Button variant="primary" size="md" onClick={handleConfirm} data-autofocus>
              <Check aria-hidden="true" className="w-3.5 h-3.5" />
              Dùng ảnh này
            </Button>
          </>
        ) : (
          <>
            {cameraIds.length > 1 ? (
              <Button variant="ghost" size="md" onClick={handleFlip} disabled={phase !== "live"}>
                <SwitchCamera aria-hidden="true" className="w-4 h-4" />
                Đổi camera
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="md" onClick={onClose}>
                Huỷ
              </Button>
              <Button
                variant="primary"
                size="md"
                onClick={handleCapture}
                disabled={phase !== "live"}
                data-autofocus
              >
                <Camera aria-hidden="true" className="w-4 h-4" />
                Chụp
              </Button>
            </div>
          </>
        )}
      </div>
    </ModalShell>
  );
}
