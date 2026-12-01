# WP2.2 Single Cloudflare reconciler (plan, deleted before the final commit)

Owned files: `packages/edge/src/v3/reconcile/**` only.

1. `plan.ts`: Graph + exposures + now → deterministic `DesiredCfObject[]` (dns, tunnel_ingress, worker_route, access_policy, access_app) through `compileAccess()`; `session_duration` cap for timed Wires.
2. `engine.ts`: `CfApiClient` + `CfObjectStore` interfaces, diff desired vs applied, adopt v2 Access apps (id + AUD), dependency order (K-410), backoff in `retry_at`, `kitshn ` name guard, K-409 `revokeSessionsForExpiredWires`.
3. `client.ts`: the real `CfApiClient` on the Cloudflare REST API; `sqlCfObjectStore` adapter.
4. Tests with a recording fake client.
5. `pnpm run check` green, PR ready.
