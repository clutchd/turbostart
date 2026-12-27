import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.tsx";
import { initTelemetry } from "./lib/telemetry.ts";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root element");
}

if (import.meta.env.VITE_POSTHOG_KEY) initTelemetry();

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
