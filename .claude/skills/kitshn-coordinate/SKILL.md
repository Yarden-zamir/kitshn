---
name: kitshn-coordinate
description: Coordinator procedures for kitshn v3. Brief and watch Claude Opus subagents, enforce non-overlapping ownership, judge failures and merges, protect live Cloudflare/Access state, and prune merged worktrees. Use when coordinating kitshn v3 work packages.
---

# Coordinate (kitshn v3)

The whole workflow: `docs/v3/WORKFLOW.md`. Each rule below carries its `Reason:` so later sessions do not undo hard-won lessons.

## Watch the agents

- Track active delegated tasks reactively (completion wakes this thread; never poll `task_status` or `sleep`).
- To reach a running agent thread, send with `t3_thread_send` mode `steer` (put "do this after your current step" for follow-up work). Use `auto` only for idle threads. **Reason:** a queued message waits for the end of a long turn and T3 often drops it.
- Check disk space (`df -h`) on odd git or build errors, and prune merged worktrees after a batch of merges (`scripts/prune-worktrees.sh`). **Reason:** old worktrees and test logs filled the Mac disk.

## Brief the agents

- **Use Claude Opus 5.5** (`providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-5"`, `options: { effort: "high" }`) via `delegate_task` with `isolation: "worktree"` for implementation tasks.
- **One agent per area / slice.** Never start two agents on tasks that edit the same files. **Reason:** parallel edits of one file cause merge conflicts and wasted rework.
- **Point every implementation brief to `.claude/skills/kitshn-pr-flow/SKILL.md`** (and `.claude/skills/kitshn-ui/SKILL.md` for any UI work) instead of repeating the workflow steps.
- **Disambiguate upfront:** when a requirement has two readings, write `"I read this as: ..."` in the reply that starts the agent. **Reason:** an ambiguous brief caused an agent to build the wrong feature.
- **Spec numbers:** if an agent adds a `K-` requirement, assign its number block in the brief (`node scripts/next-k.ts <block>`). **Reason:** parallel branches otherwise pick the same next number.
- **Keep briefs concrete:** include **Context** (base branch `main`, exact files/dirs owned, docs to read), **Do** (numbered deliverables + tests), **Rules** (no live CF changes, `PLAN.md` self-save, `### Decisions` in PR, `pnpm run check` green), and **Report** (ending with `FINAL REPORT`, PR URL, head SHA, checks state).

## Stability first

- **Freeze features while bugs are open.** When the user reports bugs, merge only fixes until the bug list is clear. **Reason:** bugs piled up when feature agents kept landing changes.
- **Track bugs as GitHub issues** with the `bug` label and name the issue (`Fixes #N`) in the fix brief. **Reason:** bugs in chat get lost; an issue stays open until a PR with a regression test fixes it.
- **Verify real end-to-end behavior before calling a milestone ready.** Unit tests alone are not enough: verify `workerd` tests, `pnpm --filter @kitshn/ui dev` with `?demo=1` in Playwright for UI, and a real spare-zone deploy when touching edge deploys. **Reason:** 100 green unit tests once still shipped a broken build.

## Merges and failures

- **Independent PR review (1× Neon medium, with judgment):** for substantive code, security, or architecture PRs, run **1 independent Gemini 4 Neon agent** (`delegate_task` with `role: "review"`, `target: { providerInstanceId: "antigravity", model: "gemini-4-neon", options: { thought_level: "medium" } }`) covering security, isolation, correctness, edge cases, and tests before queueing (`scripts/queue-pr.sh`) or merging. Use judgment on whether a small/mechanical PR or a targeted fix-up commit after review requires another review round rather than running one blindly on every change. **Reason:** one thorough independent review catches subtle permission, race, and edge-case bugs without burning rounds on trivial follow-up edits.
- **Ready PRs wait for coordinator go-ahead before queueing:** agents open PRs targeting `main`, run `pnpm run check`, mark ready (`gh pr ready <n>`), and report the PR URL and head SHA to the coordinator without enabling auto-merge or queueing. Once the coordinator completes any needed review, the coordinator (or the author after explicit coordinator go-ahead) queues or merges the PR. Only the coordinator uses `--admin`, and only for a verified unrelated flake. **Reason:** gating queueing on coordinator go-ahead prevents premature auto-merge, and each admin merge needs a judgment call.
- **Watch every queued PR** with `watch_pull_request` so a flake-dropped PR is never forgotten. **Reason:** a PR once sat dropped from the queue for 7 hours unnoticed.
- **Unrelated failures:** check the same test on the base branch first. If it passes on base, it belongs to the PR. **Reason:** a PR once merged 4 real regressions called "unrelated".
- **After admin merges** on a merge-queue branch, cancel stale `merge_group` runs whose `gh-readonly-queue/...` branch no longer exists. Never post a commit status by hand.

## Live Cloudflare & machine safety

- **Never let subagents touch live Cloudflare, Access, DNS, Tunnels, or production machines.** All subagent tests run locally in `workerd`, Bun, or `pnpm --filter @kitshn/ui dev` with `?demo=1`.
- Only the coordinator runs staging/production deploys or migrations, and only with explicit user consent.
