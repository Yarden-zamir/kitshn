# Native v3 kinds for imported v2 cards

Files: packages/edge/src/v3/migrate/{import,diff}.ts, kernel/{do,agent-compat}.ts, test/v3-{migrate,e2e}.test.ts.

1. import.ts: `site.compose` -> `compose-app`, `site.worker` -> `cf-app` (with a deploy script), faces on every body.
2. import.ts + diff.ts: Compose and Worker shares keep the circle level (no v2 `view` clamp).
3. `upgradeImportedV2` (meta `v3_native_upgrade_v1`) in `startStorage`; v3 edits win.
4. agent-compat.ts: `compose-app` Compose logs; shared deploy script read.
5. Tests, `pnpm run check`, `build:v3`.
