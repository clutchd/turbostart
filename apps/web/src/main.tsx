import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root element");
}

const everyday =
  import.meta.env.MODE === "canary" &&
  window.location.pathname === "/" &&
  !["start", "canceled", "approval"].some((key) => new URLSearchParams(location.search).has(key));
const App = everyday
  ? (await import("./assistant/Everyday.tsx")).default
  : (await import("./App.tsx")).App;
createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
