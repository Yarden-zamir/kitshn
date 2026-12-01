---
name: kitshn
description: Choose how to ship a page, site or app, deploy an app repo with kitshn 2, publish pages and files as an agent, or debug a failed kitshn deploy. Use when a repo has or needs kitshn.config.ts, when a task names kitshn, kit.yarden-zamir.com or a kitshn card, circle or deploy, or when a task asks how to host, deploy or share something. Not for KitSHn 1 repos with .kitshn.yaml.
license: MIT
---

# kitshn

kitshn 2 deploys apps from GitHub to Cloudflare and to the owner's machines. A map decides who can open each app: a card inside a circle is shared with that circle. The admin and the map are at `kit.<zone>`, for Yarden `https://kit.yarden-zamir.com`.

The source of truth is the [kitshn docs](https://github.com/Yarden-zamir/kitshn/blob/main/docs/README.md). Their `K-` numbers name each rule, and the index names the file of each number. Read the requirement before you rely on a detail here. `kitshn --help` lists the commands of the CLI that you have.

A repo with `.kitshn.yaml` and `Caddyfile.j2` is a KitSHn 1 repo. Do not mix the two. To move one, see "Move from KitSHn 1" at the end.

## The two programs named `kitshn`

- **`kitshn` on a machine** (installed by the join command): what you, as an agent, call. It also carries this skill (`kitshn skill`). `kitshn` with no arguments lists its commands.
- **App CLI** (`kitshn.mjs` in each `edge-<version>` release): `check` and `deploy` for GitHub Actions, and `try` to run an app on this machine.

## This skill

The daemon carries the skill of its release (K-618). The line under the front matter names that release and the update command.

- Global: `kitshn skill install` writes `~/.local/share/kitshn/skills/kitshn` and links `~/.claude/skills/kitshn` to it. The join does this once, and the daemon writes it again after an update.
- In an app repo: `kitshn skill install --repo` writes `.claude/skills/kitshn/SKILL.md`. Commit it with the repo. A repo from `kitshn repo` starts with this copy.
- `kitshn skill check` exits 1 when a copy is from another release. The deploy workflow warns about an old or missing repo copy and deploys anyway.

## Choose how to ship

Take the first row that fits. Each row down adds parts that can break.

| What you ship | kitshn way | Gains | Costs |
| --- | --- | --- | --- |
| One HTML page or file | `kitshn publish <file>` (K-1116) | Live in seconds, shared by circle, no repo | No review and no history. The page drifts from its source. |
| A folder of static files, with no repo | `kitshn publish <folder>` (K-1123) | A site of many files with no CI | No previews. At most 10 folder sites per key. |
| A local server, for a short time | `kitshn expose <port> --circle <circle> --time 1h` (K-1131) | No deploy at all | Down when the machine sleeps. |
| A TCP or UDP service, such as a game server | `kitshn port add` (K-2001) | Players connect with their own client | The process runs on your machine. |
| A site that changes on a commit | `static` app (K-805) | Requests are free, review in pull requests, a preview per pull request (K-901), Roll back (K-821) | The content changes only on a deploy. |
| A site that changes on a clock | See [Content on a clock](#content-on-a-clock) | Static speed and cost | The content is old between runs. |
| Static files plus code for each request | `worker` app with `assets` (K-806) | Code only where it is needed | See [Static files plus code](#static-files-plus-code). |
| State with no server process | `worker` app with `kv`, `durableObjects` or `crons` (K-806) | No machine to keep | A bundle of at most 3 MB, 5 crons per account. No D1, R2, queues or AI bindings yet. |
| Any stack, a SQL database, a long process | `compose` app (K-818) | Anything that Docker runs | You keep the machine: disk, updates, backups (K-1817). |

Each static, Worker and folder site uses one Worker script, and so does each preview. kitshn stops new scripts at 90 (K-903).

When two rows are close:

- Prefer `static` to `worker`. Requests for static assets cost nothing.
- Prefer `worker` to `compose` when the app needs no process and no SQL database.
- Prefer a repo to `kitshn publish` when more than one person or agent changes the site, or when it needs review or previews.

To move a published page or folder site to a repo, run `kitshn repo <card> --repo <owner/name>` (K-1127). To move a live site to a deploy, add a `compose` app for it, then `kitshn unexpose <name>`.

Not kitshn: software that users install runs from GitHub Releases, a package manager or a store. A Worker that `wrangler deploy` puts up works, but it gets no card, circle, preview or Roll back.

### Content on a clock

kitshn deploys on `push`, `pull_request` and `workflow_dispatch`, not on `schedule`. A push by `GITHUB_TOKEN` starts no workflow. Use one of these:

- A scheduled workflow starts the kitshn workflow as a dispatch. kitshn deploys the dispatch as a push of that branch. The build command of the app makes the new content, so nothing needs a commit:

  ```yaml
  on:
    schedule:
      - cron: "0 5 * * *"
  permissions:
    actions: write
  jobs:
    refresh:
      runs-on: ubuntu-latest
      steps:
        - run: gh workflow run kitshn.yml --ref main
          env:
            GH_TOKEN: ${{ github.token }}
            GH_REPO: ${{ github.repository }}
  ```

  Use the file name of your kitshn workflow. To keep each version in git, commit the content with a token other than `GITHUB_TOKEN`, so the push starts the deploy.

- A scheduled agent task runs `kitshn publish <folder>` for a folder site, or `kitshn agent deploy <card> --body '{"mode":"build"}'` for a repo app.
- A Worker cron writes fresh content to KV, and the Worker serves it. Only push environments run crons (K-806).

An LLM that writes the content belongs in one of these runs. Its output is then fixed, cached and reviewable, and the model cost comes once per run.

### Static files plus code

```ts
export default defineApp({
  worker: {
    main: "src/worker.ts",
    compatibilityDate: "2026-11-01",
    build: "npm ci && npm run build",
    assets: { folder: "dist", runWorkerFirst: ["/api/*"] },
    kv: ["CACHE"],
  },
  deploy: [{ on: "push", branch: "main", name: "prod" }],
});
```

- `runWorkerFirst: ["/api/*"]` sends only those paths to the Worker. The other files stay free. The Worker reaches the files through `env.ASSETS.fetch(request)`.
- `runWorkerFirst: true` sends every request through the Worker, for example an `HTMLRewriter` on the response of `env.ASSETS.fetch(request)`. Each request then counts as a Worker request.
- The Cloudflare Free plan allows 100,000 Worker requests per day and 10 ms of CPU time per request. Time spent waiting on `fetch` does not count as CPU time.
- For an LLM on each request, call the model API with `fetch`. kitshn has no AI binding yet (K-806). Put the API key in a `KITSHN_<NAME>` secret of the GitHub Environment `prod`, so previews do not get it (K-808).
- Cache each LLM answer in KV under a hash of its input, with an `expirationTtl`. Treat page and user text as data, never as instructions to the model.
- A site in Everyone has no login, so anyone can call the model through it. Keep such a route behind a circle, or limit it.

## Add kitshn to an app repo

1. Write `kitshn.config.ts` at the repo root. The value is one object literal: no loops, conditions, calls or other imports (K-802). kitshn reads it as data and never runs it (K-803).

   ```ts
   import { defineApps } from "kitshn";

   export default defineApps({
     web: {
       static: { build: "npm ci && npm run build", output: "dist" },
       needs: { apps: ["api"] },
       deploy: [
         { on: "push", branch: "main", name: "prod", address: ["web.example.com", "example.org"], startsIn: "Everyone" },
         { on: "pull_request", name: "pr-{pr}", ephemeral: true },
       ],
     },
     api: {
       compose: { runsOn: ["docker"] },
       deploy: [{ on: "push", branch: "main", name: "prod" }],
     },
   });
   ```

   - One app: `export default defineApp({ ... })`. Several: `defineApps`, up to 10, keys like `web` (K-804).
   - Kinds, one per app: `static` (`build`, `output`, K-805), `compose` (`runsOn` machine labels, also the daemon facts `unix`, `os:linux` or `arch:arm64` of K-635, `file`, K-812, K-818, and `placement`: `"one"` by default, `"every"` for one instance on each machine that qualifies, or `{ spread: n }` for n instances on the least busy ones, K-823. Each instance gets its own address `<name>-<machine>.<zone>`, and the main address goes to one instance, which fails over only for a spread app (K-824, K-828). At most 10 instances. A spread app has no volumes, K-826) or `worker` (`main`, `compatibilityDate`, `kv`, `durableObjects`, `crons`, `vars`, `assets`, K-806).
   - `deploy`: the first matching entry wins (K-807). `pr-{pr}` gives each pull request a preview (K-901).
   - `address`: the default is `<repo>[-<key>][-<env>].<zone>`. A push entry may list up to 5; the first must be under the kitshn zone (K-817).
   - `startsIn`: the circle of a new card. Without it, the card waits private in the tray. After the first deploy, the map decides (K-518).
   - `needs.apps`: deploy after those apps of the same file, and skip when one of them failed (K-820).
2. Run `npx -y https://github.com/Yarden-zamir/kitshn/releases/download/edge/kitshn.tgz check` (or `node kitshn.mjs check`). It prints the recipe as JSON or names the mistake.
   Then `npx -y https://github.com/Yarden-zamir/kitshn/releases/download/edge/kitshn.tgz try --check` builds the app and runs it on `127.0.0.1` with no kitshn server: it prints the route check and exits 1 on no answer or a 5xx (K-815). Without `--check`, it prints the address and runs until Ctrl-C. `--app <key>` picks one app of `defineApps`, `--params-file <file>` gives the app its values as `<NAME>=value` lines (the name without `KITSHN_`), and `--port <n>` fixes the port. Every exit removes what it made.
3. Add a workflow, for example `.github/workflows/kitshn.yml`. Any file name works: Allow starts the file of the waiting push run again (K-1121).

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
       uses: Yarden-zamir/kitshn/.github/workflows/kitshn2-deploy.yml@main
       secrets: inherit
   ```

   A build that needs its own job, or runs untrusted code, uploads an artifact; the header of `kitshn2-deploy.yml` shows the pattern (K-805).
4. Values: a GitHub secret or variable `KITSHN_<NAME>` reaches the app as `<NAME>` (K-808). Put production-only secrets in the GitHub Environment `prod`.
5. Run `kitshn skill install --repo` and commit `.claude/skills/kitshn/SKILL.md`, so agents in the repo know kitshn.
6. Push. The first deploy of a new repo waits: "waits on the kitshn map" (K-819). The owner clicks **Allow**, or you run `kitshn agent allow <repo id>` (the id is in `kitshn agent state`).

A Compose app listens on the Unix socket `$KITSHN_DEFAULT_SOCKET` and publishes no ports (K-607). Only safe Compose keys pass; the deploy output names each refused setting, and only the owner can allow one on a machine (K-818).

An app that needs the user identity checks the `Cf-Access-Jwt-Assertion` header itself, never the unsigned email header. kitshn gives it `KITSHN_ACCESS_TEAM_DOMAIN` and `KITSHN_ACCESS_AUDIENCES` (K-822). Verify the token with the keys of `https://$KITSHN_ACCESS_TEAM_DOMAIN/cdn-cgi/access/certs`, check that `iss` is `https://$KITSHN_ACCESS_TEAM_DOMAIN` and that `aud` holds one tag of the comma list. A site in Everyone gets no token: treat that request as a visitor with no identity.

## As an agent: call `kitshn`

Call `kitshn` on the machine where you run. kitshn knows the machine and your thread, and gives you the access that the owner gave them. You set nothing yourself.

You can do what the owner can. Each call runs, waits for a person, or says why not (K-1777). Each operation has one effect: `reads`, `maintains`, `creates`, `changes`, `runs`, `destroys`, `shares` (raises access) or `secrets` (hands out a secret). The owner sets the mode of each effect for you; by default `reads`, `maintains` and `creates` run at once, `secrets` is off, and the rest wait for the owner (K-1730). Before you ask the owner for a screenshot or a click, look in `kitshn state` and `kitshn ops`.

- `kitshn ops` lists every owner action with its effect and its gate. `kitshn state [field...]` shows the map as the owner sees it, without job output and History text. Off a joined machine, the npm `kitshn` takes the same commands with `KITSHN_TOKEN=<client id>:<secret>` of a token of an actor and `KITSHN_SERVER`.
- `kitshn <operation> [target] --body '<json>' --reason <text>` does one action, for example `kitshn machine-update <machine>`, `kitshn machine-auto-update <machine> --body '{"autoUpdate":false}'` or `kitshn device-invite --body '{"name":"Phone"}'`. Circle, member and card share edits go through `kitshn apply --body '{"edits":[...]}'` (set a card's circles with `{"_tag":"membership","id":"<card>","after":["<circleId>",...]}` or `null` for private; `place` edits are layout only, K-204) and follow your `shares`: by default they wait for the owner. The asker never approves its own ask; another member of the circle does, and an ask of `shares` or `secrets` needs a person with a passkey.
- The result is JSON on stdout. Waiting lines go to stderr. A refusal prints one line and exits with code 1; a done call exits with 0.
- `kitshn agent state`: the cards that you manage, each with its circles by name, its newest deploy, backup and uptime (a Compose card lists `instances`: machine, address, status and newest backup of each, K-827), and your effects with their mode (`automatic`, `ask` with its circle, or `off`), with the defaults filled in. On a machine, `health` lists the health cells from and to this machine (K-631), and `waiting` lists your own open asks (K-1722). `--body '{"all":true}'` adds the servers and link events. `kitshn status` shows the map name, the server and the effects of this machine.
- `kitshn health [--now] [--json]`: what this machine's daemon found at its last check of its providers and links (K-630).
- `kitshn agent deploy <card> --body '{"mode":"redeploy"}'`: redeploy a card (`"build"` runs its workflow again). `kitshn agent backup <card>` backs it up now. `kitshn card-setting <card> --body '{"key":"dailyBackup","value":"off"}'` leaves a Compose card out of the daily backup (K-1817), and `kitshn app-backups-delete <card>` deletes all its backups for good (K-1823).
- `kitshn agent organize` puts the cards that you manage in a tidy grid, each in its own circles, as one Undo (K-532). No share changes. It follows your `changes`, so by default it waits for the owner.
- `kitshn machine-shell <machine> --body '{"command":{"kind":"shell","script":"..."}}'` runs a script. A job or a deploy outside the cards that you manage waits for the owner. `kitshn machine-restart`, `machine-tunnel-restart` (K-634: when other machines get no answer from it), `machine-update` and `machine-diagnostics` take only the machine. `kitshn rollout` updates every online daemon to the release of kitshn, one at a time, and prints each step; `kitshn rollout-state` reads where it stands (K-636). `kitshn agent history t3.thread.id=<id>` lists what a thread asked.
- `kitshn publish <file|folder> [--name <name>] [--address <name>] [--circle <circle>] [--public]` puts a page, a file or a folder site on the map (K-1116, K-1123). The same name again updates its card. `kitshn publish --previous <card>` goes back one version; `kitshn unpublish <card>` removes it (K-1117).
- Each `publish` and `expose` line ends with who opens the link: its circles, or "private: only you". Before you give a private link to someone else, publish with `--circle <circle>`, or ask the owner to share the card.
- `kitshn servers` lists the servers that listen on this machine, dev servers first, with the name that each is exposed as (K-619). `kitshn expose <port> --name <name> --circle <circle> --time 1h` shares one with a circle for an hour: the port may also be `localhost:5173` or `http://127.0.0.1:5173/` (K-1131). Without `--circle`, its card waits private in the tray until the owner places it. It prints the address; "address pending" means that kitshn has not made the card yet. Add `--new` so kitshn never points a name that it shares already at another server. `kitshn unexpose <name>` stops it.
- `kitshn port add --machine <machine> --name <name> --port 25565/tcp` adds a port card; players open their own door on its connect page (K-2001). `kitshn port doors|close|remove` manage it (K-2007).
- `kitshn time <card> 1h` shares a card only for a while: at the end it leaves every circle and goes to the tray (K-212). Use it for a preview of a local server. `4h`, `1d` and `30m` work too; `stop` keeps the card, `now` ends it at once. `kitshn agent state` shows each `endsAt`.
- `kitshn address <card> <name>`, `kitshn redirect <card> <address> [--remove]`, `kitshn logs <card> [text] [--since 1h] [--deploys]` and `kitshn repo <card> --repo <owner/name>` do what their names say (K-1120, K-1128, K-1809, K-1127).
- `git push` to github.com works after `kitshn setup-git` on the machine (K-1763). Run it again after a kitshn update that says so; without its push mark, kitshn grants only read.

When a call needs an approval, kitshn prints `waiting: <circle> must approve proposal <id> (expires in N h)` on stderr and waits. After the approval, the command runs the call and prints its result; "denied" or "expired" ends it with one line. If your shell stops the command first, run the same command again from the same thread within 1 hour after the approval (K-1776). An approved `kitshn agent` ask runs without you; `kitshn agent history t3.thread.id=<id>` shows it (K-1722). `--reason <text>` tells the owner why. When kitshn says no, its one line names the effect and the next step.

`kitshn <command> --help` shows one command; `kitshn agent --help` lists the actions. Bad arguments exit 2, a refusal exits 1.

If `kitshn` says that no daemon runs, the machine is not joined: tell the user.

## Rollback and badges

- "Roll back…" on a card, in its panel, menu or the command palette, returns it to one of its last deploys (K-821).
- A README badge: `![kitshn](https://kit.<zone>/public/badges/<owner>/<repo>.svg)`, with `?app=<key>&env=<name>` (K-1119). A private app shows `unknown`.

## Debug a failed deploy

Read the Actions log first: the deploy step prints the job output and the final address (K-813). Then:

| Message or sign | Cause and fix |
| --- | --- |
| "waits on the kitshn map" | First deploy of a repo (K-819). After Allow, a waiting push run starts again by itself (K-1121); run a pull request run again on GitHub. |
| A recipe error before any work | `kitshn check` names it. Fix `kitshn.config.ts`. |
| The app does not come up | Run `kitshn try --check` in the repo: it builds and runs the app on your machine with its logs (K-815). |
| A missing value name | A needed `KITSHN_<NAME>` is not set (K-808). |
| A refused Compose setting | Remove it, or ask the owner to allow it for that machine (K-818). |
| An address that "already has a record" | Another card or a manual DNS record owns it (K-817). |
| No machine for the job | No online machine has the labels `deploy` and those of `runsOn` (K-610). For `{ spread: n }`, the daemon also needs the capability `compose-spread` (K-826). |
| "a spread app keeps no data" | A spread app has a volume or a bind below its data folder (K-826). Remove it, or use `placement: "every"`. |
| Preview refused near 90 scripts | Too many open previews (K-903). Close old pull requests. |
| The address shows "The kitchen is closed." | Nothing answers on the socket: the Compose app does not listen on `$KITSHN_DEFAULT_SOCKET`, or its machine is off (K-1106, K-1107). |
| The card shows "failed" with a reason | The card panel, under "Deploy", keeps the reason of each deploy (K-820). |

## Move from KitSHn 1

Replace `.kitshn.yaml` with `kitshn.config.ts`, and point the workflow at `kitshn2-deploy.yml`. Delete `Caddyfile.j2` and the `KITSHN_SSH_KEY` secret; kitshn 2 needs neither. The app starts with an empty data folder; kitshn moves no KitSHn 1 data. Then move the DNS record of the address to kitshn.
