# WP4.5C plan (deleted before the final commit)

Owned: `packages/ui/**`, `job.updated` fields in `packages/edge/src/v3/kernel/{events,op}.ts` + `packages/edge/test/v3-kernel.test.ts`, and one `admin` flag in `/api/state` (`kernel/state.ts`).

1. `job.updated` carries `cardId`, `kind`, `progress`; `/api/state` carries `admin`.
2. `/ask/<askId>` reads the enriched `askView` only (no `/api/state`).
3. Layout writes only for an admin.
4. Big Red Button: Pause / Lockdown / Resume dialog + PAUSED / LOCKDOWN banner.
5. Panels source (HTTP + demo) and panels: History, Backups, Machines (+ join), Library, Ports & Repos, Settings (push, notifications, sign out everywhere).
6. Topbar menu + `⌘K` entries.
7. Tests, light + dark screenshots, `pnpm run check`, UI build.
