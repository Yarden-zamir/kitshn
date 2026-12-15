# Bootstrap, budget and migration

The [bootstrap](../../packages/edge/public/install) sets up the Cloudflare account. The [delivery guide](../operations/delivery.md) covers release verification.

## Bootstrap

- **K-1201** Run `curl -fsSL https://github.com/Yarden-zamir/kitshn/releases/download/edge/kitshn-install.sh | sh -s -- --interactive` in a terminal. The installer reads a domain and owner email, hides token entry and asks before changing the account. It uses `kitshn.<domain>` for the map. Automation omits `--interactive` and supplies `CLOUDFLARE_API_TOKEN`, `KITSHN_HOST` and `KITSHN_OWNER_EMAILS`. The `/install` path needs no login.
- **K-1202** The owner makes an account API token through a link with every permission filled in. The link names each permission group by its id, because a user token link accepts only short keys, and Config Rules, Tunnel and Service Tokens have none. `TOKEN_LINK` in `packages/edge/public/install` is the one copy of that list. A user token of an older install keeps working: `/user/tokens/verify` answers an account token with error 1000, so the script then verifies it at `/accounts/{id}/tokens/verify`. On a 403, the script names the missing permission and the link. A 5xx or error 10013 gets one more try for a call that is safe to repeat. The asset upload, which Cloudflare refuses for minutes at a time, gets two more tries, after 5 s and 15 s.
- **K-1203** Setup needs `sh`, `curl`, `jq`, `tar` and `base64`. Guided setup also needs a terminal and `stty` to hide token entry. The script uploads the Worker bundle through the Workers API and uses direct upload for static assets. It does not use Wrangler.
- **K-1204** The script creates, or reuses: the Worker with its Durable Object, the R2 bucket, the Worker secrets, the Access applications of the admin host and of its paths (`/install`, `/join`, `/deploy`, `/connect`, `/agent`, `/device`, `/op/passkey`), the login applications of pages and files (K-1004), the policy `kitshn fresh passkey` (K-1723), the One-time PIN and GitHub login methods, seat expiration (K-111) and the login pages (K-1130). The script is the list of what it makes.
- **K-1205** A second run reuses existing resources and reports changes. It uploads the Worker again from the selected bundle, which defaults to the current edge release. Rerunning setup does not transfer ownership. Before reusing a passkey audience on either host during a move, the installer checks that the application uses only the kitshn fresh passkey policy. Both sessions must be 10 minutes, and MFA must use biometrics or security keys. Guided setup checks again after confirmation, before the first write.
- **K-1206** At the end, the script prints the admin address and where the owner registers the first passkey: the Access App Launcher.
- **K-1207** The bootstrap reads the account's Zero Trust organization. If none exists, it stops and links to the dashboard. Choose a team name and the free plan there. Then repeat the bootstrap.
- **K-1208** The admin and the map live on one admin host, `KITSHN_HOST`, for example `kitshn.<zone>`. kitshn 2 began on `kit.<zone>`, and K-1209 is the move.
- **K-1209** The move from `kit.<zone>` to `kitshn.<zone>` has no redirect, and `kit.<zone>` stops fully. Everything that names the old host changes, and `scripts/host-move-check.ts` proves that no link remains before the old host goes. The steps are in [host-move.md](../operations/host-move.md). During the move, the binding `KITSHN_OLD_HOST` names the old host: the challenge accepts a signature for either host (K-1704), each `ACCESS_*_AUD` lists the tags of both hosts, and a GitHub OIDC token may name either host as its audience, so no daemon, admin session or app repo deploy drops. `KITSHN_OLD_HOST=none` ends the move. Passkeys survive the move, because they belong to the Access team domain.

## Free plan budget

The [free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/) applies to the account. Compare total daily reads and writes across the control plane and Site databases. Include index writes, command receipts, retries, alarm changes and retention sweeps. Check R2 and Worker usage separately.

The [event engine](events.md) reserves only part of the write budget for deliveries. Its [tests](../../packages/edge/test/v3-events.test.ts) measure fan-out and check the UTC reset. The [graph tests](../../packages/edge/test/v3-db.test.ts) check read costs and cache invalidation. Neither test measures a whole installation.

### Measure a busy installation

In Workers Logs, filter for `event = "kitshn-sql"` and group by `operation`. Compare sample frequencies and rows per call. The [sampler](../../packages/edge/src/v3/db/cost.ts) selects one in 16 calls on average. It records statement counts, rows read and written, and uncompressed JSON bytes for the map and History. It logs no SQL, bindings, payloads or identifiers and writes no database rows.

Samples cover direct SQL during map, History, state and diagnostic reads and during alarm scheduling, expiry and delivery maintenance. They omit graph loading, nested work using other storage handles, alarm settings and network calls. When `truncated` is true, row totals cover only the first 512 statements. Compare with namespace totals before attributing a spike.

[Schema 17](../../packages/edge/src/v3/db/schema.ts) builds partial indexes for Undo links, failed or lost Jobs and terminal delivery retention. Budget for a one-time scan and index writes on upgrade. Earlier Workers reject the newer schema. For a rollback, ship the previous behavior with a Worker that understands schema 17.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, or a field that v3 carries over from kitshn 2.

- **K-1302** kitshn writes Durable Object rows only on change, and stores no resource samples (K-606). Each `setAlarm` counts as one row written, so kitshn sets one alarm for the next due item, never one per item. Each change plans the alarm itself: a wake plans it again only when no alarm waits, a start step wrote, the release is new, or the name of a binding or secret came or went, because a wake reads rows about 1,800 to 2,500 times a day (measured on 2026-11-02). A changed value, such as a rotated token, does not plan again. A wake reads no table that grows with time. A snapshot reads History, so only a map that watches (K-605) gets snapshots. A link event sends no broadcast: a watching map gets the one new event (K-1610). A map that missed a snapshot or a link event gets the current state with its next `watching`.
- **K-1303** The Usage view shows the use of the whole account against each free plan limit, with a warning at 80%. Daily values count from 00:00 UTC, and monthly values from the first day of the month. Durable Object requests count WebSocket messages 20:1, as the bill does. A value that kitshn cannot read shows as unknown with its reason, never as 0. Known limit: R2 counts per billing month, not per calendar month.
