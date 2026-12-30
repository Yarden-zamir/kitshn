# Verify a kitshn release

## Check the candidate

The [release workflow](../../.github/workflows/edge.yml) runs on pull requests and pushes to the default branch. `kitshn v3 checks` is its required check. A pull request to this repository gets two checks:

- **`kitshn / checks`** runs [the parts of `scripts/checks.ts`](../../scripts/checks.ts) on a Mac of the owner, through [the recipe](../../kitshn.recipe.ts): static checks, the tests of all packages but the daemon, and the browser checks. It checks the head commit as it is, not merged with `main`. A Mac runs one of them at a time, and the others wait in line. A commit that no Mac could take within two hours ends as cancelled, "Not checked". That says nothing about the commit, and the check is not required.
- **`kitshn v3 checks`** runs at GitHub, on the revision combined with `main`. It requires success from source selection, all the parts above, the tests that no Mac runs (the daemon, Docker, the installer, the updater, the delivery scripts and a real `sshd`), an update of the daemon under traffic, planning and packaging.

A push to `main` does not run the tests again when it holds exactly the files that the pull request was checked with. [`proved.ts`](../../scripts/proved.ts) decides it from what GitHub says: the last push of the pull request has a green run in this repository, and the merge that this run checked out has the same Git tree as the commit of `main`. It names that run in the summary. A run of a fork never counts, and neither does one that somebody started by hand. A change below `.github` or `scripts` always runs everything, and so does a commit about which GitHub gives no answer. The plan, the build, the publication and the deployment with its own check run each time.

So GitHub runs [the parts](../../.github/workflows/checks.yml) once for every pull request, whatever a Mac does. They leave `kitshn v3 checks` for the pull requests of this repository only after `kitshn / checks` had good runs and is required too. In the same step, [the recipe](../../kitshn.recipe.ts) gets `fallback: "checks.yml"`, so that GitHub runs them when no Mac can.

kitshn runs no code of a fork, so a pull request from one never gets `kitshn / checks`. When kitshn itself is down, that check does not arrive either. Once it is required, the owner merges with the bypass of the rule in both cases, and only when `kitshn v3 checks` is green. When kitshn is down then, start [`checks.yml`](../../.github/workflows/checks.yml) by hand for the head commit first, because nothing else runs its parts.

A Mac gives the commit back when it stays busy for 20 minutes or runs on its battery. It does so too when a part other than `static` failed and the load was above the number of processors at the end, whatever the error says: the next machine decides. If the load fell before the end, the commit goes back only when every failed test ran out of time, and the load was that high on average while its part ran. Any other failure is red. The checks use only the processors that are free when they start, and at most half of them. The log ends with the names of the failed tests, and the check shows the first ones. It also never runs a pull request of Dependabot, which brings new packages of strangers. The real kitshn runs on that Mac too, so [`scripts/checks.sh`](../../scripts/checks.sh) puts the checks into a fence with an empty home. The fence stops a test that goes wrong and not a person: the checks can still reach the internet and the other local ports of the Mac, read files outside the home folder, and ask most services of macOS, and whoever can push a branch here can change the script itself. So a test that needs the daemon, Docker, or thousands of processes belongs in the job `linux` of the release workflow.

[An update of the daemon on a Mac](../../.github/workflows/mac-updates.yml) runs apart on a runner of GitHub, only for a pull request that touches the daemon, because no release waits for a Mac.

Use the Bun version in [`.bun-version`](../../.bun-version). Run `pnpm install --frozen-lockfile`, then `pnpm run check` or `bun run check` from the repository root. Both run the same workspace checks.

Bun formats and type-checks the packages. The required lint check runs `bun lint --no-script --type-aware --deny-warnings packages`. The core, daemon and UI suites use Bun’s built-in `vitest` module. The CLI suite runs on Node with Vitest for recipe subprocesses. The edge suite uses Vitest’s Cloudflare plugin for workerd. On a Mac it [leaves out the tests of the installer](../../packages/edge/scripts/left-out.mjs), which start thousands of processes, unless you name the file or set `KITSHN_INSTALLER_TESTS=1`. Outside of CI, one run of Vitest takes at most 4 workers.

