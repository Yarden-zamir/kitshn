---
name: kitshn-pr-flow
description: Check, publish and integrate an authorized kitshn v3 change.
---

# Deliver kitshn

Follow [the workflow](../../../docs/v3/WORKFLOW.md). The task defines permission to commit, publish and merge.

1. Check ownership and local edits. Use conventional commits without tool credits. Keep plans in T3.
2. Check the affected behavior and correct affected documentation. Use the UI skill and capture real visual changes on desktop and mobile in both themes.
3. Run the full check on the integration candidate. For UI work run `pnpm --filter @kitshn/ui build` too.
4. When authorized, open a draft. Start its description with 🤖, explain the outcome and evidence, and include `### Decisions` with reasons for material choices. Use the image skill for screenshots.
5. Review the immutable candidate. Resolve findings and verify the integrated tree. If inputs change, repeat affected checks.
6. Only the coordinator or an explicitly authorized owner marks ready and queues. Verify the expected revision and actual queue or merge state. A failed query gives no confirmation. The coordinator watches pending checks with T3.
7. After merge, check the deployed revision and the affected path. Report unverified boundaries.

Compare suspected unrelated failures with the base. Keep live consumer drift separate from required local contracts. If a queue entry conflicts with an earlier entry, inspect the combined tree before changing the candidate.

## Build constraints

- **`workerd lockstep`:** `wrangler`, `@cloudflare/vitest-plugin` and `miniflare` each pin a `workerd`. The `workerd lockstep` step of `edge.yml` fails when `pnpm-lock.yaml` holds two `workerd` versions. Update the Cloudflare packages together, as the `cloudflare` group of `.github/dependabot.yml` does.
- **Young versions:** `pnpm install` refuses a version that is younger than `minimumReleaseAge` (1440 minutes, `pnpm-workspace.yaml`). Dependabot waits 2 days (`cooldown`) to stay clear of it. When you bump a package by hand, pick a version that is older than 1 day.
- **DO WebSocket `serializeAttachment` 16 KiB limit (`workerd`):** V8 stores non-Latin1 strings as 2 bytes per UTF-16 code unit, so bound attachment payloads conservatively (`JSON.stringify(...).length * 2`) and fall back cleanly instead of throwing before lifecycle hooks (`booted`, `updateV3`).
- **Compiled daemon binary (`/$bunfs/`):** `packages/daemon` bundles `packages/kitshn` into standalone Bun executables whose `import.meta.url` points into `/$bunfs/`. Never read sibling `.ts` or asset files via relative `readFileSync` without build-time defines (`packages/kitshn/scripts/recipe-defines.ts`), and verify with `node packages/daemon/scripts/build.ts --host`.
