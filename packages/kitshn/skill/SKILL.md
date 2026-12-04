---
name: kitshn
description: Deploy an app repo with kitshn v3, write or fix its kitshn.config.ts, run an app locally with kitshn try, call kitshn ops, or handle a kitshn approval (/ask link, exit code 3). Use when a repo has or needs kitshn.config.ts, when a task names kitshn, a kitshn card, room, wire or deploy, or when a task asks how to host, deploy or share something with kitshn.
license: MIT
---

# kitshn

kitshn deploys apps from a repo to the Cloudflare edge and to the owner's machines. Each app is a **card** in a **room**. **Wires** on a room or a card give a member `view`, `use` or `control`. A card or room with `public: true` is open to everyone for `view`.

The source of truth is [docs/v3/architecture.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/v3/architecture.md). Run `kitshn` with no arguments to print CLI usage.

## Choose how to ship

| Need | Field in `kitshn.config.ts` | Target |
| --- | --- | --- |
| Docker Compose app (with or without `build:`) | `compose` | A placed `compose-app` card on a machine. |
| Static website on Cloudflare (supports `_headers`, `_redirects`, multi-hostnames) | `"cf-app"` with `assets` | A `cf-app` card (Workers Static Assets). |
| Cloudflare Worker (optional `assets`, `kv`, `durableObjects`, `crons`, `vars`) | `"cf-app"` with `main` | A `cf-app` card on the edge. |
| Small folder or single file in R2 | `site` or `file` | A `site` or `file` card (`files.publish`). |
| TCP or UDP game server port | `ports` | A `ports` card on a machine. |
| Custom external plugin | `plugin` | `<kind>.deploy`. |

## The recipe: `kitshn.config.ts`

The file holds values only: one object literal, with no loops, conditions, calls or other imports. kitshn reads it as data and never runs it.

```ts
import { defineApps } from "kitshn";

export default defineApps({
  web: {
    compose: { file: "compose.yml", hostname: "web.example.com", runsOn: ["docker", "arch:arm64"] },
    room: "Games",
    previews: {
      hostname: "web-pr-{pr}.example.com",
      public: true,
      stores: { "web-secrets": "web-preview-secrets", flags: null },
    },
    stores: {
      "web-secrets": { kind: "secret-store", keys: ["DATABASE_URL"] },
      flags: { kind: "value-store" },
    },
    backup: { paths: [], service: "db", dump: ["sh", "-c", "pg_dump -U app app > /data/dump.sql"] },
  },
  docs: {
    "cf-app": { assets: { folder: "dist" }, hostname: ["docs.example.com", "example.org"] },
    previews: { hostname: "docs-pr-{pr}.example.com" },
    needs: { apps: ["web"] },
  },
  api: {
    "cf-app": {
      main: "server/worker.ts",
      compatibilityDate: "2026-10-01",
      build: "npm ci && npm run build",
      assets: { folder: "web/dist", runWorkerFirst: true },
      durableObjects: { STORE: "AppStore" },
      hostname: "api.example.com",
    },
  },
});
```

