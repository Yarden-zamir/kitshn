import { cfApp, defineApps } from "kitshn";

// The kitshn site (site/), deployed as a cf-app on kitshn-site.<zone> and kitshn.com: site-worker.ts serves its static
// assets. Its previews go to the default address kitshn-site-pr-<n>.<zone>.
export default defineApps({
  site: cfApp({
    main: "site-worker.ts",
    compatibilityDate: "2026-11-01",
    assets: "site",
    hostname: ["kitshn-site", "kitshn.com"],
    previews: true,
  }),
});
