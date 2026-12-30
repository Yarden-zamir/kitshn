import { defineApps, site, subscribe } from "kitshn";

// The kitshn site (site/), served as it is on kitshn-site.<zone> and kitshn.com. Its previews go to the default
// address kitshn-site-pr-<n>.<zone>.
export default defineApps({
  site: site({
    output: "site",
    // The installers come from the same place as the guide, so nobody has to trust a second one. They are those of the
    // supported version, because they install it. The preview of a pull request has its own, so that you can look at them.
    build: `if [ "$GITHUB_EVENT_NAME" = pull_request ]; then
      cp packages/edge/public/install site/install.sh && cp packages/edge/public/install.ps1 site/install.ps1
    else
      release=https://github.com/Yarden-zamir/kitshn/releases/latest/download
      curl -fsSL "$release/kitshn-install.sh" -o site/install.sh && curl -fsSL "$release/kitshn-install.ps1" -o site/install.ps1
    fi`,
    hostname: ["kitshn-site", "kitshn.com"],
    previews: true,
    visitorChoices: true,
    // The checks of each pull request of this repository. edge.yml runs them for each commit too, so they need no
    // `fallback` until this check is required and edge.yml leaves them out (docs/operations/delivery.md).
    subscriptions: {
      checks: subscribe({
        on: "github.pr_synced",
        runOn: "place:os-macos",
        run: "scripts/checks.sh",
        // 20 minutes of it are for a Mac that is busy with something else (scripts/checks.sh).
        timeout: "50m",
        concurrency: { mode: "cancel-previous", key: "pr", perMachine: 1 },
        // After this long in line it ends as "Not checked".
        startTimeout: "2h",
      }),
    },
  }),
});
