import { defineApps, site } from "kitshn";

export default defineApps({
  board: site({
    output: "dist",
    hostname: true,
    build: "pnpm build",
    live: true,
    collections: { notes: { shape: { fields: { text: { type: "string" } } } } },
  }),
});
