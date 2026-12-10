# AGENTS.md

kitshn v3 is live on `main`. KitSHn 1 lives in `Yarden-zamir/kitshn-1`.

## Read first

- [docs/v3/pillars.md](docs/v3/pillars.md): the values that every change keeps.
- [docs/v3/architecture.md](docs/v3/architecture.md): the source of truth. It covers the 4 nouns (including the built-in `everyone` Member), the plugin contract, the SQLite Durable Object schema, the typed `OpRegistry`, the UI, and the `/ask/<askId>` approval page.
- [docs/v3/roadmap.md](docs/v3/roadmap.md): what shipped and what is open.
- [docs/v3/WORKFLOW.md](docs/v3/WORKFLOW.md): agents, worktrees, test tiers and the merge flow.
- [docs/README.md](docs/README.md): the index of all docs and of the numbered `K-` rules.

Local skills in `.claude/skills/`:

- `kitshn-ui`: the UI standard (tick3d neo-brutalism, React 19, pure CSS tokens). Use it for all UI work.
- `kitshn-pr-flow`: from branch to merged PR (`PLAN.md`, draft PR, `### Decisions`, `pnpm run check`, `scripts/queue-pr.sh`).
- `kitshn-coordinate`: rules for a coordinator that briefs subagents and protects live Cloudflare and Access state.
- `kitshn-migrate-v3`: the live kitshn 2 to v3 migration of a Worker, its daemons and its app repos.
- `kitshn`: a link to `packages/kitshn/skill/SKILL.md`, the skill for app repos.

## Packages

It is a pnpm workspace. Run `pnpm install`, then `pnpm run check` (format, lint, typecheck, tests) before a push. The daemon tests run on Bun, so `bun` must be on the path.

- `packages/core`: the pure v3 core. It holds the model, the card capabilities, `effectiveAudience`, the rule, the Access compiler, the K-105 guard and the `OpRegistry`. The `./client` export is type-only, so the UI bundle has no `effect`. The `/ask` bundle (15 KB budget) carries every export of a core module that it shares with the map, so keep `model.ts` free of imports from `card.ts`, and keep tables such as `CAPABILITY_RULES` out of `card.ts`.
- `packages/edge`: the Worker and its Durable Object, in `src/v3/` (`kernel/`, `plugins/`, `reconcile/`, `db/`, `migrate/`, `shared/`). `shared/` holds the modules that the daemon and the UI import through the package exports. `migrate/v2/` holds the kitshn 2 state shapes that only the importer reads. Tests run in workerd (`@cloudflare/vitest-plugin`) and sign Access tokens with a test key, so a route test goes through the real JWT check.
- `packages/ui`: the React 19 + Vite UI, with three entries: the map (`index.html`), the approval page (`ask.html`) and the device invite page (`join.html`, its own build below `/join/`). The card panel builds one section per capability of a card, so a new capability gets its own section and no code switches on a card type. `/ask` loads `primitives.css` but not `controls.css`: put a new style of a field, menu, dialog or chip in `controls.css`, or the `/ask` bundle grows past its budget.
- Never call `window.open` after an `await` or outside a click handler: Chrome, Safari and Firefox block the popup. A UI call that meets an Access redirect waits on `subscribeLoginPrompt` (`packages/ui/src/lib/op.ts`), and only the click on that prompt opens the login popup.
- `packages/kitshn`: the recipe package and the app CLI. The CLI is in `src/v3/`; the top-level files of `src/` are its helpers and the public types (`index.ts`). `src/v3/commands.ts` is the command registry that help, Tab completion and "did you mean" read: a new command or flag goes there and in `OPTIONS` of `cli.ts` (`help.test.ts` checks both ways).
- `packages/daemon`: the Bun machine daemon. Its entry is `src/v3/main.ts`; the top-level files of `src/` are helpers that it imports (service files, update, skill). `src/v3/setup-cli.ts` runs `join`, `rekey`, `service`, `skill` and `servers`, which `packages/edge/public/join` calls. `node packages/daemon/scripts/build.ts [<platform>]` writes the binaries to `packages/daemon/dist/v3/`. `src/v3/apphost.ts` holds what every app driver shares (folders, socket folder, K-822 variables); a new driver builds on it.
- `place-edge` is a real place card: an edge workload has `placeId = "place-edge"`. Read `machinePlace(card)` (null for the edge) wherever code means "runs on a machine", never `placeId !== null`. A pure graph test that builds cards of the edge needs `placeEdgeCard()` of `edge/src/v3/db/testkit.ts`.
- A daemon test run binds the loopback mesh on port 4783 unless it passes `meshPort`; the mesh is on by default.
- Every store holds the automated Member sets (`all:*`, `place:*`, `managed_by`) and the set Deploy machines from schema 12. A test that counts Members, set edges or a principal's `sets` sees them; `holdsMembers` ignores them. SQLite triggers keep `all:*`, so never write their edges, and History never records them.
- The event engine (`kernel/pubsub.ts`) writes only through its `#write`, which reads each cursor once and counts `rowsWritten` against the daily budget: read `RETURNING` rows from what `exec` returns, never from the cursor again.
- `packages/kitshn/src/index.ts` imports nothing (K-801), so its event names and payloads are a copy of `BUILT_IN_EVENTS`: change both, and `subscribe.test.ts` fails until they match.
- kitshn publishes its own events (`job.ended`, `site.submitted`, the GitHub events) only through `publishKernelEvent` of `kernel/do.ts`, which takes the cause of an `op` handler. A new path that makes a Job for a caller writes `store.putJobCause` when `caller.cause` is set, or the loop guard misses a chain through it (K-2106).
- A Job on `place-edge` ran in the Worker (an `http` Action, `startHttpAction` of `kernel/exec.ts`): `jobs.output` answers it without a daemon, `jobs.stop` refuses it, and the map shows no Output or Stop for it. An `action` Job keeps its Action name in `progress.action`, which the health of `action_schedules` reads when the Job ends.
- The key expiry sweep (`kernel/expiry.ts`) also runs from the real alarm at `Date.now()`, which every op and publish arms: a workerd test moves `expiresAt` around now instead of passing a later time to `sweepKeyExpiry`, or the alarm resets the stage between steps.
- A fallback row (`deliveries.fallback = 1`) runs `edgeOpOf` on `place-edge` only: a claim, heartbeat or alarm check of the engine that reads `runOn` must skip it, or an untrusted pull request reaches a machine (K-2118).
- A new path that hands a process store values carries `secretKeys` (the encrypted keys) beside them, and masks only those values (`secretValuesOf` of `@kitshn/core`, K-1834): masking a plain value cuts words such as `true` out of every log.
- The daemon runs a recipe callback in a child of its own binary (`event-run`, `recipe-handler.ts`). The child speaks to the daemon over Bun IPC only and never on stdout, which carries the output of the recipe and may hold a secret.
- `edge/src/v3/shared/site-router.ts` and `site-data.ts` serve Active Sites in the Worker and in the daemon (`@kitshn/edge/site-router`, `@kitshn/edge/site-data`): keep them free of Worker-only globals such as `FixedLengthStream` and `cloudflare:*` imports.

