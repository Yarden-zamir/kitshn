# Recipes, deploys and previews

An app repo holds a recipe, `kitshn.config.ts`, and a workflow file. This file holds the rules for recipes and deploys (K-8xx) and for previews (K-9xx). The recipe schema is `packages/kitshn/src/v3/recipe.ts`, the reusable workflow is `.github/workflows/kitshn-deploy.yml`, and `packages/kitshn/skill/SKILL.md` is the guide for an app repo.

## Recipes

- **K-801** A recipe is `kitshn.config.ts` with `export default defineApp({...})`, or `defineApps({ <key>: {...} })` for a repo with several apps (K-804). The value is one object literal. The `kitshn` package exports the types as a `.d.ts` with no imports, so an editor shows recipe mistakes. Its CLI is one bundled file. An app does not need the package installed: Actions runs the CLI of the release.
- **K-802** Recipes do not compute. `kitshn check` refuses loops, conditions, function calls other than `defineApp` and `defineApps`, and imports other than `kitshn`. A lint rule is enough, because kitshn never runs repo code (K-803).
- **K-803** GitHub Actions reads the recipe without running it: the CLI turns the literal object into JSON, and kitshn checks the JSON with the same schema.
- **K-804** An app sets exactly one plugin field: `compose`, `"cf-app"`, `site`, `file`, `ports` or `plugin` for a custom plugin. A repo has up to 10 apps, each under a key (a lowercase letter, then up to 19 lowercase letters or digits). A key has no `-`, so a card id reads left to right. `defineApp` is the app with the key `app`. One workflow run deploys every app, each as its own deploy, in the order of K-820.
- **K-805** A static site is a `"cf-app"` with `assets` and no `main`, or a `site`. Actions builds it and uploads the files, and Cloudflare serves them as Workers static assets with no Worker code, so their requests are free. `_headers` and `_redirects` files go with the deploy as text, at most 100 KB each. A dot file or folder is never part of a site. A build that needs more than the deploy job offers, or that runs untrusted code, builds in its own job and passes an artifact. That job has no `id-token: write`, so untrusted code cannot ask for the deploy token.
- **K-806** A Worker app is described in the recipe only: the entry module, the compatibility date and flags, an optional build and assets folder, KV bindings, Durable Object classes, crons and plain vars. Rules:
  - Actions bundles the entry into one ES module with a pinned esbuild. The CLI fails above the Free limit of 3 MB after gzip. Known limit: each deploy downloads esbuild from npm. Revisit when that download fails a deploy.
  - kitshn declares the Durable Object classes in the declarative `exports` of the upload, so it keeps no migration state.
  - A preview runs no crons.
- **K-808** A Worker app gets each secret as a secret binding. Cloudflare takes at most 5 KB per secret. In the public types, `needs.vars` and `needs.secrets` are kept names next to `needs.apps` (K-820). The values of an app come from the `stores` of its recipe.
- **K-811** Deploy auth: Actions sends its GitHub OIDC token. kitshn accepts a token whose `repository_owner_id` is on its list of owners (`KITSHN_DEPLOY_OWNERS` of the bootstrap), and refuses any other. The list holds user and organization accounts, by id, so a renamed account keeps its place. The kitshn GitHub App (K-908) needs an installation on each owner whose repos use it.

## Compose deploys

- **K-812** A Compose app runs on a machine with the label `deploy` and every `runsOn` label (K-610). A deploy with a build sends the source bundle to R2 through the Worker, and the daemon of the machine takes it from there, so the machine needs no GitHub credential. The files leave R2 when the job ends, and an R2 rule removes any that remain after a day.
- **K-815** `kitshn try` runs one `compose`, `"cf-app"` or `site` app of the recipe file on `127.0.0.1`, with local store values. It calls no kitshn server and no Cloudflare, so it touches no card. Rules:
  - A static site and a Worker app run in a pinned `wrangler dev`, with the asset handling of their deploy.
  - A Compose app gets its socket (K-607) in a temporary folder. Docker Desktop gives the host no working socket that a container made in a bind mount, so a pinned `socat` container forwards the port to the socket, on Linux too.
  - Every exit removes what the run made.
