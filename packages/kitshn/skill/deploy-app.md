# Deploy an app from a repo

Each app has a card in a Room. Wires on the card or its Room give Members `view`, `use` or `control`. A `view` Wire for `everyone` makes the app public. Check inherited Wires before you publish. If the app needs a visitor identity, [verify the Access JWT](app-identity.md).

## Trust one repository

GitHub Actions can authenticate directly with OIDC. Give the workflow `id-token: write` and `contents: read` for checkout. The kitshn GitHub App is only needed for operations that call GitHub, such as dispatching a workflow from the map.

To accept a repository without trusting its whole organization, set the Worker secret `DEPLOY_REPOSITORIES` (preserved during installation upgrades) to a JSON array like this one.

```json
[{"ownerId":"7","repoId":"42","repository":"example/site","ref":"refs/heads/main","environment":"prod"}]
```

Use numeric GitHub IDs as strings, a lowercase repository name, an exact branch ref and the job's GitHub environment. Protect the environment in GitHub. A malformed list grants no repository access. Only production events qualify. Existing owner-wide trust still applies independently. Check inherited Wires on **Repos** before adding trust. Authorize the repo Member for its Cards and destinations separately.

## Choose a recipe

Put `kitshn.recipe.ts` at the repo root. For a static site, build the files into `dist` and publish that folder.

```ts
import { defineApp, site } from "kitshn";

export default defineApp(site({ build: "npm ci && npm run build", output: "dist", hostname: true }));
```

| Need | Recipe |
| --- | --- |
| Static files or an [Active Site](active-sites.md) with shared data | `site({ output: "public" })` on the edge, or add `runsOn` for a machine |
| Custom Worker code with optional assets, KV, Durable Objects or crons | `cfApp({ main: "src/worker.ts", compatibilityDate: "2026-01-01" })` on the edge |
| Docker on a machine | `compose()` reads `compose.yaml` or `compose.yml` |
| A process without Docker | `service({ source: true, command: ["bun", "server.ts"] })` on a machine |
| [Commands or HTTPS checks](actions.md) on an existing card | `cardActions({ card, actions })` |
| One file | `file({ card: "report", path: "report.pdf" })` makes a new version of the Site card `report` |
| A TCP or UDP port on a machine | `ports({ hostname: "game", protocol: "tcp", port: 25565 })` |
| A custom deployment | `plugin("nix", { flake: ".#app" }, { card: "server" })` calls `nix.deploy` |

A `ports` app needs more than control of its card. A new port needs `exec.forward` on the machine, and a `backup` needs `exec.run` there, because its commands and its folder are on the machine itself. `kitshn ready` shows whether you have them.

## Deploy a service with a recurring command

```ts
import { action, defineApps, service } from "kitshn";

export default defineApps({
  web: service({
    runsOn: "place:os-linux",
    source: true,
    command: ["python3", "web.py"],
    restart: "always",
    actions: {
      sync: action({
        title: "Sync",
        level: "control",
        run: () => ["python3", "sync.py"],
        schedule: "*/5 * * * *",
      }),
    },
  }),
});
```

