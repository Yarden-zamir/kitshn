# Build commits on your machines

A push, a tag or a pull request can start a command on your machine, with the code of exactly that commit. The result shows on the commit in GitHub. Read [React to events](events.md) first for the parts that every subscription has.

```ts
import { cardActions, defineApp, subscribe } from "kitshn";

export default defineApp(
  cardActions({
    card: "my-repo",
    actions: {},
    subscriptions: {
      build: subscribe({
        on: "github.tagged",
        runOn: ["mac-1", "mac-2"],
        run: 'scripts/build.sh "$KITSHN_SHA" "$KITSHN_TAG"',
        secrets: true, // The keys on the card of this app. Or name vault cards: ["signing"].
      }),
    },
  }),
);
```

- **The app:** `card` names the card of the repository, and `actions: {}` says that it has no buttons. If the recipe deploys an app already, such as `compose()` or `site()`, put `subscriptions` into that one instead.
- **The code:** the command runs in a new checkout of the commit, which kitshn deletes afterwards. `$KITSHN_SHA` is the commit. `$KITSHN_BRANCH`, `$KITSHN_TAG` or `$KITSHN_PR` says what the event was about, and the others are empty. Submodules and Git LFS files are not there, and the command gets no token for GitHub.
- **Older files:** `git log`, `git describe` and tags work. For an older version of a file, as in `git diff v1`, Git asks GitHub at that moment. For a private repo that works only if the machine itself has a login.
- **Keys go only to a commit on the default branch,** because whoever writes the commit can read them. With `secrets`, a push to another branch or a tag on another branch fails and says why. Add `match: { branch: "main" }` to `where` to skip those pushes. `*` stands for any text in `branch`, `tag`, `baseRef` and `headRef`, such as `release/*`. A subscription to pull requests takes no `secrets`.
- **One result for each commit.** Exit 0 passed. Any exit except 0 and 75 is a failed run, and kitshn does not try it again. A build takes no `retry` and no `onLost`.
- **One chance for each machine.** A machine that exits with 75, that cannot start the command, or that does not answer for 2 minutes loses the run to the next one. When no machine is left, the run ends without a result and says what each of them said. With `catchUp: true` it waits for a machine that is offline.
- **Say why** in the file that `$KITSHN_WHY` names: `echo "on battery" > "$KITSHN_WHY"; exit 75`. A build that fails can use it too. kitshn takes the first 300 characters and masks your keys. The check on the commit shows it without the machine.
- **Up to 6 hours** with `timeout: "6h"`. The default is 15 minutes.
- You need `use` on the repo card, because kitshn reads the code for you.

## Strangers

