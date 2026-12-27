# React to events: `subscribe`

An event is a fact about a card: a machine booted, a person logged in, a service crashed, a commit was pushed. A subscription runs something each time an event of one card, or of every card of a Room, happens. The rules are in [docs/internals/events.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/internals/events.md).

## Events

| Event | About | Level you need | Fires |
| --- | --- | --- | --- |
| `place.boot` | a machine | `control` | once per boot of the machine |
| `place.login` | a machine | `control` | once per desktop login on the machine |
| `place.wake` | a machine | `control` | when the machine wakes from sleep |
| `service.crashed` | a service card | `view` | when its process ends on its own |
| `job.ended` | any card | `view` | when a Job of the card ends |
| `github.pushed` | an app or a repo card | [`view`](events.md#github-events) | when commits are pushed to a branch |
| `github.tagged` | an app or a repo card | [`view`](events.md#github-events) | when a tag is pushed |
| `github.pr_synced` | an app or a repo card | [`view`](events.md#github-events) | when a pull request is opened, updated or reopened |
| `site.submitted` | an Active Site | `use` | when a row is added |
| `site.uploaded` | an Active Site | `use`, or `control` if only `control` reads the uploads | when a visitor finished an upload ([below](events.md#work-on-an-uploaded-file)) |
| `app.event` | a Compose card | `view` | when its app sends a signal on its own mesh socket ([below](events.md#signals-from-a-compose-app)) |
| `action.failed` | any card | `control` | when an Action that starts on its own starts failing: at once on `401` or `403` of an `http` Action, else after 2 failed runs in a row ([Actions](actions.md#health-failing-and-recovered)) |
| `action.recovered` | any card | `control` | when such an Action passes again |
| `value.expiring` | any card | `control` | when a key with an `expiresAt` enters its warning time, and again with 24 hours left ([key details](cards.md#key-details-expiry-and-tests)) |
| `value.expired` | any card | `control` | when a key reaches its `expiresAt` |

You need the event's level on the card, or a Wire that names `event:<type>` (`event:place.login`, `event:place.*`, `event:*`) in its `ops`. A Wire that needs a passkey does not count: a subscription runs with nobody there to prove one. `value.expiring` and `value.expired` name a key, so you also need `secrets.list` on the card, or the read of that key (`secrets.read.<KEY>` or `values.read.<KEY>`) with `where.match.key` set to it; kitshn refuses the subscription otherwise. Someone who manages the subscriptions of the card but may not name the key sees neither its deliveries nor a subscription that matches it.

## What runs

- **A command** runs in the daemon user’s home folder, or for a GitHub event [in a checkout of its commit](events.md#build-a-commit). On Unix, `sh -c` expands `~`. Windows uses `cmd.exe`. The event is in `$KITSHN_EVENT_JSON`, with `$KITSHN_DELIVERY_ID`, `$KITSHN_ATTEMPT` and `$KITSHN_CHECKPOINT`.
  - **Each run is a Job** of the card that the event is about, with the name of the subscription. Read its log on the map or with `kitshn jobs logs` while it runs. It says how far the machine is if getting the code takes long, and why a run never started. Its last lines say when kitshn puts `files` into a release. The keys of `secrets` show as `[secret]`. **Stop** ends the run, and no other machine starts it again.
  - Exit 0 is done. **Exit 75 means "not on this machine"**, for example on battery: the next machine of `runOn` gets it. After any other exit, kitshn runs it again later. A GitHub event has [stricter rules](events.md#build-a-commit).
  - A Mac does not fall asleep by itself during a run, and an update of kitshn on the machine waits for its end.
  - A machine runs commands only after its own update to a version that can do this. Until then the run waits, and the Events section says so.
- **A function of your recipe** on a machine: `async (event, ctx) => ...` in `kitshn.recipe.ts`. For a GitHub event it [builds the commit as a command does](events.md#write-the-build-as-a-function), and this paragraph is about every other event. The CLI pins the function to the full Git revision of the deploy. Each attempt runs in a separate process. The machine uses Bun if installed, then falls back to Node 24 or later, searching the daemon's service `PATH` and standard install folders (`~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, or `C:\Program Files\nodejs` on Windows). For Node, avoid Bun APIs and use only TypeScript that Node can strip. Machines without Bun or Node 24+ skip claiming recipe-function deliveries so another machine in `runOn` can take them; if every authorized machine in `runOn` is online without a supported runtime (or a claimed attempt finds none), the delivery stops until you install one and replay it. A later push changes the event data only. Deploy again to change the function. If no branch or tag of the repo holds the revision, the callback stops. Return `ack()`, `retry("1m")`, `snooze("10m")` (wait without spending an attempt) or `term("reason")`; returning nothing is `ack()`. Call `ctx.heartbeat(checkpoint)` in long work: it keeps a small JSON checkpoint for the next attempt (`ctx.checkpoint`), and answers `fenced` or `canceled` when you must stop. It needs a deploy from the GitHub repository, not `kitshn apply`.
- **An op**, with no machine: kitshn runs `{ op, input }` as you. It may not be an op that grants access, edits the map or reads secrets (the same list as an Active Site op button). An op that needs an approval does not run.

A command or a function runs on a machine of `runOn` where you hold `events.run` with `control`. That right starts nothing by itself: you cannot open a terminal or run a command with it. But whoever holds it writes the command that an event starts, so give it like the right to run commands. `secrets` names cards whose keys it gets as variables, read under your Wires each time it runs and never written to disk. `secrets: true` in a recipe means the keys that you set on the app itself.

## In a recipe

```ts
import { ack, defineApp, service, subscribe } from "kitshn";

export default defineApp(
  service({
    command: ["bun", "server.ts"],
    subscriptions: {
      // Each time I log in to my Mac, also while kitshn is unreachable.
      mail: subscribe({
        on: "place.login",
        where: { subject: "mac-1" },
        runOn: "mac-1",
        offline: true,
        run: "open -a Mail",
      }),
      // A function of this repo, on a machine with Docker.
      report: subscribe({
        on: "job.ended",
        where: { match: { state: "failed" } },
        runOn: "place:docker",
        debounce: { period: "30s" },
        secrets: ["registry"],
        run: async (event, ctx) => {
          await ctx.heartbeat({ jobId: event.data.jobId });
          return ack();
        },
      }),
      // An op with no machine: run the restart Action of the web card when this service crashes.
      restart: subscribe({
        on: "service.crashed",
        run: { op: "action.run", input: { cardId: "web", action: "restart", detach: true } },
      }),
    },
  }),
);
```

Both `kitshn deploy` and `kitshn apply` update your recipe subscriptions in one change. If a subscription fails validation or another deploy changes the set, the entire update fails. The CLI keeps subscriptions of skipped apps. Each edit cancels pending deliveries and asks active handlers of the previous version to stop. Each name is unique in the recipe, and `where.subject` defaults to the card of the app. Times are `30s`, `10m`, `2h` or `1d`.

A build of a commit takes no `retry` and no `onLost`. The other policies are for every handler: `concurrency` (`queue`, `cancel-previous` or `drop`, with `limit` and a payload `key`), `debounce`, `throttle`, `retry: { maxAttempts }` (default 4), `onLost` (what a machine that drops its run does: `wait-for-place`, `retry-elsewhere` or `fail`), `catchUp` (what happens while every machine of `runOn` is offline, see below), `startTimeout`, `timeout` (how long one run on a machine may take before the machine stops it and runs it again later: default `15m`, at most `1h`) and `notify` (`on-fail`, `always` or `never`).

**`notify` sends a push when a run ended for good,** with the name of the card. If you subscribed yourself, it goes to your devices, and `on-fail` is the default. A subscription that a deploy from GitHub makes belongs to the repository, which has no devices. It stays silent unless the recipe says `notify: "on-fail"` or `"always"`, because otherwise each red pull request would ring. Then everybody who controls the card gets the push, except whoever muted Jobs. It names the function or command and the card, such as "release of Shop failed", and never the reason or the log. It comes once for each run: not when a machine gives the run back, and not while GitHub Actions still builds it.

**While every machine of `runOn` is offline,** each `site.submitted` and `site.uploaded` waits for a machine, because each one names a row or a file of its own. They run oldest first once a machine is back. The card of the app and the card of the machine say how many wait. `catchUp: false` skips them instead. Every other event is skipped, or keeps one run of the newest event with `catchUp: true`. A build of a commit ends as failed, or [goes to GitHub Actions](events.md#when-no-machine-can).

**An edit or a deploy loses no event that waits.** It runs with the new settings if they still take it. A run that goes on finishes with its old code after a deploy, and after an edit of `timeout`, `retry` or `notify`. Any other edit ends it, and the Events section says so. A [build](events.md#the-check-on-the-commit) then starts again.

With `concurrency: queue` and a `key`, kitshn looks past at most 100 waiting runs whose key is busy. Behind more of them, a run with a free key waits until some have finished.

## Build a commit

A push or a tag starts a command or [a function](events.md#write-the-build-as-a-function) on your machine, with the code of exactly that commit:

```ts
build: subscribe({
  on: "github.tagged",
  runOn: ["mac-1", "mac-2"],
  run: 'scripts/build.sh "$KITSHN_SHA" "$KITSHN_TAG"',
  secrets: true, // The keys on the card of this app. Or name vault cards: ["signing"].
}),
```

- **The code:** the command runs in a new checkout of the commit, which kitshn deletes afterwards. `$KITSHN_SHA` is the commit. `$KITSHN_BRANCH`, `$KITSHN_TAG` or `$KITSHN_PR` says what the event was about, and the others are empty. A commit that no branch or tag of the repo holds never runs, such as the head of a pull request from a fork.
- **Keys go only to a commit on the default branch,** because whoever writes the commit can read them. With `secrets`, a push to another branch or a tag on another branch fails and says why. Add `match: { branch: "main" }` to `where` to skip those pushes. `*` stands for any text in `branch`, `tag`, `baseRef` and `headRef`, such as `release/*`. A subscription to pull requests takes no `secrets`.
- **One result for each commit.** Exit 0 passed. Any exit except 0 and 75 is a failed run, and kitshn does not try it again.
- **One chance for each machine.** A machine that says 75, that cannot start the command, or that does not answer for 2 minutes loses the run to the next one. When no machine is left, the run fails and says what each of them said. With `catchUp: true` it waits for a machine that is offline.
  - **Say why** in the file that `$KITSHN_WHY` names: `echo "on battery" > "$KITSHN_WHY"; exit 75`. A build that fails can use it too. kitshn takes the first 300 characters and masks your keys. The Events section shows the reason with the machine, also when GitHub Actions built it then. The check on the commit shows it too, without the machine.
- **Up to 6 hours** with `timeout: "6h"`. The default is 15 minutes.
- **The history is there without the older files:** `git log`, `git describe` and tags work. If a command needs an older version of a file, as `git diff v1` does, Git gets it from GitHub at that moment. For a private repo that works only if the machine itself has a login.
- **Submodules and Git LFS files** are not in the checkout, and the command gets no token for GitHub.
- You need `use` on the repo card, because kitshn reads the code for you.

### Write the build as a function

```ts
import { execFileSync } from "node:child_process";
import { defineApp, notHere, service, subscribe } from "kitshn";

export default defineApp(
  service({
    command: ["bun", "server.ts"],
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

It gets all that a command gets: the checkout, the variables such as `process.env.KITSHN_SHA`, the log, the check, `files` and `fallback`.

- **After you change the function, deploy.** The function itself comes from your last deploy, and so do the files that the recipe imports. It works in the folder of the commit, so `scripts/build.sh` comes from the commit. A push alone never changes the function that gets the keys.
- **It returns, and the build passed. It throws, and the build failed,** with the message in the log and in the Events section. A function that waits for something that never comes fails too, and the log says so.
- **`return notHere("on battery")`** gives the build to the next machine, as exit 75 of a command does. Everybody who sees the commit may read the reason.
- `ctx` has only `attempt`. `retry()`, `snooze()` and `term()` fail the build, because the same commit gives the same result.
- **The machine needs Bun, or Node 24 or later.** One without them gives the build to the next machine.
- `node:child_process` works in both. With `stdio: "inherit"`, the output is in the log at once. If your machines have Bun, `const { $ } = await import("bun")` works inside the function. Bun reads `bunfig.toml` and `.env` from your last deploy, not from the commit. At the top of the recipe it breaks the deploy, because a deploy reads the recipe with Node.
- For a commit of another repo than the one of the recipe, you need `use` on both cards.

### The check on the commit

Each run shows on GitHub as one check of the commit, `kitshn / build` for a subscription named `build`. It appears when the event comes, and ends with the result. You can make it a required check of a branch.

- **The log:** the check holds the last part of it. Its link opens the whole log on your map, for whoever may see it.
- **Notes on lines of the diff:** print them as in GitHub Actions, at most 50: `echo "::error file=src/a.ts,line=3::no such name"`. `warning` and `notice` work too.
- **Run it again** with **Re-run** on GitHub, or with **Run again** in the Events section if you control the repo card. That is a new run with a check and a log of its own, and every machine gets its chance again. For `concurrency` it is the newest run, so `cancel-previous` stops the run that goes on. `debounce` and `throttle` do not count for it.
- **After you edit the build,** each open run starts again with the new settings, in the same check. If the build does not take that commit any more, the check ends with that reason. If you change only the time limit or `notify`, or deploy new code of the function, a run goes on and keeps the limit and the code that it started with. A build that changes its own settings starts again at most three times.
- **Everybody who sees the commit reads the check.** Keys show as `[secret]`, paths start at the checkout, and your home folder is `~`. Whatever else the command prints near its end is public in a public repo.
- The check needs **Checks (write)** of the GitHub App. If you subscribe yourself and not through a deploy of the repo, it also needs `control` on the card. Without them the run goes on, and nothing shows on the commit.

### When no machine can

Name a workflow, and GitHub Actions runs the commit instead:

```ts
build: subscribe({
  on: "github.pr_synced",
  runOn: ["mac-1", "mac-2"],
  run: "scripts/build.sh",
  fallback: "build.yml",
}),
```

It starts when every machine of `runOn` is offline, when none starts the run within five minutes, or when each one gave it back or was lost. A machine that says nothing for 75 seconds, such as a laptop that fell asleep, counts as offline. It never starts after the build itself failed. The same check shows the workflow and takes over its result. **Stop** stops the workflow too.

The five minutes do not count while the run waits for its room in a `queue`. `startTimeout` sets another time.

**GitHub can have no free machine either,** for example for a rare macOS runner. It gives up after 15 to 20 minutes and calls the workflow failed, although no job failed. kitshn does not count that as a failed build. It starts again from the beginning: each machine of `runOn` gets one more chance, and then the workflow. After three rounds the check fails with "No machine was free".

- The same check goes on and counts the rounds: "GitHub had no machine free. Trying again (2 of 3)". A newer commit with `cancel-previous` and **Stop** end it as always. If its branch is gone before the next round, it ends as cancelled.
- With `concurrency: "queue"` and a `fallback`, a build that started keeps its place until it ends, also between two rounds and while it waits for its next machine. A newer commit waits for it, so the older one is never the last. Without a `fallback`, a newer commit can go first while the older one waits for its next machine, because that machine may never take it.
- It counts only if GitHub cancelled at least one job without a machine, and every other job passed or was skipped. Else the build failed, also when a person rejects the environment of a job. So nobody gets asked again.
- **Jobs that passed run again** in the next round. So a `fallback` should publish only in its last job, which needs all the others.
- A last job with `if: always()` that fails because another job did not run makes it a failed build, and then no round follows.
- A `job.ended` with `state: "failed"` does not come for it, so nothing starts that repairs failed builds.
- If you start the old workflow again on GitHub while kitshn already tries the next round, both can build the commit. The check shows the round of kitshn.

This `.github/workflows/build.yml` is the fallback, and it also checks the pull requests of strangers, which kitshn never runs:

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

- The inputs are `sha`, and `branch` for a push, `tag` for a tag or `pr` for a pull request. `kitshn check` and a deploy say when the file, the trigger or an input is missing, or when the workflow requires an input that kitshn does not send.
- GitHub runs the version of the workflow on the branch of the event, and for a tag the one on the default branch. The file must also be on the default branch.
- Give the job another name than the check of kitshn. GitHub counts a skipped job as passed.
- The workflow does the whole job. kitshn puts no `files` of it into a release. If it writes them there itself, give it `concurrency: ${{ github.workflow }}-${{ inputs.tag }}`, so that two runs of one tag never write at once.
- `fallback` needs **Actions (write)** of the GitHub App. If you subscribe yourself, it also needs `control` on the card. It does not go with `catchUp`.

### Start something after a failed build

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

`failed` is the build that failed, on a machine or on GitHub Actions. An attempt that a machine gave back ends as `canceled`, and one that it lost as `lost`. A build that no machine could start has no Job, so this event does not come. Somebody who may see the app but not its commits gets the event without `sha`, `tag`, `branch` and `pr`.

### Put the files into a release

A tag can build your app, and kitshn puts the result into the GitHub release of that tag:

```ts
mac_app: subscribe({
  on: "github.tagged",
  runOn: "place:os-macos",
  run: 'scripts/mac-build.sh "$KITSHN_SHA" "$KITSHN_TAG"',
  files: ["release/*.dmg", "release/*.zip", "release/nightly-mac.yml"],
}),
```

- **Your code only builds.** It must not make the release, upload anything or ask for a GitHub token. kitshn does that after exit 0, once the script and all that it started are gone.
- **`files` are patterns in the checkout.** They go up one after the other, in this order. Put an update feed last, so it appears only when everything that it names is there.
- **Give each build its own file names,** for example with the version. Only the feed keeps its name and comes last. Then an old feed never names a file with other contents.
- **The run fails** if a pattern finds no file, if two files get the same name in the release, or if a link leaves the checkout. Then nothing goes up.
- **The release** is the one of the tag. If there is none, kitshn makes it, as a pre-release if the tag has a `-`, like `v1.2.0-nightly`. [`prerelease`](events.md#a-normal-release-or-a-pre-release) changes that. kitshn never touches a draft, and cannot add files to the published release of a repo with immutable releases.
- **A file with the same name is replaced.** The old one stays until the new one is there.
- **One run at a time for each tag.** A newer event of the same tag, or **Run again**, stops the older run and starts when that is gone. With your own `concurrency`, it does what you say there. Its `key` cannot be `sha`.
- If GitHub has a fault, kitshn tries a few more times. After that the run fails and names the file. **Run again** in the Events section builds again.
- `timeout` counts only for the script. An upload ends when nothing moves for two minutes.
- If the tag moved to another commit since, nothing goes up.
- In a release, spaces and some other characters of a name become a dot. If a feed names your files, use only letters, digits, `.`, `_` and `-`.

The Events section of the card names the files with their size and links the release. A repo needs no share for its own releases. Anybody else needs `control` of the card.

#### A normal release or a pre-release

GitHub never calls a pre-release the latest. So an installer that reads `/releases/latest` never gets one. Say what you want beside `files`:

- **`prerelease: false`** makes a normal release, also for a tag with a `-` such as `my-app-v1.2.0`. It is a pre-release until all files are there, so nobody gets half of it. Then it becomes the latest release of the repo, unless that one belongs to a newer commit of the same line of tags. Two tags are of one line when they start the same up to the first digit.
- **`prerelease: true`** makes a pre-release for each tag.

It only counts for a release that kitshn makes. One that you or a workflow made stays as it is. If a run breaks before the end, **Run again** builds again and finishes the release. Its text holds a hidden comment until then, so leave that in if you write the notes meanwhile.

## GitHub events

The kitshn GitHub App tells kitshn of each push, tag and pull request of a repo. The event reaches every app that this repo deploys, so a subscription in its recipe needs no `where.subject` and no link. A card that is no app of the repo gets the events with `github.link_repo`. kitshn matches the repo by its numeric id, so a renamed repo stays connected, and a new repo with an old name reaches no card.

`view` shows the events of a linked card. An app without a link shows them only to those who control it, because whoever may open an app does not have to see its commits.

### The first deploy asks once

A workflow of a trusted repo may bring builds with no share at all. `kitshn deploy` first puts the app live. Then it asks a person once for what the builds need: to run on the machines of `runOn`, and the keys of `secrets`. The page says what starts a build, where it runs and which keys it gets. After the yes, kitshn starts the workflow run again by itself.

- The approval gives one lasting share for each machine and each card with keys, and nothing else. It covers each machine of `runOn` that the approver controls, also one that sleeps now. The approver can choose an end, and can withdraw it on the same page.
- The code of the repo runs on these machines as the user of kitshn. So new code or another command does not ask again.
- A later deploy asks only for what is new: a card with keys, or a machine that joined `runOn` since. One more machine holds nothing back: the deploy is done, its changes are live, and it prints the link of the request. Until somebody says yes, no build runs on that machine.
- One person must be able to say yes to everything. Else the deploy fails and names what does not fit.
- If the repo has a share that needs several approvals, those people approve the builds together, once: see [the functions and commands of a recipe](combined-approvals.md). One group must be able to give everything that is new in one deploy. If one build needs these people and another one needs one person, deploy them one after the other.
- A no holds until somebody starts a workflow run by hand, or until the recipe asks for something else.
- A deploy that changes nothing asks only if a share is missing. If nobody gives it, the deploy says so and does not fail.
- The repo needs no share for its own Check Runs, workflows, releases and read tokens.
- Deploy from your own computer and you subscribe as yourself. kitshn then asks nobody, and refuses what you may not do. A build that you subscribe yourself needs a card that `github.link_repo` links, because only the repo itself gets its code without a link.

- `github.pushed` carries `repo`, `repoId`, `ref`, `branch`, `sha`, `before` and `pusher`; `github.tagged` carries `repo`, `repoId`, `tag` and `sha`. For an annotated tag, `sha` is its commit.
- `github.pr_synced` carries `repo`, `repoId`, `pr`, `action`, `baseRef`, `headRef`, `headSha`, `fork`, `author` and `trusted`. `trusted` follows the trust settings of the card that is linked to the repo, as for a preview: a branch of the repo itself is trusted in `same-repo` mode (the default), and a fork only when both its author and the owner of the fork are the repo owner, an owner id or in `trustedActors`. `blockedActors` is never trusted.
- **The pull request of a stranger starts nothing in kitshn,** and no setting changes that. If `trusted` is not true, no command, function or op runs. A pull request from a fork runs no command and no function, also when you trust its author, because no branch of the repo holds its code. Let GitHub Actions check it [through its own trigger](events.md#when-no-machine-can).

A string of an op input may name `{event.<field>}`: kitshn puts that field of the event in its place, as text, at each run. Only bounded scalar/identifier fields qualify: `pr`, `headSha`, `sha`, `tag`, `baseRef`, `repoId`, `jobId`, `placeId`, `collection`, `rowId` and `uploadId` (never free-form fields like `headRef`, `author` or `filename`). Treat event-supplied identifiers such as `headSha`, `baseRef` and Active Site `rowId` as untrusted data: do not pass `headSha` into a workflow that holds secrets, and guard `rowId` (e.g. `--`) if passed to a command.

Two ops of the repo card close the loop with GitHub. Each needs `control` on it, as a write token does: a Check Run can pass a required check, and a workflow runs with the repo's secrets. A Wire with `ops: ["github.dispatch"]` gives only that one.

- `github.set_check_run` creates (no `checkRunId`) or updates a Check Run on a commit: `status` (`queued`, `in_progress`, `completed` with a `conclusion`), `title`, a Markdown `summary`, up to 64 KB of Markdown `text` such as a log, up to 50 `annotations` on lines of the diff (`path`, `startLine`, `endLine`, `level`, `message`), and `detailsUrl` (default: your kitshn map).
- `github.dispatch` starts a workflow with a `workflow_dispatch` trigger: `workflow` (its file in `.github/workflows`, or its id), `ref` (default: the default branch) and string `inputs`.

```sh
kitshn op github.set_check_run '{"cardId":"repo-1","name":"kitshn ci","headSha":"<sha>","status":"completed","conclusion":"failure","text":"## Log\n...","annotations":[{"path":"src/a.ts","startLine":3,"endLine":3,"level":"failure","message":"boom"}]}'
kitshn op github.dispatch '{"cardId":"repo-1","workflow":"ci.yml","ref":"main","inputs":{"pr":"7"}}'
```

### Set up the GitHub App

kitshn gives its GitHub App the address and the secret of the webhook itself: when you subscribe to a `github.*` event, and then once a day. This replaces the address and the secret that the App had before. Some things only a person can do on GitHub:

- **Active** under Webhook, if the App never had a webhook. The deploy gives you the address to enter. Save it.
- **Permissions & events:** the box Push for `github.pushed` and `github.tagged`, or Pull request for `github.pr_synced`. Contents (write) for `files`. Checks (write) for the check of each commit and for `github.set_check_run`. Actions (write) for a `fallback` and for `github.dispatch`.
- **A new permission:** each account that installed the App has to accept it once.

If something is missing, the deploy names it with a link and goes on, and so do `subscriptions.create`, `subscriptions.update` and `subscriptions.list` in `github` of their answer. For an owner, **Health** shows the same until it is repaired. Deploy again or open Health to check again, at most once a minute.

kitshn also asks GitHub what it sent, and says in the same places:

- **"GitHub's last message failed with 401"** or got no answer: send it again under **Advanced → Recent Deliveries** of the App. GitHub keeps it for three days and never sends it again by itself.
- **"GitHub has not sent anything since kitshn set up the webhook on …":** if there were pushes since then, tick **Active** under Webhook and save. GitHub takes the address also when the webhook is off, so kitshn cannot see that.

Health also says when kitshn has no GitHub App at all.

## Kernel events

kitshn publishes `job.ended` when a Job of a card ends, but never to the subscription whose own run that Job was, and `site.submitted` when a visitor, an inbound webhook or `site.rows_mutate` adds a row to an Active Site. When an op handler starts a Job or adds a row, the event counts one step deeper, so a chain of handlers stops at depth 4.

For each new row on `inbox`, run the daemon user’s script on `box`.

```sh
kitshn op subscriptions.create '{"on":"site.submitted","where":{"subject":"inbox"},"runOn":"box","handler":{"kind":"command","run":"~/bin/process-row"}}'
```

### Work on an uploaded file

For each file that a visitor uploads to `inbox`, run a script on `box` with the file.

```sh
kitshn op subscriptions.create '{"on":"site.uploaded","where":{"subject":"inbox"},"runOn":"box","handler":{"kind":"command","run":"~/bin/sort-files \"$KITSHN_FILE\""}}'
```

- `$KITSHN_FILE` is the path of a private copy. Its name is that of the upload, with `_` for every character except `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`. The event has the real name. In a recipe function it is `ctx.file.path`. **Move or copy the file to keep it.** kitshn deletes the copy when the run ends, and each attempt gets a new one.
- The visitor chose the name and the content. Keep the quotes around `$KITSHN_FILE` (`"%KITSHN_FILE%"` on Windows), and check a file before you open or run it.
- **Everybody who may upload to the page can start this command,** also strangers if the page is open to everyone or to anyone who signs in. `concurrency` limits how many run at once. Before you open that to strangers, you read: "Anyone who signs in can start `sort-files` on studio, with a file that they upload."
  - The request of an agent says it on its first screen, whichever setting comes last: the Wire, or uploads that it turns on or opens to `use`. If another handler comes in between, the request ends, and the agent has to ask again.
  - The first deploy of a recipe says it too, whoever may upload: "A file that somebody uploads to this Site can start `sort-files` on studio."
  - The map says it when you add the Wire or turn on uploads yourself, and beside the command under **Events**.
  - The subscriber reads the command, and so does whoever may run commands on each of its machines. Whoever controls the page and sees the machine reads that there is a command, and on which machine. Anybody else reads that an upload starts something that they cannot see.
  - A handler of new rows (`site.submitted`) gets the same warning, by the `create` rule of its collection: "Anyone on the internet can start `print-badge` on studio, with a row that they add." With `view`, everybody who may open the page can add one.
  - A handler that somebody adds later needs no request, because whoever controls the page may add one. Look under **Events**.
- A Wire that is limited to `event:site.uploaded` gives the files too, also from a page where only `control` reads the uploads.
- A photo or video comes without the place where it was taken, unless the Site sets [`keepLocation`](site-examples.md#4-media-gallery-or-drop-box).
- The event carries `uploadId`, `filename`, `contentType` and `sizeBytes`. `"match":{"contentType":"application/pdf"}` in `where` takes only files that the browser of the visitor calls PDF.
- `debounce` keeps only the newest waiting file and **skips the others**. Leave it out to get every file.
- If every machine of `runOn` is offline when a file comes, **its run waits until one is back**, and the Events section says so. `catchUp: false` skips the file instead. The upload stays on the page either way.
- An op handler gets no copy. Its input can name `{event.uploadId}`.
- A page on a machine keeps its files there. Its handler runs on that machine, so `runOn` names it.
- **A command for a whole Room gets no files of a page on a machine,** wherever it runs. Make one handler for each such page: `where.subject` names the page, and `runOn` its machine. kitshn says so where it matters:
  - It refuses a new or changed command for a Room in which no other page takes uploads. If other pages do, it makes the command and answers with a `warning`.
  - It moves a page into such a Room, and the answer has a `warning`. The card of the page and Health say it too, as long as it is so.
  - An upload to such a page gets a run that ends as `dead` with this reason.
- The page must take `uploads`. An import of data emits no event. If the upload is deleted before the run starts, the delivery ends as `dropped`.
- The download counts toward `timeout`.

## Signals from a Compose app

A Compose app tells kitshn that something happened, such as "a new item is in the inbox", with no key and no polling: it POSTs to its own mesh socket, `$KITSHN_MESH_SOCKET` (`/run/kitshn/mesh.sock` in every container, see [proxy cards](proxies.md#call-it-from-a-compose-container)).

```sh
curl --unix-socket "$KITSHN_MESH_SOCKET" http://unix/_kitshn/event \
  -H "content-type: application/json" -d '{"name":"inbox.ready","data":{"items":3}}'
```

kitshn publishes it as `app.event` about the app's card, with `cardId`, `name` and `data`. The socket names the card, so an app never speaks for another card, and a `cardId` in the body is refused.

- `name`: 1 to 64 of `a-z`, `0-9`, `.`, `_` and `-`. `data`: an optional JSON object of at most 4096 characters. Never put a secret in it: every subscriber with `view` on the card reads it.
- The answer is `202` with `deliveries`, the number of subscriptions that took it. `400`, `405`, `413` and `415` refuse a bad request, `429` (with `Retry-After`) a card that sends more than 20 signals at once and more than 1 a minute after that, `503` while kitshn is paused, or when it stays unreachable for 10 seconds. Give the request a longer timeout than that. kitshn keeps no signal to send later: send it again, or let the next one say the same thing. If no answer came back, the error says that kitshn may have the signal already. Then a second one can run your subscriptions twice.
- Only the card's own socket takes a signal. The loopback mesh port (`4783`) never does, because any user of the machine can call it.

Subscribe with `match` on the name. In the recipe of the app, `where.subject` is the app's card:

```ts
import { compose, defineApp, subscribe } from "kitshn";

export default defineApp(
  compose({
    subscriptions: {
      // An op with no machine: run the sync Action of the app each time its inbox is ready.
      sync: subscribe({
        on: "app.event",
        where: { match: { name: "inbox.ready" } },
        run: { op: "action.run", input: { cardId: "groceries", action: "sync", detach: true } },
      }),
    },
  }),
);
```

## In the map

The panel of a card has an Events section: the subscriptions about the card or its Room, what each runs and where, and the deliveries of the card's events with their state (`pending`, `running`, `succeeded`, `failed`, `dead`, `canceled`, `dropped`), attempts and error. An upload also shows the name and size of the file. You can cancel open work. The run of a commit shows the words of its check, and a link to GitHub Actions if it runs there. **Run again** starts a new run of the same commit for whoever controls the card. The subscriber can replay any other failed, dead, canceled or dropped delivery of the current version after its handler stops. You can delete a subscription that you own or whose card you control. Only its subscriber sees a command.

Use `kitshn op deliveries.list` to see earlier versions and retired deliveries for seven days. Each execution lists its attempt, owner, target, times and outcome. A canceled delivery accepts no more work. An execution with state `stopping` still awaits confirmation. When the row budget runs out, kitshn resumes due work at midnight UTC.

## Offline

`offline: true` works for a command on `place.boot`, `place.login` or `place.wake`, with no `secrets`. kitshn sends the machine these subscriptions, which it keeps in `triggers.json`, each until the Wires that give it end. When kitshn does not answer within 30 s of the event, the machine runs the command itself and keeps a record; when it connects again, it reports the run first, so the same subscription does not run twice.

## From the CLI or an agent

```sh
kitshn op subscriptions.create '{"on":"place.wake","where":{"subject":"mac-1"},"runOn":"mac-1","handler":{"kind":"command","run":"say hello"}}'
kitshn op subscriptions.list
kitshn op deliveries.list '{"state":"failed"}'
kitshn op deliveries.replay '{"deliveryId":"<id>"}'
```
