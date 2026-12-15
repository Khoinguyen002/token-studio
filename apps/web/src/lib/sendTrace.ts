import type { reportClientLog } from "./telemetry";

export function createSendTracer(report: typeof reportClientLog) {
  const pending = new Map<string, (turnId: string) => void>();

  function start(sessionId: string, files: readonly File[]) {
    const started = performance.now();
    const clickedAt = Date.now();
    const traceId = "opt-" + crypto.randomUUID();
    const fileBytes = files.reduce((sum, file) => sum + file.size, 0);
    const elapsed = () => Math.round(performance.now() - started);
    // Batch milestones so fast sends only consume one client telemetry request.
    const marks: Record<string, number> = { "send.click": 0 };
    let stage = "validate";
    let done = false;
    const mark = (name: string) => { marks["send." + name] = elapsed(); };

    function emit(name: string, level: "info" | "warn" | "error", turnId = "") {
      const totalMs = elapsed();
      const duration = (from: string, to: string) => {
        const a = marks["send." + from];
        const b = marks["send." + to];
        return a == null || b == null ? undefined : b - a;
      };
      report({
        event: "send." + name, level, sessionId, turnId,
        summary: `Send ${name} · ${stage} · ${totalMs}ms · ${traceId}`,
        data: {
          traceId, clickedAt, stage, totalMs, marks: { ...marks },
          fileCount: files.length, fileBytes,
          uploadMs: duration("upload_start", "upload_done"),
          sessionMs: duration("session_start", "session_created"),
          queueMs: duration("queue_start", "queued"),
          wsAckMs: duration("ws_sent", "ack"),
        },
      });
    }

    const slow = setTimeout(() => emit("slow", "warn"), 3000);
    const stuck = setTimeout(() => emit("stuck", "warn"), 15000);
    // Expire telemetry only. The original send may still succeed.
    const expiry = setTimeout(() => finish("unconfirmed"), 120000);

    function finish(name: "ack" | "queued" | "failed" | "unconfirmed", turnId?: string) {
      if (done) return;
      done = true;
      clearTimeout(slow);
      clearTimeout(stuck);
      clearTimeout(expiry);
      pending.delete(traceId);
      mark(name);
      emit(name, name === "failed" ? "error" : name === "unconfirmed" ? "warn" : "info", turnId);
    }

    return {
      traceId,
      stage(value: string) { stage = value; mark(value); },
      created(id: string) { sessionId = id; mark("session_created"); },
      sent() {
        if (done) return;
        mark("ws_sent");
        stage = "await_ack";
        pending.set(traceId, (id) => finish("ack", id));
      },
      finish,
    };
  }

  return {
    start,
    ack(clientTurnId: string, turnId: string) { pending.get(clientTurnId)?.(turnId); },
  };
}
