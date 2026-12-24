document.documentElement.dataset.museBridge = "0.3";

const activePorts = new Map();

function postDone(id, text) {
  window.postMessage({ type: "studio.muse.v3.done", id, text }, location.origin);
}

window.addEventListener("message", (e) => {
  if (e.source !== window || e.origin !== location.origin) return;
  const data = e.data;
  if (!data || typeof data.type !== "string") return;

  if (data.type === "studio.muse.v3.cancel" && typeof data.id === "string") {
    const port = activePorts.get(data.id);
    activePorts.delete(data.id);
    if (port) {
      try {
        port.postMessage({ type: "cancel", id: data.id });
      } catch {}
      try {
        port.disconnect();
      } catch {}
    }
    return;
  }

  if (data.type !== "studio.muse.v3.ask") return;
  const { id, text } = data;
  if (typeof id !== "string" || typeof text !== "string") return;

  const existing = activePorts.get(id);
  if (existing) {
    try {
      existing.disconnect();
    } catch {}
    activePorts.delete(id);
  }

  let finished = false;
  let port;
  try {
    port = chrome.runtime.connect({ name: "studio-muse-v3" });
  } catch {
    postDone(id, null);
    return;
  }

  activePorts.set(id, port);

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "delta" && msg.id === id && typeof msg.delta === "string") {
      window.postMessage({ type: "studio.muse.v3.delta", id, delta: msg.delta }, location.origin);
      return;
    }
    if (msg.type === "done" && msg.id === id) {
      finished = true;
      activePorts.delete(id);
      postDone(id, typeof msg.text === "string" ? msg.text : null);
      try {
        port.disconnect();
      } catch {}
    }
  });

  port.onDisconnect.addListener(() => {
    activePorts.delete(id);
    if (!finished) {
      finished = true;
      postDone(id, null);
    }
  });

  try {
    port.postMessage({ type: "ask", id, text });
  } catch {
    finished = true;
    activePorts.delete(id);
    postDone(id, null);
    try {
      port.disconnect();
    } catch {}
  }
});
