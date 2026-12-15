import { readAssistant } from "@turbostart/core";
import { createRoot } from "react-dom/client";
import Everyday from "./Everyday.tsx";

const root = document.getElementById("root");
const backup = document.getElementById("assistant-backup");
if (root) {
  const snapshot = backup?.textContent && readAssistant(JSON.parse(backup.textContent));
  if (backup && !snapshot)
    root.textContent = "This copy is damaged. Download your assistant again.";
  else
    createRoot(root).render(
      <Everyday
        portable
        snapshot={
          snapshot
            ? { state: snapshot, key: "turbostart.snapshot." + backup?.dataset.id }
            : undefined
        }
      />,
    );
}
