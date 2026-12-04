import { defineApps } from "kitshn";

// The kitshn site (site/), deployed as a Workers Static Assets cf-app on both kitshn-site.<zone> and kitshn.com.
export default defineApps({
  site: {
    card: "app-kitshn-1252467602-site-prod",
    "cf-app": {
      assets: { folder: "site" },
      hostname: ["kitshn-site.yarden-zamir.com", "kitshn.com"],
    },
    previews: { hostname: "kitshn-site-pr-{pr}.yarden-zamir.com" },
  },
});
