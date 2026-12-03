# kitshn v2 → v3 Migration Guide

This document records how a live kitshn 2 installation migrates in-place to kitshn v3, what changes for users and machines, and how to verify or recover.

---

## 1. What runs automatically at cutover

When the v3 Worker (`packages/edge/src/v3/worker.ts`, exporting `ProductionKitshnV3 as Kitshn`) boots on the live `Kitshn` SQLite Durable Object:

1. **In-place atomic migration (`importV2`):** Before `migrateV3` runs, if `meta.v3_schema_version` is absent and the legacy v2 `resources` table exists, `importV2(ctx.storage, now)` runs inside one SQLite transaction:
   - Renames clashing v2 tables (`jobs` → `v2_jobs`) and keeps `meta` shared.
   - Creates all 14 v3 relational tables (`rooms`, `cards`, `members`, `member_edges`, `wires`, `ui_layout`, `changes`, `jobs`, `asks`, `cf_objects`, `values`, `plugin_kv`, `blobs`, `meta`) with foreign keys, depth ≤ 1 triggers, cycle checks, and the `wires(ends_at)` index.
   - Converts v2 Circles → Rooms, `Everyone` → `public: boolean` (view-only), Actors → leaf/set Members, Machines → `place` cards + leaf Members, Repos → lower-case `repo` leaf Members, and card/circle positions → `ui_layout`. A v2 database with the `memberships` table (kitshn 2 Migration 50) places each card in the circles of its membership, not of its position.
   - **Adopts existing Cloudflare Access App IDs & AUD tags** into `cf_objects` so tunnel ingress stays alive without recreating Access apps.
   - **Preserves secrets & operational state:** VAPID keys (`push_vapid_jwk`), pass keys, sealed GitHub tokens, push subscriptions (carried into `plugin_kv` under `push`), and v2 pause state (`keep-public` → `pause`, `lockdown` → `lockdown`).
   - Validates the resulting graph with `@kitshn/core`'s `buildGraph` and `checkK105`. Any failure rolls back the entire transaction cleanly.
2. **Idempotence:** On every subsequent wake, `v3_schema_version` is already set, so `importV2` is skipped.

---

## 2. Known behavior changes (fail-closed)

| v2 concept | v3 behavior | Impact |
| --- | --- | --- |
| Machine (`place`) Access policies | Machines do not get Cloudflare Access web-login policies; they use `/connect` and Path A daemon link proxy. | Machines lose direct Access web login (expected). |
| Per-effect `chip-rights` (`reads`, `maintains`, `creates`, `shares`, …) | Replaced by 3 levels (`view`, `use`, `control`) + optional `ops[]` and `asks` Wires. | Re-add scoped `ops`/`asks` Wires on any agent that should ask before acting. |
| `ownerControl` flag on provider cards | Replaced by a normal `control` Wire for the `Owner` set. | None for owners; visible in the Access Matrix. |
| `All must match` circles, domain/IP rules, label-conditioned actors | Not carried over (fail closed). | Re-express with explicit Member sets if needed. |
| Adopted Access apps on first reconciler run | Old v2 circle policies are dropped when `KITSHN_V3_RECONCILE=1` runs. | Visitors sign in once after cutover. |

---

## 3. Compatibility bridges across cutover

- **Old daemons (K-627):** The v3 Worker's `/connect` handler accepts v2 daemons (protocol 2 or unversioned), answers `accepted`, and dispatches one `update` job pointing to `KITSHN_VERSION` so offline laptops and Windows machines self-update cleanly without stranding.
- **Published R2 sites & files:** Non-admin hostnames serve v3 `file`/`site` cards (`files/<cardId>/...`) and v2 pages and files at their `pages.<zone>` and `files.<zone>` addresses (`pages/<id>.html`, `files/<id>/<name>`). A public card answers anyone, except in lockdown. A private card answers only while the Pause mode is off, and only to a person whom a Wire with no `ops` and no `asks` gives the card. The Worker reads the person from an Access token (header or cookie) of the v2 content login apps (`PAGES_LOGIN_AUD`, `FILES_LOGIN_AUD`; the `*_PASSKEY_AUD` apps prove a passkey), the admin app, or, on a card host, an app in `cf_objects`. A login from before "Sign out everywhere" counts as anonymous. Anything else answers 403 (fails closed). v3 has no `/login` step route yet, so a visitor needs an Access session from the login app.
- **Passkey Access app:** `ACCESS_PASSKEY_AUD` automatically falls back to the existing live `ACCESS_FRESH_AUD` binding.
- **GitHub Actions workflows:** Pin app repos' shared workflow ref off `@main` before changing workflow inputs.

---

## 4. Environment variables & secrets

| Variable | Required? | Notes |
| --- | --- | --- |
| `KITSHN_HOST`, `KITSHN_ZONE`, `KITSHN_VERSION` | Yes | Already set on live Worker. |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_ADMIN_AUD`, `ACCESS_CONNECT_AUD` | Yes | Already set on live Worker. |
| `ACCESS_PASSKEY_AUD` | Optional | Falls back to existing `ACCESS_FRESH_AUD`. |
| `KITSHN_STORES_KEY` | Optional (32+ chars) | Master key for AES-256-GCM `secret-store` cards. Without it, `stores` plugin stays off (fail closed). |
| `KITSHN_V3_RECONCILE` | Optional (`"1"`) | Enables the single Cloudflare reconciler. Keep unset during initial smoke check, then set to `"1"`. |
| `KITSHN_BACKUP_KEY`, `CLOUDFLARE_API_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_KEY`, `DEPLOY_OWNER_IDS`, `OWNER_EMAILS` | Existing | Preserved from v2 Worker. |

---

## 5. Cutover & recovery procedure

### Build & deploy
1. Build the v3 Worker + UI release bundle:
   ```bash
   pnpm --filter @kitshn/edge run build:v3
   ```
   Produces `packages/edge/dist/kitshn-v3-edge.tar.gz` (`worker.js`, `@kitshn/ui/dist` assets, `join`, `join.ps1`, `install`, `offline.html`, `assets.json`, `version`).
2. Build v3 daemon binaries (for K-627 self-update):
   ```bash
   node packages/daemon/scripts/build.ts --v3
   ```
3. Upload `kitshn-v3-edge.tar.gz` via the bootstrap (`KITSHN_BUNDLE=packages/edge/dist/kitshn-v3-edge.tar.gz`) or Cloudflare Workers API.
4. Verify live:
   - Open `https://<KITSHN_HOST>/` (Rooms map loads from `/api/state`, live WS connects).
   - Open `https://<KITSHN_HOST>/ask/<id>` on mobile.
   - Verify an existing published R2 site still serves `200 OK`.
   - Confirm all machines reconnect on `/connect` and self-update to v3.
   - Enable `KITSHN_V3_RECONCILE=1` and verify Access policies reconcile cleanly.

### Recovery
- **Immediate rollback:** Restore the Durable Object to a point before the cutover with Point-in-Time Recovery (PITR, 30 days), then redeploy the last v2 `kitshn-edge.tar.gz` bundle. A v2 bundle alone is not enough: `importV2` renames the v2 `jobs` table to `v2_jobs`, and v2 code then reads the v3 `jobs` table. The daily R2 `state/<date>.json.gz` export (K-1821) is the second fallback.
