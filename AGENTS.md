# kitshn

kitshn puts your websites, apps and files online from your own Cloudflare account, and one map shows who can open each. The control plane decides who can act. Targets apply changes. Clients show the observed outcome.

Read [the pillars](docs/v3/pillars.md). Use [the index](docs/README.md) to find the relevant decisions and task guides. Read the contracts, callers and tests for the area you change.

- `packages/core` holds pure policy, graph, schemas and the type-only client surface.
- `packages/edge/src/v3` hosts the Worker, SQLite authority, per-site storage, providers and reconciliation.
- `packages/daemon/src/v3` runs machine work in Bun. Use `machinePlace` to distinguish machines from the edge.
- `packages/kitshn` supplies recipes, CLI and the installed app skill.
- `packages/ui` holds the map, mobile approval and device invite entries. Use the local `kitshn-ui` skill for UI work.
- `site/` is the public site. `ad/` is a separate project.

## Invariants

- Derive resource access from the graph. Check the original caller's authority and owner lockout before a change.
- Distinguish consent, commit and confirmed effects. Preserve the outcome across interruption. Retire only the verified predecessor.
- Give protected access a lifetime. Keep secrets out of ordinary logs, history and consent. Carry secret metadata with values.
- Keep machine traffic and artifacts on direct paths. Account for database writes within the free plan.
- Never change live infrastructure from a delegated task. Only the authorized coordinator operates production. Never change Access objects outside the `kitshn ` namespace.

## Delivery

Work in a worktree on a named branch. Push the first useful commit at once, open a draft pull request and keep its description true. A coordinator reviews, approves and merges. [The workflow](docs/v3/WORKFLOW.md) says who designs, builds and reviews, and how to mark a breaking change. Keep plans in the issue or the pull request and scratch work out of the repository.

Use pnpm and the Bun version in `.bun-version`. Run the tests of what you touch with `pnpm --filter <package> run test <file>`. Every push gets [the full check](docs/operations/delivery.md#check-the-candidate). Look at each changed screen yourself, and build the UI separately. [Run kitshn on your computer](docs/README.md#run-kitshn-on-your-computer) to try a change in a browser.

Fix the docs and examples that your change makes wrong. Define behavior once, in code and tests. Prefer deleting code to adding it. Record only cross-component decisions that need a reason, as [named decisions](docs/README.md#decisions), and keep existing K numbers stable.
