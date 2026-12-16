import { defineApps, site } from "kitshn";

// The kitshn site (site/), served as it is on kitshn-site.<zone> and kitshn.com. Its previews go to the default
// address kitshn-site-pr-<n>.<zone>.
export default defineApps({
  site: site({
    output: "site",
    hostname: ["kitshn-site", "kitshn.com"],
    previews: true,
    visitorChoices: true,
  }),
});
