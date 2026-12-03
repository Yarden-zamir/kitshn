# kitshn v2 → v3 Migration Guide

This document records how a live kitshn 2 installation migrates in-place to kitshn v3, what changes for users and machines, and how to verify or recover.

---

## 1. What runs automatically at cutover

When the v3 Worker (`packages/edge/src/v3/worker.ts`, exporting `ProductionKitshnV3 as Kitshn`) boots on the live `Kitshn` SQLite Durable Object:

1. **In-place atomic migration (`importV2`):** Before `migrateV3` runs, if `meta.v3_schema_version` is absent and the legacy v2 `resources` table exists, `importV2(ctx.storage, now)` runs inside one SQLite transaction:
   - Renames clashing v2 tables (`jobs` → `v2_jobs`) and keeps `meta` shared.
   - Creates all 14 v3 relational tables (`rooms`, `cards`, `members`, `member_edges`, `wires`, `ui_layout`, `changes`, `jobs`, `asks`, `cf_objects`, `values`, `plugin_kv`, `blobs`, `meta`) with foreign keys, depth ≤ 1 triggers, cycle checks, and the `wires(ends_at)` index.
   - Converts v2 Circles → Rooms, `Everyone` → `public: boolean` (view-only), Actors → leaf/set Members, Machines → `place` cards + leaf Members, Repos → lower-case `repo` leaf Members, and card/circle positions → `ui_layout`. A v2 database with the `memberships` table (kitshn 2 Migration 50) places each card in the circles of its membership, not of its position.
   - Gives each card native v3 kinds and a face (`title`, `name`, `status`, `address`) on its body: `site.compose` → `compose-app` (with `project`), `site.worker` with a deployed script → `cf-app` (with `script` and empty `hostnames`, so the reconciler leaves the v2 Worker routes alone). `site.static` stays `site.static`, because its address goes to its own origin, not to R2.
   - **Adopts existing Cloudflare Access App IDs & AUD tags** into `cf_objects` so tunnel ingress stays alive without recreating Access apps.
   - Keeps the v2 `tunnel_objects` rows. The reconciler copies a rule from them for each hostname of a placed card that no daemon reports (#348).
   - **Preserves secrets & operational state:** VAPID keys (`push_vapid_jwk`), pass keys, sealed GitHub tokens, push subscriptions (carried into `plugin_kv` under `push`), and v2 pause state (`keep-public` → `pause`, `lockdown` → `lockdown`).
   - Validates the resulting graph with `@kitshn/core`'s `buildGraph` and `checkK105`. Any failure rolls back the entire transaction cleanly.
2. **Idempotence:** On every subsequent wake, `v3_schema_version` is already set, so `importV2` is skipped.
3. **Native upgrade of an older import (`upgradeImportedV2`):** A store that an import made before native kinds (`meta.v3_imported_from_v2` set, `meta.v3_native_upgrade_v1` absent) plans the import again from the v2 tables that the import kept, in one transaction. A row that a v3 change touched stays as it is. A failure rolls back, logs `v3-native-upgrade-failed`, and the object serves the older import; the next start tries again.

---

## 2. Known behavior changes (fail-closed)

| v2 concept | v3 behavior | Impact |
| --- | --- | --- |
| Machine (`place`) Access policies | A full Wire of a machine names its service token in the card's Access policy, as in v2 (K-107). An attested sub-identity gets no Access rule. | None. |
| Per-effect `chip-rights` (`reads`, `maintains`, `creates`, `shares`, …) | Replaced by 3 levels (`view`, `use`, `control`) + optional `ops[]` and `asks` Wires. | Re-add scoped `ops`/`asks` Wires on any agent that should ask before acting. |
| `ownerControl` flag on provider cards | Replaced by a normal `control` Wire for the `Owner` set. | None for owners; visible in the Access Matrix. |
| `site.compose` and `site.worker` shares clamped to `view` by v2 | `compose-app` and `cf-app` Wires keep the level of the circle or share setting. | Agents and Owner get `use`/`control` ops (logs, deploy) on these apps. |
| `All must match` circles, domain/IP rules, label-conditioned actors | Not carried over (fail closed). | Re-express with explicit Member sets if needed. |
| Adopted Access apps on first reconciler run | Old v2 circle policies are dropped when `KITSHN_V3_RECONCILE=1` runs. | Visitors sign in once after cutover. |

---

## 3. Compatibility bridges across cutover

- **Old daemons (K-627):** The v3 Worker's `/connect` handler accepts v2 daemons (protocol 2 or unversioned), answers `accepted`, and dispatches one `update` job per Worker release pointing to `KITSHN_VERSION` so offline laptops and Windows machines self-update cleanly without stranding. `KITSHN_V3_DAEMON_UPGRADE=0` stops these jobs.
- **v2 `/agent/*` routes (temporary):** `packages/edge/src/v3/kernel/agent-compat.ts` serves `GET /agent/state`, `GET /agent/ops` and `POST /agent/logs` (Worker logs, and Compose logs through the legacy daemon of the card's machine) in the v2 answer shapes, and answers the `state` ask of a v2 daemon socket. So `kitshn status`, `kitshn state --json` and `kitshn logs` of a v2 daemon keep working. Only a service token gets in: an agent key's token leaf, or the place leaf of a machine. It sees only what `effectiveAudience` gives that Member, a log search needs `use` with no Ask (`view` on a `site.*` card that the import kept, whose shares an older import clamped to `view`), a public card alone gives no log search, and every route answers 423 while the Pause mode is on. Other `/agent/*` routes answer 404. When the object starts, it closes each WebSocket with neither v3 tag (a v2 socket from before the cutover) with 1012, so its daemon connects again. Remove the bridge when every machine runs a v3 daemon.
- **Published R2 sites & files:** Non-admin hostnames serve v3 `file`/`site` cards (`files/<cardId>/...`) and v2 pages and files at their `pages.<zone>` and `files.<zone>` addresses (`pages/<id>.html`, `files/<id>/<name>`). A public card answers anyone, except in lockdown. A private card answers only while the Pause mode is off, and only to a person whom a Wire with no `ops` and no `asks` gives the card. The Worker reads the person from an Access token (header or cookie) of the v2 content login apps (`PAGES_LOGIN_AUD`, `FILES_LOGIN_AUD`; the `*_PASSKEY_AUD` apps prove a passkey), the admin app, or, on a card host, an app in `cf_objects`. A login from before "Sign out everywhere" counts as anonymous. An answer of a private card carries `cache-control: private, no-store`. Anything else answers 403 (fails closed). v3 has no `/login` step route yet, so a visitor needs an Access session from the login app.
- **Passkey Access app:** `ACCESS_PASSKEY_AUD` automatically falls back to the existing live `ACCESS_FRESH_AUD` binding.
- **GitHub Actions workflows:** Pin app repos' shared workflow ref off `@main` before changing workflow inputs.
- **Unattested `kitshn logs` bridge (`packages/daemon/src/v3/logs-bridge.ts`, temporary):** Until external tools like T3 Code inject `KITSHN_ATTEST_FILE` into agent shells, `kitshn logs` falls back to local credentials strictly for `/op/compose.logs` and `/op/compose.logs_live` — using `machine.json` on same-user machines (Mac, Oracle VPS) or unattested `forward` over `/run/kitshn-plugins/plugins.sock` on split-user machines (VPS `t3` user). All other ops still require `KITSHN_ATTEST`, `KITSHN_TOKEN`, or `--as-machine`. Remove `logs-bridge.ts` once T3 Code sets `KITSHN_ATTEST_FILE`.
- **Pre-existing `sites.json` exposures (`packages/daemon/src/v3/legacy-sites.ts`):** Daemon v3 reads v2 `<data>/sites.json` on boot (and every 15s) and reports each existing Compose app (`<project>`) and live site (`live-<machine>-<name>`) as a tunnel exposure so pre-existing v2 apps stay routed without redeployment.

---

## 4. Environment variables & secrets

| Variable | Required? | Notes |
| --- | --- | --- |
| `KITSHN_HOST`, `KITSHN_ZONE`, `KITSHN_VERSION` | Yes | Already set on live Worker. |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_ADMIN_AUD`, `ACCESS_CONNECT_AUD` | Yes | Already set on live Worker. |
| `ACCESS_PASSKEY_AUD` | Optional | Falls back to existing `ACCESS_FRESH_AUD`. |
| `KITSHN_STORES_KEY` | Optional (32+ chars) | Master key for AES-256-GCM `secret-store` cards. Without it, `stores` plugin stays off (fail closed). A shorter key fails each `stores` op. |
| `KITSHN_V3_DAEMON_UPGRADE` | Optional (`"0"`) | `"0"` keeps v2 daemons on their release: the Worker sends them no K-627 `update` job. Any other value or no value updates them. |
| `KITSHN_V3_RECONCILE` | Optional (`"1"`) | Enables the single Cloudflare reconciler. It also needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID`. Keep unset during initial smoke check, then set to `"1"`. |
| `KITSHN_BACKUP_KEY`, `CLOUDFLARE_API_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_KEY`, `DEPLOY_OWNER_IDS`, `OWNER_EMAILS` | Existing | Preserved from v2 Worker. |

---

## 5. Live cutover & post-cutover runbook

### What the merge of `v3` into `main` ships
The `release` job of `.github/workflows/edge.yml` publishes `edge-<version>` (the first 12 hex digits of the commit) and updates the rolling `edge` release. The release names stay the v2 names, so `install`, `join` and the v2 daemon update find the v3 files:

| Asset | Content |
| --- | --- |
| `kitshn-edge.tar.gz` | The v3 Worker + UI bundle (`build:v3`, `kitshn-v3-edge.tar.gz` in the build). |
| `kitshn-<os>-<cpu>.gz`, `kitshn-windows-x64.exe.gz` | The v3 daemons (`node scripts/build.ts --v3` in `packages/daemon`). |
| `kitshn.mjs`, `kitshn.tgz` | The v3 CLI (`node scripts/build.ts --v3` in `packages/kitshn`). |
| `kitshn-install.sh`, `SHA256SUMS` | The bootstrap of this release, and the hashes of all assets. |

### Preconditions
1. Pin the shared deploy workflow of each app repo off `@main` (section 3).
2. Confirm that the daily R2 `state/<date>.json.gz` export (K-1821) of today exists.
3. Write down the current release (`curl https://<KITSHN_HOST>/join/version`). Rollback needs it.

### Deploy the v3 Worker
1. Merge `v3` into `main`. Wait until the `release` job publishes `edge-<version>`.
2. Run the bootstrap of that release on a machine with the account API token:
   ```bash
   curl -fsSL https://github.com/Yarden-zamir/kitshn/releases/download/edge-<version>/kitshn-install.sh | \
     CLOUDFLARE_API_TOKEN=... KITSHN_HOST=<KITSHN_HOST> KITSHN_OWNER_EMAILS=<owner emails> \
     KITSHN_BUNDLE=https://github.com/Yarden-zamir/kitshn/releases/download/edge-<version>/kitshn-edge.tar.gz sh
   ```
   The bootstrap keeps the script name `kitshn`, the `KITSHN` binding of the class `Kitshn` and every `secret_text` binding. It sets `KITSHN_VERSION` to `<version>`.
   > **Local bundle trap:** When deploying from a local checkout instead of a GitHub Release, always build with `pnpm --filter @kitshn/ui build && pnpm --filter @kitshn/edge run build:v3` and pass `KITSHN_BUNDLE=packages/edge/dist/kitshn-v3-edge.tar.gz`. `packages/edge/dist/kitshn-edge.tar.gz` from `pnpm --filter @kitshn/edge run build` is the **v2** bundle and fails against a migrated v3 Durable Object (`SQLITE_ERROR: no such column: machine_id`).
3. On its first start, the live Durable Object upgrades in place (section 1): `importV2` runs in one transaction. It renames each v2 table whose name a v3 table takes to `v2_<name>` (`jobs` → `v2_jobs`), keeps the other v2 tables, runs `migrateV3` and writes the v3 rows. A failed import rolls back and the Durable Object does not start. The Worker logs one `v3-import` event with the counts of rooms, cards, members, wires, adopted Access objects and unmapped v2 entries.

### Staged cutover order (learned from live migration)
Keep `KITSHN_V3_RECONCILE=0` and `KITSHN_V3_DAEMON_UPGRADE=0` (as `secret_text`) until the Worker and all online daemons are upgraded and verified:
1. Deploy the v3 Worker bundle first. Verify `/op/state.read` and the UI load cleanly.
2. Upgrade every online daemon to the matching v3 release (`kitshn-<os>-<cpu>.gz` from `edge-<version>`, or `KITSHN_SHA=<sha> node packages/daemon/scripts/build.ts --v3 <target>`). Note: bare plugin calls use `machine.key`-signed `X-Kitshn-Plugin` headers, so Worker and daemons must be upgraded together.
   - **Check the real running binary path first** (`ps -ef | grep "[k]itshn run"` or the launchd plist). Daemons often run from `~/.local/bin/kitshn`, not `/usr/local/bin/kitshn`. On split-user Linux machines (e.g. daemon user `kitshn`, agent user `t3`), update both `/home/kitshn/.local/bin/kitshn` and `/home/t3/.local/bin/kitshn` (plus `/usr/local/bin/kitshn`).
   - **macOS (`launchd`) reload trap:** After atomically swapping the binary, run `launchctl bootout gui/$(id -u)/com.kitshn.daemon && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.kitshn.daemon.plist`. A plain `kickstart -k` can exit `78: EX_CONFIG` because macOS caches the old binary's LWCR.
   - **Linux user systemd restart as root:** Run `KID=$(id -u kitshn); sudo -u kitshn XDG_RUNTIME_DIR=/run/user/$KID DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$KID/bus systemctl --user restart kitshn`.
   - **Split-user Unix sockets:** Put both the daemon user and external plugin user in one group (e.g. `kitshn-plugins`) and place `plugins.sock` + `link.sock` (`0660`) in a group-writable directory such as `/run/kitshn-plugins/`.
3. Verify all online machines reconnect on `protocol: "v3"` with their expected built-in and external plugins registered (`POST /op/state.read` → `places`).
4. **External plugins moving from v2 `p-*` cards to native v3 cards (e.g. `t3-app`):**
   - Copy all Wires from the superseded v2 `p-*` card onto the new v3 card.
   - If cross-machine agent calls (`exec` / peer MCP) are used, add each machine's attested plugin group (e.g. `<machine>/t3:agents`) to `circle:agents`.
   - **Delete the old shadowing v2 Access app** (e.g. `kitshn T3 on <machine>` on `t3-<machine>.<zone>/*`) and the superseded `p-*` card. A v2 wildcard `/*` Access app shadows the v3 bare-host Access app (`kitshn t3-<machine>.<zone>`) and causes `401` JWT audience mismatches.
   - **Coexisting with non-kitshn OAuth/MCP bypass apps:** A Cloudflare Access Bypass app on a path (such as `/mcp`) strips `Cf-Access-Jwt-Assertion` on that path, breaking peer Access JWT auth. Expose a second hostname on the same card (e.g. `t3-<machine>-mcp.<zone>`) for the bypass paths and pin `body.address` to the primary hostname (`t3-<machine>.<zone>`).
5. Only after all online daemons are on v3 and reporting exposures, flip `KITSHN_V3_RECONCILE=1` (`secret_text`), then immediately verify every tunnel's rule count, Access apps, and live HTTP 200/302 responses.
6. Once satisfied with the release, flip `KITSHN_V3_DAEMON_UPGRADE=1` (or remove the `"0"` override) so offline machines (e.g. Windows) auto-upgrade via K-627 on their next connect.

### Reconciler safety & recovery
- **Anti-wipe guards:** The v3 reconciler preserves tunnel ingress, DNS, and Access apps for every placed card with a validated in-zone hostname when no daemon reports it yet, holds the tunnel (and its DNS) if any missing placed hostname has no known rule or if a plan would drop all routes of a machine that still holds placed cards, and adopts pre-existing `kitshn <hostname>` Access apps from the 10-minute Access app list cache.
- **Emergency stop:** If a tunnel or Access app ever looks wrong, set `KITSHN_V3_RECONCILE=0` (`secret_text`) first so the reconciler stops fighting manual repairs, then inspect `POST /op/diagnostics.read` on the affected card and restore tunnel ingress via Cloudflare API before re-enabling.

### Worker variables and secrets
Section 4 lists the variables. Set the new ones (`KITSHN_STORES_KEY`, `KITSHN_V3_RECONCILE`, optionally `ACCESS_PASSKEY_AUD`) as Worker secrets (`secret_text`): a later bootstrap run keeps secrets but replaces every `plain_text` binding. Set a secret with the same API call that the bootstrap uses:
```bash
curl -fsS -X PUT "https://api.cloudflare.com/client/v4/accounts/<account id>/workers/scripts/kitshn/secrets" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  --data '{"name":"KITSHN_V3_RECONCILE","text":"1","type":"secret_text"}'
```

### Daemon auto-upgrade (K-627 bridge)
1. A v2 daemon connects to `/connect` and reports its version. The v3 Worker answers `accepted` and sends one `update` job to `KITSHN_VERSION`, unless `KITSHN_V3_DAEMON_UPGRADE` is `"0"`.
2. The v2 daemon downloads `kitshn-<os>-<cpu>.gz` of `edge-<version>`, checks it against `SHA256SUMS`, keeps the previous binary and restarts.
3. The v3 daemon confirms the update when it reaches kitshn again. If it does not reach kitshn within 5 minutes, the previous daemon comes back (K-629).
4. A daemon that is offline at the cutover gets its `update` job on its next connection. The Worker sends one `update` job per connection and release, so a failed update retries on the next reconnect, and a new Worker release updates a socket that stayed open across the deploy.

### Verify
1. `curl https://<KITSHN_HOST>/join/version` and `curl https://<KITSHN_HOST>/deploy/version` answer `<version>`. The join scripts read the first, and the app repo deploy workflow reads the second.
2. Open `https://<KITSHN_HOST>/`. The Rooms map loads from `/api/state` and the live WebSocket connects.
3. Open `https://<KITSHN_HOST>/ask/<askId>` on a phone.
4. Check that a public published R2 site and file still answer `200`.
5. Check that each machine reconnects and reports `<version>`. Watch the Worker logs for `v3 legacy update of <placeId>: failed`.
6. Set `KITSHN_V3_RECONCILE=1`. Check that the reconciler run ends without errors and that a visitor of a room still signs in.

### Rollback
1. Restore the Durable Object to a time before the cutover with Point-in-Time Recovery (PITR, 30 days).
2. Run the bootstrap of the previous release (step 3 of the preconditions) with its `kitshn-install.sh` and `kitshn-edge.tar.gz`.
3. A v2 bundle alone is not enough: `importV2` renamed the v2 `jobs` table to `v2_jobs`, and v2 code then reads the v3 `jobs` table.
4. The daily R2 `state/<date>.json.gz` export (K-1821) is the second fallback.
5. Daemons that already run v3 speak protocol 3. Check that each machine connects to the v2 Worker again, and join a machine again if it does not.
