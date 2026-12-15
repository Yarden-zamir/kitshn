# Optional CI Macs

[GitHub Actions](../../.github/workflows/edge.yml) checks the combined revision for every pull request and merge group. Keep `kitshn v3 checks` as the required check. The [site recipe](../../kitshn.recipe.ts) leaves `ENABLE_CI_MACS` off. A normal site deploy needs no CI machines, repo link or new permissions.

## What the optional check does

The `ci` subscription accepts [GitHub events](events.md#github-events) for trusted pull requests from the linked repository. All forks stay on GitHub Actions.

- **A Mac is online.** The daemon runs the deployed callback. Its [checkout script](../../scripts/ci-mac.sh) reads the event’s full `headSha` from the local Git mirror. It requires a branch or tag that contains the revision. It fetches that revision into a separate directory and verifies `HEAD` before it runs [the checks](../../scripts/ci-check.sh). A missing revision fails the check.
- **All eligible Macs are offline.** The subscriber calls `github.dispatch` with the pull request number and head SHA. The [workflow template](../examples/ci-fallback.yml) verifies the pull request is open in this repository and still points to the requested revision before running checks or reporting a result. A separate job reports the result with `checks: write`. The template stays outside the active workflows until setup.
- **A newer push arrives.** The subscription cancels the earlier delivery for that pull request. The daemon stops its process group and removes the checkout.

The extra `CI` check reports a final result on the head SHA. A Mac sends no machine name or command output. GitHub retains its own workflow logs. Use the repo card’s Events panel to distinguish delivery errors from failed checks. A failed check with a successful report completes the delivery. A report error can cause another attempt.

## Before you enable it

Use a dedicated, disposable machine account without personal credentials. The checkout separates revisions only. Anyone who can supply trusted code can run commands as that account and use its machine access. Review the repo card’s trust policy and each machine’s authority first.

1. Check the [GitHub App and webhook requirements](events.md#github-events). Verify that the repo card in the recipe links to this repository.
2. Verify that the deployer can read the event, request a read token with `github.mint_token` and call `github.dispatch` on the repo card. Verify `exec.run` on eligible members of the `CI Macs` set. Each machine needs `github.set_check_run` on the repo card.
3. Verify Git, Bash 5 or newer, Node 24, pnpm, Bun and jq on the daemon’s PATH. Check that `bash --version` resolves to the newer Bash before the macOS system shell. Match the versions in [package.json](../../package.json) and [.bun-version](../../.bun-version). Install Chromium with `pnpm --filter @kitshn/ui exec playwright install chromium` after the frozen install and whenever Playwright changes.
4. Test the callback, cancellation and offline dispatch in an isolated installation. Check a passing head and a failing head that differ from the deployed recipe. Verify the reported SHA and the absence of machine logs.
5. After review, copy the template to `.github/workflows/ci-fallback.yml` and set `ENABLE_CI_MACS` to `true` in the recipe. Deploy the recipe from the default branch. Keep the GitHub checks active.

To disable the extra check, set the flag to `false` and deploy the recipe again. Remove the copied workflow after outstanding dispatches finish.
