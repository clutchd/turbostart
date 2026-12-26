import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  resolve:
    mode === "canary"
      ? undefined
      : {
          alias: [
            {
              find: "/src/main.tsx",
              replacement: resolve(import.meta.dirname, "src/main.prod.tsx"),
            },
          ],
        },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
}));
