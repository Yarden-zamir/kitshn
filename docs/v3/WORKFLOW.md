# kitshn v3 Development Workflow

This page is the map of how kitshn v3 is built: who works, where, and how a change lands. It links to the detailed docs and skills and does not repeat them.

Each section has two parts:
- **Generic:** the pattern for parallel coding agents, owner-merged PRs, and CI gates (adapted from Cosmoteer Hot Cargo).
- **kitshn v3:** the parts specific to kitshn (Cloudflare Worker + SQLite DO, Bun daemon, React 19 UI, live edge safety).

---

## Overview

```text
coordinator thread ── briefs ──► parallel agents (own worktree, own branch)
                                   │ local tests (pnpm run check, workerd, bun, playwright)
                                   ▼
                                 PR targeting main
                                   │ review + scripts/queue-pr.sh <n>
                                   ▼
                                 main ── edge release + Worker deploy
```

---

## Agents and areas

**Generic:**
- A coordinator thread briefs Claude Opus subagents, watches them, judges failures, and owns any live-environment action. Rules and reasons: `.claude/skills/kitshn-coordinate/SKILL.md`.
- One PR owns one whole feature, end to end, shared files (`op.ts`, `stores.ts`, `SKILL.md`) included. Agents run in parallel even when their features touch the same files: each merges `origin/main` into its branch to resolve a conflict, and the merge queue and the cross-model review check the result.
- Each agent saves its progress so a restart loses nothing: commit `PLAN.md` in the first minutes, push, open a draft PR with a checklist, push after each step that builds, and delete `PLAN.md` before the final commit.
- An agent ends with one message that starts with `FINAL REPORT` naming the PR URL, head SHA, checks state, and any open issues.
- Knowledge lives in three places only: `AGENTS.md` (which `CLAUDE.md` imports), `.claude/skills/`, and `docs/`. No private coordinator scratch notes.

**kitshn v3:**
- kitshn v3 is live on **`main`**. All PRs target `main` (`--base main`).
- The areas of the code, which a brief names so that an agent knows where its feature lands:
  - `packages/core/` (pure 4-noun graph, `effectiveAudience`, Access compiler, K-105, `OpRegistry`)
  - `packages/edge/src/v3/db/` (SQLite DO schema, migrations, store)
  - `packages/edge/src/v3/migrate/` (in-place v2 → v3 DO importer & audience diff)
  - `packages/edge/src/v3/kernel/` (HTTP router, `/op`, `/op/passkey/*`, `/mcp`, WS, reconciler, edge plugins)
  - `packages/ui/` (React 19 Rooms map, primitives, standalone `/ask/<askId>` entry)
  - `packages/daemon/` (Bun daemon, `/connect`, local socket, machine plugins)
  - `packages/kitshn/` (CLI & recipe package)

---

## Branches and worktrees

**Generic:**
- The clone uses a bare + worktree layout (`.bare/`, `_shared/`, and one folder per branch).
- Each agent works only in its own isolated worktree (`delegate_task` with `isolation: "worktree"` or `git --git-dir ../.bare worktree add ../<name> -b <type>/<name> origin/main`).
- Branch names and commits use conventional commits (`feat/`, `fix/`, `docs/`, `ci/`, `test/`, `refactor/`). Never credit an AI, model, or tool in commits.
- After every merge, fast-forward local `main` and remove merged worktrees with `scripts/prune-worktrees.sh main` (`--dry-run` first).

**kitshn v3:**
- All feature and fix PRs target `main` (`--base main`).
- `site/` and `ad/` stay untouched unless a PR explicitly updates them.

---

## PR flow and merge queue

**Generic:**
- Every change goes through a PR with `pnpm run check` passing locally before push.
- PR text starts with `🤖`, stays short, includes `### Decisions` (every choice the brief did not make, one line + reason, or `none`), and attaches screenshots for visible UI changes (`gh-pr-images` skill).
- When `main` moves, a PR does not have to be up to date unless there is a conflict or semantic change to adapt to. Merge `origin/main` (merge, not rebase) when adapting.
- Steps, failures, and queue traps: `.claude/skills/kitshn-pr-flow/SKILL.md`.

**kitshn v3:**
- Required local & CI gate: `pnpm run check` (`format:check`, `lint`, `typecheck`, `test` across `workerd` and Bun). CI runs `scripts/ci-check.sh`, which adds the `workerd lockstep` step and the UI bundle guard, on a CI Mac or GitHub Actions (`AGENTS.md`). Their traps are in `.claude/skills/kitshn-pr-flow/SKILL.md`.
- A different Claude model reviews every substantive PR before it is queued (`.claude/skills/kitshn-coordinate/SKILL.md`).
- `scripts/queue-pr.sh <n>` enables auto-merge (and calls GraphQL `enqueuePullRequest` if a merge queue is active and `gh pr merge --auto` stalls).

---

## Tests

**Generic:**
- Keep the test suite lean and fast. Put logic in pure unit-tested modules; use integration/browser tests for critical, complex, or bug-prone paths.
- Before calling a failure "unrelated", check the same test on the base branch. If it passes on base, it belongs to the PR.
- Split long stateful test sessions to prevent flakes; wait on explicit sync signals instead of fixed sleeps.

**kitshn v3:**
- **Tier 1 (fast unit + property tests):** `packages/core/src/*.test.ts` — includes the property test proving `effectiveAudience`, Access compiler, daemon grant tables, doors, and K-105 never disagree.
- **Tier 2 (`workerd` DO & Worker route tests + Bun daemon tests):** `packages/edge/test/*.test.ts` and `packages/daemon/src/*.test.ts`. Every test sets up its own inputs cleanly (no hidden shared state).
- **Tier 3 (Playwright UI captures + staging smoke test):** Desktop + mobile, light + dark from `pnpm --filter @kitshn/ui capture` (the `?demo=1` map), plus one real-Worker end-to-end deploy & request test when touching edge deploys.

---

## Live kitshn & Cloudflare safety

- The user's live kitshn Worker, Durable Object, DNS zone, Tunnels, and Cloudflare Access objects are **strictly off-limits to subagents**.
- Only the coordinator touches live Cloudflare or production machines, and only with explicit user consent.
- Everything kitshn creates in Access starts with `kitshn `. Never alter or delete other Access objects.
- Keep `df -h` healthy: prune merged worktrees and capture caches when disk gets tight.
