---
name: kitshn-pr-flow
description: Take a kitshn v3 change from its branch to a merged PR. Self-save with PLAN.md + draft PR, local checks, PR text with Decisions block, screenshots for UI changes, queuing/merging, and handling unrelated failures. Use for every kitshn v3 PR.
---

# From branch to merged PR (kitshn v3)

The workflow overview is in `docs/v3/WORKFLOW.md`. Follow these steps in order.

1. **Start in your isolated worktree** branched from `origin/main`.
2. **Self-save early:** in the first minutes, commit a short `PLAN.md` (your steps + the files you expect to touch), push, and open a **draft PR** targeting `main` (`--base main`) with a task checklist. Push after each step that builds and tick its checklist item. **Delete `PLAN.md` before your final commit.**
   - If you are a restarted agent, read your branch, `PLAN.md`, and PR checklist first.
3. **Follow the specs & skills:**
   - Architecture & pillars: `docs/v3/pillars.md`, `docs/v3/architecture.md`, `docs/v3/roadmap.md`.
   - UI changes: follow `.claude/skills/kitshn-ui/SKILL.md` strictly, and attach Playwright screenshots (desktop + mobile, light + dark) via `gh-pr-images`.
   - Keep `packages/core` pure and keep `effect` out of the client UI bundle.
4. **Keep all docs up to date:** before opening/readying the PR, update every affected doc (`docs/v3/`, `docs/user/`, `docs/internals/`, `docs/operations/`, `packages/kitshn/skill/SKILL.md`, `site/`, `AGENTS.md`, `.claude/skills/`) so nothing contradicts the new behavior. A PR that leaves stale docs behind is not ready to merge.
5. **Conventional commits:** use `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`. Never credit an AI, model, or tool.
6. **Run full checks before every push:**
   ```bash
   pnpm run check
   ```
   (Runs Prettier check, `oxlint`, `typecheck`, and all `workerd` + Bun tests.)
   - A PR that fixes a bug issue must say `Fixes #<issue>` and add or update a test that fails without the fix.
7. **PR text:**
   - Start with `🤖` and keep it concise.
   - Include a **`### Decisions`** section listing every choice the brief did not make (one line each with its reason), or `none`.
   - Attach screenshots above any trailing metadata blocks.
8. **Mark ready, get reviewed, then queue:**
   - Delete `PLAN.md` if still present, push final commit, verify `pnpm run check` is green.
   - Run `gh pr ready <n>`.
   - **Do not queue or enable auto-merge before coordinator go-ahead** (the coordinator runs the cross-model review of `.claude/skills/kitshn-coordinate/SKILL.md`). Delegated children end with `FINAL REPORT` naming the PR URL, head SHA, and checks state so the coordinator can review and merge or give go-ahead.
   - If fixes are pushed after queueing, dequeue the PR first via GraphQL `dequeuePullRequest`, push the fixes, and let the coordinator decide whether another review round is warranted before re-queueing.
   - Once approved/cleared, the coordinator (or the author after explicit coordinator go-ahead) runs `scripts/queue-pr.sh <n>` (enables auto-merge and handles GitHub merge-queue quirks). Do not use `--admin` (coordinator only).
   - Call `watch_pull_request` on the PR URL (unless you are a delegated child — children never watch).
9. **When base moves:** a PR does not have to be up to date with `main`. Only if new commits conflict or change behavior you depend on, merge `origin/main` (merge, not rebase), adapt, re-run `pnpm run check`, and push.

## A failure that looks unrelated

1. Check the same test on `main`.
2. If it passes on base, the failure belongs to your PR — fix it.
3. If it is a genuine flake or CI infrastructure failure in an untouched area, rerun the failed job (`gh run rerun <run id> --failed`) and note it in one line on the PR. The Check Run `CI` of a CI Mac has no GitHub run to rerun: push again, or close and reopen the PR, which sends `github.pr_synced` again.
4. If it also fails on base, stop and report to the coordinator. Do not merge over a broken base.
   - Exception: if the `app-recipes` check fails because a live app repo's recipe is out of date with `main`, fix the recipe in that app repo rather than working around it in kitshn.

## Merge queue traps

- An `UNMERGEABLE` queue entry conflicts with a PR ahead of it in the queue, not with base. Check with `git merge-tree`.
- Pushing to a branch that is currently in a merge queue fails (`protected branch hook declined`). Dequeue it first via GraphQL `dequeuePullRequest`, push the fixes, and get coordinator go-ahead (with a fresh cross-model review if warranted) before re-running `scripts/queue-pr.sh <n>`.

## CI and build traps

- **The `/ask/<askId>` budget:** `packages/ui/bundle-guard.ts` fails the build when the route-own code of `ask.html` passes 15 KB gzip (JS + CSS). `primitives.css` loads in every entry, so CSS that only the map uses goes in `app/app.css` or a map component file. The Vite runtime modules stay in the `vendor` chunk (`vite.config.ts`), or they count as route-own code. `pnpm run check` does not build the UI, so run `pnpm --filter @kitshn/ui build` when you change UI code or CSS.
- **`workerd lockstep`:** `wrangler`, `@cloudflare/vitest-plugin` and `miniflare` each pin a `workerd`. The `workerd lockstep` step of `scripts/ci-check.sh` fails when `pnpm-lock.yaml` holds two `workerd` versions. Update the Cloudflare packages together, as the `cloudflare` group of `.github/dependabot.yml` does.
- **Young versions:** `pnpm install` refuses a version that is younger than `minimumReleaseAge` (1440 minutes, `pnpm-workspace.yaml`). Dependabot waits 2 days (`cooldown`) to stay clear of it. When you bump a package by hand, pick a version that is older than 1 day.
- **DO WebSocket `serializeAttachment` 16 KiB limit (`workerd`):** V8 stores non-Latin1 strings as 2 bytes per UTF-16 code unit, so bound attachment payloads conservatively (`JSON.stringify(...).length * 2`) and fall back cleanly instead of throwing before lifecycle hooks (`booted`, `updateV3`).
- **Compiled daemon binary (`/$bunfs/`):** `packages/daemon` bundles `packages/kitshn` into standalone Bun executables whose `import.meta.url` points into `/$bunfs/`. Never read sibling `.ts` or asset files via relative `readFileSync` without a `#`-import / build-time embed fallback, and verify with `node packages/daemon/scripts/build.ts`.
- **Keep repo guidance fresh:** if your PR uncovers a recurring trap or adds a new user-facing capability, record the rule in `AGENTS.md` or `.claude/skills/`, and update `packages/kitshn/skill/SKILL.md`, `docs/user/`, and `site/` as needed.
