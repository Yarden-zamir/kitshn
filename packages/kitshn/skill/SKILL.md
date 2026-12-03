---
name: kitshn
description: Deploy an app repo with kitshn v3, write or fix its kitshn.config.ts, run an app locally with kitshn try, call kitshn ops, or handle a kitshn approval (/ask link, exit code 3). Use when a repo has or needs kitshn.config.ts, when a task names kitshn, a kitshn card, room, wire or deploy, or when a task asks how to host, deploy or share something with kitshn.
license: MIT
---

# kitshn

kitshn deploys apps from a repo to the Cloudflare edge and to the owner's machines. Each app is a **card** in a **room**. **Wires** on a room or a card give a member `view`, `use` or `control`. A card or room with `public: true` is open to everyone for `view`.

The source of truth is [docs/v3/architecture.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/v3/architecture.md). `kitshn` with no command prints the usage of the CLI that you have. Until the cutover, the v3 CLI is `dist/kitshn-v3.mjs` of `packages/kitshn` (`node scripts/build.ts --v3`).

## The recipe: `kitshn.config.ts`

The file holds values only: one object literal, with no loops, conditions, calls or other imports. kitshn reads it as data and never runs it.

```ts
import { defineApps } from "kitshn";

export default defineApps({
  web: {
    compose: { file: "compose.yaml", hostname: "web.example.com" },
    stores: {
      "web-secrets": { kind: "secret-store", keys: ["DATABASE_URL"] },
      flags: { kind: "value-store" },
    },
    previews: { stores: { "web-secrets": "web-preview-secrets", flags: null } },
    backup: { paths: [], service: "db", dump: ["sh", "-c", "pg_dump -U app app > /data/dump.sql"] },
  },
  docs: { site: { output: "dist" }, needs: { apps: ["web"] } },
  mc: {
    ports: { hostname: "mc.example.com", port: 25565, protocol: "tcp", srv: "minecraft" },
    backup: { paths: ["world"], stop: ["rcon", "stop"], start: ["rcon", "start"] },
  },
  nix: { plugin: { kind: "nix", config: { flake: ".#app" } } },
});
```

- One app: `export default defineApp({ ... })`; its key is `app`. Several: `defineApps`, up to 10 apps.
- Each app sets **exactly one** plugin field:

  | Field | Plugin and deploy op | What it deploys |
  | --- | --- | --- |
  | `compose: { file, hostname, port? }` | `compose.deploy` on a machine | A Docker Compose app. Without `port`, it serves HTTP on the Unix socket `$KITSHN_SOCKET_DIR/app.sock`. With `port`, it listens on that loopback port. |
  | `"cf-app": { main, compatibilityDate }` | `cf-app.deploy` on the edge | A Worker. `main` is the **built** module; build it before the deploy. |
  | `site: { output }` | `files.publish` | Every file under `output`, except dot files. Build it before the deploy. |
  | `file: { path }` | `files.publish` | One file. |
  | `ports: { hostname, port, protocol, srv? }` | `ports.set` on a machine | A TCP or UDP game port: DNS records, doors and a relay. |
  | `plugin: { kind, config }` | `<kind>.deploy` | A custom plugin. kitshn passes `config` as is and never reads it. `kind` cannot be a built-in kind. |

- `card`: the card id that the app deploys to. Without it, the card id is the app key. Two apps cannot share a card. A Compose card id uses lowercase letters, digits, `-` and `_`.
- `needs.apps`: deploy after those apps of the same file. An app whose need failed or waits for approval does not deploy.
- `stores`: the `secret-store` and `value-store` cards that the app takes values from, by card id. `keys` limits the keys; without it, the app takes every key. Only `compose` and `plugin` apps take store values. A Compose app gets them as environment variables of `docker compose`, so `${NAME}` in the Compose file works. Two stores cannot give the same key.
- `previews.stores`: in a pull request run, swap a store for another store card, or `null` to leave it out. A store with no entry still gives its preview values.
- `backup` (machine apps only):
  - `compose`: only `dump` with `service`, the Compose service that runs it, and `paths: []`. kitshn backs up every named volume and the data folder.
  - `ports`: exactly one path, the world folder.
  - `plugin`: at least one path.
  - Optional `dump`, or `quiesce` with `resume`, or `stop` with `start`. Without them, kitshn pauses the app for a two-pass backup.

