# Card Actions: named commands, by hand or on a schedule

An Action is a named command of a card. People and agents run it with one click on the map or with `kitshn do`, and never see or send the command itself. An Action with a `schedule` also runs on that cron, with no one at the keyboard: a nightly backup, an image cleanup or a cache refresh.

## Which cards take Actions

Any card that runs on a machine takes Actions:

- the machine card itself (`place`): its Actions run on the host;
- a `compose-app` card: an Action runs in one of its services, or on the host;
- any other card placed on a machine.

A card on no machine has no Actions. Only an Action of a `compose-app` card names a `service`.

## Define Actions in a recipe

A `compose` app takes `actions`. For a card that the recipe does not deploy, such as a machine, use `cardActions`:

```ts
import { action, cardActions, defineApps } from "kitshn";

export default defineApps({
  nightly: cardActions({
    card: "nas", // the machine card; the default is the app key
    actions: {
      backup: action({
        title: "Back up",
        level: "control",
        run: () => ["restic", "backup", "media"],
        schedule: "0 3 * * *", // every day at 03:00 UTC
        notify: "on-fail",
        cwd: "/srv",
        secrets: ["restic-keys"], // the store card that holds RESTIC_PASSWORD
      }),
      prune: action({ title: "Prune", level: "control", run: () => ["restic", "prune"] }),
    },
  }),
});
```

`kitshn deploy` sends the whole set with `actions.configure`, so an Action that you drop from the recipe leaves the card too.

The fields of `action()`:

| Field | What it does |
| --- | --- |
| `title`, `level` | The button text, and what a caller needs on the card: `use` or `control`. |
| `run` | Returns the argv. Each param becomes `{name}` inside one argument. |
| `params` | Typed params: `param.int`, `param.oneOf` or `param.string`. A scheduled Action takes no params. |
| `service` | The Compose service that runs it (compose apps only). Without it, it runs on the host. |
| `schedule` | A 5-field cron in UTC, such as `0 3 * * *`. |
| `trigger` | What else starts it: `login` (the daemon of its machine starts), `wake` (the machine connects to kitshn again) or `webhook` (a `POST` with the token of `actions.webhook_token`). A triggered Action takes no params. |
| `concurrency` | While its last scheduled or triggered run still runs: `forbid` (default) skips the new run, `replace` stops the last run first. |
| `timeoutMs` | Stops the program after this long, from 1 s to 1 day: TERM, then KILL. |
| `notify` | When a run pushes its caller: `on-fail`, `always` or `never` (default). A scheduled run pushes the Member who defined it. A failed Job always shows in the bell. |
| `cwd` | The folder of a host Action. An Action with a `service` takes no `cwd`. |
| `secrets` | Up to 10 cards whose keys the process gets as variables, secrets and plain values alike. |

## Define Actions without a recipe

Call `actions.configure` with the card and the full set of Actions. Send `null` or `{}` to remove them all.

```sh
kitshn op actions.configure '{
  "cardId": "nas",
  "actions": {
    "backup": {
      "title": "Back up", "level": "control", "run": ["restic", "backup", "media"],
      "schedule": "0 3 * * *", "notify": "on-fail", "cwd": "/srv", "secrets": ["restic-keys"]
    }
  }
}'
```

Who may define Actions:

- The caller needs `control` on the card.
- A host Action runs a command on the machine, so the caller also needs `exec.run` or full `control` on the machine.
- Each card in `secrets` needs `control` with `secrets.read.*`, or full `control`.
- Only a signed-in Member defines Actions: not `everyone`, and not a pull request preview.

kitshn records the change in History. Undo does not bring back earlier Actions: run `actions.configure` again. `card.create` and `card.set_capability` refuse the `actions` capability, and an Active Site button cannot call `actions.*` ops.

## Run an Action

On the map, open the card. The Actions section has one button for each Action that you may run. An Action with params opens a form first.

From a terminal:

```sh
kitshn do nas backup
kitshn do riffle migrate step=14 --detach
```

A manual run checks your own Wires: the level of the Action on the card, and `use` on each of its stores. A Wire can grant one Action only, with `ops: ["action.<name>"]`.

## How a schedule or a trigger runs

- kitshn runs a scheduled Action as a detached Job of the Member who defined it. kitshn writes that Member into the Action as `grantedBy`; a recipe cannot set it.
- Before each run, kitshn checks that this Member still has `control` on the card and the machine and store rights above, with no passkey and no Ask. When the Member loses one, the run is skipped.
- kitshn skips a run when kitshn is paused, the machine is offline, or the previous run is still active and `concurrency` is `forbid`. It does not catch up on missed runs: the next run is the next cron time.
- A `login` Action runs when the daemon of its machine reports a new boot id: a boot, or a login of the user that runs the daemon. A `wake` Action runs each time the machine connects to kitshn again.

To start a `webhook` Action from another service, take its token once. It needs `control` on the card:

```sh
kitshn op actions.webhook_token '{"cardId":"nas","action":"sync"}'
curl -X POST -H "Authorization: Bearer <token>" https://kitshn.example.com/join/hooks/actions/nas/sync
```

The route sits below the public Access path `/join`: the token, not an Access login, proves the caller. kitshn keeps no token. A deploy or a new `actions.configure` keeps it. To end a token that leaked, make a new one with `kitshn op actions.webhook_token '{"cardId":"nas","action":"sync","rotate":true}'`; turning the trigger off and on again, or defining the Actions as another Member, also ends it.

`actions.schedules` lists the schedules and triggers of a card. It needs `view` on the card.

```sh
kitshn op actions.schedules '{"cardId":"nas"}'
```

Each row has `actionName`, `schedule`, `trigger`, `nextRunAt` (null for a trigger only), `lastRunAt`, `lastJobId` and `lastOutcome`. The outcome is `started`, `failed` (the Job did not start), `skipped:paused`, `skipped:unauthorized`, `skipped:offline` or `skipped:running`. A skipped run keeps the `lastRunAt` of the run before it.

On the map, a scheduled Action shows its cron, its next run, its last run, its notify policy, its folder and the names of its stores. The map never shows a store value. The output of each run is under Deploys / Jobs.