Run these additional release checks from the repository root.

```sh
bun test scripts/delivery.test.ts scripts/proved.test.ts
pnpm --filter @kitshn/ui exec playwright install chromium
pnpm --filter @kitshn/ui overflow
pnpm --filter @kitshn/ui site-worker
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

The overflow check and the screenshots of the UI open their pages without the internet. [`offline.ts`](../../packages/ui/scripts/offline.ts) answers the fonts from files, and a view that asks any other host fails with that address.

The [package check](../../scripts/check-app-skill-package.ts) serves the generated guides on loopback and runs the native CLI in a temporary home and Git repo. It checks global and repository copies, offline behavior, package contents, guide links and recipe examples. To compare daemon builds across a guide change, hold `KITSHN_SHA` and the build environment fixed. Rebuild with `--host` after regenerating the guide and compare the binary bytes. `--host --aot` builds for the host using the pinned Bun version. Host builds always compile ahead of time, even if you omit `--aot`. Cross builds use the JIT.

When the daemon changes, the release builds the daemons for Linux and Windows on their own platforms, and those for Macs on Linux with the JIT. The Windows daemon builds on an optional [Windows builder](windows-builder.md) or on `windows-latest`.

Both Linux builds use Ubuntu 24.04 (glibc 2.39). Running the daemon there does not prove it works on Ubuntu 22.04 (glibc 2.35). To check older systems, run each published daemon with `--version` on the matching [GitHub runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) (`ubuntu-22.04` or `ubuntu-22.04-arm`) and compare the output with the first twelve characters of `daemonRevision` in `release.json`.

The offline Active Sites checks cover the receiver, calculator and each recipe. The Docker persistence test and the React board browser test need separate setup.

The [consumer fixtures](../../scripts/app-recipes/) exercise the public declarations and the CLI offline. Keep each recipe and its local files together. Check an intentional contract change against the affected consumers before you update a fixture.

The separate [live check](../../.github/workflows/recipe-compat.yml) runs daily and on manual dispatch. It evaluates code from public repositories. Use a disposable runner without credentials for `node scripts/check-app-recipes.ts --live <owner>`. If GitHub is busy or a connection breaks, it asks up to four times. If discovery still fails or finds no recipes, the job fails. Investigate consumer drift separately from the candidate.

## Merge

After review and authorization, merge exactly the reviewed head. GitHub refuses if the branch has changed since the review.

```sh
gh pr merge "$number" --squash --match-head-commit "$reviewed_head"
```

## Decide what to release

A green run without a release is normal. The run summary lists changes to the Worker and assets, CLI package and daemon. When the daemon stays the same, the summary names its original release. The daemon includes much of the CLI, so edits to shared code can change both.

`release.json` records each fingerprint, the full Worker and CLI revision (`revision`) and the revision that built the binaries (`daemonRevision`).

The [planner](../../scripts/release.ts) hashes the unpacked Worker and assets, packed CLI contents and bundled daemon JavaScript with a fixed version. Sorted paths and file hashes exclude timestamps, archive order and checkout location. Worker inputs include Wrangler configuration and both installers. Daemon inputs include the Bun pin and native build scripts.

The planner compares with the newest build that works in our own kitshn: the newest deployment of the environment `kitshn-edge` that GitHub recorded as a success. The latest release is no measure, because it is a supported version and can be days older.

| Compared with the checksummed `release.json` of that build | Result |
| --- | --- |
| All fingerprints match and no live mismatch is known | Skip publication and deployment. The run summary explains why. |
| Daemon unchanged, with another input changed or a confirmed live mismatch | Publish a new Worker and CLI. Keep `daemonRevision` and copy all five checked downloads from its original versioned release. |
| Daemon changed, first release or uncertain comparison | Build all platforms, starting as soon as the plan finishes. |

If `KITSHN_SERVER` names an HTTPS origin, the planner reads `/deploy/version`. A valid version that differs from the published revision triggers another deployment even when all inputs match. An unavailable or invalid answer leaves the decision to the published fingerprints.

Changes to secrets and repository variables are invisible to fingerprints. For a full rebuild, dispatch the workflow on the default branch with `force` enabled and the PR number empty. An existing versioned release stays immutable even on a forced rebuild. If publication succeeded but deployment failed, retry the failed deployment to recover immediately.

## Verify publication

Only a push or manual dispatch on the default branch can publish. `build-release` collects the five daemons, the Worker bundle, the CLI, its package, both installers and `release.json`. It requires each file to be present, valid and non-empty before it writes `SHA256SUMS`. A manual dispatch with a pull request number resolves its head once and publishes only a provider prerelease. The job with write access handles files and tags without a checkout.

That job also lets GitHub [sign the files](https://docs.github.com/en/actions/concepts/security/artifact-attestations): this workflow made them, on the default branch, from this commit. The files of a pull request get no signature. Whatever takes a release later asks for it, and asks that `github-actions[bot]` made the release and each file:

| Who takes it | What must hold | If GitHub does not answer |
| --- | --- | --- |
| The plan, which compares with the last deployed release | The signature of that release and of the release of its daemons | It builds everything anew. |
| A build that keeps the daemons, and a second run of `publish` | The signature of that release | The job stops after three tries, and the retry workflow starts it again once. What runs stays. |
| [A supported version](#name-a-supported-version) | The signature of that release | It stops. The latest release stays. |
| A machine that joins or updates | The SHA-256 that its kitshn names | It tries for 10 minutes, and keeps its version. The next connection tries again. |
| The deploy of an app | The SHA-256 of `kitshn.mjs` that its kitshn names | The deploy fails before it starts. The app runs on. |

The Worker holds these checksums. `build-release` puts them in after the daemons and the CLI are there. So one signature stands for the Worker, and the Worker for everything that machines and deploys download. A kitshn from before this names none. Then a machine and an app deploy use the `SHA256SUMS` of the release, and the deploy also asks who made it.

GitHub signs for public repositories on every plan, and for private ones only on some. A private copy of this repository on another plan cannot publish.

Compare `edge-<version>` with the full checked revision. Each merge publishes such a release as a prerelease, which is never the latest, and only our own kitshn runs it. Every other installation takes the release that GitHub calls the latest, from `https://github.com/Yarden-zamir/kitshn/releases/latest/download/<file>`. That is the [supported version](#name-a-supported-version). The installer asks GitHub who made the bundle if `gh` is there and signed in, and stops if GitHub does not confirm it. Without `gh` it says that nobody checked. The release of a pull request stays a prerelease. A repository with none of `CLOUDFLARE_API_TOKEN`, `KITSHN_HOST` and `KITSHN_OWNER_EMAILS`, such as a fork, deploys nothing, and its job `deploy` counts as a success. Whoever installs from a fork sets `KITSHN_BUNDLE` to `https://github.com/<owner>/<repo>/releases/latest/download/kitshn-edge.tar.gz`, because the installer takes the bundle of this repository otherwise. If only some of them are missing, the job fails.

