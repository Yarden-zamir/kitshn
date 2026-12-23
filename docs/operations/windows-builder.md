# Optional Windows builder

The [release workflow](../../.github/workflows/edge.yml) builds the daemons for Linux and Windows on their own platforms, because Bun compiles a daemon ahead of time only for the machine that runs the compiler. Those for Macs [build on Linux](delivery.md#check-the-candidate) without that step. The Windows daemon builds on GitHub's `windows-latest` runner unless you set up a Windows builder. A fork or a repository without the setup needs no change.

## What the builder does

On a push to the default branch, the `windows-kitshn` job asks the configured machine to build `kitshn-windows-x64.exe.gz`.

- **The builder answers.** The job signs in with GitHub OIDC and downloads the CLI of the release that `KITSHN_SERVER/deploy/version` reports, verifying its integrity against that release's `SHA256SUMS`. Then it runs `kitshn run <builder> --sync --out <file>`. The builder receives the checked-out files that Git tracks, runs [the shared build script](../../packages/daemon/scripts/build-release.sh) and returns the one compressed daemon. The script verifies the platform, the Bun version and the version that the new binary reports.
- **The builder is offline, refuses, needs approval, times out or fails.** The job records no artifact. The `windows-actions` job builds the same file on `windows-latest`. The run stays green. A 30-minute step timeout can leave the interrupted build process or its scratch folder on the builder.
- **Pull request and untrusted-branch runs never run on the builder.** `windows-kitshn` runs only on the default branch and skips `workflow_dispatch` runs with `pr`. On the kitshn control plane, H4 marks pull-request and untrusted-branch OIDC runs as previews, and kitshn refuses `exec.run` (`control` on a machine card) for every preview caller. Any production workflow event on a trusted ref (`refs/heads/main`, `refs/heads/master`, `refs/tags/*`, or the `repo` card's configured `trustedRefs`) shares the repository Member identity and can use that Wire; set `trustedRefs` on the `repo` card to `["refs/heads/main"]` if you want the control plane to allow only the default branch.

The job holds `contents: read` and `id-token: write`. It never receives a GitHub write token and runs no code from the commit on the runner. Only `publish` can write releases. It verifies the checksums of every collected file before publication.

## Before you enable it

The builder runs code from trusted refs as the daemon’s OS account, with that account's access. Use a dedicated Windows account or VM without personal credentials.

1. Join the machine with `kitshn join` under a neutral name, such as `windows-builder`. Use the dedicated account. Check `kitshn status` on the machine. In a public repository, anyone can read the Actions logs, including repository variables (`KITSHN_SERVER`, `KITSHN_WINDOWS_BUILDER`) printed in step headers and the card ID printed by the CLI, so never use a sensitive or identifying hostname.
2. Install the toolchain on the daemon's `PATH`: Node 24, pnpm (`corepack enable`), the Bun of [.bun-version](../../.bun-version) and Git for Windows. `kitshn run --sync` needs `sh`, `tar`, `mktemp` and `id`. Git for Windows supplies them from `C:\Program Files\Git\usr\bin`. Add that folder to the daemon's `PATH`. Restart the daemon with `kitshn service restart`.
3. Check the toolchain from another machine: `kitshn run <builder> -- sh -c 'node --version; pnpm --version; bun --version; tar --version'`.
4. Let the repository Member run commands on that machine only. The first trusted run registers the Member. Check `kitshn ls --kind member` for its exact ID. Check its inherited Wires. Then grant `control` limited to `exec.run`, with an end date. Preview the grant, then submit it without `--preview`. A Wire with an approver makes each build wait for an Ask. The CLI exits 3, and that release uses `windows-latest`.

   ```sh
   kitshn access grant <builder> <repo-member-id> --level control --op exec.run --until <date> --preview
   ```

   Renew the Wire before it ends. After it ends, releases fall back to `windows-latest` until you renew it.

5. In GitHub, create the environment `kitshn-windows-builder` and restrict its deployment branches to the default branch. Do not add required reviewers to that environment: an environment approval stalls the release instead of falling back to `windows-latest`. Add two repository variables. Set `KITSHN_SERVER` to your kitshn origin, such as `https://kitshn.example.com`. Set `KITSHN_WINDOWS_BUILDER` to the machine's name or card ID. A job condition cannot read environment variables, so neither can be an environment variable. Keep both values out of repository files.
6. Push to the default branch, or dispatch the workflow without `pr`. In the run, check that `windows-kitshn` uploaded `kitshn-windows-kitshn-<attempt>` and that `windows-actions` was skipped. Check that the published `kitshn-windows-x64.exe.gz` matches `SHA256SUMS` and that a joined Windows daemon updates.

To turn it off, delete `KITSHN_WINDOWS_BUILDER`. Then remove the Wire. Every build then uses `windows-latest`.
