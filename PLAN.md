# PLAN: WP2.4 Wire the reconciler and the edge plugins into the KitshnV3 kernel, /api/state and the demo seed

Owner: `packages/edge/src/v3/kernel/**`, `packages/edge/src/v3/demo/**`, `packages/edge/test/v3-kernel-worker.ts`, `packages/edge/test/v3-kernel.test.ts`. Base: `v3`.

## Steps
1. Router: `preview` in the forwarded caller, `createV3Verifier` (cf-access then github), `/api/state` and `/api/layout` as kernel paths.
2. `runOp`: plugin ops through `Registry.prepare` → Pause → `evaluateRule` → Asks (K-1714, text without input) → `Registry.run`, raw body ops, `jobs` rows, output encoded with the op schema.
3. `/mcp`: plugin call ops as tools beside the kernel ops (no raw body or stream ops).
4. `KitshnV3`: plugin and Cloudflare hooks, reconcile in the single alarm after graph changes, K-409 through `revokeSessionsForExpiredWires`, retries folded into the alarm.
5. `GET /api/state`, `PUT /api/layout` (+ `layout.changed`).
6. `demo/seed.ts`: `seedDemoV3(storage, now)`.
7. workerd tests.
