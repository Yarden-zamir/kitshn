---
name: kitshn-coordinate
description: Assign kitshn v3 work, receive verified changes and coordinate independent review and live delivery.
---

# Coordinate kitshn

Follow [the delivery workflow](../../../docs/v3/WORKFLOW.md). Assign models by [its model section](../../../docs/v3/WORKFLOW.md#models).

## Assign

Give each domain a queue and one writer. Specify the outcome, observed failure, hypotheses, owned paths, invariants, acceptance evidence, prohibited effects and publication authority. Include the source session, relevant preferences and tools. Use an isolated worktree for independent implementation. Give each writer a named branch, remote and PR destination. Require the first push before extended implementation and another push at each checkpoint. Link each branch from the integration PR if it shares that PR. Wait for completion events.

## Receive

Require only the final message to start with `FINAL REPORT`. For implementation it includes the PR link and verified remote head. It names the outcome, verified revision, changed surfaces, checks, gaps, risks and ownership release. Before takeover, verify the author stopped and inspect HEAD and dirty paths. Integrate from the returned revision. Never edit another writer's checkout during verification.

## Challenge

Use fresh independent review for permissions, trust boundaries, irreversible actions, concurrency and distributed effects. Give the reviewer an immutable revision. Ask them to falsify the most consequential guarantees through refusal, interruption, stale state or retries. Distinguish confirmed defects from risks. Resolve each material finding with a fix and evidence, a reasoned rejection or an explicit tracked follow-up.

## Operate

Only the coordinator operates live systems with user authority. Protect unrelated Access objects. Verify recovery before cutover. A manual daemon binary replacement needs `kitshn service install` from the new binary. Verify the service version. Inspect `scripts/prune-worktrees.sh --dry-run` and ownership before cleanup.
