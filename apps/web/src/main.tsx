import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initTelemetry } from "./lib/telemetry.ts";
import "./styles.css";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root element");
}

const assistant = import.meta.env.MODE === "canary" && window.location.pathname === "/assistant";
if (!assistant && import.meta.env.VITE_POSTHOG_KEY) initTelemetry();
const App = assistant
  ? (await import("./assistant/Everyday.tsx")).default
  : (await import("./App.tsx")).App;
createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
