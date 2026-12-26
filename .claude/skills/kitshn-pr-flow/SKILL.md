---
name: kitshn-pr-flow
description: Implement a kitshn v3 change in a worktree, publish it as a pull request and bring it to approval. Use as the implementer of a kitshn change.
---

# Deliver a kitshn change

[The workflow](../../../docs/v3/WORKFLOW.md) holds the rules for [implementation](../../../docs/v3/WORKFLOW.md#implement), [review](../../../docs/v3/WORKFLOW.md#review) and [breaking changes](../../../docs/v3/WORKFLOW.md#breaking-changes). The coordinator approves and merges.

1. Push the first useful commit and open the draft. Use conventional commits without tool credits. Start the description with 🤖 and link the design issue.
2. Describe the result for a user first. Add `### Decisions` with reasons for choices that someone could question. If you found a better way than the design, say what you changed and why.
3. Run single test files. `pnpm --filter <package> run test <file>` selects the right runner. Format with `pnpm run format`: a bare `bun fmt` rewrites every file below the folder that the shell stands in, also those of other projects. Run `pnpm run check:static` before each push. `kitshn / checks` and `kitshn v3 checks` run everything else.
4. For the UI, use the `kitshn-ui` skill and `gh-pr-images`. Look at every screenshot yourself before you publish it. Run `pnpm --filter @kitshn/ui build` too, because it checks the bundle.
5. Update the docs, examples and generated files that the change makes wrong.
6. When it is done, check that the remote head is your local commit, wait for CI and report: pull request, head, what works, what is not verified. Leave it as a draft.
7. Answer each review finding with a fix and a test, or with a reason. Compare a failure that looks unrelated with `main`. If the change did not cause it, it is a flake: report the test, the run and the time instead of rerunning it, so that the coordinator can [start an agent for it](../../../docs/v3/WORKFLOW.md#flaky-tests).

## Build constraints

- **`workerd lockstep`:** `wrangler`, `@cloudflare/vitest-plugin` and `miniflare` each pin a `workerd`. The part `static` of `scripts/checks.ts` fails when `pnpm-lock.yaml` holds two `workerd` versions. Update the Cloudflare packages together, as the `cloudflare` group of `.github/dependabot.yml` does.
- **Young versions:** `pnpm install` refuses a version that is younger than `minimumReleaseAge` (1440 minutes, `pnpm-workspace.yaml`). Dependabot waits 2 days (`cooldown`) to stay clear of it. When you bump a package by hand, pick a version that is older than 1 day.
- **Old kernel, new Worker:** the installer replaces running Durable Objects at once, but not in the same instant as the Worker, and an upload without `code_update_strategy: immediate` leaves the old code for up to 5 minutes ([code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)). In that time the new Worker talks to the old kernel. Keep a changed call between them readable for both, and never let the Worker assume that a migration already ran.
- **DO WebSocket `serializeAttachment` 16 KiB limit (`workerd`):** V8 stores non-Latin1 strings as 2 bytes per UTF-16 code unit, so bound attachment payloads conservatively (`JSON.stringify(...).length * 2`) and fall back cleanly instead of throwing before lifecycle hooks (`booted`, `sendUpdate`).
- **Compiled daemon binary (`/$bunfs/`):** `packages/daemon` bundles `packages/kitshn` into standalone Bun executables whose `import.meta.url` points into `/$bunfs/`. Never read sibling `.ts` or asset files via relative `readFileSync` without build-time defines (`packages/kitshn/scripts/recipe-defines.ts`), and verify with `node packages/daemon/scripts/build.ts --host`.
