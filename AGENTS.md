# kitshn v3

kitshn is a personal cloud. The control plane decides who can act. Targets apply changes. Clients show the observed outcome.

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

Keep plans in the task. Never commit scratch work. For every implementation task, use a dedicated worktree and named branch. Push the first useful commit immediately and open or update a draft PR. Push each coherent checkpoint and keep the PR description, checks and screenshots current as you work. Never leave implementation only on a local checkout. Follow [the delivery workflow](docs/v3/WORKFLOW.md) for ownership, publication and recovery.

Use pnpm and the Bun version in `.bun-version`. Run focused checks as you work. Run `pnpm run check` on the integration candidate. For a single suite, use `pnpm --filter <package> run test` to select its runner. Verify changed UI states visually and build the UI separately.

Correct affected claims and examples in the same change. Define behavior once in code and tests. Record only cross-component decisions that need a reason. Keep existing K numbers stable. Use [named decisions](docs/README.md#decisions) for new constraints.
