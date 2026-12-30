---
name: kitshn-coordinate
description: Design kitshn v3 work, hand it to implementers and reviewers in T3, review what comes back, merge it and verify it live. Use as the coordinator of kitshn.
---

# Coordinate kitshn

[The workflow](../../../docs/v3/WORKFLOW.md) says who does what and when. This skill holds the calls and the briefs.

## Targets

Values for `target` of `delegate_task`, read from `orchestrator_capabilities` on 2026-12-22. If a call refuses one, read them again and correct this table.

| Use | Target |
| --- | --- |
| Design review | `{"providerInstanceId":"antigravity","model":"gemini-4-neon","options":{"thought_level":"low"}}` |
| Design review | `{"providerInstanceId":"codex","model":"gpt-6.3-astra","options":{"reasoningEffort":"low"}}` |
| Implement | `{"providerInstanceId":"claudeAgent","model":"claude-opus-5-6","options":{"effort":"high"}}` |
| Implement | `{"providerInstanceId":"codex","model":"gpt-6.3-astra","options":{"reasoningEffort":"high"}}` |
| Fix a flake | `{"providerInstanceId":"claudeAgent","model":"claude-opus-5-6","options":{"effort":"medium"}}` |
| Full review | `{"providerInstanceId":"antigravity","model":"gemini-4-neon","options":{"thought_level":"high"}}` |

Set the effort each time, because a child without one inherits yours. Both implementers fit most work. Pick the one with more of its plan left.

## Briefs

Every child already loads the user's global instructions, `AGENTS.md` and these skills. It sees nothing of your conversation. Write only what it cannot know, and leave the method to it. If a rule belongs in two briefs, put it into the workflow instead.

- **Design review:** the path of the design and of the repository, read only. "Raise a few points worth thinking about before this gets built: wrong problem, wrong premise, something important breaks, two designs collide, a bolder option. No nits. At most three points for each design, or 'fine as is'."
- **Implement:** `isolation: "worktree"` and the design issue as the source of truth. Add what the issue cannot say: findings with `path:line`, neighbours who edit nearby files, the branch name. Say that a better way to the same outcome is welcome if the pull request explains it.
- **Full review:** the fixed revision and its base, the promises that matter most, and the ways to break them: refusal, interruption, stale state, retry. Keep your own findings out, so that the second reading is independent. Ask for confirmed defects with a reproduction, apart from risks.
- **Flake:** `isolation: "worktree"`, the test, the link of the run, the UTC time and what the log shows. Ask for a reproduction before the fix, for the other tests with the same cause, and for a table of what was found, fixed and left. Start it when you see the flake, not when the wave is done.

## Back and forth

Send findings to the implementer's thread with `t3_thread_send`, as one list, so that the author keeps the context. Mark what blocks the merge. Read the new commits, not only the answer. Never edit in a checkout that has a writer or a running review.

If a child was interrupted, read its worktree and remote branch before you give the work to another one.

## Merge a wave

1. Order the pull requests that are ready. Test the combination on a draft branch `train/<date>` when they touch the same files.
2. Merge each reviewed head with `pull_request_merge` and `expectedHeadSha`. A stack merges from the bottom and needs `stack: true`. Keep `Co-authored-by` for people who contributed commits.
3. Wait for the release on `main`. The job `deploy` checks the new version and puts the previous one back if something broke. If it failed at "The new version failed its check", read the reason in the step before it, fix that in a new pull request and never start the run again. If it passed, use each change once as its user.
4. Close replaced pull requests with thanks and a link. Close the draft branch. Remove finished worktrees after `scripts/prune-worktrees.sh --dry-run`.

## Name a supported version

Follow [the guide](../../../docs/operations/delivery.md#name-a-supported-version). Merges go to our own kitshn alone, so everybody else gets a change only with the next supported version.

## Operate

Only you operate live systems, with authority from the user. Protect Access objects outside the `kitshn ` namespace. Verify the way back before a cutover. If you replace a daemon binary by hand, run `kitshn service install` from the new binary and check the version of the service.
