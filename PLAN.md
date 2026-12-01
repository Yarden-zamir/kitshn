# WP5.2A plan (deleted before the final commit)

Files owned: `packages/edge/src/v3/worker.ts`, `packages/edge/src/v3/kernel/connect.ts`,
`packages/edge/src/v3/kernel/{do,router,state}.ts`, `packages/edge/wrangler.v3.jsonc`,
`packages/edge/test/v3-e2e.test.ts`, its vitest project, `dev:v3` in `packages/edge/package.json`.

1. `kernel/connect.ts`: `/connect` handshake (v3 `3.0.0` and the legacy update path, K-627), grant push, machine op
   forwarding (call and stream) over the daemon socket.
2. `kernel/do.ts` + `router.ts`: `/connect` route, `/asks/:askId` alias, machine ops through `runOp` (rule, Ask,
   pause, jobs), grant push on each graph change, tab sockets apart from daemon sockets.
3. `kernel/state.ts`: per-viewer `/api/state` filter with `effectiveAudience`.
4. `worker.ts` + `wrangler.v3.jsonc` + `dev:v3`: `ProductionKitshnV3`, env plugins, Cloudflare gate, localhost
   `DEV_IDENTITY` and `DEV_DEMO=1`.
5. `test/v3-e2e.test.ts`: demo seed, state filter, Ask alias, `/connect` (v3 and legacy), op forwarding.