| Release state | Publication | Deployment |
| --- | --- | --- |
| New version | Publish the checked files under the version tag. | Install the Worker from publication. |
| Same version and revision | Ask GitHub for the signature, verify the original files against their `SHA256SUMS` and check the bundled version. Deploy those files, even if the rebuild differs. | Install the original Worker by its publication artifact ID. |
| Wrong version tag, incomplete files, invalid checksums or no signature | Stop before the deployment. Investigate the original release. | Stop. |
| A newer commit has a release | Publish it all the same. | Refuse. |

If only network steps failed on the default branch, such as an artifact upload, the [retry workflow](../../.github/workflows/edge-retry.yml) starts the failed jobs again once. Finished jobs keep their results. It never retries a test, another check or a version that failed its check. A run of a commit that is no longer the newest gets no new try, because the newer run releases it too. The summary of the retry run gives the reason. To continue by hand, use `gh run rerun <run> --failed`.

Do not replace files under a version tag. Before each install attempt, the deploy job checks the version tag and looks for releases of newer commits. If a lookup fails, it installs nothing.

`/deploy/version` returns the first twelve characters of `revision` and `/join/version` returns those of `daemonRevision`. Keep both versioned releases available. After fingerprinting, the planner stamps the daemon version into `worker.js`. An existing installer only needs to set the Worker version. Local unstamped Workers use that version for both. With `?sums`, both also name the SHA-256 of the files to download, one line for each.

