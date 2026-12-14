# Deliver a change to kitshn v3

## Ownership

Assign one writer per domain and checkout. Queue changes that touch the same files. Parallelize disjoint work and read-only investigations. Keep the checklist in T3 or an authorized draft pull request. Transfer ownership explicitly before another writer edits, commits, merges or removes the checkout.

Use [kitshn-coordinate](../../.claude/skills/kitshn-coordinate/SKILL.md) for handback and review. Use [kitshn-pr-flow](../../.claude/skills/kitshn-pr-flow/SKILL.md) for publication and merge.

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
