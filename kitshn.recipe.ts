import { defineApps, site, subscribe } from "kitshn";

// The kitshn site (site/), served as it is on kitshn-site.<zone> and kitshn.com. Its previews go to the default
// address kitshn-site-pr-<n>.<zone>.
export default defineApps({
  site: site({
    output: "site",
    hostname: ["kitshn-site", "kitshn.com"],
    previews: true,
    visitorChoices: true,
    // The checks of each pull request of this repository. GitHub Actions runs them when no Mac can.
    subscriptions: {
      checks: subscribe({
        on: "github.pr_synced",
        runOn: "place:os-macos",
        run: "scripts/checks.sh",
        timeout: "30m",
        concurrency: { mode: "cancel-previous", key: "pr" },
        fallback: "checks.yml",
      }),
    },
  }),
});
