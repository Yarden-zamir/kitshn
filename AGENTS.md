# AGENTS.md

kitshn v3 is live on `main`. KitSHn 1 lives in `Yarden-zamir/kitshn-1`.

## Read first

- [docs/v3/pillars.md](docs/v3/pillars.md): the values that every change keeps.
- [docs/v3/architecture.md](docs/v3/architecture.md): the source of truth. It covers the 4 nouns and `public: boolean`, the plugin contract, the SQLite Durable Object schema, the typed `OpRegistry`, the UI, and the `/ask/<askId>` approval page.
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

- `packages/core`: the pure v3 core. It holds the model, `effectiveAudience`, the rule, the Access compiler, the K-105 guard and the `OpRegistry`. The `./client` export is type-only, so the UI bundle has no `effect`.
- `packages/edge`: the Worker and its Durable Object. v3 code is in `src/v3/` (`kernel/`, `plugins/`, `reconcile/`, `db/`, `migrate/`). Tests run in workerd (`@cloudflare/vitest-plugin`) and sign Access tokens with a test key, so a route test goes through the real JWT check.
- `packages/ui`: the React 19 + Vite UI, with three entries: the map (`index.html`), the approval page (`ask.html`) and the device invite page (`join.html`, its own build below `/join/`).
- `packages/kitshn`: the recipe package and the app CLI. v3 code is in `src/v3/`.
- `packages/daemon`: the Bun machine daemon. v3 code is in `src/v3/`. `node packages/daemon/scripts/build.ts --v3 [<platform>]` writes the binaries to `packages/daemon/dist/v3/`.
- `packages/local` and `packages/contract`: the kitshn 2 provider schemas and contract tests. They test the kitshn 2 daemon, not daemon v3.

## Build, release and deploy

- CI is `.github/workflows/edge.yml`. On a push to `main`, it publishes the release `edge-<sha12>` and the rolling release `edge`. Then it deploys the Worker through `packages/edge/public/install` with the `kitshn-edge` GitHub Environment.
- Bundle trap: `pnpm run build` still writes the kitshn 2 bundle `packages/edge/dist/kitshn-edge.tar.gz`. A kitshn 2 bundle fails on a migrated v3 Durable Object. Build the v3 bundle with `pnpm --filter @kitshn/edge run build:v3`. It writes `packages/edge/dist/kitshn-v3-edge.tar.gz`. Pass it to the bootstrap with `KITSHN_BUNDLE=<path>`. The release publishes the v3 bundle under the old name `kitshn-edge.tar.gz`.
- `packages/edge/public/join` is the machine join script (K-602). `packages/edge/public/install` is the bootstrap script (K-1201).

## Local development

- Put `DEV_IDENTITY=you@example.com` and optionally `DEV_DEMO=1` in `packages/edge/.dev.vars`. The Worker honours them only on localhost.
- Run the v3 Worker with `pnpm --filter @kitshn/edge dev:v3`. Run the UI with `pnpm --filter @kitshn/ui dev`. The UI proxies the kernel routes to the Worker on `127.0.0.1:8787` (`KITSHN_DEV_WORKER` changes it).
- Open the UI with `?demo=1` to use the built-in demo source with no Worker.
- `pnpm --filter @kitshn/edge capture` and `packages/edge/scripts/captures/` drive the kitshn 2 UI only. For v3 UI screenshots, run `pnpm --filter @kitshn/ui capture [--out <dir>]`. It writes PNGs of the `?demo=1` map to `/tmp/kitshn-v3-captures` by default. Do not commit them.

## Legacy kitshn 2 code

The v2 code stays in the tree until its cleanup is done. Do not extend it. v3 still imports some of its modules, so check the imports before you delete a file.

- `packages/edge/src/worker/`, `packages/edge/src/core/`, `packages/edge/src/ui/` (Preact), `packages/edge/vite.config.ts`, `packages/edge/wrangler.jsonc`.
- The top-level files of `packages/kitshn/src/` and `packages/daemon/src/`. The v3 daemon binary still runs the kitshn 2 CLI commands (`join`, `rekey`, `service`, `doors`, `exec`, `skill`).
- `packages/local`, `packages/contract`, `.github/workflows/kitshn2-deploy.yml`.
- `docs/internals/` and `docs/operations/`: the kitshn 2 `K-` rules and procedures. CI, the bootstrap and the daemon still cite many of these rules.

## Other folders

- `site/` is the kitshn.com site: static files with no build, deployed by `kitshn.config.ts` and `.github/workflows/kitshn-site.yml`. Every page uses `site/style.css` (the yellow-white tokens of the logo). The theme is locked: no dark mode and no switch. The try-it map on the home page and on `/enterprise/` is a small standalone script (`site/try.js`, `site/try.css`) with no product code. Keep its text true when a feature that it names changes.
- `ad/` is the explainer video: Remotion for the picture, `ad/mv` (uv, ElevenLabs) for the sound, and plates from `packages/edge/scripts/captures/ad.ts`. It is its own pnpm project outside the workspace, so CI does not install it. See `ad/README.md`.
- `packages/kitshn/skill/SKILL.md` is the agent skill for app repos. `kitshn.tgz` and the daemon binary ship it. Keep it true when a recipe field, a CLI command or a deploy message changes.

## Live state

- Never touch live Cloudflare, Access, DNS, Tunnels or production machines from a subagent.
- Everything kitshn makes in Access has a name that starts with `kitshn `. Never change or delete other Access objects.

## Documentation

Follow the documentation rules of upstream T3 Code. Most code changes need no doc change: agents can read the code.

- Knowledge lives in three places only: this file, `.claude/skills/`, and `docs/`.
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
