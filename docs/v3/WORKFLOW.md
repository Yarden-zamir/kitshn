# Deliver a change to kitshn v3

## Ownership

Assign one writer per domain and checkout. Queue changes that touch the same files. Parallelize disjoint work and read-only investigations. Keep the checklist on the PR and scratch notes outside the repository. Transfer ownership explicitly before another writer edits, commits, merges or removes the checkout.

Use [kitshn-coordinate](../../.claude/skills/kitshn-coordinate/SKILL.md) for handback and review. Use [kitshn-pr-flow](../../.claude/skills/kitshn-pr-flow/SKILL.md) for publication and merge.

## Publish while you work

A request to implement a change authorizes publishing the task branch and opening or updating its PR. Respect an explicit user restriction. Read-only research, planning and review do not start a branch or PR. Publishing includes the normal repository checks and automatic site previews for changes that touch the site. Publication alone grants no authority to merge, deploy directly or operate live infrastructure. A request to merge includes publication. Push any missing task commits and open or update the PR first. Before marking ready or queueing, verify that the remote branch and PR head match the reviewed local commit.

1. Before editing, verify the repository, remote, base and ownership. Use a dedicated worktree with a named task branch. Reuse the existing task worktree and PR when continuing. Never implement in a shared checkout, on the default branch or on a detached HEAD.
2. Inspect the staged diff for secrets, private data and unrelated files. Commit and push the first useful change immediately with an upstream. Open a draft against the intended base or update the existing PR. Do this before long checks or further implementation.
3. Push each coherent increment, including fixes after review, and before long checks, a pause, handoff or context change. Verify the remote head matches the local commit. Each writer publishes their branch. The coordinator can consolidate dependent work in one PR by linking the pushed branches there.
4. Refresh the PR at each milestone. Keep scope, decisions, remaining work, test results and risks accurate for the current head. Add labeled screenshots as soon as a UI state exists, replace stale images and verify they render on GitHub. Include actual output for CLI changes. Use synthetic data and keep captures outside the source tree.
5. If publication fails, check remote state before retrying. Recover through an authorized path. If blocked, report the local revision, last verified remote revision and exact failure immediately. Resume publication before accumulating further local work. A local commit alone is never a completed handoff.

## Models

Use these defaults unless the user specifies another model.

- Astra orchestrates and designs, with research subagents when useful. Neon reviews complex designs.
- Astra implements, using Opus for easier work.
- Neon reviews code. For critical changes, the coordinator can request additional reviews from Fable and Opus.
- On a recurring schedule, Opus, Neon and Astra review direction, recent pull requests, logs and issues in parallel at medium effort or below. These reviews are read-only and report to the orchestrator.

The coordinator owns the schedule, checks, publication and merge.

## Evidence

1. During implementation, run the affected tests and type checks. For a defect, reproduce the failure first. Compare a suspected unrelated failure against the base.
2. At handback, report the exact tree, checks, results, unverified environments and remaining risks. A later edit invalidates evidence for changed inputs.
3. At integration, run `pnpm run check` with Bun on PATH. Build changed artifacts. Check the actual combined tree before release.
4. Verify publication, deployment and behavior separately. Match the installed version to the tested artifact. Test the affected user journey and recovery path.

Use the pure graph oracle for policy, workerd with signed tokens for Worker routes, Bun for machine behavior and Playwright for browser interactions. Test interrupted operations on local copies first. For state changes, cover refusal, cancellation, stale messages, retries and restart in each reachable state.

## Live systems

Only the coordinator performs authorized live tests or migrations. Keep real machine names, hosts, addresses and credentials out of public artifacts. Use kitshn for remote access. Before a destructive change, identify what it owns, what survives and how to restore it.