- One app: `export default defineApp({ ... })`; its key is `app`. Several: `defineApps`, up to 10 apps.
- Write no card ids. In GitHub Actions, a `compose` or `"cf-app"` app without `card` finds its card by repo and app key (`deploy.ensure_card`). The first deploy of a new app asks the Owner to create the card: see [Approvals](#approvals-askaskid-and-exit-code-3).
- `card` (optional escape hatch): the card id that the app deploys to. Set it to deploy onto a named card, or to deploy a `compose` or `"cf-app"` app from outside GitHub Actions. Other apps (`site`, `file`, `ports`, `plugin`) deploy to the card with the app key as id when `card` is missing.
- `room` and `public` (`compose` and `"cf-app"` without `card` only): the Room (name or id) and the visibility of the card that a first deploy creates. kitshn reads them only then; after that, the map decides.
- `branch`: optional push branch filter in GitHub Actions (defaults to the repository's default branch).
- `compose: { file, hostname, port?, build?, runsOn? }`:
  - `runsOn`: the labels that a machine needs to run a new card, such as `["docker", "os:linux", "arch:arm64"]`. Default `["docker"]`. Labels are lowercase letters, digits, `.`, `_`, `:` and `-`.
  - `hostname` accepts one hostname or up to 5 hostnames (`string | string[]`, extra zones via `KITSHN_ZONES`).
  - Without `port`, the app serves HTTP on `$KITSHN_DEFAULT_SOCKET` (`$KITSHN_SOCKET_DIR/default.sock`). kitshn also injects `KITSHN_DATA_DIR`, `KITSHN_LOG_DIR`, `KITSHN_PARAMS_FILE`, `KITSHN_RECIPE`, `KITSHN_ENVIRONMENT`, and `KITSHN_DEPLOYMENT`.
  - When `file` uses `build:` (or `build: true`), kitshn uploads a source tar.gz (including `.git`, excluding `./node_modules`) to R2 and runs `docker compose -p <cardId> up -d --build` asynchronously on the target machine.
- `"cf-app": { main?, compatibilityDate?, compatibilityFlags?, build?, assets?, kv?, durableObjects?, crons?, vars?, hostname? }`:
  - Set `main` (Worker), `assets` (static site), or both. TypeScript `main` modules are bundled with esbuild automatically.
  - Supports `KITSHN_ARTIFACT_PATH` / `KITSHN_ARTIFACTS` from an earlier build job.
- `previews`:
  - `hostname`: pattern containing `{pr}` (e.g. `app-pr-{pr}.example.com`). Pull requests create an ephemeral preview card (`<base>-pr-<pr>`) on the same machine as the prod card, and closing the PR tears it down (including Compose volumes).
  - `public`: `true` opens the preview card to everyone (`view`); default `false` keeps it in `room` (or `Owner`).
  - `stores`: swap a store card for previews or set `null` to omit it.
- Secrets and variables:
  - Both `KITSHN_<NAME>` GitHub secrets/variables (from `$KITSHN_PARAMS_JSON`) and `stores` (`secret-store` / `value-store` cards) are forwarded to `compose`, `cf-app` (with `main`), and `plugin` apps (`stores` overrides `KITSHN_<NAME>` on duplicate keys).
- `needs.apps`: deploy after those apps of the same file.
- `backup` (machine apps only): `compose` takes `paths: []` with `dump` + `service`; `ports` takes 1 path; `plugin` takes 1+ paths.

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
```

The repo's `repo:<owner/name>` Member needs a `control` Wire on its production card(s) on the kitshn map, or an approved `/ask` for the op. GitHub Actions OIDC calls reach `/deploy/op/*` and `/deploy/bundle` through the public `/deploy` Access rule and are verified by the `github` plugin against `DEPLOY_OWNER_IDS` and the preview actor gate.

## The CLI

| Command | What it does |
| --- | --- |
| `kitshn check [--dir <app>]` | Checks `kitshn.config.ts` and prints each app as `<key>: <plugin> → <card>`. Calls no server. |
| `kitshn deploy [--dir <app>] [--app <key>]` | Deploys each app (or tears down closed PR previews) in `needs` order. |
| `kitshn logs <card> [--plugin <kind>] [--live] [--tail <n>] [--dir <app>]` | Calls `<plugin>.logs`, or streams `<plugin>.logs_live`. |
| `kitshn share <file\|localhost:<port>> --card <id> --hostname <name>` | Publishes a file, or shares a local port, and prints its address. |
| `kitshn try [--app <key>] [--port <n>] [--env KEY=VALUE]... [--check]` | Runs one `compose`, `cf-app` or `site` app on `127.0.0.1`. |
| `kitshn op <name> [<json input>] [--passkey] [--body <file>]` | Calls any kernel or plugin op. |

Exit codes: `0` ok, `1` refusal or failure, `2` bad arguments, `3` waiting for approval (`/ask/<askId>`).

### Approvals: `/ask/<askId>` and exit code 3

When a wire requires approval, the CLI prints `<server>/ask/<askId>` on stderr and exits `3`. After approval, run the same command again. The apps that `needs` the waiting app do not deploy in that run.

The first deploy of a `compose` or `"cf-app"` app without `card` is such an approval (`deploy.ensure_card`). For a `compose` app, the `/ask` page lists the live machines that carry every `runsOn` label (updating live if labels are added after the Ask was created), and the approver picks one. On approval, kitshn automatically reruns the GitHub Actions workflow, creates the card, grants a `control` Wire to the repo, and later deploys find it without an Ask.

## Debug a failed deploy

| Message or sign | Cause and fix |
| --- | --- |
| `kitshn.config.ts has N issue(s)` | Run `kitshn check` and fix each named path. |
| `Refused: needs control on ...` | Add a `control` Wire for `repo:<owner/name>` on the card in kitshn. |
| `waits for approval` and exit 3 | Give the `/ask` link to the approver, then run the same command again. |
| `kitshn finds the card of an app without card only in a GitHub Actions run` | Deploy from GitHub Actions, or set `card` in `kitshn.config.ts`. |
| A Compose app gives no answer | Listen on `$KITSHN_DEFAULT_SOCKET` (`$KITSHN_SOCKET_DIR/default.sock`), or set `port` in the recipe. |
