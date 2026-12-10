# kitshn docs

## kitshn v3

kitshn v3 runs on `main`. Start here:

- [Pillars](v3/pillars.md): the values that every change keeps.
- [Architecture](v3/architecture.md): the source of truth for the model, the plugin contract, the schema, the ops and the UI.
- [Roadmap](v3/roadmap.md): what shipped and what is open.
- [Workflow](v3/WORKFLOW.md): agents, worktrees, test tiers and the merge flow.
- [Migrate from kitshn 2](../.claude/skills/kitshn-migrate-v3/SKILL.md): the `kitshn-migrate-v3` skill for a live Worker, its daemons and its app repos.

## Using kitshn

- Add kitshn to an app repo: the agent skill [packages/kitshn/skill/SKILL.md](../packages/kitshn/skill/SKILL.md). On a joined machine, `kitshn skill install` installs it for coding agents.
- [Cards and their capabilities](user/cards.md): the card panel, adding and removing capabilities, the secrets and values of any card, and places on the map.
- [Active Sites](user/active-sites.md): shared state, rows, SQL, uploads, live updates, hooks and op buttons on a `site` card, with no server. Five copy-paste apps.
- [Proxy cards](user/proxies.md): call an outside API, such as the Anthropic API, with a key that stays a secret of a card. Machines reach it on the loopback mesh.
- [Card Actions](user/actions.md): named commands on any card that runs on a machine, run by hand, on a UTC cron schedule, or on a login, wake or webhook trigger.
- [Where a card runs](user/places.md): `place-edge` and machines, sites on a machine with releases and rollback, and machines on the LAN only (`ingress: "lan"`).
- [Check pull requests on your own machines](user/ci-macs.md): a `github.pr_synced` subscription runs the checks on a set of machines, reports a Check Run, and falls back to GitHub Actions.
- [React to events](user/events.md): `subscribe` in a recipe, command, recipe function and op handlers, and offline triggers of a machine (`place.boot`, `place.login`, `place.wake`).
- [Use kitshn from your terminal](user/local-cli.md): secrets with no `.env` file, git tokens, dev server shares, one MCP server, remote builds, the loopback mesh, and services from a local recipe (`kitshn apply`).
- [Know who opens your app](user/app-identity.md)
- [Trust kitshn passes in an outside service](user/passes.md): kitshn 2 only. kitshn v3 issues no passes.

## Working on kitshn

Start with [AGENTS.md](../AGENTS.md). Its [documentation rules](../AGENTS.md#documentation) say what goes into these docs.

### Rules with a `K-` number

`docs/internals/` holds the rules that code, CI, tests and docs cite by number. Each file starts with the rules that hold for v3. Its last section, "kitshn 2 rules that v3 still cites", holds rules that describe kitshn 2 only: the importer, a kitshn 2 procedure or a field that v3 carries over still names them. Where a rule and `docs/v3/` disagree, `docs/v3/` wins.

Each rule has a stable `K-` number. A rule `K-<section><nn>` lives in the file of its section:

| Numbers | File |
| --- | --- |
| K-001 to K-006 | [Overview](internals/overview.md) |
| K-1xx, K-4xx | [Login and Access](internals/access.md) |
| K-2xx, K-3xx | [Circles, shares and resources (kitshn 2)](internals/circles-and-resources.md) |
| K-5xx | [Map](internals/map.md) |
| K-6xx | [Machines and the daemon](internals/machines.md) |
| K-7xx | [Plugins and the local interface](internals/providers.md) |
| K-8xx, K-9xx | [Recipes, deploys and previews](internals/deploys.md) |
| K-10xx, K-11xx | [Library, files and sites](internals/library-and-sites.md) |
| K-12xx, K-13xx, K-14xx | [Bootstrap, budget and migration](internals/bootstrap-and-budget.md) |
| K-15xx | [History, Undo and the Pause](internals/history-and-pause.md) |
| K-16xx | [Devices, links and features from the machine map](internals/machine-map-features.md) |
| K-17xx | [Machine identity, approvals and GitHub tokens](internals/agent-rights.md) |
| K-18xx | [Logs, backups and the state export](internals/logs-and-backups.md) |
| K-19xx | [Notifications](internals/notifications.md) |
| K-20xx | [Ports](internals/ports.md) |
| K-21xx | [Events and deliveries](internals/events.md) |

### kitshn 2 maintainer procedures

- [Migration from the machine map](operations/migration.md): the old move from the machine map portal to kitshn 2. For kitshn 2 to v3, use the `kitshn-migrate-v3` skill above.
- [Host move to `kitshn.<zone>`](operations/host-move.md)
