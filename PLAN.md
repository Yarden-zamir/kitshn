# Active Sites slice 2: SiteDO, split auth, KV/state, live WebSocket, agent KV ops

Files (packages/edge only):
- src/v3/shared/active-site.ts: ActiveSiteBackend contract, config schema, key/value checks, merge patch
- src/v3/site/do.ts: SiteDO (SQLite kv, hibernatable live socket, presence)
- src/v3/site/router.ts: /_kitshn/* routing, CSRF, pause, /me, /login
- src/v3/plugins/site.ts: site.configure, site.kv_get/set/patch/delete
- src/v3/plugins/files.ts: reject uploads under _kitshn/
- src/v3/reconcile/plan.ts: split view/use Access apps
- src/v3/worker.ts, kernel/do.ts: wiring
- wrangler.v3.jsonc, vitest.config.ts, public/install: SITE_DO binding + v2 migration
- tests: plan.test.ts, files.test.ts, test/v3-active-site.test.ts
