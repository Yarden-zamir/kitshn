# Verify a kitshn release

## Check the candidate

The [release workflow](../../.github/workflows/edge.yml) runs on pull requests, merge groups and pushes to the default branch. Pull requests and merge groups test the combined revision. Keep `kitshn v3 checks` as the single required job. It requires success from source selection, static checks, workspace tests, all five Worker shards, browser checks, planning and packaging.

Use the Bun version in [`.bun-version`](../../.bun-version). Run `pnpm install --frozen-lockfile`, then `pnpm run check` or `bun run check` from the repository root. Both run the same workspace checks.

Bun formats and type-checks the packages. The required lint check runs `bun lint --no-script --type-aware --deny-warnings packages`. The core, daemon and UI suites use Bun’s built-in `vitest` module. The CLI suite runs on Node with Vitest for recipe subprocesses. The edge suite uses Vitest’s Cloudflare plugin for workerd.

Run these additional release checks from the repository root.

```sh
bun test scripts/delivery.test.ts
pnpm --filter @kitshn/ui exec playwright install chromium
pnpm --filter @kitshn/ui overflow
pnpm --filter @kitshn/edge run build
pnpm --filter @kitshn/ui exec node scripts/approval-performance.ts
(cd packages/kitshn && pnpm run build && pnpm pack --out dist/kitshn.tgz)
(cd packages/daemon && node scripts/build.ts --host --aot)
node scripts/check-app-skill-package.ts
node --test examples/active-sites/*/*.test.mjs
for recipe in examples/active-sites/*/kitshn.recipe.ts; do
  node packages/kitshn/dist/kitshn.mjs check --dir "${recipe%/*}" || exit 1
done
pnpm exec tsc -p scripts/app-recipes
node scripts/check-app-recipes.ts
```

The [package check](../../scripts/check-app-skill-package.ts) serves the generated guides on loopback and runs the native CLI in a temporary home and Git repo. It checks global and repository copies, offline behavior, package contents, guide links and recipe examples. To compare daemon builds across a guide change, hold `KITSHN_SHA` and the build environment fixed. Rebuild with `--host` after regenerating the guide and compare the binary bytes. `--host --aot` builds for the host using the pinned Bun version. Host builds always compile ahead of time, even if you omit `--aot`. Cross builds use the JIT.

When the daemon changes, the release builds each daemon on its own platform. The Windows daemon builds on an optional [Windows builder](windows-builder.md) or on `windows-latest`.

Both Linux builds use Ubuntu 24.04 (glibc 2.39). Running the daemon there does not prove it works on Ubuntu 22.04 (glibc 2.35). To check older systems, run each published daemon with `--version` on the matching [GitHub runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) (`ubuntu-22.04` or `ubuntu-22.04-arm`) and compare the output with the first twelve characters of `daemonRevision` in `release.json`.

The offline Active Sites checks cover the receiver, calculator and each recipe. The Docker persistence test and the React board browser test need separate setup.

The [consumer fixtures](../../scripts/app-recipes/) exercise the public declarations and the CLI offline. Keep each recipe and its local files together. Check an intentional contract change against the affected consumers before you update a fixture.

The separate [live check](../../.github/workflows/recipe-compat.yml) runs daily and on manual dispatch. It evaluates code from public repositories. Use a disposable runner without credentials for `node scripts/check-app-recipes.ts --live <owner>`. If discovery fails or finds no recipes, the job fails. Investigate consumer drift separately from the candidate.

## Request a merge

After review and authorization, pass the full head SHA from the review to the [queue helper](../../scripts/queue-pr.sh).

```sh
scripts/queue-pr.sh "$number" "$reviewed_head"
```

| Observed state at that head | Action |
| --- | --- |
| Merged, queued or auto-merge enabled | Report the confirmed state. |
| Open with checks pending or expected | Request squash auto-merge at the reviewed head. If auto-merge is unavailable, wait for passing checks and rerun the helper. |
| Open with checks passed and no queue | Squash immediately at the reviewed head. This works with auto-merge disabled. |
| Open with checks passed and a queue | Request a queue entry at the reviewed head. The queue controls the merge method. |
| Draft, closed, failed checks, unmergeable queue entry, changed head or unknown state | Stop. Inspect the pull request and checks. |

