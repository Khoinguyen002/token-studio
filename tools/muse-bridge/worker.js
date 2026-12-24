// MV3 service worker: keeps a live port pair between K Studio and the active Muse tab.
const STUDIO_ORIGIN = "https://agent.dounus.id.vn";
const MAX_PROMPT_LEN = 120000;

async function pickMuseTab() {
  const tabs = await chrome.tabs.query({ url: "https://muse.ai/*" });
  const threadTabs = tabs.filter((t) => typeof t.url === "string" && t.url.includes("/thread/"));
  if (threadTabs.length === 1) return threadTabs[0];
  if (threadTabs.length === 0 && tabs.length === 1) return tabs[0];
  return null;
}

chrome.runtime.onConnect.addListener((studioPort) => {
  if (studioPort.name !== "studio-muse-v3") return;
  const origin = studioPort.sender?.origin;
  if (origin !== STUDIO_ORIGIN || studioPort.sender?.frameId !== 0) {
    studioPort.disconnect();
    return;
  }

  let tabPort = null;
  let closed = false;
  let activeId = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      if (tabPort) tabPort.disconnect();
    } catch {}
    tabPort = null;
  };

  const failDone = (id) => {
    if (closed) return;
    try {
      studioPort.postMessage({ type: "done", id, text: null });
    } catch {}
    cleanup();
    try {
      studioPort.disconnect();
    } catch {}
  };

  studioPort.onDisconnect.addListener(() => {
    if (tabPort && activeId) {
      try {
        tabPort.postMessage({ type: "cancel", id: activeId });
      } catch {}
    }
    cleanup();
  });

  studioPort.onMessage.addListener((msg) => {
    if (closed || !msg || typeof msg !== "object") return;

    if (msg.type === "cancel") {
      if (tabPort) {
        try {
          tabPort.postMessage({ type: "cancel", id: msg.id ?? activeId });
        } catch {}
      }
      cleanup();
      return;
    }

    if (msg.type !== "ask") return;
    if (activeId || typeof msg.id !== "string" || typeof msg.text !== "string" || msg.text.length > MAX_PROMPT_LEN) {
      failDone(msg.id ?? "");
      return;
    }

    activeId = msg.id;
    const text = msg.text;
    const id = msg.id;

    pickMuseTab()
      .then((tab) => {
        if (closed) return;
        if (!tab || typeof tab.id !== "number") {
          failDone(id);
          return;
        }
        try {
          tabPort = chrome.tabs.connect(tab.id, { name: "muse-tab-v3" });
        } catch {
          failDone(id);
          return;
        }

        tabPort.onMessage.addListener((reply) => {
          if (closed || !reply || typeof reply !== "object") return;
          if (reply.type === "delta" || reply.type === "done") {
            try {
              studioPort.postMessage(reply);
            } catch {}
            if (reply.type === "done") {
              cleanup();
              try {
                studioPort.disconnect();
              } catch {}
            }
          }
        });

        tabPort.onDisconnect.addListener(() => {
          if (!closed) {
            failDone(id);
          }
        });

        tabPort.postMessage({ type: "ask", id, text });
      })
      .catch(() => {
        failDone(id);
      });
  });
});
