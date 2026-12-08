# Track 2A: map drop engine

1. Edge: `github.resolve_repo` (github-app.ts, github.ts, tests).
2. Optional `accepts` on daemon plugin reports, forwarded by `plugins.list`.
3. Edge: `cf-app.assets_upload`, so a browser can upload static assets (api.cloudflare.com sends no CORS headers).
4. UI: `packages/ui/src/rooms/drop/` (types, normalize, tar, matchers, deploy, DropDialog, drop.css, tests).
5. `pnpm run check`, UI build (ask budget), ready PR.

Files owned: the files above only. Track 1 files stay untouched.
