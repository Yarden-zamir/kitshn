# Check pull requests on your own machines

A `github.pr_synced` subscription runs the checks of each pull request on a set of your machines, reports the result as a GitHub Check Run, and starts a GitHub Actions workflow instead when none of those machines is online. The kitshn repo checks itself this way: see the `ci` subscription of its [`kitshn.recipe.ts`](../../kitshn.recipe.ts), [`scripts/ci-check.sh`](../../scripts/ci-check.sh) and [`.github/workflows/ci-fallback.yml`](../../.github/workflows/ci-fallback.yml).

## How a pull request is checked

| Pull request | Where it runs | Reports |
| --- | --- | --- |
| From a trusted author, a machine of the set online | A function of the recipe, on that machine, in a checkout of the head commit | The function, with `github.set_check_run` |
| From a trusted author, every machine of the set offline | `fallback` (`all-offline`) starts a `workflow_dispatch` workflow with `{event.pr}` and `{event.headSha}` | That workflow, with its own token |
| From an untrusted fork | Nothing of kitshn: the subscription skips it | The `pull_request` trigger of a GitHub workflow |

Put the check commands in one script that the machine and both workflows run, so the three never drift.

An untrusted fork stays on GitHub's own `pull_request` trigger, not on a dispatched workflow. A dispatched workflow runs on the default branch, so code that it runs can write the GitHub Actions cache that `main` reads. A `pull_request` run gets a read-only token, no secrets and a cache of its own, and GitHub asks you to approve the first run of a new contributor.

## The recipe

```ts
ci: subscribe({
  on: "github.pr_synced",
  where: { subject: "<repo card>" },
  runOn: "CI Macs",
  concurrency: { mode: "cancel-previous", key: "pr" }, // a new push stops the run of the older commit
  timeout: "30m",
  run: async (event, ctx) => {
    // 1. kitshn op --as-machine github.set_check_run { status: "in_progress", headSha: event.data.headSha, ... }
    // 2. run the check script in a login shell, with ctx.heartbeat() every 30 s
    // 3. kitshn op --as-machine github.set_check_run { checkRunId, status: "completed", conclusion, text: <log tail> }
    return ack(); // a failed check is a result, not a failed delivery
  },
  fallback: {
    when: "all-offline",
    op: "github.dispatch",
    input: { cardId: "<repo card>", workflow: "ci-fallback.yml", inputs: { pr: "{event.pr}", sha: "{event.headSha}" } },
  },
}),
```

- The function runs inside the kitshn binary of the machine, so `process.execPath` is that binary: `process.execPath op --as-machine <op> --input -` calls an op as the machine.
- The function gets no PATH of your login. Run the script with `zsh -lc` (macOS) or `bash -lc`, so `node`, `pnpm` and `bun` are found.
- The fallback workflow splits in two jobs: one runs the code of the pull request with `contents: read` only, and one with `checks: write` runs no code of it and posts the Check Run from `needs.<job>.result`.

## One-time setup

1. **GitHub App.** In the settings of the kitshn GitHub App, set the webhook URL to `https://<your kitshn host>/join/hooks/github` with a secret and the events Push and Pull requests, and give the App the permissions Checks (write) and Actions (write). Install it on the repo.
2. **Webhook secret.** Give the same secret to the install script as `KITSHN_GITHUB_WEBHOOK_SECRET` and run it again. Without it, kitshn takes no webhook.
3. **Repo card.** Link the repo to the card that the recipe names: `kitshn op github.link_repo '{"cardId":"<repo card>","repo":"<owner>/<name>"}'`. Only one card may hold a repo.
4. **The set.** In the Who panel, make a set named `CI Macs` and add your machines to it.
5. **Wires.** The subscription runs as the Member that deploys the recipe, `repo:<owner>/<name>` for a GitHub Actions deploy. Give it, on each machine of the set, a `control` Wire with `ops: ["exec.run"]`. Give the set `CI Macs`, on the repo card, a `control` Wire with `ops: ["github.set_check_run"]`, so the function can report as the machine.
6. **Tools.** Install what the script needs on each machine, on the PATH of a login shell.
7. **Deploy.** Merge the recipe to `main`. The production deploy creates the subscription; it fails while step 3 is missing.

Check a run with `kitshn op deliveries.list` and in the Events section of the repo card.
