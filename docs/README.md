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
- [Know who opens your app](user/app-identity.md)
- [Write a provider](user/write-a-provider.md): kitshn 2 only. Daemon v3 does not serve this protocol. The v3 external plugin contract is in [architecture.md section 1.4](v3/architecture.md#14-the-local-plugin-socket).
- [Trust kitshn passes in an outside service](user/passes.md): kitshn 2 only. kitshn v3 issues no passes.

## Working on kitshn

Start with [AGENTS.md](../AGENTS.md). Its [documentation rules](../AGENTS.md#documentation) say what goes into these docs.

### kitshn 2 rules (`K-` numbers)

These internal notes come from kitshn 2. They hold its decisions, the constraints across components, and the traps that the source does not explain. Code, CI and tests still cite many of these rules, and some no longer match v3. Where a rule and `docs/v3/` disagree, `docs/v3/` wins.

Each rule has a stable `K-` number. A rule `K-<section><nn>` lives in the file of its section:

| Numbers | File |
| --- | --- |
| K-001 to K-006, terms, parts, budget | [Overview](internals/overview.md) |
| K-1xx, K-4xx | [Login and Access](internals/access.md) |
| K-2xx, K-3xx | [Circles, shares and resources](internals/circles-and-resources.md) |
| K-5xx | [Map](internals/map.md) |
| K-6xx | [Machines and the daemon](internals/machines.md) |
| K-7xx | [Providers and the local interface](internals/providers.md) |
| K-8xx, K-9xx | [Recipes, deploys and previews](internals/deploys.md) |
| K-10xx, K-11xx | [Library, files and sites](internals/library-and-sites.md) |
| K-12xx, K-13xx, K-14xx | [Bootstrap, budget and migration](internals/bootstrap-and-budget.md) |
| K-15xx | [History, Undo and the pause](internals/history-and-pause.md) |
| K-16xx | [Features from the machine map](internals/machine-map-features.md) |
| K-17xx | [Machine identity and agent rights](internals/agent-rights.md) |
| K-18xx | [Logs, backups and the state export](internals/logs-and-backups.md) |
| K-19xx | [Notifications](internals/notifications.md) |
| K-20xx | [Ports](internals/ports.md) |

### kitshn 2 maintainer procedures

- [Migration from the machine map](operations/migration.md): the old move from the machine map portal to kitshn 2. For kitshn 2 to v3, use the `kitshn-migrate-v3` skill above.
- [Host move to `kitshn.<zone>`](operations/host-move.md)
