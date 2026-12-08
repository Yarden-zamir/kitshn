---
name: kitshn-coordinate
description: Coordinator procedures for kitshn v3. Brief and watch Claude Opus subagents, enforce non-overlapping ownership, judge failures and merges, protect live Cloudflare/Access state, and prune merged worktrees. Use when coordinating kitshn v3 work packages.
---

# Coordinate (kitshn v3)

The whole workflow: `docs/v3/WORKFLOW.md`. Each rule below carries its `Reason:` so later sessions do not undo hard-won lessons.

## Watch the agents

- Track active delegated tasks reactively (completion wakes this thread; never poll `task_status` or `sleep`).
- To reach a running agent thread, send with `t3_thread_send` mode `steer` (put "do this after your current step" for follow-up work). Use `auto` only for idle threads. **Reason:** a queued message waits for the end of a long turn and T3 often drops it.
- Check disk space (`df -h`) on odd git or build errors. **Reason:** old worktrees and test logs filled the Mac disk.

## Brief the agents

- **Use Claude Opus 5.5** (`providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-5"`, `options: { effort: "high" }`) via `delegate_task` with `isolation: "worktree"` for implementation tasks.
- **One agent per area / slice — never serialize independent work.** Never start two agents on tasks that edit the same files, and never queue independent tracks behind each other when their file footprints do not overlap (e.g., `packages/kitshn/**` alongside `packages/core` + `packages/edge` + `packages/ui`). **Reason:** parallel edits of one file cause merge conflicts, while serializing disjoint work wastes hours.
- **Respect a file freeze.** When a sibling thread has a large cross-cutting PR open, its files are frozen until it merges. List all of them with `gh api repos/{owner}/{repo}/pulls/<n>/files --paginate --jq '.[].filename'` (`gh pr view --json files` caps at 100 files). Give parallel briefs only files outside that list, and name the freeze in the brief. **Reason:** a large PR that must merge `main` again and again stalls, and its conflicts land on the agent with the most context to lose.
- **Point every implementation brief to `.claude/skills/kitshn-pr-flow/SKILL.md`** (and `.claude/skills/kitshn-ui/SKILL.md` for any UI work) instead of repeating the workflow steps.
- **Disambiguate upfront:** when a requirement has two readings, write `"I read this as: ..."` in the reply that starts the agent. **Reason:** an ambiguous brief caused an agent to build the wrong feature.
- **Spec numbers:** if an agent adds a `K-` requirement, assign its number block in the brief (`node scripts/next-k.ts <block>`). **Reason:** parallel branches otherwise pick the same next number.
- **Keep briefs concrete:** include **Context** (base branch `main`, exact files/dirs owned, docs to read), **Do** (numbered deliverables + tests), **Rules** (no live CF changes, `PLAN.md` self-save, `### Decisions` in PR, `pnpm run check` green), and **Report** (ending with `FINAL REPORT`, PR URL, head SHA, checks state).

## Stability first

- **Freeze features while bugs are open.** When the user reports bugs, merge only fixes until the bug list is clear. **Reason:** bugs piled up when feature agents kept landing changes.
- **Track bugs as GitHub issues** with the `bug` label and name the issue (`Fixes #N`) in the fix brief. **Reason:** bugs in chat get lost; an issue stays open until a PR with a regression test fixes it.
- **Verify real end-to-end behavior before calling a milestone ready.** Unit tests alone are not enough: verify `workerd` tests, `pnpm --filter @kitshn/ui dev` with `?demo=1` in Playwright for UI, and a real spare-zone deploy when touching edge deploys. **Reason:** 100 green unit tests once still shipped a broken build.

## Merges and failures

- **Cross-model review:** before you queue (`scripts/queue-pr.sh`) or merge a substantive code, security or architecture PR, review it with the other Claude model. The author ran `claude-opus-5-5`: review with `claude-fable-5-2`, and the reverse. Start each review as a fresh `delegate_task` with `role: "review"` and `target: { providerInstanceId: "claudeAgent", model: <the other model> }`. Cover security, isolation, correctness, edge cases and tests. Never send a review through `t3_thread_send`, and never delegate to Gemini Neon. Skip a new round for a small mechanical PR or a targeted fix-up commit. **Reason:** a second model catches permission, race and edge-case bugs that the author model misses, and a fresh task gives an unanchored read.
- **Fix small review findings yourself.** When a finding is small and clear, the coordinator fixes it on the branch and starts no agent. **Reason:** a new agent for a one-line fix costs more than the fix.
- **Ready PRs wait for coordinator go-ahead before queueing:** agents open PRs targeting `main`, run `pnpm run check`, mark ready (`gh pr ready <n>`), and report the PR URL and head SHA to the coordinator without enabling auto-merge or queueing. Once the coordinator completes any needed review, the coordinator (or the author after explicit coordinator go-ahead) queues or merges the PR. Only the coordinator uses `--admin`, and only for a verified unrelated flake. **Reason:** gating queueing on coordinator go-ahead prevents premature auto-merge, and each admin merge needs a judgment call.
- **Watch every queued PR** with `watch_pull_request` so a flake-dropped PR is never forgotten. **Reason:** a PR once sat dropped from the queue for 7 hours unnoticed.
- **Unrelated failures:** check the same test on the base branch first. If it passes on base, it belongs to the PR. **Reason:** a PR once merged 4 real regressions called "unrelated".
- **After admin merges** on a merge-queue branch, cancel stale `merge_group` runs whose `gh-readonly-queue/...` branch no longer exists. Never post a commit status by hand.
- **After every merge,** fast-forward local `main` and every active coordinator worktree at once (`git pull --ff-only`). Then run `scripts/prune-worktrees.sh --dry-run main`, and run it again without `--dry-run`. Pass `main`: the script defaults to the old `v3` branch, which still exists on `origin`. **Reason:** a stale local `main` gives new briefs and worktrees an old base.

## Live Cloudflare & machine safety

- **Never let subagents touch live Cloudflare, Access, DNS, Tunnels, or production machines.** All subagent tests run locally in `workerd`, Bun, or `pnpm --filter @kitshn/ui dev` with `?demo=1`.
- Only the coordinator runs staging/production deploys or migrations, and only with explicit user consent.
- **Keep skills, docs, examples, and `AGENTS.md` current:** when a feature batch introduces a new user-facing capability or archetype (e.g., Active Sites, new CLI commands, or new card capabilities), include `packages/kitshn/skill/SKILL.md` (with concrete examples), `docs/user/`, and `site/` updates in the batch — and refresh the local installed `kitshn` skill after release. When reviews or failures uncover a recurring trap, record a one-line rule in `AGENTS.md` or the matching `.claude/skills/*/SKILL.md` so later sessions do not repeat it.
- **Reach live machines through native `kitshn` CLI / MCP:** use `kitshn run`, `kitshn ssh`, or `kitshn cp`, not raw SSH or T3-specific machine wrapper tools. **Reason:** native `kitshn` uses the access that kitshn already grants, works the same on every OS, and avoids maintaining duplicate wrapper tools.
- **After you swap a daemon binary by hand,** run `kitshn service install` from the new binary to replace the running service (`packages/daemon/src/v3/setup-cli.ts`, `packages/daemon/src/service.ts`). **Reason:** a plain binary swap leaves the old process running, and `schtasks /End` alone on Windows leaves the daemon inside `conhost` alive; `service install` stops the old process cleanly on macOS, Linux, and Windows.
- **Keep private details out of public GitHub.** Never put real hostnames, email addresses or machine names in issues or PRs; write `<host>` or `<machine>`. **Reason:** this repository is public, and private infrastructure names leak once posted.
