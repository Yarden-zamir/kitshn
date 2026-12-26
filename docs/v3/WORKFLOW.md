# Deliver a change to kitshn v3

One coordinator designs, reviews and merges. Implementers build. The best product matters more than this process. If a rule here makes the result worse, do the better thing and say so in the pull request.

## Who does what

| Step | Who |
| --- | --- |
| Design, orchestrate, review, approve, merge, operate live systems | Coordinator, on Opus 5.6 |
| Raise points on a design | Neon low and Astra low, side by side |
| Implement | Opus 5.6 or Astra 6.3 |
| Quick review | Coordinator |
| Full review | Coordinator, and Neon high side by side |
| Fix a flaky test | Opus 5.6, started as soon as someone sees the flake, in its own pull request |

A model the user names wins over this table. Take the exact model id from `orchestrator_capabilities`, never from memory.

## Design

Design a change in what kitshn does, shows or costs. A fix with one obvious shape needs no design.

Look first at [what the owner decided and is not done yet](https://github.com/Yarden-zamir/kitshn/issues/902). Before you replace, drop or close something that you did not start, search the old conversations for the owner's own words about it. If a plan contradicts them, ask before you build. A new decision goes into that list on the same day, with its date.

A design is an issue of about one page with the label `design`: what was measured or seen, the outcome a user notices, the decisions, what stays out, and how to tell that it is done. Both reviewers get it with a brief for a few high-level points and no nits. The coordinator decides on each point and puts the result into the issue. Issues are public, so they name no machine, host, address or person.

## Implement

Give each domain one writer and each writer a worktree with a named branch. Hand over a whole outcome, not a slice of one, and start independent work side by side. A request to implement includes pushing the branch and keeping its pull request current.

Name the files when you assign work. If two changes edit the same files, stack the second branch on the first, so that one author sees both and nobody resolves the same conflict twice. Keep all other changes independent. There is no merge queue, because GitHub offers it only to organizations.

1. Start from the current `main`, or from the branch you stack on. Never work in a shared checkout, on the default branch or on a detached HEAD.
2. Push the first useful commit and open a draft that links the issue. Push each coherent step, and always before a pause or handback. Read the staged diff for secrets, private data and unrelated files first.
3. Run the test files of the code you touch, and `pnpm run check:static` before each push. For a defect, see the test fail first. Every push gets [the full check](../operations/delivery.md#check-the-candidate), on a Mac of the owner and at GitHub. Do not run `pnpm run check` on a machine that other agents share.
4. Keep the description true for the current head: what changes for a user, decisions with reasons, evidence, risks. A visual change shows current screenshots on desktop and phone, light and dark. Use synthetic data. For a new or redesigned screen the coordinator also publishes the demo map, so that the owner tries it beside the present one.
5. If a push or a pull request fails, read the remote state before you try again. Report a block at once with the exact error.

Test policy with the pure graph oracle, Worker routes in workerd with signed tokens, machines in Bun and the UI in Playwright. For a change of state, cover refusal, cancellation, a late message, a retry and a restart in each reachable state.

## Review

The coordinator chooses the depth.

- **Full** for who can act, what a person reads before they approve, secrets, public exposure, data that cannot be restored, the reconciler and its alarms, and joining, installing or updating. Also for a diff that one reader cannot hold in mind.
- **Quick** for the rest. It still covers the whole diff and the evidence.

Reviewers get a fixed revision and try to break its most important promise. The coordinator merges all findings into one list. The implementer answers each with a fix and a test, or with a reason. This repeats until the coordinator approves. Ask Neon again only when a fix changed the risky part.

## Merge

The coordinator approves and merges what passed review and CI, without asking again. The user decides who may do what, spending, deletion of data that somebody owns, and whatever they asked to see first.

- Merge the exact head that was reviewed.
- Close a draft only when its wish lives on, in a merged change or in an issue.
- Every merge that touches `packages/` ships a release that reconnects every tab and machine. Land ready pull requests close together, so they share one. If they touch the same files, test the combination on a draft branch first and never merge that draft.
- Afterwards read how the release ended. A version that breaks something [goes back by itself](../operations/delivery.md#an-update-that-breaks-something-goes-back), and the job `deploy` then fails with the reason. If it stayed, use the change the way its user would, and remove the worktree.

## Breaking changes

A change is breaking when somebody who updates must do something, or when something they use stops working. Prefer a clean break to a compatibility layer, and make it easy to follow:

- `!` in the title, such as `feat(cli)!: …`, and the label `breaking`.
- The description starts with `## When you update`: who is affected, the exact steps in order, how to check the result, and what happens to those who do nothing.

[All breaking changes](https://github.com/Yarden-zamir/kitshn/pulls?q=is%3Apr+is%3Amerged+label%3Abreaking+sort%3Aupdated-desc) is the list to read before an update.

## Flaky tests

Every flake gets an agent. A test that fails without a cause in the change is a defect in the test or in the product, and it blocks every other pull request too.

1. Whoever sees it compares with `main` and tells the coordinator the test, the run and the time. Never rerun until it is green.
2. The coordinator starts an Opus 5.6 agent for it at once, unless one already works on it. [The brief](../../.claude/skills/kitshn-coordinate/SKILL.md#briefs) says what the agent needs.
3. The agent reproduces the failure, fixes the cause and looks for other tests with the same cause. A retry, a longer timeout or a skipped test is not a fix.
4. The fix merges first. Then rerun the checks that the flake stopped.

## Watch

When the coordinator starts work and before each wave of agents, they look at these and act on what they see:

- Free plan usage and its trend, in the Usage panel of the map.
- Runs on `main`, the live version, and Health.
- Pull requests and drafts without progress for a day.
- Limits of the agent plans, load and free disk space of the machine that runs the agents. `scripts/prune-worktrees.sh --dry-run` lists worktrees that can go.

Once a week Opus, Neon and Astra review direction, merged changes, logs and open issues at medium effort or lower. They change nothing and report to the coordinator.

## Live systems

Only the coordinator runs live tests or migrations, with authority from the user. Test an interrupted operation on a local copy first. Before a destructive change, name what it owns, what survives and how to restore it. Reach machines through kitshn. Keep real machine names, hosts, addresses and credentials out of public text.