The job `site` of the [same workflow](../../.github/workflows/edge.yml) deploys the site after our own kitshn, when a file of the site changed since the last run that passed, because each deploy is a new version of the site. The site serves the installers of the supported version, so it goes out again after each of those. A repository without the variable `KITSHN_SERVER` deploys no site. The [site workflow](../../.github/workflows/kitshn-site.yml) makes the previews of pull requests, with the installers of the pull request. You can start it by hand to deploy the site alone.

The release `edge` is from before 28 December 2026. Until then every new version replaced its files. Nothing changes it any more, and an installation that still reads it finds nothing newer.

## Name a supported version

A supported version is a build that already runs in our own kitshn, with a name and a text. Nothing is built again.

1. Write its section in [`CHANGELOG.md`](../../CHANGELOG.md) and merge it: `## 3.1` with the same parts as the one before. Delete each comment that you replaced. A part that still has one stops the workflow.
2. Start [the workflow](../../.github/workflows/supported-version.yml) on `main` with the build and the name:

   ```sh
   gh workflow run supported-version.yml -f build=edge-0123456789ab -f name=3.1
   ```

3. Check that the [latest release](https://github.com/Yarden-zamir/kitshn/releases/latest) has that name and that `https://kitshn.com/install.sh` is its `kitshn-install.sh`.

The workflow takes only a build that passed the [check](#an-update-that-breaks-something-goes-back) in our own kitshn, whose tag, signature and checksums hold, and that is no older than the latest release. The name has to be greater than the last one. To correct a text, change the section and start the workflow again with the same build and name.

Our own kitshn is usually ahead of the supported version. `release.json`, the bundle and the running Worker (`KITSHN_COMMIT_TIME`) hold the time of their commit, which tells which one is newer. Settings says so, and the installer does not put the supported version over a newer build: it stops before its first change and names the command that keeps that build. Somebody who wants the older one names it in `KITSHN_BUNDLE`. If that build cannot read the data, its check fails and the update goes back.

The job `updates` starts from the daemon of the latest release, because an update from one supported version to the next skips many builds.

## An update that breaks something goes back

The [installer](../../packages/edge/public/install) asks the running version what works, uploads the new one and asks that one the same. Code, variables and secrets go up in one write, so an update is one version of the Worker. Only something that worked before can fail an update:

- The map loads its data and finds its own files.
- Work that is due has an alarm.
- At least one machine connected to the new version, if one was connected before. A machine that leaves for its own update counts.
- Each public page that answered before still answers. The installer visits them from outside. No answer, a 404, a 410 and a 5xx count as broken. A 403 or 429 can come from bot protection and proves nothing. A page that somebody closed in between does not count.

A new version gets up to a minute, and the wait ends at the first good answer. If nothing answers at all, the check ends at most half a minute later. Then kitshn puts back the exact version from before, with its code, variables and secrets, and asks it the same questions. No data changes on the way back. Machines then [follow the version that runs](../internals/machines.md#updates). What is not part of a version stays: the log setting and the `workers.dev` switch of the Worker, its addresses and routes, and the Access applications. The output lists what this run changed there.

The installer decides only with an answer, and a missing one proves nothing:

- Another version, in the last answer of the check or in Cloudflare's list, belongs to somebody else. Then kitshn neither goes back nor reports success. The same holds when the answer to the upload names no version.
- An upload without a clear answer changed nothing only if, for a whole minute, nothing but the previous version shows, and that version then answers the check and is in the list.
- When Cloudflare refuses the way back, the new version stays. When the answer to the way back is lost, it counts once the previous version answers and is in the list.

An upload takes each secret that it does not bring from the last upload, not from the version that runs. So the update after a way back brings the secrets of the failed one again, unless you set them then. The output names them. Keep a backup key that the failed update showed.

| Exit status | What runs | What to do |
| --- | --- | --- |
| 0 | The new version. | Nothing. |
| 3 | The previous version. The output says what failed. | Wait for a version with a fix. |
| 4 | The new version, although its check failed. Or it is not known, and the output says so. | Install a version with a fix. If the update could have gone back, you can also choose a version on the Deployments page of the Worker. The output links to it. |
| 1 | The version from before this run, unless the installer said that it cannot go back. | Fix what the output names and run it again. |

The installer says before the upload when it cannot go back: the first installation, an update to a version without this check, data that the running version cannot read, a new master key, or a copy that comes back. Such an update still goes on, and a check that fails ends with status 4.

A release ends with a failed step of its own for 3 and 4. No supported version can come from that build, and the retry workflow leaves it alone. A later commit that still holds the fault is a new version, so it tries once and goes back too.

If the installer itself is killed before it can check, run it again.

## A kitshn from before 22 December 2026

This version reads databases since version 19 of the schema, from 18 December 2026. A kitshn says nothing about its data before 22 December, so the installer stops at every older one before its first change. Update it in two steps, with the same settings each time:

1. Install the version of 24 December. It knows all older databases.

   ```sh
   release=https://github.com/Yarden-zamir/kitshn/releases/download/edge-7cd5d3534c44
   curl -fsSL "$release/kitshn-install.sh" | KITSHN_BUNDLE="$release/kitshn-edge.tar.gz" sh -s -- --interactive
   ```

   On Windows, use the PowerShell command that the installer prints.
2. Open the map once to see that it works, then run the current installer.

If a new Worker meets an older database anyway, it changes nothing in it and the map does not load. The first step repairs that too.

The installer refuses a copy from before 18 December in the same way. The version of 24 December makes such a copy right before it updates an old database, and it can bring it back. After its first step, run the current installer without `KITSHN_IMPORT`.

## A copy that comes back

`KITSHN_IMPORT` brings kitshn back from a copy. The [guide](../user/infrastructure.md#bring-kitshn-back-from-a-copy) has the steps for a person. The [decisions](../internals/logs-and-backups.md#copies-of-kitshn) have the reasons. A run stops with exit status 1 when the copy did not come back. Then this is the state, and another run goes on from there:

| Where it stopped | An empty kitshn | A kitshn with data |
| --- | --- | --- |
| Before the upload of the Worker | Nothing changed. The file in the bucket goes within two days. | The same. |
| Between the upload of the Worker and its address | It stays shut. The same command goes on. | It runs on with its data. The same command goes on. |
| While the object reads the file | It stays shut. It tries again by itself only when the storage did not answer. | It runs on with its data, and this request never runs again. |
| While it keeps the present state first | It stays shut and tries again by itself. | It runs on with its data. |
| In the transaction | It stays shut and holds nothing. | It runs on with its data. |
| While it deletes the file | The copy is back. The next start deletes the file. | The same. |
| After the copy is back, before the last line of the installer | The copy is back and waits for Resume. The same command says so and changes nothing. | The same. |

`https://<host>/join/import-status` answers with a state and a code:

| State | Meaning |
| --- | --- |
| `empty` | Nobody did anything in this kitshn yet. No copy was asked for. |
| `ready` | kitshn holds data. |
| `waiting` | The storage or the new version does not answer yet. |
| `failed` | An empty kitshn, shut until another run. The code says why. |
| `refused` | kitshn kept its data. The code says why. |
| `done` | The copy came back, and kitshn is closed until Resume. |

No run changes the recovery key of a kitshn, whatever the state is. The log of the Worker has the details. To give up on a copy and start a new kitshn, run the installer with `KITSHN_IMPORT=none`. It works only while kitshn holds nothing.
