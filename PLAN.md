# Events PR B of 3: daemon runners, offline triggers, recipe callbacks, vault keychain cache

Deleted before the last commit.

## Contracts (commit 1)

- `packages/core/src/event-ops.ts`: spec fields `offline`, `secrets`, `notify`, `recipe`; `OfflineTriggerSchema`; ops `deliveries.credentials`, `deliveries.report`; claim output `credentials`.
- `packages/core/src/capabilities.ts`: `values_meta.offlineCacheTtl`, `offlineCacheTtlMs`.
- `packages/daemon/src/v3/protocol.ts`: protocol 4.3, `speaksEvents`, Worker messages `events` and `deliveries.wake`.

## Steps

- [ ] Edge: `events` push and `deliveries.wake`, edge `op` handler runner, `deliveries.credentials`, `deliveries.report`, notify pushes, recipe handler rule, `secrets.inject` cache TTL.
- [ ] Daemon: `docker` and `gpu` facts, `triggers.json`, `place.boot` / `place.login` / `place.wake`, outbox, delivery worker, command and recipe runners.
- [ ] kitshn: `subscribe(...)`, recipe validation, deploy and apply sync, vault keychain cache.
- [ ] Docs: architecture, roadmap, events internals, user docs, skill, AGENTS.md.
- [ ] `pnpm run check`, `check-app-recipes`, `next-k --check`.