After each request, the helper reads GitHub again. A failed read gives no confirmation. Retry with the same reviewed head. If the head changed, review the new candidate first. Watch for the actual merge after queue or auto-merge acceptance.

## Decide what to release

A green run without a release is normal. The run summary lists changes to the Worker and assets, CLI package and daemon. When the daemon stays the same, the summary names its original release. The daemon includes much of the CLI, so edits to shared code can change both.

`release.json` records each fingerprint, the full Worker and CLI revision (`revision`) and the revision that built the binaries (`daemonRevision`).

The [planner](../../scripts/release.ts) hashes the unpacked Worker and assets, packed CLI contents and bundled daemon JavaScript with a fixed version. Sorted paths and file hashes exclude timestamps, archive order and checkout location. Worker inputs include Wrangler configuration and both installers. Daemon inputs include the Bun pin and native build scripts.

| Compared with the checksummed `release.json` on `edge` | Result |
| --- | --- |
| All fingerprints match and no live mismatch is known | Skip publication and deployment. The run summary explains why. |
| Daemon unchanged, with another input changed or a confirmed live mismatch | Publish a new Worker and CLI. Keep `daemonRevision` and copy all five checked downloads from its original versioned release. |
| Daemon changed, first release or uncertain comparison | Build all platforms, starting as soon as the plan finishes. |

If `KITSHN_SERVER` names an HTTPS origin, the planner reads `/deploy/version`. A valid version that differs from the published revision triggers another deployment even when all inputs match. An unavailable or invalid answer leaves the decision to the published fingerprints.

Changes to secrets and repository variables are invisible to fingerprints. For a full rebuild, dispatch the workflow on the default branch with `force` enabled and the PR number empty. An existing versioned release stays immutable even on a forced rebuild. If publication succeeded but deployment failed, retry the failed deployment to recover immediately.

## Verify publication

Only a push or manual dispatch on the default branch can publish. `build-release` collects the five daemons, the Worker bundle, the CLI, its package, both installers and `release.json`. It requires each file to be present, valid and non-empty before it writes `SHA256SUMS`. A manual dispatch with a pull request number resolves its head once and publishes only a provider prerelease. The job with write access handles files and tags without a checkout.

Compare both `edge-<version>` and `edge` with the full checked revision. The rolling tag accepts only fast-forward updates.

| Release state | Publication | Deployment |
| --- | --- | --- |
| New version | Publish the checked files under both tags. | Install the Worker from publication. |
| Same version and revision | Verify the original files against their `SHA256SUMS` and check the bundled version. Use those files for `edge`, even if the rebuild differs. | Install the original Worker by its publication artifact ID. |
| Wrong version tag, incomplete files or invalid checksums | Stop before promotion. Investigate the original release. | Stop. |
| Newer rolling tag | Refuse the stale update. | Refuse the stale retry. |

Some runs on the default branch start their failed jobs again by themselves ([retry workflow](../../.github/workflows/edge-retry.yml)). Finished jobs keep their results, so only the missing platform builds again.

| Why the run stopped | New tries |
| --- | --- |
| A network step failed, such as an artifact upload | One, at once |
| GitHub had no free machine for a job | Up to three, after 15, 30 and 60 minutes |
| A test or another check failed, or somebody cancelled the run | None |

A run of a commit that is no longer the newest gets no new try, because the newer run releases it too. The summary of the retry run gives the reason for each step. To continue by hand, use `gh run rerun <run> --failed`. The retry then leaves the run to you.

If the rolling upload fails, retry publication for the same revision after you check both tags. Do not replace files under a version tag. Before each install attempt, the deploy job checks both tags again. If either lookup fails or returns another revision, inspect the current release before you retry.

Deployment checks both public versions. `/deploy/version` returns the first twelve characters of `revision` and `/join/version` returns those of `daemonRevision`. Keep both versioned releases available. After fingerprinting, the planner stamps the daemon version into `worker.js`. An existing installer only needs to set the Worker version. Local unstamped Workers use that version for both.

The [site workflow](../../.github/workflows/kitshn-site.yml) checks the public rolling release before deploying the installation guide. The downloaded installer must match the checkout, and both the installer and Worker bundle must match the same published checksum file. A site-only change can reuse the existing release. Pull request previews and their cleanup run independently. If publication fails, finish publishing the release before rerunning the site workflow.
