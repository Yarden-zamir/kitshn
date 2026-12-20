import { cfApp, defineApps, site } from "kitshn";

const api = cfApp({
  main: "entry.ts",
  compatibilityDate: "2026-10-20",
  hostname: true,
});

const board = site({
  output: "site",
  hostname: true,
  hooks: {
    calculate: {
      target: { kind: "app", app: api, path: "/calculate" },
      delivery: "sync",
    },
  },
});

export default defineApps({ board, api });
