---
name: kitshn-migrate-v3
description: Migrate a live kitshn 2 installation and its app repos to kitshn v3. Use when upgrading a v2 Worker, v2 daemons, v2 external plugin cards, or v2 kitshn.config.ts recipes (now kitshn.recipe.ts) and workflows to v3.
license: MIT
---

# Migrate kitshn 2 → v3

## 1. Cutover order (live Worker & daemons)

1. Set `KITSHN_V3_RECONCILE=0` and `KITSHN_V3_DAEMON_UPGRADE=0` as Worker `secret_text` bindings before uploading v3 so the reconciler does not fight un-upgraded daemons.
2. Set `KITSHN_STORES_KEY` (32+ chars, `secret_text`): the secrets and values of every card (the kitshn 2 `secret-store` cards included) and the kernel's own keys need it. The bootstrap sets `ACCESS_PASSKEY_AUD` and drops the kitshn 2 `ACCESS_FRESH_AUD`, which the Worker no longer reads.
3. Upload the v3 Worker via `packages/edge/public/install` (or push to `main`).
   - **Local bundle:** Build with `pnpm --filter @kitshn/edge run build` and pass `KITSHN_BUNDLE=packages/edge/dist/kitshn-v3-edge.tar.gz`. A kitshn 2 bundle of an old release fails on a migrated v3 Durable Object (`no such column: machine_id`).
   - First boot runs `importV2` atomically (`jobs` → `v2_jobs`, Circles → Rooms, `Everyone` → a full-level `view` Wire of the built-in `everyone` Member, preserves Access app IDs/AUDs, VAPID keys, and `tunnel_objects`).
4. Upgrade every online daemon to the matching v3 release (`kitshn-<os>-<cpu>.gz`):
   - Check the running binary path (`ps -ef | grep "[k]itshn run"`); daemons often run from `~/.local/bin/kitshn`, not `/usr/local/bin/kitshn`. Update every user copy on split-user hosts.
   - **macOS `launchd`:** Run `launchctl bootout gui/$(id -u)/com.kitshn.daemon && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.kitshn.daemon.plist`. Plain `kickstart -k` can fail with exit `78: EX_CONFIG` after a binary swap.
   - **Split-user Linux sockets:** Put daemon and external plugin users in one group (e.g. `kitshn-plugins`) with `0660` sockets in `/run/kitshn-plugins/`.
5. Migrate external plugin cards from v2 `p-*` to native v3 cards (e.g. `t3-app`):
   - Copy Wires from the old `p-*` card to the new v3 card.
   - For cross-machine agent calls, add `<machine>/<plugin>:agents` to `circle:agents`.
   - Delete the old `p-*` card and its shadowing `/*` v2 Access app (`kitshn T3 on <machine>`). A `/*` Access app shadows the v3 bare-host app and causes `401` AUD mismatches.
   - If a non-kitshn Bypass app sits on a path like `/mcp`, expose a second hostname for bypass paths and pin `address` in the config of the card's `external:<plugin>` capability to the primary hostname.
6. After all online daemons reconnect on protocol `v3`, set `KITSHN_V3_RECONCILE=1` (`secret_text`), verify tunnel ingress counts, then remove `KITSHN_V3_DAEMON_UPGRADE=0` so offline machines self-update on next connect (K-627).

## 2. Fail-closed behavior changes

- Per-effect `chip-rights`, `All must match` circles, domain/IP rules, and label-conditioned actors do not carry over. Re-add scoped `ops`/`asks` Wires or Member Sets as needed.
- First reconciler run drops legacy v2 circle policies on adopted Access apps; visitors sign in once.
- v3 serves no v2 `/agent/*` route, and a v2 daemon gets only its `update` job (K-627): `kitshn state`, `kitshn status` and `kitshn logs` of a v2 CLI fail until its machine runs daemon v3.
- Daemon v3 does not report the sites of a v2 `sites.json`. Their tunnel rules stay as kitshn 2 wrote them until a v3 deploy or `kitshn share` takes the hostname.
- `site.static` cards (imported as `external:kitshn2` with that `type`) upgrade in place to a `cf-worker` workload on their first `cfApp` deploy and adopt existing `kitshn-*` Worker routes (Cloudflare `10020`). A `cfApp` needs `main`.