Use `runsOn` for the first deploy from GitHub Actions. It selects a machine from Deploy machines. Later deploys keep that card and machine. A Site at Cloudflare is the exception: a later `runsOn` [moves it to that machine](places.md#move-a-live-site-to-your-machine) with its data. To target an existing service, replace `runsOn` with `card`. Without either option, `kitshn deploy` uses the app key as the card id. For `kitshn apply`, omit `runsOn` and select the machine with `--machine`. Starting arbitrary code requires control of the service and permission to run `exec.run` on the machine.

With `source: true`, commit the files first. The CLI streams a Git archive of the recipe directory at HEAD, excluding `.env` and `.env.*`. Keep secrets out of tracked files. The machine needs the runtime and dependencies. Symlinks are refused. Each upload gets a fresh directory. The machine keeps the directory before it, and each one where a running Job started, so Jobs can finish. The next deploy removes the others. Use `KITSHN_DATA_DIR` for data that survives redeployment. Without `source`, the command uses files already on the machine and defaults to the data directory.

A service gets its Actions when it is live. Until then, and after a deploy that fails, it keeps the previous ones. Set `actions: {}` to clear them. Omitting the field leaves them alone. Run `kitshn do <card> sync` between ticks. Check Jobs for command output and `kitshn logs <card> --plugin service --tail 50` for the supervised process. A successful start confirms process launch. Check the app endpoint separately. An update of kitshn does not touch a running service. After a reboot, a crash or a manual restart of the daemon, redeploy services that report `needs-env`.

## Serve an app only on the LAN

Set `ingress: "lan"` on `compose`, `service` or a machine `site`. kitshn then makes no Cloudflare DNS record, Tunnel route or Access application for the card. A full hostname outside your kitshn zones works, such as a name on your own DNS server.

```ts
import { defineApps, service } from "kitshn";

export default defineApps({
  tools: service({
    runsOn: "place:os-linux",
    ingress: "lan",
    hostname: "tools.corp.internal",
    command: ["bun", "server.ts"],
  }),
});
```

- A `gateway` implies `ingress: "lan"`. You do not need to set both.
- A deploy without `card` asks `deploy.ensure_card` for a LAN card. When you name an existing tunnel Card, switching to LAN requires control of that Card and its machine. Verify that the app can go offline at its old address before approving.
- A LAN workload can share a machine with apps that use the Cloudflare Tunnel. The gateway itself needs a joined machine with LAN ingress.
- The CLI checks ingress before sending secrets or source. For an existing Card, it reads the effective ingress from `state.read` or checks the binding through `routes.configure`. If it cannot verify LAN ingress, it stops. Upgrade an older server before using a shared machine.
- `kitshn apply` makes a LAN service card only on a machine with LAN ingress.
- Workers, edge Sites, files and ports cannot use LAN ingress. A LAN app has no previews.

## Connect apps and supply values

Use `defineApps` for named apps. Start each key with a lowercase letter. Use lowercase letters, digits and internal hyphens. Keys have no separate length limit. Set an explicit hostname if the generated DNS label exceeds 63 characters. Set `card` explicitly if the key would otherwise serve as a Card ID longer than 64 characters. Both constructors accept a function of `{ zone, zones, repo }`.

```ts
import { action, cfApp, compose, defineApps, param, secret, value } from "kitshn";

export default defineApps(({ repo }) => {
  const web = compose({
    runsOn: "place:docker",
    suggest: { room: "Apps" },
    previews: { limits: { cpus: 2, memory: "1g" } },
    env: {
      DB_PASSWORD: secret.string({ minLength: 16, preview: "override" }),
      MAIL_PASS: secret.string({ from: "shared-smtp", key: "SMTP_PASS", optional: true, preview: false }),
      LOG_LEVEL: value.oneOf(["debug", "info"], { default: "info", preview: "debug" }),
    },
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
  const api = cfApp({
    main: "src/worker.ts",
    compatibilityDate: "2026-01-01",
    hostname: `${repo.slug}-api`,
    needs: [web],
  });
  return { web, api };
});
```

- `needs` puts `web` first. If it fails or needs approval, `api` waits for another deploy.
- `hostname: true` on a site or Worker uses the repo slug plus the app key, except for `app`. Without it or an explicit name, neither gets its own address. Compose uses that default name automatically. A service without `hostname` gives up its address with the next deploy. A label gets the zone suffix. A full hostname stays as written.
- An address belongs to one card. To hand it over, first deploy the old app with its other hostnames, then the new app with this one. If the address is in use, kitshn names the card that holds it when you may see that card. An address that the card does not have yet also needs the right to use its domain, whichever way you deploy. Without it, [ask for the domain](infrastructure.md#add-a-publishing-domain).
- Keep secret values out of recipes. For each `env` key, kitshn checks these places in order: `from`, bound stores, `<cardId>-secrets` or `<cardId>-values`, the `KITSHN_<KEY>` GitHub parameter, the default, then the Card of the app itself. A secret has no default.
- For a key of one app, write `secret.string()` and put the key on the Card of the app: open **Secrets & values** there, or run `kitshn vault set <card> <KEY>`. The first deploy of a new app [makes the Card](deploy-app.md#deploy-an-app-from-your-computer), and so does `kitshn apply` for a service. When keys are missing, the deploy stops with a link to their form. Type the values and deploy again. Use `from` for a key that several apps share.
- In the short form, a preview takes no key from the Card of the production app. With `secrets: true` or `from`, it gets the keys that allow previews, or their preview values. `preview: "override"` requires a separate preview value. `preview: false` excludes the secret.
- The workflow run of a pull request changes and uses only its own preview. On any other card it starts no Action, writes no rows or values and reads no logs, whatever the shares of the repository say. It still sees what those shares show at the level `view`, and reads keys by the preview rule of each key. A run that a push to another branch, a comment or another workflow starts has no preview, so it uses no card at all. If a step needs the production app, run it on the default branch.
- Such a run can still read the code of each repository whose card its own repository may use. Share a repository card only with repositories that may read it.
- The preview of a site goes live without each hook, webhook and button that names a card outside the pull request. The deploy log lists them after **Left out in previews**, and a call to one says that the preview has none. A hook to another app of the recipe goes to the preview of that app. The recipe and the production site keep them all.
- A hook whose Turnstile or webhook secret is on a production card is left out too, also if that key allows previews.
- `notify` stays in a preview, and its messages reach the real people in `recipients`.
- Name each required key in the Compose service, for example `environment: [DB_PASSWORD]`. Workers receive secrets as secret bindings.
- Mount `${KITSHN_SOCKET_DIR}` and serve HTTP on `default.sock` there, or set `port` in the recipe. With `strategy: "blue-green"` and a port, listen on `${KITSHN_PORT}`. Both slots share named volumes. Avoid a fixed `container_name`. The slots use the Docker project names `<card>-b` and `<card>-g`. kitshn refuses a blue/green deploy while another app on the machine has one of them as its Card ID.
- A Compose app keeps its data over every deploy in `${KITSHN_DATA_DIR}`, in named volumes and in relative folders that the source does not have, or that hold only a `.gitkeep`. `./data` is the same folder as `${KITSHN_DATA_DIR}`, and `./logs` is `${KITSHN_LOG_DIR}`. Any other, such as `./uploads`, is in the folder `mounts` beside it.
- Compose apps run contained by default: host mounts, devices, `privileged`, `network_mode: host`, `ports`, `cap_add`, and other host-escape settings are refused unless declared explicitly in `hostAccess` and approved by a Member with full `control` on the machine. The same holds for what belongs to another app there: a port that another card has or that no service of the app publishes (`port:8080`), and an image or a volume that Compose made for another app (`volume:notes_db`, or `image:notes-web` for one that kitshn did not build). An app cannot start from what kitshn builds for another app: publish such an image to a registry and use it from there. Compose `env` also blocks host-execution and Docker CLI variables (`PATH`, `HOME`, `SHELL`, `SHELLOPTS`, `PS4`, `DOCKER_*`, `COMPOSE_*`, `BUILDX_*`, `BUILDKIT_*`, `LD_*`, `DYLD_*`, `XDG_*`, `SSH_*`, `GIT_*` except harmless metadata such as `GIT_SHA`/`GIT_COMMIT`/`GIT_BRANCH`/`GIT_TAG`/`GIT_REF`, `NODE_OPTIONS`, and Windows execution vars), while allowing ordinary runtime variables such as `NODE_ENV`, `PYTHONUNBUFFERED`, `GIT_SHA`, `HTTP_PROXY`, `NO_PROXY`, `TMPDIR`, and `SSL_CERT_FILE` (if an app needs another `GIT_*` key, name it without the `GIT_` prefix in the recipe and map it inside Compose `environment:`). Link API [proxy cards](proxies.md) with `proxies: { alias: "card-id" }` so containers receive `KITSHN_MESH_PROXY_<ALIAS>` (works on Linux, macOS, and Windows) without seeing upstream keys.
- If Compose builds an image, `kitshn deploy` sends the folder of the recipe to the machine, without `.git`, `node_modules` and `.env.local`. If the build reads `.git`, write what it needs into a file before the deploy, for example `git describe --always > VERSION`. The request names the files and the variables of `env`, and the machine starts nothing if others arrive. So an approval covers exactly these files and names, not the values of the variables, and a changed file asks again.
- For a Compose backup, declare `backup: { service: "app", dump: ["sqlite3", "/data/app.db", ".backup /data/dump.db"] }`. Confirm that the administrator enabled backups and verify the result with `backup.list`.

## Check before you deploy

The CLI executes the recipe with Node 24 or later. Read unfamiliar recipes and build scripts first. The CLI supplies the `kitshn` module. In a CommonJS repo, name imported TypeScript helpers `*.recipe.ts` or `*.mts`.

```sh
kitshn types
kitshn check
kitshn try --app web --check
kitshn check --server "$KITSHN_SERVER"
```

`kitshn types` writes `kitshn-env.d.ts`. Add `--server "$KITSHN_SERVER"` for names and keys from your installation. Keep private names out of public repos. `check` validates the recipe locally. With `--server` it also checks key sources and shows the stored recipe diff. `try` uses local values from `.env.local` or `--env`. Omit `--app web` for a single app.

Build the site first so `check` can read its output. On the edge, each root `_headers` and `_redirects` file must fit in 16 KB. For a new Site without `runsOn`, `check` and `deploy` reject larger files before requesting a Card. An explicit Card can already be on a machine, so `check` warns and `deploy` checks the planned destination before uploading. A machine Site does not apply these rules. Use `headers` and `spa` in the recipe instead.

With `--server`, `check` also compares the hostnames with the domains that you see on this kitshn: the one of the map, and each whose card or app you can see. It warns about any other, and the deploy then [asks for it](infrastructure.md#add-a-publishing-domain). A LAN app may use any name. Reserved and already claimed names still fail. `check` warns when `suggest.room` names a Room that you cannot see. On a first deploy the approver can create that Room from the Ask. Without an Ask, the deploy creates it only for a caller with `control` on kitshn. Otherwise the card goes to **Deployments**, or to **Private** when there is no Deployments Room.

## Deploy with GitHub Actions

Save this as `.github/workflows/kitshn.yml`. Replace the example server. Grant the workflow only the secrets it needs.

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
    with:
      server: https://kitshn.example.com
```

If your build runs npm and the repository has a root `package-lock.json`, add `npm-cache: true` under `with` next to `server` to reuse downloads on pushes and manual runs. The option has no effect on pull requests.

**Private packages can end up in the cache.** Other workflows, including pull requests from forks, may restore the default branch’s cache. Leaving `npm-cache` off preserves the defaults of `setup-node`. It can still cache downloads automatically when `packageManager` or `devEngines.packageManager` in `package.json` names npm.

1. Set `KITSHN_DEPLOY_OWNERS` to the GitHub user or organization during setup. The workflow uses GitHub OIDC and skips forks. The first production run of each new app asks an owner once. The request names the repository and shows the Room, the machine, the keys and each suggested Wire. If a Wire names an email address, only an approver who manages all Members reads whether somebody here has it. A yes creates the app and gives the repository `control` of that app only. [After a no](deploy-app.md#after-a-no), a push does not ask again. A configured GitHub App with access to the repository restarts the approved run, as soon as the run has ended. The page of the approved request says so. If kitshn cannot start it, or without the App, the page links the run on GitHub so that you can start it there.
2. Deploy production first, from a branch that may: read [which branches and tags deploy](deploy-app.md#choose-which-branches-and-tags-deploy).
3. To name another approver, or to let a repository deploy new apps without a question, give its Member `repo:<owner/name>` a `control` Wire for `deploy.ensure_card` on the Room, with or without an approver. To deploy without a question, an app with an address also needs `use` on its domain, and one on a machine needs `control` of that machine.
4. Check the Room’s inherited Wires before the first deploy. In a public Room, new content may be public immediately. For private review first, pick a restricted Room and grant public view only after verification. Check the workflow run’s attempts before rerunning an approved deploy. If an automatic retry has started, follow that attempt. Verify the result in the workflow and open the app. Use `previews: true` for pull request previews. A preview never runs the `crons` of a Worker and gets none of the `proxies` of the app. Use `previews.stores` to swap stores or exclude one with `null`. Closing the pull request tears down its preview.

### After a no

An owner said no to a new app, to the builds of a recipe, or to an app on a machine that was connected again. Then no run of the workflow asks the same again, however it started and however long ago that was. The workflow says on which day it was, and one of these goes on:

- **Let it ask again:** an owner opens **Who** on the map, selects the Member of the repository and presses **Let it ask again**. In a terminal, send the command that the workflow prints: `kitshn op deploy.ask_again '{"request":"<id>"}'`. The ID is also in `noes` of `kitshn state --json`. This gives nothing by itself: the next run asks, and somebody has to say yes.
- **Change what the recipe needs,** such as another address, share, machine or trigger. That is another question. These are not: a new commit, another command of a build or of an Action, what a trigger sends along, the name of a key, or a time limit.

Everybody who sees that Member in Who sees that there is a no. The button is for who controls the top Room, also with an approval. What the repository asked for is for who also reads the whole map.

Deleting the Member does not end a no: the next run of the repository brings the Member back, and the no with it.

A share of the repository can name a person who decides instead of an owner. With combined approvals, their no to builds, or to a machine that was connected again, holds in the same way. After their no to a new app, the next run asks them again.

### Choose which branches and tags deploy

Only `main` deploys, until you say something else. Everyone who can push there decides what runs. A workflow on another branch or on a tag changes no card, and its refusal names this setting and its value. Pull requests still get previews.

The setting needs a card that is linked to the repository, and the link needs the kitshn GitHub App on it. Without the App nobody can change the setting, so only `main` deploys.

1. On the map, open a card, such as the one of the app, and choose **Add capability → GitHub repository**. kitshn then takes the default branch that the repository has at GitHub, also if it is `master` or has another name.
2. In the row **Repository** you see **Branches and tags that deploy**. Choose **Change** and write one name on each line, such as `main`, `release/*` or `tag v*`.

You need `control` of the card and of the top Room for both. The setting belongs to the repository: a change on one card also changes each other card that is linked to it, and the page of a request names them. The same holds for [who may start previews and builds](deploy-app.md#choose-who-may-start-previews-and-builds). Cards that were linked before can say different things. Then they say so, and only what all of them allow counts until somebody saves the setting once. Undo cannot take a change back, so set the old value again. Whoever may not change the setting also cannot delete the last card that holds it. After a rename at GitHub everything stays, and the next change takes the new name.

`kitshn show <card>` shows the value. The command line can change it too, with full Git names. It replaces the whole list:

```sh
kitshn op github.link_repo '{"cardId":"shop","repo":"acme/shop","trustedRefs":["refs/heads/main","refs/tags/v*"]}'
```

The recipe can narrow this further: a push deploys an app only from its `branch`, which is the default branch unless the recipe names one. A pushed tag deploys only from a workflow that starts on a `release` or by hand.

**A tag runs without the GitHub environment `prod`.** Only a run on the default branch gets it. So the reviewers that you set for `prod` are not asked before a tag deploys.

**With `DEPLOY_REPOSITORIES`** the Worker names one branch for a repository, and the card shows it. Nothing deploys while the two name different branches. Change the card on the map, or the Worker secret in Cloudflare.

### Choose who may start previews and builds

Everybody who can push to the repository may start one, until you say something else. In the row **Repository** of the card, choose **Change** beside **Who may start previews and builds**. You need the same rights as for the branches, and each setting leaves the other one as it is.

- **Only the owner** also takes the people that you name with their GitHub names, and whoever kitshn knows as an owner from its setup. Nobody else starts one, such as Dependabot, another bot or somebody else who can push. If an organization owns the repository, add your own name too. A bot cannot be named.
- **Never these people** counts before everything else.
- It counts for a [preview](deploy-app.md#deploy-with-github-actions) of a pull request, and for [the builds of its commits](commit-builds.md) on your machines. For a build, whoever opened the pull request and whoever pushed to it both have to pass. A push to a branch without a pull request still builds.
- The preview of anybody else waits until somebody allows its run in **Health**. Their build starts nothing, also no `fallback`, and puts no check of kitshn on the commit. If a branch requires that check, such a pull request cannot merge. The checks that GitHub runs itself do not change.
- Somebody who passes can still have to say yes once for [the preview of a pull request](approval-details.md).

### Deploy one folder at a time

Give each folder its own app key and output path. These sites each get a separate card.

```ts
import { defineApps, site } from "kitshn";

export default defineApps({
  "field-notes": site({ output: "field-notes" }),
  "trip-map": site({ output: "trip-map" }),
});
```

Set `app: field-notes` beside `server` under `with`. The workflow runs `kitshn deploy --app field-notes`. The CLI validates the whole recipe and deploys only that key. It skips even the apps in its `needs`. Use the same key for preview cleanup. Omit `app` to deploy all apps in dependency order. An empty or unknown key fails.

Full and single-app deploys share a queue for each Git ref or pull request because they update the same subscriptions and recipe. GitHub allows up to 100 pending jobs per queue.

Each app needs its own deployment authority. The stored recipe, including card mappings and metadata, must fit in 256 KiB.

## Release a Site while people have it open

A page that is open in a browser belongs to the version that it came from. A modern build loads parts of that version later, for example when somebody opens another view. So for one day after a release, a Site also gives out the scripts and styles of the version directly before it. You set nothing up. This works on the edge and on a machine, and also when you go back to an earlier version.

- Only `.js`, `.mjs`, `.cjs` and `.css` files count whose name holds a hash, such as `index-DiwrgTda.js`, `main.8c3f2a1b.js` or `chunk-ABCD1234.js`. Vite, webpack and esbuild name them like this. The hash needs at least 8 characters and a digit or a capital letter.
- Pages, data, pictures and all other files come from the live version only. If both versions have a file, the live one answers.
- The access of the Site decides, as it is now. When you close the Site, the old files close too. When you open it to more people, they can also load these files of the version before.
- On a machine this starts with the first release after its daemon has this version of kitshn.

**A script held a key or a private address.** Replace the key first, because anybody can have a copy of the script. Then release the Site without it. The old script stays at its old address for up to a day. To end that at once, release the Site once more, because only the version directly before counts. That must be a new release:

- With GitHub Actions, start a new workflow run. Running the same run again changes nothing.
- With `kitshn deploy` or `kitshn publish`, change a file first, for example add a small text file. The same files answer that they are already live, and the old script stays.

Then open the old address of the script. After a few seconds it no longer shows the script.

## Deploy an app from your computer

Run `kitshn deploy` in the folder of the recipe. The first time, it makes the card and puts the first version on it. You make no card by hand, and the recipe needs no `card`. If you need an approval, one request shows the app, its Room, its address and what it gets.

- **The Room.** `kitshn deploy --room Family` chooses it. Else the recipe does, else it is Private. The command says which Room it takes.
- **What names the app.** The GitHub repository of the Git remote `origin`, with the key of the app in the recipe. Without a GitHub remote it is the folder on this computer, so another computer cannot find that card. A build machine (`CI` is set) forgets the folder, so there the command stops and asks for the card with `--to`.
- **The next deploy finds the card,** also from another computer with the same repository. You need the same right on it as before. The command stops and names the card if several cards are for the app, if somebody controls it who would not control a new one, or if it runs on a machine that a new card of this recipe could not go to. An offline machine still counts.
- **A name proves nothing.** kitshn does not check that the computer has this repository, and says so in each request. Nobody gets a right from it.
- **To choose the card yourself,** use `kitshn deploy --app web --to <card>`.

**GitHub Actions deploys the same repository later.** Its first run finds the card that a computer made, and asks for it instead of a second one. The request goes to somebody who controls the card and can approve new apps of this repository. It names everybody who controls the card or can open it, because the same holds for what the repository deploys there. After a yes, the repository deploys to it. After a no, the card does not name the repository any more. The next run then asks for a card of its own, and the next deploy from a computer makes another one, unless you name this card with `--to`. If nobody can do both, or the card runs on a machine that a new card of this recipe could not go to, the run asks for a card of its own at once. If several cards name the repository, or the app changed its kind, the run asks for a card of its own. The request for it names the older card and says why it was not used, if everybody who approves it may see that card. If a share lets the repository make the card without a yes, it asks nobody and makes its own.

This also holds for an app [only on the LAN](deploy-app.md#serve-an-app-only-on-the-lan). The request then says that only the network of its machine reaches the card. If the recipe asks for the LAN and the card is not there yet, the same yes takes it from Cloudflare, and the request says so first.

From then on, `kitshn deploy` on a computer does not change that card by itself. It stops and prints the command with `--to` that does.

## Deploy a Worker locally with approval

Use `kitshn deploy --app web` for a local deploy. If the deploy needs an approval, one link shows everything: the code, the number of files, the storage, the addresses and the names of the env values.

```sh
kitshn deploy --app web --wait-for-approval 120
```

Open the printed link, review the request and choose **Once**. Nothing is made or uploaded before that. The number is how many seconds the CLI [waits for each request](local-cli.md#wait-for-an-approval). The flag works the same for every kind of app, also for a Site. A dropped connection or temporary gateway error retries only the approval read within the same deadline. If the app changes while the request waits, that request ends, and the CLI sends the same call again and prints the new link.

For an app that runs already, the request first says what changes against the running version: each new or removed variable, secret name, address and setting, with the value from before where there is one. What stays the same is in Details. kitshn never shows the value of a secret, and it says that the code or files change, but not how. The first deploy after an update of kitshn, or after somebody deployed the Worker without kitshn, has nothing to compare with, and the request says so.

The approval covers exactly these files, this code and these settings. kitshn compares each file on its way to Cloudflare and refuses another one. The values of env keys can change until the Worker is live. A new key asks again.

The deploy starts with the approval, and you have 24 hours to finish it. If it stops, run the same command again with the same files. It needs no new approval, and it sends only the files that Cloudflare does not have. The previous version stays live until the new one is complete. If somebody deployed another version meanwhile, kitshn asks again.

Without the flag, an Ask exits 3. A timeout or another Ask on retry also exits 3. After the approval, run the same command again. Denial, expiry or an unusable approval exits 1. Check the Ask and any Job before another deploy. GitHub Actions keeps its own workflow retry. Only a GitHub deployment saves the compiled recipe on the server.

## Deploy a Compose app with approval

The same command works for a Compose app. The link shows the number of files, the addresses, the names of the env values and what the app may do on its machine. The approval covers exactly these. The values can change.

The deploy starts with the approval, and you have 24 hours to finish it:

- **The connection breaks.** The deploy goes on at the machine, and the CLI follows its output. If the CLI stopped too, run the same command again. It follows the deploy that runs, and starts no second one.
- **The build fails.** The previous version stays. Run the same command again. It needs no new approval, as long as the files and settings are the same.
- **Another deploy of the app runs.** The CLI waits for it, for 70 minutes at most, and then starts yours. A deploy that hangs ends by itself after an hour. Nobody is asked before that.
- **The machine started again in the middle.** Run the same command again. If the previous version still runs, it tries again. If another version runs, it says so, and you check the app before the next deploy, which asks again.

If somebody deployed another version meanwhile, moved the app, or changed its addresses, its proxies or its host access, kitshn asks again.

## Recover a deploy

GitHub reruns use the same run ID. To recover a Site release, keep the build and settings identical. A generated timestamp can change the manifest even at the same commit. For an intentional change, start a fresh workflow run after checking the previous release.

- If a Site deploy stops before the end, for example right after `activating`, keep the build unchanged and run the same `kitshn deploy` or the same GitHub workflow run again. It finishes the release under the approval that it has. The previous release serves until the new one is complete. If somebody changed the Card or published another version meanwhile, a local deploy makes a new release, and an old workflow run tells you to start a new one.
- To see what visitors get, run `kitshn show docs-card`. For a Site on the edge it names the live version and the time of its deploy.
- If a key fails validation, check its source and preview policy. After a store change, `kitshn redeploy web-prod` refreshes the values. A GitHub parameter can require another workflow dispatch.
- For a machine build, check that the daemon is online. Read `kitshn logs web-prod` and `kitshn stats web-prod`. Use `--tail 50` for Compose or supervised service history. Live streams and other plugins do not accept a line limit. A failed blue-green health check leaves the old slot active. Check the route and `healthcheck.timeoutMs`.
- To restart Compose without a rebuild, use `kitshn restart web-prod`. To restore the previous release, use `kitshn rollback web-prod`. Verify the app again. For a machine site use `kitshn op site.rollback '{"cardId":"docs-card"}'`.
- A deploy waits up to a minute for the address of the live release. If the route still awaits verification then, the deploy fails although the release is live. For a Site at Cloudflare without an old app, kitshn finishes it by itself. For any other one, the same deploy again finishes it. After about four minutes its Card says what it waits for. If the old app of a move is not removed yet, the new Site stays active. The same deploy again removes it, and so does the next one.
- Before you [move a Worker or Compose app to a site](places.md#move-an-app-to-a-site), export data and close previews. Keep the app key and omit `card`. The move can permanently delete Worker KV and Durable Object data.
