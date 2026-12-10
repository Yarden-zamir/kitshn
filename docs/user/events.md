# React to events: `subscribe`

An event is a fact about a card: a machine booted, a person logged in, a service crashed, a commit was pushed. A subscription runs something each time an event of one card, or of every card of a Room, happens. The rules are in [docs/internals/events.md](../internals/events.md).

## Events

| Event | About | Level you need | Fires |
| --- | --- | --- | --- |
| `place.boot` | a machine | `control` | once per boot of the machine |
| `place.login` | a machine | `control` | once per desktop login on the machine |
| `place.wake` | a machine | `control` | when the machine wakes from sleep |
| `service.crashed` | a service card | `view` | when its process ends on its own |
| `job.ended` | any card | `view` | when a Job of the card ends |
| `github.pushed`, `github.pr_synced`, `github.tagged` | a repo card | `view` | from GitHub (coming with the GitHub events) |
| `site.submitted` | an Active Site | `use` | when a visitor adds a row |

You need the event's level on the card, or a Wire that names `event:<type>` (`event:place.login`, `event:place.*`, `event:*`) in its `ops`. A Wire that needs a passkey does not count: a subscription runs with nobody there to prove one.

## What runs

- **A command** on a machine: a shell command line. The event is in `$KITSHN_EVENT_JSON`, with `$KITSHN_DELIVERY_ID`, `$KITSHN_ATTEMPT` and `$KITSHN_CHECKPOINT`. Exit 0 is done; any other exit runs it again later.
- **A function of your recipe** on a machine: `async (event, ctx) => ...` in `kitshn.recipe.ts`. The machine fetches the repo (branches and tags only, so a pull request from a fork never runs) and runs the function with Bun. Return `ack()`, `retry("1m")`, `snooze("10m")` (wait without spending an attempt) or `term("reason")`; returning nothing is `ack()`. Call `ctx.heartbeat(checkpoint)` in long work: it keeps a small JSON checkpoint for the next attempt (`ctx.checkpoint`), and answers `fenced` or `canceled` when you must stop. The repo card must be linked (`github.link_repo`).
- **An op**, with no machine: kitshn runs `{ op, input }` as you. It may not be an op that grants access, edits the map or reads secrets (the same list as an Active Site op button). An op that needs an approval does not run.

A command or a function runs on a machine of `runOn` where you hold `exec.run`. `secrets` names vault cards whose keys it gets as variables, read under your Wires each time it runs and never written to disk.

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
      // A function of this repo, on a machine with Docker, at most one per branch.
      build: subscribe({
        on: "github.pushed",
        where: { subject: "repo-1", match: { ref: "refs/heads/main" } },
        runOn: "place:docker",
        debounce: { key: "ref", period: "30s" },
        secrets: ["registry"],
        run: async (event, ctx) => {
          await ctx.heartbeat({ sha: event.data.sha });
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

`kitshn deploy` (and `kitshn apply`) keeps the subscriptions of the recipe in step, as the Member who deploys: it adds new names, changes changed ones, and removes the names that the recipe no longer holds. Each name is unique in the recipe, and `where.subject` defaults to the card of the app. Times are `30s`, `10m`, `2h` or `1d`.

The policies: `concurrency` (`queue`, `cancel-previous` or `drop`, with `limit` and a payload `key`), `debounce`, `throttle`, `retry: { maxAttempts }` (default 4), `onLost` (what a machine that drops its run does: `wait-for-place`, `retry-elsewhere` or `fail`), `catchUp` (keep one run while every machine is offline), `startTimeout`, `timeout` (how long one run on a machine may take before the machine stops it and runs it again later: default `15m`, at most `1h`) and `notify` (`on-fail`, the default, pushes your devices when a run fails; `always` or `never`).

## Offline

`offline: true` works for a command on `place.boot`, `place.login` or `place.wake`, with no `secrets`. kitshn sends the machine these subscriptions, which it keeps in `triggers.json`, each until the Wires that give it end. When kitshn does not answer within 30 s of the event, the machine runs the command itself and keeps a record; when it connects again, it reports the run first, so the same subscription does not run twice.

## From the CLI or an agent

```sh
kitshn op subscriptions.create '{"on":"place.wake","where":{"subject":"mac-1"},"runOn":"mac-1","handler":{"kind":"command","run":"say hello"}}'
kitshn op subscriptions.list
kitshn op deliveries.list '{"state":"failed"}'
kitshn op deliveries.replay '{"deliveryId":"<id>"}'
```
