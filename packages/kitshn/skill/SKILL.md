---
name: kitshn
description: Deploy an app repo with kitshn v3, write or fix its kitshn.recipe.ts, run an app locally with kitshn try, run commands on a kitshn machine (kitshn run, ssh, cp, forward, jobs), call kitshn ops through the CLI, /op or /mcp, or handle a kitshn approval (/ask link, exit code 3). Use when a repo has or needs kitshn.recipe.ts, when a task names kitshn, a kitshn card, room, wire, machine or deploy, or when a task asks how to host, deploy, share or reach something with kitshn.
license: MIT
---

# kitshn

kitshn deploys apps from a repo to the Cloudflare edge and to the owner's machines. Each app is a **card** in a **room**. **Wires** on a room or a card give a member `view`, `use` or `control`. The built-in member `everyone` stands for anyone, signed in or not: a `view` Wire for `everyone` opens a card or room to the world.

The source of truth is [docs/v3/architecture.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/v3/architecture.md). Run `kitshn` with no arguments to print CLI usage.

## Choose how to ship

| Need | Constructor in `kitshn.recipe.ts` | Target |
| --- | --- | --- |
| Docker Compose app (with or without `build:`) | `compose()` | A placed card with a `workload` of driver `compose` on a machine. |
| Cloudflare Worker: custom Worker JS (optional `assets`, `kv`, `durableObjects`, `crons`, `env`) | `cfApp({ main, compatibilityDate })` | A card with a `workload` of driver `cf-worker` on `place-edge`. A `cfApp` always has `main`. |
| Static website, or a single file | `site({ output, build?, hostname?, previews?, runsOn? })` or `file()` | A `site` card on `place-edge` (files in R2, `files.publish`; `file()` is a single-file site), or with `runsOn` on a machine: one release per deploy over a Session, with `spa`, `autoindex` and `headers` ([where a card runs](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/places.md)). |
| A process that a machine keeps running, with no Docker (a bot, a sync tool, a dev server) | `service({ command, restart?, port?, hostname?, env? })` | A card with a `workload` of driver `service` on a machine; `kitshn apply` puts it on this machine. |
| Site with shared state, rows, SQL, uploads, live updates, hooks or op buttons, and no server | `site({ output, state, kv, live, collections, ... })` | An Active Site: a `site` card with its own SQLite database at `/_kitshn/*`, on `place-edge` or its machine (see [Active Sites](#active-sites)). |
| TCP or UDP game server port | `ports()` | A card with a `workload` of driver `port` on a machine. |
| Named commands, by hand or on a UTC cron, for a card that already runs on a machine (the machine itself, or any placed card), or HTTPS checks and calls (`kind: "http"`) of any card, such as a vault | `cardActions({ card, actions })` | The `actions` of that card (`actions.configure`); see [Card Actions](#card-actions-named-commands-by-hand-or-on-a-schedule). |
| Custom external plugin | `plugin(kind, config, options?)` | `<kind>.deploy`. |

## The recipe: `kitshn.recipe.ts`

The recipe is TypeScript that the CLI runs (K-802, K-803). It declares what the app is and needs; kitshn supplies where it lives (zone, repo, Rooms, stores), so the same file works in any repo and on any kitshn. Write no domain, card id, Room id or store id unless you mean it.

```ts
import { action, cfApp, compose, defineApps, param, secret, site, value } from "kitshn";

export default defineApps(({ repo }) => {
  const web = compose({
    previews: true,
    suggest: { room: "Apps", wires: [{ who: "everyone", level: "view" }] },
    env: {
      DB_PASSWORD: secret.string({ minLength: 16 }),
      STRIPE_KEY: secret.string({ optional: true, preview: false }),
      MAIL_PASS: secret.string({ from: "shared-smtp", key: "SMTP_PASS" }),
      LOG_LEVEL: value.oneOf(["debug", "info", "warn"], { default: "info", preview: "debug" }),
      MAX_UPLOAD: value.int({ min: 1, max: 100, default: 10 }),
      BUILT_AT: new Date().toISOString(),
    },
    backup: { service: "app", dump: ["sqlite3", "/data/app.db", ".backup /data/dump.db"] },
    actions: {
      migrate: action({
        title: "Migrate",
        level: "control",
        service: "app",
        params: { version: param.int({ min: 1, max: 999 }) },
        run: ({ version }) => ["bin/migrate", `--to=${version}`],
      }),
    },
  });
  const api = cfApp({ main: "src/worker.ts", compatibilityDate: "2026-11-01", hostname: `${repo.slug}-api`, needs: [web] });
  const docs = site({ output: "docs/dist" });
  return { web, api, docs };
});
```

- `defineApp(app)` is the app `app`; `defineApps({ key: app })` holds up to 10 apps (a key is a lowercase letter, then lowercase letters or digits). Either takes the apps or a function of `{ zone, zones, repo: { owner, name, slug } }`. `kitshn try` passes `zone: "localhost"`.
- The CLI runs the file in a short-lived Node 24 child with no credential in its environment, serves `kitshn` from memory (no npm install), and refuses output that holds the value of a deploy secret. It reads `*.recipe.ts` as TypeScript ESM, so a repo with `"type": "commonjs"` works. In such a repo, name a TypeScript helper that the recipe imports `<name>.recipe.ts` (or `.mts`): Node reads any other `.ts` file there as CommonJS, and the import fails.
- Hostnames: a label with no dot becomes `<label>.<zone>`; a name with a dot stays. A list takes up to 5, the first is the main one (extra zones via `KITSHN_ZONES`).
- Defaults: `compose()` takes `compose.yaml`, else `compose.yml`, the hostname `<repo slug>` (`<repo slug>-<key>` for a key other than `app`) and no `runsOn`: any machine of the set Deploy machines. `cfApp()` and `site()` with no `hostname` have no address of their own (such as a cron Worker); `hostname: true` takes the default name. `site({ build })` runs the build command before it publishes `output`; `site()` with no `runsOn` stays on `place-edge`. `assets: "dir"` is `{ folder: "dir" }`.
- `runsOn` picks the machine of a first deploy among the set Deploy machines (an owner adds machines to it). It names Members by id or by name in any case: `"Docker"` (the automated set `place:docker`), a machine name, a list as priorities (`["bigmac", "Macs"]`: bigmac, else a Mac), or `{ allOf: ["place:docker", "arm64"] }`. Machines have no labels; automated sets (`place:os-linux`, `place:arch-arm64`, `place:docker`, ...) follow each daemon. A name that no Member or two Members hold fails the deploy.
- `previews: true` gives pull requests a preview at `<repo slug>[-<key>]-pr-{pr}.<zone>`. `previews: { hostname?, suggest?, stores?, limits? }` sets each part; `stores` swaps a store card for previews, or `null` leaves it out. `limits: { cpus?, memory? }` (compose only, such as `{ cpus: 2, memory: "1g" }`) caps all previews of the app together; production is never limited. Where the machine has no writable cgroup v2 (macOS, Windows, a daemon without root), each preview gets an even share instead, and the deploy prints a warning. The prod card must exist first: deploy the default branch once. A preview gives everyone at most what its app gives them (a Room or Wire that gives more is skipped), unless an admin deploys it.
- `suggest: { room?, wires? }` (only a first deploy reads it): the Room (a name; a missing one becomes the Owner's default to create) and the first Wires of the new card. `who` is `"everyone"`, a Member name, `{ email }`, `{ machine: name }` or `{ repo: "owner/name" }`, with `level`, `ops?`, `needsPasskey?`, `asks?` and `expiresIn?` (`15m`, `1h`, `7d`). The Owner keeps, changes or drops each part in the Ask.
- `env`: `secret.string({ minLength?, pattern?, optional?, preview?: boolean | "override", from?, key? })` has no default, so no secret lands in a recipe. `value.string|int|bool|oneOf|url({ default?, preview?: boolean | value, ... })` reads a plain value of a card. A plain string is a constant. `preview: false` keeps a key out of previews; `"override"` gives previews only the store's `preview:<KEY>` value.
- Where a key comes from: `from` (and `key`) names a store (any card that holds keys); else the stores that the Owner wires to the card on the map (with aliases and pins); else `<card id>-secrets` / `<card id>-values`; else the `KITSHN_<KEY>` GitHub secret or variable; else the default. Every source is checked with the same rules. `stores: ["flags"]` takes every key of a store as is.
- `secrets` (`compose` and `cfApp` only): `secrets: true` gives the app every key of its own card (secrets and plain values). `secrets: ["vault"]` gives every key of the named vault cards (at most 10, a later card wins a key), then the keys of its own card. The deploy reads them under its own Wires (`secrets.read.*` on each card). They are the lowest source: `KITSHN_<KEY>` params, then `stores`, then `env` win a key. A redeploy from the map runs the workflow again when a param gave a key, because kitshn does not hold params. A preview gets a key only when the card allows previews, or the key has a `preview:<KEY>` value; `previews.stores` can swap a vault card. A Worker gets these keys as secret bindings.

  ```ts
  export default defineApp(compose({ secrets: ["shared-keys"] })); // shared-keys, then the app card
  ```
- `card` (optional escape hatch): the card id that the app deploys to. A `compose`, `cfApp` or `site` app without it finds its card by repo and key in GitHub Actions (`deploy.ensure_card`). Other apps deploy to the card with the app key as id.
- `branch`: the push branch filter (default: the default branch). `needs: [otherApp]` deploys after those apps of the same recipe.
- `proxies` (`compose` only): the proxy cards that the app calls on its own mesh socket `$KITSHN_MESH_SOCKET` (`/run/kitshn/mesh.sock` in every container), by card id, at most 10. Each deploy links the card to them and unlinks dropped ones. The deployer must hold `use` with `proxy.call` on each one (no Ask, no passkey); a preview reaches none.

  ```ts
  export default defineApp(compose({ proxies: ["card-7f3a1b"] }));
  // in the container:
  // curl --unix-socket "$KITSHN_MESH_SOCKET" http://unix/anthropic-api-7f3a1b/v1/messages -d @request.json
  ```
- Every Compose app can push a signal to kitshn on `$KITSHN_MESH_SOCKET` with no key and no polling: `POST /_kitshn/event` with `{"name":"inbox.ready","data":{...}}` publishes `app.event` about its own card (`name` is 1 to 64 of `a-z 0-9 . _ -`, `data` an optional object of at most 4096 characters of JSON, never a secret). It answers `202` with `deliveries`, `429` past 20 at once and 1 a minute per card, `503` while kitshn is unreachable or paused (send again). Subscribe with `subscribe({ on: "app.event", where: { match: { name: "inbox.ready" } }, run: ... })`, as in [Events](#events-react-with-subscribe).

  ```sh
  curl --unix-socket "$KITSHN_MESH_SOCKET" http://unix/_kitshn/event -H "content-type: application/json" -d '{"name":"inbox.ready","data":{"items":3}}'
  ```
- Compose services get `KITSHN_RECIPE`, `KITSHN_ENVIRONMENT`, `KITSHN_DEPLOYMENT`, `KITSHN_DEFAULT_SOCKET`, `KITSHN_SOCKET_DIR`, `KITSHN_DATA_DIR`, `KITSHN_LOG_DIR`, `KITSHN_PARAMS_FILE`, `KITSHN_ACCESS_TEAM_DOMAIN`, `KITSHN_ACCESS_AUDIENCES`, `KITSHN_MESH_SOCKET` and the env. Without `port`, the app serves HTTP on `$KITSHN_DEFAULT_SOCKET`. With `build:` in the Compose file, kitshn uploads a source tar.gz (with `.git`, without `./node_modules`) and builds on the machine.
- `strategy` (`compose` only): `"recreate"` (default) runs `docker compose up` in place. `"blue-green"` starts the release in a second project (`<card>-b` / `<card>-g`), waits for `healthcheck: { path?, timeoutMs?, intervalMs? }` (an HTTP path that answers 200 to 399, else a connection; default 30 s, every 500 ms), then switches traffic with no downtime and stops the old one. A failed check leaves the running release as it was and fails the deploy with the new release's last log lines. Mount `${KITSHN_SOCKET_DIR}` (not a fixed path): each slot gets its own. With `port`, listen on `${KITSHN_PORT}`, and the daemon forwards the recipe port to the active slot. Named volumes are shared by both slots; a fixed `container_name` breaks blue-green.
- Each Compose deploy keeps a release on the machine (its images tagged `kitshn-rel/<card>:<release>-<service>`, its settings with `${VAR}` lines and no values), the last 5 by default (`KITSHN_KEEP_RELEASES` on the daemon, 1 to 20). `kitshn rollback <card>` starts the one before the active release with no rebuild; the map shows them under Deployments.
- When a store value that an app reads changes after its deploy, the card shows "Out of date". `kitshn redeploy <card>` (or Redeploy on the map) starts the active release again with the current values when kitshn's stores give every key, else runs the repo's `kitshn.yml` (it needs `workflow_dispatch`), else prints the `kitshn deploy` command to run.
- A Worker gets literals and values as plain vars and secrets as secret bindings. TypeScript `main` modules are bundled with esbuild. `KITSHN_ARTIFACT_PATH` / `KITSHN_ARTIFACTS` take a folder from an earlier build job.
- `actions` (`compose` and `cardActions`): `action({ title, level, hidden?, service?, params?, run, schedule?, trigger?, concurrency?, timeoutMs?, notify?, cwd?, secrets? })`, or an HTTPS call `action({ kind: "http", title, level, hidden?, url, method?, headers?, body?, expectStatus?, expectJsonPath?, schedule?, trigger?: "webhook", concurrency?, timeoutMs?, notify? })` with `param.int({ min, max })`, `param.oneOf([...])` or `param.string({ pattern, maxLength? })`. `run` gets a slot per param, which becomes `{name}` in its one argument. Callers run it with `kitshn do <card> <name> param=value`. A Wire grants one Action with `ops: ["action.<name>"]`. `schedule`, `notify`, `cwd` and `secrets`: see [Card Actions](#card-actions-named-commands-by-hand-or-on-a-schedule).
- `backup`: `compose({ backup: { service, dump } })` backs up every named volume after the dump; `ports` takes one path; `plugin` takes 1+ paths. Backups are off until the kitshn admin sets the Worker variable `KITSHN_V3_BACKUP=1` (with `KITSHN_BACKUP_KEY`). Then they run daily at 03:00 UTC (with a measured R2 guard) and on demand via `backup.run`, `backup.list`, and `backup.restore`.
- `plugin("nix", { flake: ".#app" }, { card?, env?, stores?, backup? })` passes `config` to `nix.deploy`. The app options stay in the third argument, so they never clash with config keys.
- Editor types: `kitshn types` writes `kitshn-env.d.ts` (the module types and the services of the Compose file); with `--server`, also the Room and Member names, the store keys and the plugin configs of that kitshn, so `from`, `key` and `plugin()` configs are checked. Add `/// <reference path="./kitshn-env.d.ts" />` when no tsconfig includes it. It holds names only; keep it out of a public repo when its names are private.

## Active Sites

A `site` card with Active Site fields gets a backend at `/_kitshn/*` on its own host: one SQLite Durable Object (`SiteDO`) per card on `place-edge`, or `site.db` on its machine for a `site({ runsOn })` (state, KV, live, collections, queries and uploads only), no server and no visitor account. Access signs people in; the Wires of the card give each caller `view`, `use` or `control`. An identity Member (an account) makes the email login and the phone token of one person the same principal, so their rows and `kv/me/*` keys follow them across devices. `everyone` with `view` lets anyone read (writers sign in at `/_kitshn/login` with `kitshn.login()`, which sends a writer whose Wire needs a passkey on to `/_kitshn/login/passkey`; `kitshn.logout()` signs out); `everyone` with `use` lets anyone write. The full guide with five copy-paste apps: [docs/user/active-sites.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/active-sites.md).

```ts
import { defineApp, site } from "kitshn";

export default defineApp(
  site({
    output: "public",
    card: "todo",
    state: true, // /_kitshn/state: one shared JSON document
    kv: true, // /_kitshn/kv/<key> and /_kitshn/kv/me/<key>
    live: true, // /_kitshn/live: kv, row, hook and presence events
    collections: { todos: { rules: { read: "author | control", update: "author" }, indexes: ["done"] } },
    queries: { open: { sql: "SELECT id, data_json FROM rows WHERE collection = 'todos' AND created_by = :me" } },
    uploads: { enabled: true, maxBytes: 20_000_000 },
    hooks: { agent: { target: { kind: "card", cardId: "laptop-agent", path: "/todo" }, delivery: "queue" } },
    ops: { restart: { cardId: "web", op: "compose.restart", allowInputKeys: ["service"] } },
    inbound: { ci: { auth: { secretStore: { storeId: "todo-secrets", key: "CI_TOKEN" } }, target: { kind: "collection", collection: "todos" } } },
    notify: { enabled: true, recipients: ["<Member id>"] },
    crons: { morning: { schedule: "0 6 * * *", hook: "agent", payload: { kind: "daily" } } },
  }),
);
```

```html
<script type="module">
  import kitshn from "/_kitshn/sdk.js";
  const me = await kitshn.me(); // { signedIn, principalId, level, canView, canUse, canControl, passkey }
  const todos = kitshn.collection("todos");
  todos.subscribe(async () => render((await todos.list({ where: { done: false }, sort: "createdAt" })).rows));
  kitshn.state().subscribe(({ value, version }) => {});
  await todos.add({ title: "Milk", done: false });
  await todos.patch(id, { done: true }, { ifVersion: row.version }); // 409 when the row moved
  await kitshn.kv("score").set(3, { ifVersion: 0 }); // ifVersion 0: create once
  await kitshn.query("open");
  const file = await kitshn.upload(input.files[0]); // { id, url, filename, ... }
  const call = await kitshn.hook("agent", { id }); // queue: { deliveryId, status, onStatus(cb) }
  const run = await kitshn.op("restart", { service: "app" }); // { status: "ask", url, wait() } needs approval
  await kitshn.notify({ title: "Done", path: "/" });
  kitshn.onPresence(({ members, anonymous }) => {});
</script>
```

The five kinds of Active Site:

1. **Public board or party quiz:** `state`, `kv`, `live` and presence; `everyone` with `view` and `use`. Count with `kv(...).set(n + 1, { ifVersion })` and retry on 409.
2. **Personal checklist with an agent hook:** `collections` with `author` rules for one account across phone and laptop, and a `queue` hook to a card on the laptop. A queued call waits while the machine is offline (no attempts spent, at most 7 days) and goes when it connects again; retries back off from 10 s to 1 h, up to `maxAttempts` (default 10).
3. **Private ops dashboard:** `ops` buttons run one op on one card as the caller, under their own Wires, so an Ask or a passkey applies: an Ask answers 202 `{ status: "ask", askId, url }`; after approval, send the same op again. The Member who configured the button must hold that op outright (no Ask, no passkey) on the target card. A button never runs an op of `wire.*`, `member.*`, `room.*`, `card.*`, `ask.*`, `pause.*`, `change.*`, `machine.*`, `backup.*`, `device.*`, `stores.*`, `clipboard.*`, `events.*`, `subscriptions.*` or `deliveries.*`, `files.drop_offline`, or an op that writes a capability: `secrets.*`, `values.*`, `actions.*`, `proxy.*`, `deploy.*`, `place.set_ingress`, `github.link_repo`, `site.configure`, `site.import`, `site.export` and `site.sql`.
4. **Media gallery or drop box:** `uploads` in R2 under `Content-Security-Policy: default-src 'none'; sandbox` and `nosniff`; `maxBytes` per file (at most 100 MiB), `maxTotalBytes` for all (250 MiB default, 1 GiB at most), `delete: "author | control"`; a file answers `HEAD` and one `Range` (206), so `<video src={upload.url}>` seeks and plays in Safari.
5. **Live tracker:** `inbound` webhooks write a row or a shared key, `crons` call a hook on a 5-field UTC schedule, `notify` sends Web Push to fixed Member ids. `auth: "wire"` needs a signed-in kitshn caller with `use`; a `secretStore` secret goes in `Authorization: Bearer`, and Access still stands in front, so an outside caller needs a site that `everyone` views. A GitHub repository webhook sends no bearer token: post from a GitHub Actions step with `curl`.

- `kitshn deploy` publishes the files, then calls `site.configure { cardId, active }` with every Active Site field of the recipe, so a field that the recipe drops goes off. A recipe with no Active Site field leaves the config alone (keep `state: false` or use **Turn off Active Site** in the map's Active Site tab to clear it). `site.configure` needs `control` on the site, and `use` on each hook target card, each store and each op button card; it fails if a grant is missing or waits for an Ask if its Wire asks (exit 3, the files stay published).
- `kitshn check` checks the fields with the Worker's schema: names are lowercase slugs, a query is one read-only `SELECT`/`WITH` over `rows`, `kv` and `uploads` with declared `:name` params (`:me` is the caller), a cron names a hook of the site, an inbound webhook writes a collection of the site.
- `kitshn try` runs `/_kitshn/*` locally: SQLite with the tables of `SiteDO` (queries run as on Cloudflare), one caller `local-dev` with `control`, and hooks, op buttons and notifications printed instead of sent. Inbound secrets come from `.env.local` or `--env`. It checks no Access, rate limit or Turnstile.
- Agent ops on a site card: `site.configure`, `site.kv_get`, `site.kv_set`, `site.kv_patch`, `site.kv_delete` (key `state` is the state document), `site.rows_list`, `site.rows_mutate`, `site.sql`, `site.deliveries`, `site.replay`, `site.uploads_stats`, `site.export` and `site.import`.
- Limits: 500 keys per scope, 256 KiB per value or row, 32 collections of 10,000 rows, 500 rows per query, 10,000 uploads, 200 queued calls. A deleted site card keeps its data 7 days for Undo, then kitshn purges it.
- Cost on the Cloudflare Free plan: SQLite Durable Objects run there, a `SiteDO` uses no compute while nothing wakes it, live sockets hibernate (the SDK `ping` gets its `pong` without waking the object), and R2 includes 10 GB of storage.

## Card Actions: named commands, by hand or on a schedule

Any card that runs on a machine takes command Actions: the machine (`place`) card, a Compose app, or any card placed on a machine. Any card at all takes `http` Actions, which the Worker runs itself. Use a scheduled Action instead of a crontab on the machine: kitshn checks the Wires before each run, records a Job with its output, and pushes when it starts failing. Guide: [docs/user/actions.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/actions.md).

```ts
import { action, cardActions, defineApps } from "kitshn";

export default defineApps({
  maintenance: cardActions({
    card: "nas", // the machine card id; the default is the app key
    actions: {
      backup: action({
        title: "Back up",
        level: "control",
        run: () => ["restic", "backup", "media"],
        schedule: "0 3 * * *", // 5-field cron, UTC
        notify: "on-fail", // "always" | "never" (default)
        cwd: "/srv",
        secrets: ["restic-keys"], // cards whose keys the process gets, at most 10
      }),
      prune: action({ title: "Prune", level: "control", run: () => ["restic", "prune"] }),
    },
  }),
});
```

- `kitshn deploy` sends the whole set with `actions.configure`, so an Action that the recipe drops leaves the card. Without a recipe: `kitshn op actions.configure '{"cardId":"nas","actions":{...}}'`; `null` or `{}` removes all.
- Defining Actions needs `control` on the card, `exec.run` or full `control` on the machine for a host Action (no `service`), and `control` with `secrets.read.*` (or full `control`) on each card in `secrets`. Only a signed-in Member defines them; `actions.configure` refuses pull request runs, and a pull request preview cannot schedule or trigger Actions. `card.create` and `card.set_capability` refuse the `actions` capability, and Undo never restores earlier Actions.
- `service` is for a Compose app (`workload` driver `compose`) only, and an Action with a `service` takes no `cwd`. A scheduled Action takes no `params`.
- A scheduled run is a detached Job of the Member who defined the Actions (kitshn stamps `grantedBy`; a recipe never sets it). Before each run kitshn checks that Member's Wires again, with no passkey and no Ask. kitshn skips the run when that Member lost access, kitshn is paused, the machine is offline, or the previous scheduled run is still active, and never catches up on missed runs. `notify` pushes that Member.
- `trigger: "login"` runs it when the daemon of its machine starts, `"wake"` each time the machine connects again, and `"webhook"` on `POST /join/hooks/actions/<card>/<action>` with `Authorization: Bearer <token>` (`kitshn op actions.webhook_token '{"cardId":"nas","action":"sync"}'`, `control`; a deploy keeps the token, and `"rotate":true` makes a new one and ends the old one). `concurrency: "replace"` stops the last scheduled or triggered run before a new one; `"forbid"` (default) skips the new one. Two triggers at once start one run. `timeoutMs` stops the program after that long.
- `kitshn op actions.schedules '{"cardId":"nas"}'` (`view`) lists `actionName`, `schedule`, `trigger`, `nextRunAt`, `lastRunAt`, `lastJobId`, `lastOutcome` (`started`, `failed`, `skipped:paused`, `skipped:unauthorized`, `skipped:offline`, `skipped:running`) and the health fields below. The map shows the same in the Actions section of the card.
- Run one by hand with `kitshn do nas backup`. A manual run checks the caller's own Wires, including `secrets.read.*` on each card in `secrets`.
- `hidden: true` keeps an Action off the button bar of the card (for a key test or a rotation that only a schedule or a script runs); `kitshn do` and `actions.schedules` still see it.

An `http` Action checks or calls an HTTPS URL with the keys of its own card, with no machine. Use it to test an API key on a schedule:

```ts
keys: cardActions({
  card: "cloudflare-keys", // a vault card
  actions: {
    "test-token": action({
      kind: "http",
      title: "Test the API token",
      level: "control",
      hidden: true,
      url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
      headers: { authorization: "Bearer {secret:CF_API_TOKEN}" }, // filled at each run, never logged
      expectJsonPath: { path: "result.status", equals: "active" }, // default check: status 200 to 299
      schedule: "0 */8 * * *",
    }),
  },
}),
```

- `url`: HTTPS on a public name, no IP, port, credentials or fragment, not kitshn's own hosts or zones, and never a `{secret:KEY}` (the URL stays plain in the recipe, History and map — never put a secret token in `url`). `method`: `GET` (default), `POST` or `HEAD`; `body` is for `POST` only (within the 16 KB `actions` capability cap). Up to 16 `headers`; `Authorization` is fine, `cookie`, `host` and `cf-*` are not. `{secret:KEY}` and `{value:KEY}` work in headers and body and name keys of the same card. `timeoutMs`: 1 to 30 s, default 15 s. kitshn follows no redirect. `trigger` is only `webhook`. No `run`, `service`, `params`, `cwd` or `secrets`.
- Defining it needs `secrets.read.<KEY>` (or `values.read.<KEY>`) at `control` on the card for each key; a scheduled run checks that the definer still has it, and `kitshn do` checks the caller. A manual run prints `HTTP 200.` (exit 0) or why it failed (exit 1).
- Health: `actions.schedules` also answers `lastStatus` (`ok`/`failing`), `lastCheckedAt`, `consecutiveFailures` and `lastError` (no secrets). An Action turns `failing` after 2 failed runs in a row, or at once on `401`/`403` of an `http` Action, and then publishes `action.failed` and pushes the definer; a pass publishes `action.recovered`. Subscribe to them like other events (`control` on the card).
- Key details: each key of a card can name its test, its rotation and its end in `values_meta.keys.<KEY>` (`card.set_capability` replaces the whole `values_meta` config, so send every key and field):

```sh
kitshn op card.set_capability '{"cardId":"cloudflare-keys","capability":"values_meta","config":{"keys":{"CF_API_TOKEN":{"description":"DNS edit token","expiresAt":1798675200000,"warnBeforeDays":7,"rotateUrl":"https://dash.cloudflare.com/profile/api-tokens","testAction":"test_token","rotateAction":"rotate_token"}}}}'
```

  `expiresAt` is epoch ms, `warnBeforeDays` 1 to 365 (default 14), `rotateUrl` https only, `testAction` and `rotateAction` name Actions that exist on the same card, and naming one needs the right to run it (`action.<name>`). kitshn publishes `value.expiring` (`{ cardId, key, expiresAt, daysLeft }`, at the warning time and at 24 h) and `value.expired` once each, and pushes the owners with the card title only. A production `secrets.set` or `values.set` of the key runs its `testAction` at once (an `http` test only when it sends that key). Subscribing to them also needs `secrets.list`, or the read of that key with `where.match.key` set to it. Name a test Action without the key name (the map uses `test_key_<random>`): Action names show in Jobs and pushes. On a Compose card a deploy rewrites all Actions from the recipe, so declare test Actions in `kitshn.recipe.ts`. Auto-rotate: subscribe to `value.expiring` with `run: { op: "action.run", input: { cardId, action: "rotate_token", detach: true } }`; the rotate Action writes the new value and `expiresAt`.

## Events: react with `subscribe`

An app takes `subscriptions: { <name>: subscribe({...}) }`. `kitshn deploy` and `kitshn apply` keep them in step as the deploying Member (add, change, remove by name; a name is unique in the recipe). Each recipe owns its subscriptions, by its GitHub repo or, for a local `kitshn apply`, by its folder, so two recipes on one machine never touch each other's. The stored recipe (`kitshn check`, the map) never shows subscriptions. `where.subject` defaults to the app's card; `place.*` events name the machine card. Times are `30s`, `10m`, `2h`, `1d`. Guide: [docs/user/events.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/events.md).

```ts
import { ack, retry, subscribe } from "kitshn";

subscriptions: {
  // A shell command on a machine; offline: true also runs it while kitshn is unreachable (place.* only, no secrets).
  mail: subscribe({ on: "place.login", where: { subject: "mac-1" }, runOn: "mac-1", offline: true, run: "open -a Mail" }),
  // A function of this repo, run with Bun from a checkout of the pushed commit (the repo card must be linked).
  build: subscribe({
    on: "github.pushed",
    where: { subject: "repo-1", match: { ref: "refs/heads/main" } },
    runOn: "place:docker",
    debounce: { key: "ref", period: "30s" },
    timeout: "20m", // one run; default 15m, at most 1h, not on an op handler
    secrets: ["registry"],
    run: async (event, ctx) => {
      if ((await ctx.heartbeat({ sha: event.data.sha })) !== "ok") return; // fenced or canceled: stop
      return ack(); // or retry("1m"), snooze("10m"), term("reason"); nothing = ack
    },
  }),
  // One op with no machine, run as you; ops that grant access, edit the map or read secrets are refused.
  restart: subscribe({ on: "service.crashed", run: { op: "action.run", input: { cardId: "web", action: "restart", detach: true } } }),
},
```

- A command gets `KITSHN_EVENT_JSON`, `KITSHN_DELIVERY_ID`, `KITSHN_ATTEMPT` and `KITSHN_CHECKPOINT`; exit 0 acks, anything else retries. `secrets` cards are read under your Wires at each run and never written to disk.
- You need `event:<type>` (or the event's level) on the subject with no passkey, and `exec.run` on a machine of `runOn` for a command or a function.
- Policies: `concurrency`, `debounce`, `throttle`, `retry: { maxAttempts }`, `onLost`, `catchUp`, `startTimeout`, `timeout` (one run on a machine, default `15m`, at most `1h`), `notify` (`on-fail` default pushes your devices). Check runs with `kitshn op deliveries.list` and `kitshn op deliveries.replay '{"deliveryId":"<id>"}'`, or in the Events section of the card on the map.
- GitHub events come from the webhook of the kitshn GitHub App, about the repo card by its repo id: `github.pushed` (`branch`, `sha`, ...), `github.tagged` (`tag`, `sha`) and `github.pr_synced` (`pr`, `headSha`, `fork`, `author`, `trusted`). A `github.pr_synced` subscription skips a pull request whose author the repo card does not trust (`trustedAuthorsOnly`, default true; only an op may say false), so a stranger's fork never runs on a machine.
- `fallback: { when, op, input }` runs one op in kitshn instead: `"untrusted-fork"` for such a pull request, `"all-offline"` when every machine of `runOn` is offline (not with `catchUp`):

```ts
ci: subscribe({
  on: "github.pr_synced",
  where: { subject: "repo-1" },
  runOn: "place:docker",
  run: "bun test",
  // {event.<field>} fills a bounded scalar/identifier field at each run: pr, headSha, sha, tag, baseRef, repoId, jobId, placeId, collection, rowId.
  // Warning: for untrusted forks, dispatch only a secretless workflow (permissions: {}) — never check out untrusted {event.headSha} with repo secrets.
  fallback: { when: "untrusted-fork", op: "github.dispatch", input: { cardId: "repo-1", workflow: "pr-untrusted.yml", inputs: { pr: "{event.pr}", sha: "{event.headSha}" } } },
}),
```

- Report back to GitHub with `github.set_check_run` (`control` on the repo card, or a Wire with `ops: ["github.set_check_run"]`): `kitshn op github.set_check_run '{"cardId":"repo-1","name":"kitshn ci","headSha":"<sha>","status":"completed","conclusion":"success","text":"<markdown log, at most 64 KB>"}'`, with up to 50 `annotations` (`path`, `startLine`, `endLine`, `level`, `message`). `github.dispatch` (`cardId`, `workflow`, `ref?`, `inputs?`; `control` too) starts a `workflow_dispatch` workflow on GitHub's machines.
- A Compose app publishes `app.event` (`cardId`, `name`, `data`) on its own mesh socket: `subscribe({ on: "app.event", where: { match: { name: "inbox.ready" } }, run: { op: "action.run", input: { cardId: "groceries", action: "sync", detach: true } } })` in its recipe reacts to `curl --unix-socket "$KITSHN_MESH_SOCKET" http://unix/_kitshn/event -H "content-type: application/json" -d '{"name":"inbox.ready"}'` in its container.
- kitshn publishes `job.ended` and `site.submitted` itself; a Job or a row that an op handler makes counts one step deeper (loop guard at depth 4).

## Proxy cards: call an outside API without its key

A card with the `proxy` capability names an outside https API. kitshn keeps the API key as a secret of the proxy card itself, or of a vault card that it `uses`, and adds it to each call, so a machine, agent or app calls the API and never holds the key. Use it instead of copying an API key into a `.env` file or an agent's environment. Guide: [docs/user/proxies.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/proxies.md).

```sh
kitshn op card.create '{"name":"Anthropic API","roomId":"<roomId>","placeId":null,"capabilities":{"proxy":{"baseUrl":"https://api.anthropic.com"}}}'
printf %s "$ANTHROPIC_API_KEY" | kitshn vault set <cardId> ANTHROPIC_API_KEY
kitshn op proxy.configure '{"cardId":"<cardId>","proxy":{
  "baseUrl": "https://api.anthropic.com",
  "auth": { "key": "ANTHROPIC_API_KEY", "header": "x-api-key" },
  "headers": { "anthropic-version": "2023-06-01" },
  "methods": ["POST"]
}}'
```

- Add `"vaultId": "<cardId>"` next to `proxy` to read the key from a shared vault card; kitshn links the proxy to it with `uses`.
- `proxy.configure` needs `control` on the proxy and `secrets.read.<KEY>` (or full `control`) on the card that holds the key. kitshn reads the key as the caller who saved the config; when that Member loses the read, run `proxy.configure` again. For a bearer token use `"header": "authorization", "prefix": "Bearer "`. Leave out `auth` for an API with no key and `methods` for all of `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`.
- Give the caller `use` on the card, or a `use` Wire with `ops: ["proxy.call"]` for API calls only. A Wire with an approval or a passkey refuses: a streamed call cannot wait.
- Call `https://<admin host>/proxy/<cardId>/<path>` with a login or a service token (`cf-access-client-id`, `cf-access-client-secret`). kitshn sends it to `<baseUrl>/<path>` and streams the answer.
- On a joined machine, call `http://<slug>.kitshn.localhost:4783/<path>` with no token (the loopback mesh is on by default). The slug is the card name as a DNS label plus the last 6 letters and digits of the card id (`Anthropic API` on `card-7f3a1b` gives `anthropic-api-7f3a1b`); `kitshn mesh` lists it. Point an SDK's base URL there and give it any placeholder key: kitshn replaces the key header.
- kitshn follows no redirect, drops the caller's cookies and `authorization`, refuses its own hosts, its managed zones and private addresses, and passes back only API metadata headers.

## GitHub Actions workflow

Use the shared v3 deploy workflow:

```yaml
on:
  push:
  pull_request:
    types: [opened, synchronize, reopened, closed]
  workflow_dispatch:

permissions:
  contents: read
  id-token: write

jobs:
  kitshn:
    uses: Yarden-zamir/kitshn/.github/workflows/kitshn-deploy.yml@main
    secrets: inherit
    # with:
    #   server: https://kitshn.<zone>   # the default is https://kitshn.yarden-zamir.com
```

- The workflow signs in with the repo's GitHub Actions OIDC token, through `/deploy/op/*`. A pull request from a fork gets no token, so it does not deploy.
- The `repo:<owner/name>` Member needs a `control` Wire on each card that it deploys to. The approval of a first deploy adds that Wire. For a card that you name with `card`, add the Wire on the map yourself.
- A new repo joins no Member set. Its first run makes the `repo:<owner/name>` Member, which holds no Wire, so the run is refused. Then an owner wires that Member, or puts it in a set such as `github:<owner>` on the map, and you run the workflow again.
- Secrets stay out of the run log: the CLI writes `::add-mask::` on stderr for each secret that it gets (`vault get`, `vault run`, `secrets.read`, `github.mint_token`, the `KITSHN_*` secrets of a deploy, with their base64, URL and JSON forms), so a later step shows `***`. A step whose stderr a tool prefixes (`turbo`, `nx`, `concurrently`) or sends to a file sets `KITSHN_NO_GH_MASK=1`, or the mask line would print the secret.
- If a secret still lands in a run log, delete that run's logs, then rotate the key: `kitshn op github.delete_run_logs '{"cardId":"<repo card>","runId":123456789}'` (a person, token or machine with `control` on the card; never the workflow itself; History records it), then `kitshn do <card> <rotateAction>`.
- Only a run on `main`, `master` or a tag deploys production. A push to any other branch, and a run that a comment, a review or `workflow_run` starts, runs as a preview. To deploy production from another branch, an owner sets `trustedRefs` on the `repo` card: `kitshn op github.link_repo '{"cardId":"<card>","repo":"owner/name","trustedRefs":["refs/heads/main","refs/heads/release/*"]}'` (a link again keeps every setting that it leaves out).

## The CLI

| Command | What it does |
| --- | --- |
| `kitshn check [--dir <app>] [--server <url>]` | Runs and checks `kitshn.recipe.ts` and prints each app as `<key>: <plugin> → <card>`. With `--server`, it also checks plugin configs and every env key on the server (`stores.check`, never a value) and shows the diff to the stored recipe, after a warning when the repo owner is not trusted. |
| `kitshn types [--dir <app>] [--server <url>]` | Writes `kitshn-env.d.ts` for the editor. |
| `kitshn deploy [--dir <app>] [--app <key>]` | Deploys each app (or tears down closed PR previews) in `needs` order. |
| `kitshn restart <card> [--service <name>]` | Restarts the running containers of a Compose app (`compose.restart`), with no rebuild. |
| `kitshn rollback <card> [--release <tag>] [--dir <app>]` | Starts a release that the machine keeps (`compose.rollback`; default: the one before the active release). In the app's repo, it reads the env as a deploy does; elsewhere kitshn reads it from the stores that you may use. |
| `kitshn redeploy <card> [--rebuild]` | Deploys an app again with its current store values (`deploy.redeploy`): on the machine, through the GitHub workflow, or it prints the command (exit 1). |
| `kitshn logs <card> [--plugin <kind>] [--live] [--tail <n>] [--dir <app>]` | Calls `<plugin>.logs`, or with `--live` follows `<plugin>.logs_live` in a Session. `--tail` is 1 to 5000, default 200. |
| `kitshn share <file\|localhost:<port>> --card <id> --hostname <name>` | Publishes a file, or shares a local port, and prints its address. |
| `kitshn share <port> [--ttl <dur>] [--machine <name>] [--room <room>] [--hostname <name>] [--public]` | Shares a local port with no card of yours: it makes a temporary card with a `local-port` workload on the machine (default: this joined machine, else the only online one) in the machine's Room, at `<port>-<machine>.<zone>`, prints the address and deletes the card when you press Ctrl-C or `--ttl` ends (`15m`, `1h`, `7d`; default `1h`, at most `7d`). `--public` adds a `view` Wire for `everyone` that ends with the TTL on the server even if the CLI is killed hard (the temporary card itself stays until deleted if the CLI cannot run its cleanup). |
| `kitshn try [--dir <app>] [--app <key>] [--port <n>] [--env KEY=VALUE]... [--check] [--no-build]` | Runs one `compose`, `"cf-app"` or `site` app on `127.0.0.1`. Env values come from `.env.local` and `--env`, with the defaults of the recipe; every missing or wrong key fails before Docker or wrangler starts. A `site` or `cfApp` runs its `build` first (`--no-build` skips it). A `cfApp` is bundled with the esbuild of `kitshn deploy` and gets `ASSETS`, its `kv` namespaces and its Durable Objects with local storage that goes when `try` stops; every env value is a secret binding. Crons do not fire. An Active Site also gets a local `/_kitshn/*` runtime. `--check` stops after the route check. |
| `kitshn op <name> [<json input> \| --input <file\|->] [--passkey] [--body <file>] [--intent <text>]` | Calls any kernel or plugin op. `--input` reads the JSON input from a file, or from stdin with `-`: use it for an input that is too large for an argument (keep the JSON small when combined with `--body`, because it travels in a header). |
| `kitshn tool list [--json]` | Lists the MCP tools of kitshn (`/mcp` `tools/list`) as `<name>\t<description>`, or the whole list with its input schemas as JSON. |
| `kitshn tool call <tool> [<json> \| --input <file\|->] [--arg key=value]... [--intent <text>] [--json]` | Calls one MCP tool (`tools/call`) and prints the op data, or the whole MCP result with `--json`. Each `--arg` sets one argument over the JSON input; its value is a JSON literal (`true`, `3`, `["a"]`) or else text: `kitshn tool call jobs.list --arg cardId=box`. A tool error exits 1; an Ask prints its `/ask` link and exits 3. |
| `kitshn apply [--dir <dir>] [--app <key>] [--machine <name>]` | Puts the `service` and `cardActions` apps of a local recipe (dotfiles, a home server) on this machine, or on `--machine`, through `/op`. Each goes to its `card`, else to the service card (or Actions-only card) of the machine named by the app key, which apply makes in Private; any other card of that machine with that name fails the apply until the app names its `card`. `service.apply` needs `exec.run` on the machine. |
| `kitshn mcp` | The one stdio MCP server of a machine: it sends each JSON-RPC line of stdin to `/mcp` with the CLI's credentials and prints each answer on stdout (diagnostics go to stderr). Its catalog adds two local tools: `local_mesh_list` and `local_mesh_fetch` reach the cards of the loopback mesh (left out with `KITSHN_MESH_PORT=off`). Client config: `{"mcpServers":{"kitshn":{"command":"kitshn","args":["mcp"],"env":{"KITSHN_SERVER":"https://kitshn.example.com"}}}}`. It reads the credentials on each call: when a `kitshn login` expires, calls fail with a JSON-RPC error until you run `kitshn login` again in a terminal; the client needs no restart. |
| `kitshn vault list [<store>]` | Lists the vaults that you see (cards with `values_meta`: id, name, Room), or the key names of one card that you may read. Never a value. |
| `kitshn vault run <store>[,<store>...] -- <command...>` | Runs a local command with every key of the stores in its environment (`secrets.inject`), replacing matching environment variables like dotenv; a later store wins a key that two give. Writes nothing to disk, forwards signals cleanly and exits with the command's code (also when a background process keeps its output open). Output to a pipe, a file or a CI log shows each secret (never a plain value) as `[secret]`, also URL-encoded, base64 or JSON-escaped; a terminal gets it as it is. |
| `kitshn vault get <store> <KEY>` | Prints one value as it is, with no newline, for a pipe: `kitshn vault get personal TOKEN \| tool`. A vault with `offlineCacheTtl` (such as `24h` in its `values_meta`) is still read live, and only when kitshn is unreachable do `get` and `run` read an encrypted copy under the OS keychain, saying so on stderr. |
| `kitshn vault set <store> <KEY> [--raw]` and `kitshn vault delete <store> <KEY>` | Sets a key from stdin only, so the value never shows in `ps` (`printf %s "$VALUE" \| kitshn vault set personal TOKEN`); one trailing newline is cut unless `--raw`. `delete` removes a key with its preview value. A store is its card id, or its title in any case. |
| `kitshn clip [--ttl <dur>] [--once] [--to <machine> \| --card <id>] [--json]` and `kitshn clip --clear` | Puts stdin, else the clipboard of this computer, on a short-lived kitshn clipboard (`clipboard.write`). The text lives only in the Durable Object's memory (never disk, History, logs or an `/ask` page) for `--ttl` (default `2m`, `5s` to `15m`), at most 256 KiB. Without `--to` it is your own clipboard on every device of your identity and needs no Wire; `--to` uses a machine's clipboard and needs `use` on its place card. `--once`: the first paste deletes it. `clip` never prints the text. Example: `printf %s "$TOKEN" \| kitshn clip --once`. |
| `kitshn paste [--from <machine> \| --card <id>] [--clear] [--copy\|-c] [--json]` | Prints that clipboard's exact text with no newline (`clipboard.read`), for a pipe: `kitshn paste \| gh auth login --with-token`. `--clear` deletes it after the read, `--copy` also puts it on this computer's clipboard. Exits 1 when it is empty or expired. During a Pause, `clip` and `paste` are refused but `clip --clear` runs. |
| `kitshn git-cred [--write] get` | A git credential helper: for an `https://github.com/<owner>/<repo>` remote with a `repo` card, it answers a short-lived token (`github.mint_token`, read; `--write` for push, which needs `control`). Any other remote gets no answer. Set it up with `git config --global credential.https://github.com.helper '!kitshn git-cred'` (or `'!kitshn git-cred --write'`) and `git config --global credential.https://github.com.useHttpPath true`. |
| `kitshn login [--passkey]` | Logs a person in through the browser and keeps the Access tokens in the OS keychain, or in a 0600 file. It needs `cloudflared`: `KITSHN_CLOUDFLARED`, else `cloudflared` on `PATH`, else the copy of a joined machine's daemon (its data folder), else `/opt/homebrew/bin`, `/usr/local/bin` or `/usr/bin`. `--passkey` also logs in to the passkey route: it prints a link and a code, and waits until the person opens the link in a browser (desktop or phone), checks the code and approves. |
| `kitshn completion zsh\|bash\|fish` | Prints a shell completion script: `eval "$(kitshn completion zsh)"`, `eval "$(kitshn completion bash)"`, `kitshn completion fish \| source`. Tab completes commands and flags offline, and names from kitshn (machines, cards, Actions, stores, keys, ops, tools, Rooms) with the current identity within 1.5 s and `x-kitshn-no-ask: 1` (a Tab never makes an Ask), cached 15 s in the user's cache folder (names only). |
| `kitshn help [<command>]`, `kitshn <command> --help` | The grouped overview, or one command's synopsis, flags and examples. Never needs a login. |

- Every command but `check`, `types` and `try` needs `--server <url>` or `KITSHN_SERVER`; those three call a server only with `--server`.
- Credentials: `KITSHN_TOKEN=<client id>:<secret>` (an Access service token), the OIDC token of a GitHub Actions run with `id-token: write`, or a person's `kitshn login`.
- `--intent <text>` on any command that calls an op tells the approver why, if the call waits for approval.
- Exit codes: `0` ok, `1` refusal or failure, `2` bad arguments, `3` waiting for approval (`/ask/<askId>`).
- Errors end with the next command to run: `kitshn login`, the same command with `--as-machine` on a joined machine, `kitshn asks wait <askId>` for an Ask, or the synopsis of the command after a bad argument.

## Machines: run, ssh, copy, forward

A machine is a `place` card. Name it by its machine name or its card id. Each command calls one op under the one rule, so a Wire or an Ask gates it like any op.

| Command | What it does |
| --- | --- |
| `kitshn run <machine> [-n] [--cwd <dir>] [--env K=V]... [--secrets <store>]... [--detach] [--notify] [--json] [--timeout <s>] -- <command...>` | `exec.run`: runs the command with stdin, stdout and stderr byte for byte, and exits with its exit code (128 + the signal number when a signal ended it). `-n` sends no stdin. `--secrets` puts the keys of a card in the environment (it needs `control` with `secrets.read.*`, or full `control`, on that card). `--json` waits on kitshn and prints `{ exitCode, signal, stdout, stderr, truncated }`, with no stdin and output capped at 256 KiB; `--timeout` goes with `--json` only. `--detach` prints the Job id and leaves the Job running. `--notify` pushes you when it ends. |
| `kitshn run <machine> --sync [--dir <path>] [--out <path>]... [--cwd <subdir>] [--env K=V]... [--secrets <store>]... -- <command...>` | One-shot remote compute on a copy of a local folder (default: the current folder). It sends the files that git shows (tracked and untracked, without the ignored ones), or outside a repo every file but `.git` and `node_modules`, to a new scratch folder on the machine; runs the command in it (or in `--cwd`, a path inside it) with its output streamed; copies each `--out` path back into the folder; and deletes the scratch folder, also after a failure or Ctrl-C. Without `--out` it is one `exec.run` call whose script removes the folder on the machine even if the CLI drops; with `--out` it is two (run, then copy back and delete). The calls of a run are the same each time, so an Ask approved `once` matches when you run the command again. It exits with the command's code. The command gets no stdin. `--out` and `--cwd` take relative paths that stay inside the folder, and a symlink that points outside the folder is neither sent nor copied back. Example: `kitshn run gpu-box --sync --out dist -- make build`. Needs `sh` and `tar` on the machine. |
| `kitshn do <card> <action> [<param>=<value>]... [--secrets <store>]... [--stdin] [--detach] [--notify] [--json]` | Runs an Action of the card (`action.<name>`) with typed params: a command Action on a machine card or any card placed on one, or an `http` Action of any card, which kitshn runs at once and answers with its end. An Action takes no `--env`: its environment comes from its own `secrets` and the `--secrets` stores only. `--notify` pushes you when it ends, over the Action's own `notify`. |
| `kitshn ssh [<user>@]<machine> [--user <name>] [-- <command...>]` | Runs OpenSSH with a short-lived key and certificate (`exec.ssh`), through kitshn: no open port and no key on the machine. It logs in as the user that the machine's daemon runs as, the only user that it may name. The first `kitshn ssh` to a machine keeps its host key in `known_hosts` of the kitshn config folder (`~/.config/kitshn`). The machine needs an OpenSSH server and one run of `sudo ~/.local/bin/kitshn ssh install` (the exact command `kitshn status` prints); when OpenSSH is missing on either side, kitshn prints the command that installs it. |
| `kitshn forward <machine> <port>[:<local>]` | Forwards a TCP port of the machine's loopback to `localhost` (`exec.forward`). Needs no sshd. Runs until Ctrl-C. |
| `kitshn connect <port card> [--port <local>]` | Connects to a TCP `port` card on `localhost` (`ports.connect`) and prints `connect to localhost:<port>`. |
| `kitshn cp <from> <to>` | Copies a file or folder into the folder `<to>` as a tar stream. One side or both are `<machine>:<path>`; between two machines, the bytes pass through this client. It needs `tar` on each machine (Windows 10 and later have it). A Windows machine reads its path by Windows rules: `kitshn cp 'win-box:C:\Program Files\App\app.log' ./logs`. |
| `kitshn send <path> <machine> [--name <file>]` | Sends one file into `~/Downloads/kitshn-inbox` of an online machine (`beam.send`, level `use` on its place card) over a live Session, and shows a desktop notification there. It checks the size and the SHA-256, never overwrites a file (a taken name gets `-1`, `-2`, ...), and prints `Sent <name> (<size>) -> <machine>:<path>`. It runs no shell on the machine, so a Wire with `ops: ["beam.send"]` lets a friend send files and nothing more. An offline machine fails at once with a hint to pass `--offline`; at most 2 GiB. |
| `kitshn send <path> <machine> --offline [--ttl <dur>] [--name <file>]` | Queues the file in kitshn's R2 (`files.drop_offline`, level `use` on the place card) for `--ttl` (default `7d`, `1h` to `14d`) and prints `Queued <name> (<size>) for <machine> (expires in <ttl>, drop <id>)`. The machine's daemon takes it when it connects (at once if online), checks the size and SHA-256, puts it in the same inbox with the same notification, and only then has kitshn delete it. At most 100 MiB per file, 32 files and 500 MiB waiting per machine. A Wire with `ops: ["beam.send"]` cannot use it: add `"files.drop_offline"` to its `ops`. Example: `kitshn send ./slides.pdf laptop --offline --ttl 2d`. |
| `kitshn ssh-agent --target <machine> [-- <command...>]` | An SSH agent whose keys stay on `<machine>`: `ssh` and `git commit -S` sign through `ssh-agent.sign` there (level `use`, an Ask prints its `/ask` link and waits), so this machine holds no private key. `kitshn ssh-agent init` on the key machine makes the key; `--env` prints `SSH_AUTH_SOCK` for a shell; `list --target <machine>` shows the keys. Linux and macOS only. |
| `kitshn stats <machine\|card> [--window 1h\|6h\|24h] [--kind place\|compose] [--json]` | The CPU, memory and disk of a machine (`place.stats`), or the CPU, memory, health, containers and preview cap of a Compose app (`compose.stats`), with the deploys in the window. Default `6h`. Needs `view`; the daemon keeps 24 hours in memory. |
| `kitshn jobs <machine\|card> [<jobId>] [--json]` | Lists the Jobs of a card, or shows one. |
| `kitshn jobs logs\|attach\|stop <machine\|card> <jobId> [--follow] [--stdin]` | Reads the output of a Job (`--follow` until it ends), attaches to a running Job, or stops it. |
| `kitshn asks [--json]` and `kitshn asks wait <askId\|link> [--timeout <s>]` | Lists your pending Asks, or waits for one: exits 0 approved, 1 denied or expired, 3 still waiting. |
| `kitshn-ssh <host> <command...>` | An ssh for `GIT_SSH_COMMAND=kitshn-ssh` and `rsync -e kitshn-ssh`: runs the command through `kitshn run` with `sh -c`. On a joined machine, the daemon binary has the same shim as `kitshn ssh-shim` (`GIT_SSH_COMMAND="kitshn ssh-shim"`). |

- `run`, `ssh` and `cp` exit with the remote exit code; a failure of kitshn itself exits 255, as ssh does. An Ask still exits 3.
- The first Ctrl-C sends INT to the command; a second one closes the Session, which stops it.
- Bytes flow in a Session: one WebSocket straight to the machine's session host (`kitshn-s-<placeId>.<zone>`). It needs `KITSHN_TOKEN` or a `kitshn login`; an attested agent on a joined machine goes through its daemon. A GitHub Actions run (`permissions: id-token: write`) opens its Sessions through `/deploy/session` of its `--server` with its OIDC token, so a deploy with a build and `kitshn run` work there too. When the dial fails, the CLI says why (no session host yet, Access or kitshn refused, the tunnel or the daemon is down).

### Approvals: `/ask/<askId>` and exit code 3

When a wire requires approval, the CLI prints `<server>/ask/<askId>` on stderr and exits `3`. After approval, run the same command again. The apps that `needs` the waiting app do not deploy in that run.

The first deploy of a `compose`, `cfApp` or `site` app without `card` is such an approval (`deploy.ensure_card`). The `/ask` page shows its `suggest` and env keys, and the approver decides each part on its own: the Room (a missing suggested Room is the default to create), the machine of a `compose` app or of a `site` with `runsOn` (the live machines of Deploy machines that `runsOn` names), and each Wire (keep, change, drop, create a missing `{ email }` or `{ repo }` Member, or add one). Creating a Room or Member needs an approver who may do that on the Room kitshn, and no approved Wire may give more than the approver holds where the card lands. On approval, kitshn reruns the workflow and creates the Room, Members, card and Wires together; the repo gets `control` on the card, so later deploys find it without an Ask. Without an Ask (the repo holds the Room and machine), the CLI prints what it could not make.

To move an app from `cfApp` or `compose` to `site()`, change the recipe (same app key, no `card`) and merge it. The deploy of the default branch builds the site, then asks the Owner on `/ask` to move the card: the page shows the driver and place before and after, what kitshn retires, what it deletes for good (KV namespaces, Durable Object data) and the hostnames. On approval, kitshn reruns the workflow. The card keeps its id, Room, Wires, links and keys, and becomes a site on `place-edge` (or, with `runsOn`, on the machine of its Compose app). kitshn deletes the old Worker script with its KV namespaces and Durable Object data, or stops the old Compose project and keeps its volumes, and the CLI prints what it could not retire. Undo cannot bring a Worker back. The move needs `cf-app.teardown` or `compose.remove` on the card besides `control` on the card and its Room; a repo moves only cards that it deployed; kitshn refuses it while previews of the app are open. The pull request that makes the change skips its preview with a note, and an Owner who deploys moves the card with no Ask.

## Call kitshn as an agent

Every owner ability is an op. Three routes run the same ops under the same rule:

- `POST <server>/op/<name>` with the JSON input as the body.
- `POST <server>/mcp`: an MCP server (JSON-RPC 2.0 over HTTP POST) with `initialize`, `tools/list` and `tools/call`. Its tools are the kernel ops and the plugin ops that take and give JSON.
- `kitshn op <name> '<json>'`.

Rules for all three:

- Send the Access service token as the `cf-access-client-id` and `cf-access-client-secret` headers. The CLI reads them from `KITSHN_TOKEN`.
- The answer is `{ ok: true, data }`, `{ ok: false, error }`, or `{ ok: false, askId }`. With `askId`, give the approver `<server>/ask/<askId>`. Read `ask.read { askId }` until its `state` is `approved`, then make the exact same call again: it runs once. `denied` and `expired` mean that the same call does not run.
- A `tools/call` result carries the same object. An Ask result also has `state: "pending"`, the full `askUrl` and a `message`, with `isError: false`.
- Tell the approver why you ask: the `x-kitshn-intent` header (URI-encoded) on `/op`, `--intent` on the CLI, or the `_intent` argument on `/mcp`. Ask for a window with `x-kitshn-ask-duration` or `_duration` (`once`, `15m`, `1h`, `24h`, `forever`). A background read that must never page an approver sends `x-kitshn-no-ask: 1`: a call that would make an Ask is refused instead (403 `refused`), and a waiting approval stays for the real call.
- An op with a raw body (`files.publish`) is not an MCP tool: use `/op/<name>` or `kitshn share`.
- An op that moves bytes (`exec.run`, `exec.ssh`, `exec.forward`, `ports.connect`, `jobs.attach`, `compose.logs_live`) answers a Pass for a Session, which the CLI opens: use the commands of [Machines](#machines-run-ssh-copy-forward). Over `/op` or `/mcp`, `exec.run` with `wait: true` answers the exit code and the output with no Session.
- From a shell, `kitshn tool list` and `kitshn tool call <tool>` reach the same tools; `kitshn mcp` serves them to an MCP client over stdio.
- A Wire with a passkey step needs `/op/passkey/<name>` (`--passkey`) from a passkey session. MCP has no passkey route: ask a person to do it on the map.
- `/api/state` and the map are for people only. Read the map with the `state.read` op.

### Cards are made of capabilities

A card has no kind. It holds capabilities (`workload`, `place`, `proxy`, `repo`, `zone`, `values_meta`, `actions`, `data`, `external:<plugin>`), and the map draws it from them; `state.read` lists them. Any card also holds secrets and values (`kitshn vault set <card> KEY`). Guide: [docs/user/cards.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/cards.md).

```sh
kitshn op card.set_capability '{"cardId":"notes","capability":"values_meta","config":{"allowInPreviews":false}}'
kitshn op card.remove_capability '{"cardId":"notes","capability":"values_meta"}'
kitshn op card.set_place '{"cardId":"docs","placeId":"<machine card id>"}'   # a site between place-edge and a machine
kitshn op place.set_ingress '{"placeId":"<machine card id>","ingress":"lan"}'
```

- `card.set_capability` and `card.remove_capability` (`control` on the card) write only a `workload`, `values_meta` and an `external:<plugin>` capability. Every other capability changes through its own op: `actions.configure`, `site.configure`, `proxy.configure`, `place.set_ingress`, `github.link_repo`.
- kitshn refuses a card that breaks a rule of a capability (`requires`, `conflictsWith`): a machine card takes no workload, and `data` (an Active Site) needs a workload. A workload keeps its driver: remove it before you add another driver.

### On a joined machine

The `kitshn` binary of the daemon also runs the CLI above. It takes the server from `machine.json` when `KITSHN_SERVER` is not set. These commands read kitshn:

| Command | What it reads |
| --- | --- |
| `kitshn state [--json]` | The Rooms, cards, places, Wires and Asks that this identity reaches (`state.read`). |
| `kitshn inspect [<cardId>] [--json]` | The diagnostics of one card, or of the whole kitshn (`diagnostics.read`). |
| `kitshn plugins [--json]` | The edge and machine plugins, their ops and the runtime flags (`plugins.list`). |
| `kitshn ops [--json]` | The ops that kitshn offers as MCP tools (`/mcp` `tools/list`). |
| `kitshn status [--json]` | This machine, its key and its daemon. |
| `kitshn mesh [--json]` | The loopback mesh: the `http://<name>.kitshn.localhost:<port>` address of each peer card that this machine reaches. Exits 1 when it is off. |

The loopback mesh is on by default, on port 4783. On a machine shared by several OS users, any of them can borrow the machine's access through it (K-701): set `KITSHN_MESH_PORT=off` (or another port) in the environment of the daemon service, then restart it. It listens on `127.0.0.1` and `::1` only. A browser, `curl` or script on the machine then opens a peer card at `http://<name>.kitshn.localhost:<port>`, where `<name>` is the first label of the card's hostname (the slug of a `proxy` card), or its card id when two cards share that label (a `*.localhost` name needs no DNS or hosts file). For a card on another machine the daemon adds the machine's token; a card on this same machine gets the request straight on its local port or socket. It serves only the cards of the machine's reach list (its Wires), checked on each request, and refuses cross-site subrequests, iframes, and non-GET/HEAD navigations from other sites.

Each command that calls kitshn needs one identity:

- `KITSHN_ATTEST=<token>` or `KITSHN_ATTEST_FILE=<file>`: the attested agent that a plugin (such as T3 Code) gave you. kitshn acts as that agent alone, and the machine token only gets it through Access.
- `KITSHN_TOKEN=<id>:<secret>`: that service token.
- A person's `kitshn login`, for the commands of the app CLI above.
- `--as-machine` (before or after the command): the whole machine. Use it only when the task asks for it.

When you cannot read `machine.json`, a command with `KITSHN_ATTEST` goes through the daemon socket (`KITSHN_PLUGINS_SOCKET`, else `/run/kitshn-plugins/plugins.sock`).

## Debug a failed deploy

| Message or sign | Cause and fix |
| --- | --- |
| `kitshn.recipe.ts has N issue(s)` or `kitshn.recipe.ts failed` | Run `kitshn check` and fix each named path or the error of the recipe. |
| `the env of <card> is not ready: <KEY> ...` | Set the key in a store wired to the card (or `<card>-secrets` / `<card>-values`), or as a `KITSHN_<KEY>` secret; `kitshn check --server` names where each key comes from. |
| `Refused: needs control on ...` | Add a `control` Wire for `repo:<owner/name>` on the card in kitshn. |
| `A pull request run without a pull request number cannot control cards` | The run is a preview: its branch is not a trusted ref, or a comment, review or `workflow_run` started it. Deploy from `main`, or add the branch to `trustedRefs` on the `repo` card. |
| `The repo <owner/name> has another GitHub id` | The repo was deleted and made again under the same name. An owner deletes the old `repo:<owner/name>` Member, then the next run makes a new one. |
| `waits for approval` and exit 3 | Give the `/ask` link to the approver, then run the same command again. |
| `kitshn finds the card of an app without card only in a GitHub Actions run` | Deploy from GitHub Actions, or set `card` in `kitshn.recipe.ts`. |
| `skipped (the recipe sets no previews for it)` | Add `previews: true` to preview that app. |
| A Compose app gives no answer | Mount `${KITSHN_SOCKET_DIR}` into the container and serve HTTP on `default.sock` in it, or set `port` in the recipe. |
| `the health check of <card>-<slot> did not pass` | The new release did not answer in time; the old one still serves. Read the log lines of the deploy, fix the app or raise `healthcheck.timeoutMs`. |
| `listens on ${KITSHN_PORT}` | A blue-green app with `port` must listen on `${KITSHN_PORT}` in its Compose file. |
| `an op on <card> is in progress` | Another deploy, rollback or restart of the card runs; wait for it to end. |
| A Compose container misses a value | A secret or value of the app reaches only the services that name it (K-822): `environment: [NAME]` or `environment: { NAME: ${NAME} }`. Every service gets the `KITSHN_*` variables. |
| `The machine ... is offline` from `deploy.start` | A bundle deploy streams to the machine over a Session, so the machine must be online. Start its daemon and run the deploy again. |
| `cf-app.main` is missing | A `cfApp` is custom Worker JS. A site of static files alone is `site()`. |
