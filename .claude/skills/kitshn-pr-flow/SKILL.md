---
name: kitshn-pr-flow
description: Check, publish and integrate an authorized kitshn v3 change.
---

# Deliver kitshn

Follow [the workflow](../../../docs/v3/WORKFLOW.md). Implementation includes publication unless the user restricts it. Merging requires separate authorization. A request to merge includes pushing any unpublished commits and opening or updating the PR first.

1. Follow [Publish while you work](../../../docs/v3/WORKFLOW.md#publish-while-you-work) from the first edit. Use conventional commits without tool credits.
2. Push the first useful commit from the task worktree and open or update the draft immediately. Start its description with 🤖. Explain the outcome, remaining work and evidence. Include `### Decisions` with reasons for material choices.
3. Push and refresh the PR as implementation proceeds. For visual changes use the UI skill and `gh-pr-images` to show the current desktop and mobile states in both themes. Verify the images and links in the published body. Preserve other authors' edits.
4. Correct affected documentation. Run the full check on the integration candidate. For UI work run `pnpm --filter @kitshn/ui build` too. Record outcomes against the tested revision.
5. Review the immutable candidate. Resolve findings and verify the integrated tree. If inputs change, repeat affected checks.
6. Only the coordinator or an explicitly authorized owner marks ready and queues. Before marking ready and again before queueing, verify that the remote branch and PR head both match the reviewed local commit. If they differ, reconcile the changes and repeat the affected checks and review. Verify the actual queue or merge state afterward. A failed query gives no confirmation. The coordinator watches pending checks with T3.
7. After merge, check the deployed revision and the affected path. Report unverified boundaries.

Compare suspected unrelated failures with the base. Keep live consumer drift separate from required local contracts. If a queue entry conflicts with an earlier entry, inspect the combined tree before changing the candidate.

## Build constraints

- **`workerd lockstep`:** `wrangler`, `@cloudflare/vitest-plugin` and `miniflare` each pin a `workerd`. The `workerd lockstep` step of `edge.yml` fails when `pnpm-lock.yaml` holds two `workerd` versions. Update the Cloudflare packages together, as the `cloudflare` group of `.github/dependabot.yml` does.
- **Young versions:** `pnpm install` refuses a version that is younger than `minimumReleaseAge` (1440 minutes, `pnpm-workspace.yaml`). Dependabot waits 2 days (`cooldown`) to stay clear of it. When you bump a package by hand, pick a version that is older than 1 day.
- **DO WebSocket `serializeAttachment` 16 KiB limit (`workerd`):** V8 stores non-Latin1 strings as 2 bytes per UTF-16 code unit, so bound attachment payloads conservatively (`JSON.stringify(...).length * 2`) and fall back cleanly instead of throwing before lifecycle hooks (`booted`, `updateV3`).
- **Compiled daemon binary (`/$bunfs/`):** `packages/daemon` bundles `packages/kitshn` into standalone Bun executables whose `import.meta.url` points into `/$bunfs/`. Never read sibling `.ts` or asset files via relative `readFileSync` without build-time defines (`packages/kitshn/scripts/recipe-defines.ts`), and verify with `node packages/daemon/scripts/build.ts --host`.
