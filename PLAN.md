# Plan: fix #348 reconciler wipes compose/site tunnel ingress

1. Daemon v3: report v2 `sites.json` entries (compose apps and live/dev sites) as tunnel exposures with their card ids.
2. Plan: K-1623 per-path rules, `originRequest.access` checks, `httpHostHeader` for dev sites.
3. Plan/engine: never drop an applied ingress rule of a placed `compose-app`/`site.compose`/`site.live` card that no exposure reports; hold a tunnel when its applied rules are unknown.
4. Tests: daemon legacy sites, plan ingress, guard, kernel e2e.
