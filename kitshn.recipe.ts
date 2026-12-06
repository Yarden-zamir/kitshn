import { cfApp, defineApps } from "kitshn";

// The kitshn site (site/), deployed as a Workers Static Assets cf-app on kitshn-site.<zone> and kitshn.com. Its
// previews go to the default address kitshn-site-pr-<n>.<zone>.
export default defineApps({
  site: cfApp({ assets: "site", hostname: ["kitshn-site", "kitshn.com"], previews: true }),
});
