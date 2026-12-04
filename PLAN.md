# Plan: per-plugin exposure buckets, multi-zone (`KITSHN_ZONES`) and DNS/Access adoption

## Steps
- [ ] Add optional `plugin` bucket to `exposures` message (`packages/daemon/src/v3/protocol.ts`, `plugin.ts`, `connect.ts`); keep external plugin buckets intact on disconnect/reboot.
- [ ] Scope `daemon-exposures` by `(placeId, plugin)` on Worker (`packages/edge/src/v3/kernel/hosts.ts`, `connect.ts`), keeping rolling-upgrade compatibility with legacy flat reports.
- [ ] Wire `KITSHN_ZONES` (`v3/worker.ts`, `v3/kernel/cloudflare.ts`, `v3/kernel/connect.ts`, `v3/kernel/hosts.ts`) and expose extra valid card hostnames on the card's reported tunnel service (for `onion-climbers.com`).
- [ ] Adopt any `kitshn ` Access app by domain (`reconcile/engine.ts`) and adopt existing `kitshn` DNS records on `81053` (`reconcile/client.ts`).
- [ ] Add unit + integration tests and run `pnpm run check`.
- [ ] Delete `PLAN.md` and prepare PR for review/merge.