- **K-817** An app may list up to 5 hostnames. The first is the main one, and the others may use a zone of `KITSHN_ZONES` (K-1111). Each hostname has its own Access application (K-402) and its own DNS record. No hostname is a host of kitshn: the admin hosts, `pages.<zone>` and `files.<zone>`. kitshn takes over no hostname that another card holds.
- **K-818** kitshn 2 started a Compose app from a checked config: a short list of safe Compose keys, and a per-machine allow list for every risky setting. Known limit: daemon v3 has no such check. It runs `docker compose` on the files of the repo, so a repo that deploys to a machine does what Docker lets it do there. The label `deploy` (K-610) and the Ask of the first deploy (K-819) are the gate. Revisit before a second person deploys apps on a machine.
- **K-822** Each Compose deploy gives each service `KITSHN_ACCESS_TEAM_DOMAIN` and `KITSHN_ACCESS_AUDIENCES` (the AUD tags of the card's Access applications), so an app can check `Cf-Access-Jwt-Assertion` itself. A Worker app gets both as plain bindings. A value that the app sets itself wins. Known limit: a running app keeps the values of its last deploy, and kitshn sends no notice when an audience changes. Revisit when kitshn makes an application again in use.

## The first deploy and the GitHub App

- **K-819** The first deploy of an app waits for the owner. A `compose` or `"cf-app"` app with no card id asks through `deploy.ensure_card`: kitshn makes an Ask when the caller lacks the Room or the machine, and the approver picks a live machine. With OIDC (K-811), any repo of a trusted owner could otherwise deploy code onto a machine. kitshn names a repo by its GitHub `repository_id`, never by a name that a rename or a new repo can take over.
- **K-820** An app names the keys of the other apps of its repo that it needs in `needs.apps`. In one run, that means: deploy after those apps, and do not deploy when one of them did not deploy. An app with nothing to do for the event counts as deployed. The CLI deploys one app at a time in that order, ties by key. It refuses unknown keys, self-needs and cycles. Known limit: `needs.apps` names apps of the same repo only. Revisit when an app must wait for an app of another repo.
- **K-908** The kitshn GitHub App starts a workflow run again after an Allow (`github.rerun_on_allow`) and mints repo tokens (K-1762). The bootstrap stores its id and private key as Worker secrets.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: the importer (`packages/edge/src/v3/migrate/`), a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

- **K-821** "Roll back…" returns a deployed card to one of its last finished deploys. Rules:
  - A static or Worker card deploys that Cloudflare version again, with its code, files, bindings, vars and secrets. Cloudflare keeps the last 100 versions.
  - A Compose card starts the build before the last one from the kept source, params and image tags, with no build and no pull. A generated override pins each service to its kept tag with `pull_policy: never`, so no image that another app runs changes.
  - Data never rolls back. Vars and secrets do, so the dialog says to rotate a secret again after a rollback.
  - "Roll back this run…" takes every card of one workflow run back, an app before the apps that it needs, and stops at the first failure.
  - A rollback writes a new finished deploy row that repeats the old one, so the next rollback, Remove app and Undo see it as current. Rolling forward is a rollback to the newer deploy.
  - Only a member with control on the admin card rolls back, not during the pause and not for a blocked repo. A preview has no rollback.
  - Known limit: kitshn sets no disk limit for kept builds. Revisit when a machine runs low on disk.
- **K-823** `compose.placement` sets how many copies (instances) of a Compose app run, and where. An instance runs only on a machine that K-610 allows (`deploy` and every `runsOn` label, fact labels included, K-635), with a Compose-ready daemon (K-818), inside the limit of K-819, and online with a key (K-1708). Rules:
  - `"one"`, the default: one instance on the first such machine in the owner's order.
  - `"every"`: one instance on each such machine.
  - `{ spread: n }`, n from 1 to 10: n instances on the least busy such machines. Busy is the higher of CPU and memory in the newest sample (K-605). A machine without a sample counts as the busiest, and ties go by order.
  - kitshn refuses a deploy that wants more than 10 instances, because each new instance address costs Cloudflare calls in the plan request, as K-817 counts them.
  - A preview has one instance, because each instance costs a build, and a preview is temporary.
  - No load balance: only one instance answers the main address at a time (K-828). One hostname goes to one tunnel, and a balance needs Cloudflare Load Balancer, which costs money.
- **K-824** Addresses of an `"every"` or spread app. A `"one"` app keeps the addresses of K-817. Rules:
  - Each instance gets an address of its own, `<main name>-<machine name>.<zone>`, so a person or an agent reaches one copy directly. The machine name becomes one DNS label. A name that is too long, or that an address of the card or of this deploy already has, gets a hash of the machine id instead. An instance keeps its address when its machine gets a new name.
  - The main address and the other addresses of the recipe belong to one instance, the primary (K-828).
  - Each instance address joins the card, so it gets its own Access application with the shares of the card, its own DNS record and the check of K-1111.
  - The home instance is the one on the card's machine, the first one that the deploy placed. It keeps the card status, the logs (K-827) and the backup repository of the card.
- **K-825** Instances stay on their machines. A deploy keeps each instance while its machine still qualifies, and adds instances only to reach the placement. Rules:
  - The home instance never moves by itself. When its machine loses a label, the deploy refuses, as for `"one"`. Known limit: to move it, the owner removes the card. Revisit when owners take a home machine out of an `"every"` app.
  - An `"every"` app gets an instance on each machine that qualifies and has none, through a build of the push branch by the GitHub App (K-908). Without the App, the next push adds it. kitshn starts at most one such build per card in 10 minutes.
  - A machine that no longer qualifies loses its instance: kitshn stops it with `compose-down` and keeps its volumes (K-909). The instance address leaves the card and sends its visitors on (K-1124). Until the stop runs, its live site becomes no card.
  - An offline machine keeps its instance, because it has no fact labels while offline (K-635).
  - A spread app replaces a lost instance with a build, as above. kitshn never moves a running instance because of load.
- **K-827** One deploy runs one Compose job for each instance. The deploy is done when every job is done. It failed when one job failed, and the output names the machine of each job. Rules:
  - Each instance has its own status, from the live site of its machine (K-1104). The card status is the status of the home instance.
  - An instance whose job failed or expired is stale: it can run an old build. A stale instance is never the primary (K-828). Its next job that comes up, or the next deploy, clears it.
  - A redeploy (K-718), a rollback (K-821), Remove app and its Undo (K-909) run on each instance. A redeploy skips an instance whose daemon cannot redeploy or whose machine lost `deploy`. A rollback skips an instance that did not build that deploy or whose daemon cannot roll back. The answer of a rollback names how many it skipped.
  - Each instance has its own backup (K-1811): the home instance keeps `backups/<card>/`, and another instance gets `backups/<card>@<machine id>/`. So retention and restore never mix two machines. Only a daemon with the capability `backup-instances` backs up an instance that is not the home one.
  - Logs (K-1804) read the home instance. Known limit: the other instances have no logs in kitshn. Revisit when an `"every"` app needs the logs of each machine.
- **K-828** The primary is the instance that the main address goes to. Rules:
  - A spread app fails over, because it keeps no data. Its primary stays where the record points while it stays healthy. Else the first healthy instance in the owner's order takes over. Healthy means that its machine is online, its live site is up (the signal of the offline route, K-1108) and it is not stale (K-827).
  - Any other app keeps the main address on the home instance. When the home instance is down, the offline route of K-1108 answers. Failover between instances with their own volumes makes data seem to disappear and come back. Known limit: an `"every"` app without volumes gets no failover, because kitshn does not read the volumes of an app. Revisit when the daemon reports whether an app keeps data.
  - Each instance's tunnel lists every address of the primary in its ingress. So a failover changes only the DNS records: the alarm points them to the tunnel of the new primary.
  - When no instance is healthy, the records stay where they are, and the offline route of K-1108 answers.
  - Known limit: a machine that goes on and off moves the records each time. Revisit when these record writes come near the call budget of K-406.
- **K-909** "Remove app" takes down an app environment that a deploy made. Only a member with control on the admin card removes an app, and it has no confirm. `DELETE /api/apps/<card>` runs one service. A removal lowers access, so it works during the pause. Rules:
  - A static site loses its custom domain and its script.
  - A Worker app or a folder site loses its custom domains and crons, and kitshn keeps the script with its Durable Objects and KV, as a Compose app keeps its volumes. The admin card lists them as "Orphaned Worker storage", each with its own "Delete".
  - A Compose app gets a `compose-down` job that never expires. It goes out again after a reconnect, because a stop can run twice without harm. A newer deploy replaces a stop that waits. Until the job ends, the Access application lets in only the Owner circle.
  - A removal never deletes volumes or the last good build (K-812).
  - Undo restores the card in its place and starts the app again, under K-1506. During the pause, it starts nothing. The undo result names each app that it did not start, and why.
  - The machine card lists idle volumes of kitshn apps without a card as "Orphaned volumes", each with its own "Delete". kitshn checks again before the job goes out that the app still has no card. An agent key never deletes a volume. A machine deletes one only by "destroys" (K-1730).
  - Known limit: a removal leaves the app's data folder and its last good build on the machine. Revisit when the disk of a machine fills with removed apps.
