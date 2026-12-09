# kitshn v3 — Roadmap and status

kitshn v3 replaced kitshn 2 on `main` in one in-place cutover. The live Durable Object imported its v2 state on its first v3 start. CI deploys each push to `main` (`.github/workflows/edge.yml`, `kitshn-edge` environment).

This page lists the work packages (WP1 to WP5) with their status. [architecture.md](architecture.md) is the design. The merged PRs are the record of each step.

The [GitHub Milestones](https://github.com/Yarden-zamir/kitshn/milestones) are the live queue of open work: `v3.1 — Stabilization & Reliability`, `v3.2 — Plugin & Agent Platform`, `v3.3 — UI Operational Completeness` and `v3.4 — Legacy v2 Retirement`. Track each open item there, not on this page.

Status marks: **Shipped**, **Partial** (the part that is open follows the mark), **Open**.

## WP1 — Core, schema, OpRegistry and importer

- **WP1.1 Pure core (`packages/core`): Shipped.** 4 nouns (public access is a Wire of the built-in `everyone` Member), `effectiveAudience`, the rule, the Access compiler, the K-105 guard, and a property test that keeps them in agreement.
- **WP1.2 Typed `OpRegistry`: Shipped.** Kernel ops with Effect Schema on the server and type-only client exports.
- **WP1.3 Relational SQLite schema: Shipped.** `packages/edge/src/v3/db/`.
- **WP1.4 In-place v2 → v3 importer: Shipped.** `packages/edge/src/v3/migrate/` (`importV2` and the audience diff). It ran on the live Durable Object at cutover.

## WP2 — Worker kernel, live WebSocket and edge plugins

- **WP2.1 Kernel: Shipped.** `/op`, `/op/passkey/*`, `/deploy/op/*`, `/mcp`, `/ask/<askId>`, Undo, Pause, the hibernatable WebSocket, and one DO alarm for timed Wire expiry and reconciler retries.
- **WP2.2 Cloudflare reconciler (`cf_objects`): Shipped.** DNS, Tunnels and Access, with adoption of existing IDs and AUD tags, and `KITSHN_ZONES` for more zones.
- **WP2.3 Edge plugins: Shipped.** `cf-access`, `github` (OIDC, preview actor gate, rerun on Allow), `stores`, `cf-app`, `files`.
- **WP2.4 Demo mode: Shipped, in another form.** `DEV_DEMO=1` seeds the local Worker (`dev:v3`), and `?demo=1` runs the UI with no Worker. There is no `pnpm dev --demo` command.

## WP3 — Daemon and machine plugins

- **WP3.1 Daemon core and `/connect`: Shipped.** Challenge, grant table sync, direct links, and self-update of old daemons across the cutover. A v3 daemon also updates to each new Worker release.
- **WP3.2 Machine plugins: Shipped.** `compose`, `localhost`, `ports` and `exec`. Exec replaces SSH ([#401](https://github.com/Yarden-zamir/kitshn/issues/401)): Sessions with Passes on the direct path and the Worker relay, Jobs in job-shims, `exec.ssh` with an SSH user CA, and recipe Actions. The restic-to-R2 backup engine runs on request (`backup.run`, `backup.restore`, `backup.list`) and daily at 03:00 UTC, with a measured R2 size guard.
- **WP3.3 External plugin socket: Shipped.** Unix socket and Windows named pipe, attestation, `call-op`, `forward` for a second OS user, and the machine read commands (`kitshn state`, `inspect`, `plugins`, `ops`).

## WP4 — React 19 UI

- **WP4.1 Scaffold and tick3d primitives: Shipped.**
- **WP4.2 Rooms map and Access Matrix: Shipped.**
- **WP4.3 Viewers and `/ask/<askId>` page: Shipped.** The approval page, the address pill, the file viewer, the store editor, live app logs, card Problems and jobs, and app Remove and Teardown.
- **WP4.4 Playwright verification: Shipped.** `pnpm --filter @kitshn/ui capture` writes desktop and mobile PNGs of the `?demo=1` map for PRs.
- **Notifications: Shipped.** Push subscriptions and the notification list. The Durable Object pushes each new Ask to the devices of its approvers, and a tap opens `/ask/<askId>`. It pushes a failed job, and a machine that stays offline for 15 minutes, to the people who see that event in the bell and did not mute or snooze its kind.

## WP5 — CLI, app deploys and cutover

- **WP5.1 CLI and recipe: Shipped.** `check`, `deploy`, `logs`, `share`, `try`, `op`, and the machine commands `run`, `do`, `ssh`, `forward`, `connect`, `cp`, `jobs`, `asks` and `login`. Full app deploys for `compose`, `cf-app`, `site`, `file`, `ports` and `plugin`, with PR previews.
- **Zero-ID onboarding: Shipped.** A `compose` or `"cf-app"` app needs no card id. Its first deploy asks the owner (`deploy.ensure_card`), and the approver picks a live machine on the `/ask` page.
- **WP5.2 Cutover and rollout: Shipped.** The cutover, the shared `kitshn-deploy.yml` workflow and CI auto-deploy shipped. The kitshn 2 code, its packages and its deploy workflow are gone, and so are the v2 `/agent` bridge, the v2 sites shim and the logs bridge ([#389](https://github.com/Yarden-zamir/kitshn/issues/389)). `docs/internals/` now holds only the `K-` rules that something still cites: each file marks the rules that describe kitshn 2 only.

## Active Sites

A `site` card with a backend at `/_kitshn/*` ([architecture.md section 1.5](architecture.md#15-active-sites), [user guide](../user/active-sites.md)).

- **Slice 1, identity Members: Shipped.** One account behind several leaves, so a principal is the same on every device ([#477](https://github.com/Yarden-zamir/kitshn/pull/477) "IdentityMember, one account behind several leaves").
- **Slice 2, `SiteDO`, KV and live sync: Shipped.** The state document, KV keys, the live socket and the split login app ([#482](https://github.com/Yarden-zamir/kitshn/pull/482) "SiteDO, split auth, KV and live sync").
- **Slice 3, hooks: Shipped.** Outgoing hooks and the queue that waits for an offline machine ([#483](https://github.com/Yarden-zamir/kitshn/pull/483) "outgoing hooks and wake-on-reconnect queue").
- **Slice 4, rows, queries and uploads: Shipped.** Collections, named queries, uploads, export and import, and the 7-day retention ([#487](https://github.com/Yarden-zamir/kitshn/pull/487) "collections, named queries, uploads, export and undo-safe retention").
- **Slice 5, buttons and the client: Shipped.** Op buttons, inbound webhooks, notify, crons and `/_kitshn/sdk.js` ([#489](https://github.com/Yarden-zamir/kitshn/pull/489) "op buttons, inbound webhooks, notify, crons and sdk.js").
- **Slice 6, recipe, CLI and docs: Shipped.** `site()` takes the Active Site fields, `kitshn check` checks them, `kitshn deploy` sends them with `site.configure`, and `kitshn try` runs `/_kitshn/*` locally.
- **Slice 7, map UI: Shipped.** Active Site tab on `site` cards (access summary, Overview/Data/Deliveries/Automation editors, Data Explorer, Export/Import, Replay) and site push link opening in `sw.js`.

## Endpoint cards

- **Endpoint cards: Shipped.** An `endpoint` card calls an outside https API with a key from a `secret-store`: `endpoint.configure`, the `/endpoint/<cardId>/<path>` proxy and the loopback mesh slug ([#492](https://github.com/Yarden-zamir/kitshn/pull/492) "endpoint cards, an outside API called with a key that stays in a secret store"). The map creates and configures them, and the demo map has one. Card capabilities renamed it the `proxy` capability (`proxy.configure`, `/proxy/<cardId>/<path>`). Guide: [docs/user/proxies.md](../user/proxies.md).

## Card Actions

- **Scheduled card Actions: Shipped.** Any card that runs on a machine takes Actions, through `actions.configure` or `cardActions({ card, actions })` in a recipe. An Action with `schedule` runs on a 5-field UTC cron as the Member who defined it, with `notify`, `cwd` and `secrets`, and `actions.schedules` reads its next and last run ([#498](https://github.com/Yarden-zamir/kitshn/pull/498) "scheduled card Actions"). The map shows the schedule of each Action, and the demo machine `studio` has one. Guide: [docs/user/actions.md](../user/actions.md).

## Devices

- **Ephemeral clipboard: Shipped.** `clipboard.write`, `clipboard.read` and `clipboard.clear` keep a text slot in the memory of the Durable Object for at most 15 minutes, and `kitshn clip` and `kitshn paste` use it ([#494](https://github.com/Yarden-zamir/kitshn/pull/494) "ephemeral cross-device clipboard"). Guide: [docs/user/local-cli.md](../user/local-cli.md#copy-text-between-your-devices-kitshn-clip-and-kitshn-paste).
- **Offline file drops: Shipped.** `files.drop_offline` and `kitshn send --offline` keep a file in R2 until the daemon of the machine connects and takes it into its inbox ([#496](https://github.com/Yarden-zamir/kitshn/pull/496) "offline file drops"). Guide: [docs/user/local-cli.md](../user/local-cli.md#send-to-a-machine-that-is-offline---offline).

## Places and machine-hosted deploys

- **In review: [#507](https://github.com/Yarden-zamir/kitshn/pull/507) "place-edge, machine sites, LAN ingress and Session deploys".** The built-in `place-edge`, `place.set_ingress` (`tunnel` or `lan`) with the LAN door of `everyone`, the loopback mesh on by default with same-machine routes, `site` on a machine (releases and rollback) and `card.set_place`, `deploy.start` over Sessions, the `service` driver and `kitshn apply`, Action triggers, `kitshn mcp` with local tools, and the `repo` hardening. Guide: [docs/user/places.md](../user/places.md).
- **Open:** hooks, op buttons, inbound webhooks, notify and crons of an Active Site on a machine (the `data` capability there has state, KV, live, collections, queries and uploads), a KeepAlive job-shim so a service outlives its daemon, and a blue/green `service`.
