import { defineApps, site } from "kitshn";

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
  }),
});