## Build, release and deploy

- CI runs `scripts/ci-check.sh` in three places: a CI Mac checks each pull request of a trusted author (the `ci` subscription of `kitshn.recipe.ts`, reported as the Check Run `CI`), `.github/workflows/ci-fallback.yml` checks it when no machine of the set `CI Macs` is online, and `edge.yml` checks a fork and each push to `main`. Add a CI step to the script, never to one workflow. [docs/user/ci-macs.md](docs/user/ci-macs.md) holds the setup.
- `.github/workflows/edge.yml` is the release. On a push to `main`, it publishes the release `edge-<sha12>` and the rolling release `edge`. Then it deploys the Worker through `packages/edge/public/install` with the `kitshn-edge` GitHub Environment. `build-release` runs the code of the commit with a read-only token; only `publish` holds `contents: write`, and it checks nothing out and runs only `gh release`. Keep every build step out of `publish`.
- `pnpm --filter @kitshn/edge run build` (or `build:v3`, the same script) writes the Worker bundle `packages/edge/dist/kitshn-v3-edge.tar.gz`. Pass it to the bootstrap with `KITSHN_BUNDLE=<path>`. The release publishes it under the name `kitshn-edge.tar.gz`, which the bootstrap downloads.
- `packages/edge/public/join` is the machine join script (K-602). `packages/edge/public/install` is the bootstrap script (K-1201).

## Local development

