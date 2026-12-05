// The build of the public device invite page (`/join/device`, K-1601). Only `/join` is public in Access (K-602), so
// this page and its files live below `/join/` (`dist/join/`). It is its own build, so it shares no chunk with the map
// or the ask page, and the ask budget of bundle-guard.ts stays as it is.
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/join/",
  plugins: [react()],
  publicDir: false,
  build: {
    outDir: "dist/join",
    emptyOutDir: true,
    rolldownOptions: { input: { join: fileURLToPath(new URL("join.html", import.meta.url)) } },
  },
});
