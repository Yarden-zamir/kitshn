import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { defineConfig } from "vite";
import { bundleGuard } from "./bundle-guard.ts";
import { uiVersion } from "./ui-version.ts";
import { webManifest } from "./web-manifest.ts";

const page = (name: string) => fileURLToPath(new URL(name, import.meta.url));

/** The public path of the device invite page. It matches `DEVICE_JOIN_PATH` of packages/edge/src/v3/kernel/join.ts. */
const JOIN_PAGE_PATH = "/join/device";

/**
 * In dev, serves `ask.html` for `/ask/<askId>` and `join.html` for a GET of `/join/device`, as the Worker does in
 * production.
 */
function pageRoutes(): Plugin {
  return {
    name: "kitshn-page-routes",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? "";
        const query = url.indexOf("?");
        const path = query === -1 ? url : url.slice(0, query);
        const search = query === -1 ? "" : url.slice(query);
        if (path.startsWith("/ask/")) req.url = `/ask.html${search}`;
        else if (path === JOIN_PAGE_PATH && req.method === "GET") req.url = `/join.html${search}`;
        next();
      });
    },
  };
}

// React Compiler for the main app. The ask route is a small tree with nothing to memoize, and the compiler
// output costs about 2.5 KB gzip there, so it stays out (bundle-guard.ts enforces the ask budget). So do the leaf
// primitives and the hook that `/ask` renders: their parents in the map already memoize the elements that they get.
const preset = reactCompilerPreset();
const compiler = {
  ...preset,
  rolldown: {
    ...preset.rolldown,
    filter: {
      ...preset.rolldown?.filter,
      id: {
        exclude: [
          "**/src/ask/**",
          "**/src/ask-main.tsx",
          "**/src/primitives/{Button,Toast,Dot,Segmented,Tag}.tsx",
          "**/src/lib/login-prompt.tsx",
        ],
      },
    },
  },
};

/**
 * `pnpm --filter @kitshn/edge dev:v3`: the v3 Worker that serves the kernel routes in development. Set
 * `KITSHN_DEV_WORKER` when it runs on another port (`dev:v3 --port <n>`).
 */
const WORKER = process.env.KITSHN_DEV_WORKER ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react(), babel({ presets: [compiler] }), pageRoutes(), bundleGuard(), uiVersion(), webManifest()],
  appType: "mpa",
  // The kernel routes of packages/edge/src/v3/kernel/router.ts (`isKernelPath`). `/ask/<askId>` stays here.
  server: {
    proxy: {
      "/api": WORKER,
      "/op": WORKER,
      "/asks": WORKER,
      "/mcp": WORKER,
      "/ws": { target: WORKER, ws: true },
      // The Worker proxy of a Session (`SESSION_PATH` of `@kitshn/core`).
      "/session": { target: WORKER, ws: true },
    },
  },
  build: {
    rolldownOptions: {
      input: { index: page("index.html"), ask: page("ask.html") },
      // `vendor` holds the packages and the runtime modules of Vite itself (`\0vite/preload-helper.js`,
      // `\0vite/modulepreload-polyfill.js`): none of them is route-own code (bundle-guard.ts).
      output: {
        codeSplitting: {
          groups: [
            { name: "vendor", test: /node_modules|^\0vite\// },
            // Keep tiny modules shared by `/ask` and lazy map chunks together so `/ask` avoids extra chunk overhead.
            {
              name: "shared",
              test: /src\/(levels\.ts|lib\/op\.ts|ask\/consequences\.ts|primitives\/(cx\.ts|(Button|Icons|Tag)\.tsx))$/,
            },
          ],
        },
      },
    },
  },
});
