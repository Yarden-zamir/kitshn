import { defineApp, site } from "kitshn";

export default defineApp(
  site({
    output: "site",
    hostname: true,
    suggest: { room: "Everyone" },
    previews: true,
    kv: true,
    collections: { photos: { indexes: ["user"] } },
    uploads: {
      enabled: true,
      maxBytes: 100 * 1024 * 1024,
      maxTotalBytes: 1024 * 1024 * 1024,
      delete: "author | control",
    },
  }),
);