- Put `DEV_IDENTITY=you@example.com` and optionally `DEV_DEMO=1` in `packages/edge/.dev.vars`. The Worker honours them only on localhost, and `DEV_IDENTITY` only while `ACCESS_TEAM_DOMAIN` is empty. In the e2e tests, a localhost request uses `devEnv(v3Env)` of `test/access.ts`.
- A browser write to a kernel route must send `application/json`, or `application/octet-stream` for bytes (K-416). Never send the Blob type of a file as the body type.
- Run the Worker with `pnpm --filter @kitshn/edge dev:v3`. Run the UI with `pnpm --filter @kitshn/ui dev`. The UI proxies the kernel routes to the Worker on `127.0.0.1:8787` (`KITSHN_DEV_WORKER` changes it).
- Open the UI with `?demo=1` to use the built-in demo source with no Worker.
- For UI screenshots, run `pnpm --filter @kitshn/ui capture [--out <dir>]`. It writes PNGs of the `?demo=1` map to `/tmp/kitshn-v3-captures` by default. Do not commit them.

## kitshn 2 documents

The kitshn 2 code is gone. `docs/internals/` holds the `K-` rules that code, CI, the bootstrap or the daemon still cite. Each file starts with the rules that hold for v3 and ends with the section "kitshn 2 rules that v3 still cites": rules that describe kitshn 2 only. `docs/operations/` holds kitshn 2 procedures.

## Other folders

- `site/` is the kitshn.com site: static files with no build, deployed by `kitshn.recipe.ts` and `.github/workflows/kitshn-site.yml`. Every page uses `site/style.css` (the yellow-white tokens of the logo). The theme is locked: no dark mode and no switch. The try-it map on the home page and on `/enterprise/` is a small standalone script (`site/try.js`, `site/try.css`) with no product code. Keep its text true when a feature that it names changes.
- `ad/` is the explainer video: Remotion for the picture, `ad/mv` (uv, ElevenLabs) for the sound, and plates of the kitshn 2 map in `ad/public/shots/`. The script that made the plates went with the kitshn 2 UI, so new plates need a new capture script. It is its own pnpm project outside the workspace, so CI does not install it. See `ad/README.md`.
- `packages/kitshn/skill/SKILL.md` is the agent skill for app repos. `kitshn.tgz` and the daemon binary ship it. Keep it true when a recipe field, a CLI command or a deploy message changes.

## Live state

- Never touch live Cloudflare, Access, DNS, Tunnels or production machines from a subagent.
- Everything kitshn makes in Access has a name that starts with `kitshn `. Never change or delete other Access objects.

## Documentation

Keep every doc in the repo strictly accurate and up to date in the same PR whenever behavior, APIs, CLI flags, UI, schema, or architecture changes. Never leave stale docs behind.

- Knowledge lives in three places only: this file, `.claude/skills/`, and `docs/`. `CLAUDE.md` only imports this file, so Claude Code loads it too.
- Keep `AGENTS.md`, `.claude/skills/`, `packages/kitshn/skill/SKILL.md`, `docs/v3/` (`pillars.md`, `architecture.md`, `roadmap.md`), `docs/user/`, `docs/internals/`, `docs/operations/`, and `site/` current in the same PR whenever anything they describe changes: when a PR uncovers a non-obvious trap, record a one-line rule in `AGENTS.md` or the matching skill; when a feature adds or changes user-facing behavior, commands, or capabilities, update `packages/kitshn/skill/SKILL.md` (with concrete examples), `docs/user/`, `docs/v3/`, and `site/` before marking the PR ready.
- `docs/v3/` holds the v3 design and status. `docs/internals/` holds one file per topic: decisions and their reasons, constraints across components, and traps that the source does not show. Before you add a line, ask what a maintainer gets wrong without it.
- Do not enumerate features, fields or UI states, narrate control flow, or append PR summaries. Types, tests and code are the record. A local reason goes in a short code comment.
- `docs/user/` holds task guides for users. `docs/operations/` holds maintainer procedures.
- A rule that code, tests or decisions cite has a `K-` number: a line `- **K-<n>** <rule>` in the internals file of its block (the index in `docs/README.md`).
- In v3 code (`*/v3/`, `packages/core`, `packages/ui`), a comment that names "section <n>" means that section of `docs/v3/architecture.md`. In kitshn 2 code, it means the `K-<n>xx` rules.
- Never renumber a rule. When a rule goes, delete its line only when `git grep K-<n>` finds no reference left; else keep it.
- Take a new `K-` number from `node scripts/next-k.ts <block>`: it counts the numbers of main and of every open PR, and the `spec numbers` check fails a PR that takes one of them.
- When a decision or constraint changes, rewrite the affected line. Do not append a second account of the new behavior.

## Plans and work artifacts

- Do not commit plans, design briefs, research notes or agent scratch files. A decision that still holds goes into the right docs file. A merged PR is the record of the work.
- Track open work in a GitHub issue. Keep material that must not be public outside the repo.
