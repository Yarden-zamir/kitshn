# Production cutover wiring (v3)

Files I own: `packages/edge/src/v3/worker.ts`, `packages/edge/src/v3/kernel/do.ts`, `packages/edge/src/v3/kernel/content.ts` (new),
`packages/edge/scripts/bundle-v3.ts` (new), `packages/edge/package.json`, `packages/edge/test/v3-e2e.test.ts`, `packages/edge/vitest.config.ts`.

1. DO startup: import v2 in place (`importV2`) before `migrateV3`, export `Kitshn`, `KITSHN ?? KITSHN_V3`, passkey AUD fallback.
2. Non-admin hosts: v3 `file`/`site` card hostnames and public v2 `pages.<zone>`/`files.<zone>` items from R2; else origin, offline page when down.
3. `build:v3` release bundle `dist/kitshn-v3-edge.tar.gz`.
4. workerd cutover test on one DO: v2 seed, import, `/api/state`, R2 site, `/ask/<id>`.