**The pull request of a stranger starts nothing in kitshn,** and no setting changes that. A pull request from a fork runs no command and no function, also when you trust its author, because no branch of the repo holds its code. Let GitHub Actions check it [through its own trigger](commit-builds.md#when-no-machine-can).

## Write the build as a function

```ts
import { execFileSync } from "node:child_process";
import { cardActions, defineApp, notHere, subscribe } from "kitshn";

export default defineApp(
  cardActions({
    card: "my-repo",
    actions: {},
    subscriptions: {
      mac_app: subscribe({
        on: "github.tagged",
        runOn: "place:os-macos",
        secrets: ["signing"],
        files: ["release/*.zip", "release/nightly-mac.yml"],
        fallback: "mac-build.yml",
        run: (event) => {
          const power = execFileSync("pmset", ["-g", "batt"], { encoding: "utf8" });
          if (power.includes("Battery Power")) return notHere("on battery");
          execFileSync("scripts/build.sh", [event.data.tag], { stdio: "inherit" });
        },
      }),
    },
  }),
);
```

It gets all that a command gets, with variables such as `process.env.KITSHN_SHA`.

- **After you change the function, deploy.** The function and the files that the recipe imports come from your last deploy. `scripts/build.sh` comes from the commit. A push alone never changes the function that gets the keys.
- **It returns, and the build passed. It throws, and the build failed,** with the message in the log. `retry()`, `snooze()` and `term()` fail it too, because the same commit gives the same result.
- **`return notHere("on battery")`** gives the build to the next machine, as exit 75 does. Everybody who sees the commit may read the reason.
- **The machine needs Bun, or Node 24 or later.** One without them gives the build to the next machine. `node:child_process` works in both. If your machines have Bun, `const { $ } = await import("bun")` works inside the function. At the top of the recipe it breaks the deploy, because a deploy reads the recipe with Node.
- `ctx` has only `attempt`. For a commit of another repo than the one of the recipe, you need `use` on both cards.

## The check on the commit

Each run shows on GitHub as one check of the commit, `kitshn / build` for a subscription named `build`. You can make it a required check of a branch. It holds the end of the log, and its link opens the whole log on your map.

- **Everybody who sees the commit reads the check.** Keys show as `[secret]`, paths start at the checkout, and your home folder is `~`. Whatever else the command prints near its end is public in a public repo.
- **Notes on lines of the diff:** print them as in GitHub Actions, at most 50: `echo "::error file=src/a.ts,line=3::no such name"`. `warning` and `notice` work too.
- **`Not checked`** means that nothing ran: every machine was offline or gave the build back, or none had room for it within `startTimeout`. GitHub shows it as cancelled, so it never counts as passed. If a machine got lost or could not start the build, the check is red.
- **While it waits,** the check says for what. With [`perMachine`](events.md#one-run-at-a-time-on-a-machine) it also names the time when the wait ends.
- **Run it again** with **Re-run** on GitHub, or with **Run again** in the Events section if you control the repo card. Every machine gets its chance again. For `concurrency` it is the newest run, so `cancel-previous` stops the run that goes on.
- **After you edit the build,** each open run starts again with the new settings, in the same check. If you change only the time limit or `notify`, or deploy new code of the function, a run goes on as it started. A build that changes its own settings starts again at most three times.
- It needs **Checks (write)** of the GitHub App. If you subscribe yourself and not through a deploy of the repo, it also needs `control` on the card. Without them the run goes on, and nothing shows on the commit.

## When no machine can

Name a workflow, and GitHub Actions runs the commit instead:

```ts
build: subscribe({
  on: "github.pr_synced",
  runOn: ["mac-1", "mac-2"],
  run: "scripts/build.sh",
  fallback: "build.yml",
}),
```

It starts when every machine of `runOn` is offline, when none starts the run within five minutes (`startTimeout`), or when each one gave it back or was lost. A machine that says nothing for 75 seconds counts as offline. Time in a `queue` does not count, and time in the line of `perMachine` does. It never starts after the build itself failed. The same check takes over its result, and **Stop** stops the workflow too.

This `.github/workflows/build.yml` is the fallback, and it also checks the pull requests of strangers:

```yaml
on:
  workflow_dispatch:
    inputs:
      sha: { type: string, required: true }
      pr: { type: string }
  pull_request:
jobs:
  build:
    # Our own pull requests build through kitshn.
    if: github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name != github.repository
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v6
        with:
          ref: ${{ inputs.sha || github.sha }}
      - run: scripts/build.sh
```

- The inputs are `sha`, and `branch` for a push, `tag` for a tag or `pr` for a pull request. `kitshn check` and a deploy say what the workflow lacks.
- GitHub runs the version of the workflow on the branch of the event, and for a tag the one on the default branch. The file must also be on the default branch.
- Give the job another name than the check of kitshn. GitHub counts a skipped job as passed.
- kitshn puts no files of the workflow into a release. If it writes them there itself, give it `concurrency: ${{ github.workflow }}-${{ inputs.tag }}`, so that two runs of one tag never write at once.
- With `concurrency: "queue"` and a `fallback`, a build that started keeps its place until it ends. Without a `fallback`, a newer commit can go first while the older one waits for its next machine.
- It needs **Actions (write)** of the GitHub App. If you subscribe yourself, it also needs `control` on the card. It does not go with `catchUp`.

**GitHub can have no free machine either.** It gives up after 15 to 20 minutes and calls the workflow failed, although no job failed. kitshn then starts again from the beginning: each machine gets one more chance, and then the workflow. After three rounds the check fails with "No machine was free".

- **Jobs that passed run again** in the next round. So publish only in the last job, which needs all the others.
- A last job with `if: always()` that fails because another job did not run makes it a failed build, and then no round follows.
- Do not start the old workflow again on GitHub meanwhile, or both build the commit.

## Start something after a failed build

`job.ended` of a build also carries `name`, the name of the subscription, and `sha` with `tag`, `branch` or `pr`:

```ts
repair: subscribe({
  on: "job.ended",
  where: { match: { state: "failed", name: "build" } },
  run: {
    op: "github.dispatch",
    input: { cardId: "app-1", workflow: "repair.yml", inputs: { sha: "{event.sha}", tag: "{event.tag}" } },
  },
}),
```

`failed` is the build that failed, on a machine or on GitHub Actions. An attempt that a machine gave back ends as `canceled`, and one that it lost as `lost`. A build that no machine could start sends no event. Somebody who may see the app but not its commits gets the event without `sha`, `tag`, `branch` and `pr`.

## Put the files into a release

A tag can build your app, and kitshn puts the result into the GitHub release of that tag:

```ts
mac_app: subscribe({
  on: "github.tagged",
  runOn: "place:os-macos",
  run: 'scripts/mac-build.sh "$KITSHN_SHA" "$KITSHN_TAG"',
  files: ["release/*.dmg", "release/*.zip", "release/nightly-mac.yml"],
}),
```

- **Your code only builds.** It must not make the release, upload anything or ask for a GitHub token. kitshn does that after exit 0, once the script and all that it started are gone. `timeout` counts only for the script.
- **`files` are patterns in the checkout.** They go up in this order. Put an update feed last, so it appears only when everything that it names is there. Give all other files a new name for each build, for example with the version. Use only letters, digits, `.`, `_` and `-` in names that a feed lists, because GitHub changes others.
- **Nothing goes up** if a pattern finds no file, if two files get the same name, if a link leaves the checkout, or if the tag moved to another commit since.
- **The release** is the one of the tag. If there is none, kitshn makes it. A file with the same name is replaced, once the new one is there. kitshn never touches a draft, and cannot add files to the published release of a repo with immutable releases.
- **One run at a time for each tag.** A newer event of the same tag, or **Run again**, stops the older run. With your own `concurrency`, it does what you say there. Its `key` cannot be `sha`.
- If an upload fails for good, the run names the file. **Run again** builds again.
- A repo needs no share for its own releases. Anybody else needs `control` of the card.

### A normal release or a pre-release

A tag with a `-`, like `v1.2.0-nightly`, makes a pre-release. GitHub never calls one the latest, so an installer that reads `/releases/latest` never gets it. Say what you want beside `files`:

- **`prerelease: false`** makes a normal release, also for a tag such as `my-app-v1.2.0`. It is a pre-release until all files are there. Then it becomes the latest release of the repo, unless that one belongs to a newer commit of the same line of tags. Two tags are of one line when they start the same up to the first digit.
- **`prerelease: true`** makes a pre-release for each tag.

It only counts for a release that kitshn makes. If a run breaks before the end, **Run again** finishes the release. Its text holds a hidden comment until then, so leave that in if you write the notes meanwhile.

## The first deploy asks once

A workflow of a trusted repo may bring builds with no share at all. `kitshn deploy` first puts the app live. Then it asks a person once for what the builds need: to run on the machines of `runOn`, and the keys of `secrets`. After the yes, kitshn starts the workflow run again by itself.

- The approval gives one lasting share for each machine and each card with keys, and nothing else. It covers each machine of `runOn` that the approver controls, also one that sleeps now. The approver can choose an end, and can withdraw it on the same page.
- **New code or another command does not ask again.** The code of the repo runs on these machines as the user of kitshn.
- A later deploy asks only for a card with keys, or a machine, that is new. The deploy is done meanwhile, and no build runs on that machine until somebody says yes.
- One person must be able to say yes to everything. Else the deploy fails and names what does not fit.
- If the repo has a share that needs several approvals, those people approve [all builds together, once](approval-details.md#the-functions-and-commands-of-a-recipe). One group must be able to give everything that is new in one deploy. If one build needs these people and another one needs one person, deploy them one after the other.
- A no holds for each run of the workflow, however it started, and time does not end it. It ends when somebody [lets the repo ask again](deploy-app.md#after-a-no), or when the builds need something else: another trigger, machine or card with keys.
- Deploy from your own computer and you subscribe as yourself. kitshn then asks nobody, and refuses what you may not do. Such a build needs a card that `github.link_repo` links.

## What a GitHub event carries

The kitshn GitHub App tells kitshn of each push, tag and pull request of a repo. The event reaches every app that this repo deploys, so a subscription in its recipe needs no `where.subject`. Another card gets the events with `github.link_repo`. kitshn matches the repo by its numeric id, so a renamed repo stays connected. `view` shows the events of a linked card. An app without a link shows them only to those who control it.

- `github.pushed` carries `repo`, `repoId`, `ref`, `branch`, `sha`, `before` and `pusher`; `github.tagged` carries `repo`, `repoId`, `tag` and `sha`. For an annotated tag, `sha` is its commit.
- `github.pr_synced` carries `repo`, `repoId`, `pr`, `action`, `baseRef`, `headRef`, `headSha`, `fork`, `author`, `sender` and `trusted`. `sender` pushed the commits, or opened or reopened the pull request. `trusted` says that both the author and the sender [may start previews and builds](deploy-app.md#choose-who-may-start-previews-and-builds). For a fork, only the owner and the named people pass, and the owner of the fork must be one too. Whoever passes vouches for everything on the branch: a trusted person who reopens the pull request, pushes one more commit or presses **Update branch** also lets the commits of others run. If `trusted` is not true, no command, function or op runs.

Two ops of the repo card answer to GitHub. Each needs `control` on it, because a check can pass a required check, and a workflow runs with the repo's secrets. A Wire with `ops: ["github.dispatch"]` gives only that one.

- `github.set_check_run` creates (no `checkRunId`) or updates a Check Run on a commit: `status` (`queued`, `in_progress`, `completed` with a `conclusion`), `title`, a Markdown `summary`, up to 64 KB of Markdown `text`, up to 50 `annotations` (`path`, `startLine`, `endLine`, `level`, `message`), and `detailsUrl`.
- `github.dispatch` starts a workflow with a `workflow_dispatch` trigger: `workflow` (its file in `.github/workflows`, or its id), `ref` (default: the default branch) and string `inputs`.

```sh
kitshn op github.set_check_run '{"cardId":"repo-1","name":"kitshn ci","headSha":"<sha>","status":"completed","conclusion":"failure","text":"## Log\n...","annotations":[{"path":"src/a.ts","startLine":3,"endLine":3,"level":"failure","message":"boom"}]}'
kitshn op github.dispatch '{"cardId":"repo-1","workflow":"ci.yml","ref":"main","inputs":{"pr":"7"}}'
```

## Set up the GitHub App

kitshn gives its GitHub App the address and the secret of the webhook itself. This replaces the ones that the App had before. Some things only a person can do on GitHub:

- **Active** under Webhook, if the App never had a webhook. The deploy gives you the address to enter. Save it.
- **Permissions & events:** the box Push for `github.pushed` and `github.tagged`, or Pull request for `github.pr_synced`. Contents (write) for `files`. Checks (write) for the check of each commit and for `github.set_check_run`. Actions (write) for a `fallback` and for `github.dispatch`.
- **A new permission:** each account that installed the App has to accept it once.

If something is missing, the deploy names it with a link and goes on. **Health** shows an owner the same until it is repaired. Deploy again or open Health to check again, at most once a minute.

- **"GitHub's last message failed with 401"** or got no answer: send it again under **Advanced → Recent Deliveries** of the App. GitHub keeps it for three days and never sends it again by itself.
- **"GitHub has not sent anything since kitshn set up the webhook on …":** if there were pushes since then, tick **Active** under Webhook and save.
