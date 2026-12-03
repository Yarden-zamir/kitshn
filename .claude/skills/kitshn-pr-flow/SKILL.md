---
name: kitshn-pr-flow
description: Take a kitshn v3 change from its branch to a merged PR. Self-save with PLAN.md + draft PR, local checks, PR text with Decisions block, screenshots for UI changes, queuing/merging, and handling unrelated failures. Use for every kitshn v3 PR.
---

# From branch to merged PR (kitshn v3)

The workflow overview is in `docs/v3/WORKFLOW.md`. Follow these steps in order.

1. **Start in your isolated worktree** branched from `origin/v3` (during the v3 rewrite) or `origin/main` (after cutover).
2. **Self-save early:** in the first minutes, commit a short `PLAN.md` (your steps + files you own), push, and open a **draft PR** targeting `v3` (`--base v3`) with a task checklist. Push after each step that builds and tick its checklist item. **Delete `PLAN.md` before your final commit.**
   - If you are a restarted agent, read your branch, `PLAN.md`, and PR checklist first.
3. **Follow the specs & skills:**
   - Architecture & pillars: `docs/v3/pillars.md`, `docs/v3/architecture.md`, `docs/v3/roadmap.md`.
   - UI changes: follow `.claude/skills/kitshn-ui/SKILL.md` strictly, and attach Playwright screenshots (desktop + mobile, light + dark) via `gh-pr-images`.
   - Keep `src/core` pure and keep `effect` out of the client UI bundle.
4. **Conventional commits:** use `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`. Never credit an AI, model, or tool.
5. **Run full checks before every push:**
   ```bash
   pnpm run check
   ```
   (Runs Prettier check, `oxlint`, `typecheck`, and all `workerd` + Bun tests.)
   - A PR that fixes a bug issue must say `Fixes #<issue>` and add or update a test that fails without the fix.
6. **PR text:**
   - Start with `🤖` and keep it concise.
   - Include a **`### Decisions`** section listing every choice the brief did not make (one line each with its reason), or `none`.
   - Attach screenshots above any trailing metadata blocks.
7. **Mark ready, get reviewed, then queue:**
   - Delete `PLAN.md` if still present, push final commit, verify `pnpm run check` is green.
   - Run `gh pr ready <n>`.
   - **Do not queue or enable auto-merge until 2 independent Codex Terra reviews approve the final PR head SHA** (see `.claude/skills/kitshn-coordinate/SKILL.md`). Delegated children end with `FINAL REPORT` naming the PR URL, head SHA, and checks state so the coordinator runs the two reviews.
   - If fixes are pushed after queueing or approval, dequeue the PR first via GraphQL `dequeuePullRequest` (if queued), push the fixes, and obtain two fresh approvals on the new head SHA before re-queueing.
   - Once both reviews approve the final head SHA, the coordinator (or the author after explicit coordinator go-ahead) runs `scripts/queue-pr.sh <n>` (enables auto-merge and handles GitHub merge-queue quirks). Do not use `--admin` (coordinator only).
   - Call `watch_pull_request` on the PR URL (unless you are a delegated child — children never watch).
8. **When base moves:** a PR does not have to be up to date with `v3`/`main`. Only if new commits conflict or change behavior you depend on, merge `origin/v3` (merge, not rebase), adapt, re-run `pnpm run check`, and push.

## A failure that looks unrelated

1. Check the same test on the base branch (`v3` or `main`).
2. If it passes on base, the failure belongs to your PR — fix it.
3. If it is a genuine flake or CI infrastructure failure in an untouched area, rerun the failed job (`gh run rerun <run id> --failed`) and note it in one line on the PR.
4. If it also fails on base, stop and report to the coordinator. Do not merge over a broken base.

## Merge queue traps

- An `UNMERGEABLE` queue entry conflicts with a PR ahead of it in the queue, not with base. Check with `git merge-tree`.
- Pushing to a branch that is currently in a merge queue fails (`protected branch hook declined`). Dequeue it first via GraphQL `dequeuePullRequest`, push the fixes, obtain two fresh Codex Terra approvals on the new head SHA, and only then re-run `scripts/queue-pr.sh <n>` (coordinator, or author after explicit coordinator go-ahead).