## 3. App repo migration (v2 `kitshn.config.ts` to v3 `kitshn.recipe.ts`, and the workflow)

The v3 CLI reads only `kitshn.recipe.ts`: `export default defineApp(...)` or `defineApps({ key: ... })` with the constructors of `kitshn` (see `packages/kitshn/skill/SKILL.md`). Delete `kitshn.config.ts`; a repo that still has it gets an error that names the rename.

| v2 field | v3 constructor | Notes |
| --- | --- | --- |
| `compose: { path, address, runsOn }` | `compose({ file, hostname, runsOn?, port?, build? })` | Omit `card`. `hostname` accepts `string \| string[]` (max 5). |
| `site: { folder, address, build? }` | `site({ output: "<folder>", hostname, build? })` | A `site` card on `place-edge` (files in R2). `cfApp` is for custom Worker JS only. |
| `worker: { main, compatibilityDate, ... }` | `cfApp({ main, compatibilityDate, ..., hostname? })` | Keeps `kv`, `durableObjects`, `crons`, `vars`, `assets`, `compatibilityFlags`. |
| `deploy: [{ on: "push", branch, startsIn: "Everyone" }]` | `branch?`, `suggest: { room?, wires? }` | v3 has no `public` field: suggest `{ who: "everyone", level: "view" }`, or give the card an `everyone` Wire on the map. `suggest` applies only when the first deploy creates the card. |
| `deploy: [{ on: "pull_request", name: "pr-{pr}" }]` | `previews: true` or `previews: { hostname: "<name>-pr-{pr}.<zone>", suggest?, stores? }` | Requires prod card to exist first (deploy default branch once). |

- Workflow: switch `kitshn2-deploy.yml@main` → `kitshn-deploy.yml@main`. `kitshn2-deploy.yml` is gone from `main`, so an app repo that still calls it fails until it switches. Keep `permissions: { contents: read, id-token: write }`, `secrets: inherit`, and `artifact`/`artifact-path`/`artifacts` inputs.
- Wire each existing `repo:<owner/name>` leaf (`control`) to its `app-*-prod` card(s).
- For brand-new repos via `/ask/<askId>`, add `asks: circle:owner` Wires for `github:<owner>` (`ops: ["deploy.ensure_card"]`) on `room:Machines` and a target Room. A new repo leaf joins only the automated `all:repos` set by itself (no direct Wire): after its first run makes `repo:<owner>/<name>`, put it in `github:<owner>`.
- For GitHub organization PRs, list both the org ID and trusted actor user IDs in `DEPLOY_OWNER_IDS`.

## 4. Rollback & post-migration cleanup

- **Rollback:** Restore the Durable Object via 30-day PITR first (`importV2` renames `jobs` → `v2_jobs`, so a v2 bundle alone fails), then re-bootstrap the pre-cutover `edge-<version>`.
- **Emergency reconciler stop:** Set `KITSHN_V3_RECONCILE=0` (`secret_text`).
- **After all daemons and app repos move to v3:** Delete any remaining `p-*` cards.

## 5. Upgrade a v3 kitshn from card kinds to card capabilities

- The Durable Object moves every card in place on the first start of the new release: schema 9 turns each kind into capabilities, and schema 10 adds `place-edge` and turns each `file` card into a single-file `site`. Nothing to run. Daemons update themselves to the matching release (K-627).
- Recipes: a `cfApp` needs `main`; a site of static files is `site({ output, hostname })`. `file()` still deploys one file, now as a single-file site.
- `endpoint` cards are `proxy` cards: callers use `/proxy/<cardId>/<path>`, and Wire ops `endpoint.*` became `proxy.*` (`endpoint.proxy` became `proxy.call`). The loopback mesh slug stays.
- Store cards: any card holds secrets and values. A script that made a `secret-store` or `value-store` card now makes a card with `values_meta` (`card.create` with `"capabilities":{"values_meta":{}}`), and `kitshn vault` takes any card.