## The CLI

| Command | What it does |
| --- | --- |
| `kitshn check [--dir <app>]` | Checks `kitshn.config.ts` and prints each app as `<key>: <plugin> → <card>`. It calls no server. |
| `kitshn deploy [--dir <app>] [--app <key>]` | Deploys each app with the deploy op of its plugin, in `needs` order. |
| `kitshn logs <card> [--plugin <kind>] [--live] [--tail <n>]` | Calls `<plugin>.logs`, or streams `<plugin>.logs_live`. Without `--plugin`, the recipe gives the plugin of the card. |
| `kitshn share <file> --card <id> --hostname <name>` | Publishes a file and prints its address. |
| `kitshn share localhost:<port> --card <id> --hostname <name>` | Shares a local port at the address. |
| `kitshn try [--app <key>] [--port <n>] [--env KEY=VALUE]... [--check]` | Runs one app on this machine. See below. |
| `kitshn op <name> [<json input>] [--passkey] [--body <file>]` | Calls any kernel or plugin op, such as `kitshn op card.move '{"cardId":"web","toRoomId":"team"}'`. |

Every command but `check` and `try` calls `/op/<plugin>.<op>` of the server: the same endpoint as the UI and `/mcp`. Set the server with `--server` or `KITSHN_SERVER`. Give credentials with `KITSHN_TOKEN=<client id>:<secret>` of a service token. In GitHub Actions, give the job `permissions: id-token: write` instead; the CLI then uses the OIDC token of the repo.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | A refusal or a failed step. The error line names the reason, such as the level that the caller lacks. |
| 2 | Bad arguments. |
| 3 | The op waits for an approval. |

### Approvals: `/ask/<askId>` and exit code 3

When a wire says that a member must approve, the op does not run. The CLI prints `<op> waits for approval. Approve it here: <server>/ask/<askId>` on stderr and exits 3. In a deploy, the other apps still deploy, but the apps that need the waiting app do not.

1. Give the `/ask` link to the approver. You cannot approve your own ask.
2. After the approval, run the **same** command again. A one-time approval covers the exact op, target and input once. A different input asks again.
3. The approver can also grant a time window (`15m`, `1h`, `24h` or `∞`). Calls inside that window run at once.

An op that needs a passkey fails with the code `passkey`. Run it again with `--passkey` from a session that logged in with a passkey.

### `kitshn try`

`kitshn try` runs one app of `kitshn.config.ts` on `127.0.0.1` and calls no kitshn server and no Cloudflare. It builds nothing: build a `site` or `cf-app` first.

- `compose`: `docker compose up --build` in the repo, with `KITSHN_SOCKET_DIR` and the store values. A socat container forwards the port of `try` to `app.sock`. An app with a recipe `port` answers on that port.
- `site`: the `output` folder in `wrangler dev`.
- `cf-app`: the `main` module in `wrangler dev`, with local storage.
- `file`, `ports` and `plugin` apps do not run here.

Store values come from `.env.local` in the app folder, then from each `--env KEY=VALUE`. When every store of the app lists its `keys`, the app gets only those keys, and a missing key fails. `previews.stores` has no effect here.

`--check` stops after the route check and exits 1 when the address gives no answer or a 5xx. Without `--check`, it prints the address and runs until Ctrl-C or until the app stops. The first Ctrl-C stops the app; a second one kills it at once. Every exit removes the containers, volumes, local images and temporary files that `try` made. `--app <key>` picks one app of `defineApps`, and `--port <n>` fixes the port.

## Debug a failed deploy

| Message or sign | Cause and fix |
| --- | --- |
| `kitshn.config.ts has N issue(s)` | Run `kitshn check` and fix each named path. |
| `waits for approval` and exit 3 | Give the `/ask` link to the approver, then run the same command again. |
| A refusal, exit 1 | The caller has no wire with the level that the op needs. Ask the owner for a wire, or for a wire with `asks`. |
| `The stores A and B both give KEY` | Limit `keys`, so that one store gives each key. |
| `The site folder ... does not exist` | The build did not run before the deploy, or `output` is wrong. |
| The app does not come up | Run `kitshn try --check`: it runs the app on your machine with its logs. |
| A Compose app gives no answer | It must listen on `$KITSHN_SOCKET_DIR/app.sock`, or on the loopback port of the recipe. |
