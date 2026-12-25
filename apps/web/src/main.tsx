import { MotionConfig } from "motion/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/google-sans-flex";
import "./index.css";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { tryChunkReloadOnce } from "./lib/lazyWithRetry";
import { initNotifications } from "./lib/notifications";
import { installGlobalErrorHandlers } from "./lib/telemetry";

installGlobalErrorHandlers();
if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", (event) => {
    event.preventDefault();
    tryChunkReloadOnce();
  });
}
initNotifications();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      {/* Imperative animate() calls (e.g. ModalShell) still need useReducedMotion() guards. */}
      <MotionConfig reducedMotion="user">
        <ErrorBoundary>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </ErrorBoundary>
      </MotionConfig>
    </StrictMode>,
  );
}
