# Card Actions: named commands, by hand or on a schedule

An Action is a named command of a card. People and agents run it with one click on the map or with `kitshn do`, and never see or send the command itself. An Action with a `schedule` also runs on that cron, with no one at the keyboard: a nightly backup, an image cleanup, a cache refresh or a check that an API key still works.

## Which cards take Actions

An Action is one of two kinds:

- A **command** Action (the default) runs a program on the machine of its card: the machine card itself (`place`), a `compose-app` card (in one of its services, or on the host), or any other card placed on a machine. Only an Action of a `compose-app` card names a `service`.
- An **`http`** Action (`kind: "http"`) is an HTTPS call that kitshn makes itself, from the Worker. It needs no machine, so any card takes one: a vault, a proxy, a site, a machine. It also runs on a kitshn with no machines at all.

## Define Actions in a recipe

Both `compose` and `service` apps take `actions`. A supervised service runs host commands in its working directory by default. Each command shares `KITSHN_DATA_DIR` and `KITSHN_LOG_DIR`. Declare the Action’s own `secrets` to read stores. The service environment stays private to its process.

To use another directory, set `cwd` in the Action definition. Callers cannot override the directory.

A queued or running command on a supervised service blocks a second manual run of the same Action. A tick skips an active manual run. With `replace`, a tick can stop an earlier scheduled run and wait for its exit.

For a card that the recipe does not deploy, such as a machine, use `cardActions`:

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
        secrets: ["restic-keys"], // the card that holds RESTIC_PASSWORD
      }),
      prune: action({ title: "Prune", level: "control", run: () => ["restic", "prune"] }),
    },
  }),
});
```

`kitshn deploy` sends the whole set with `actions.configure`, so an Action that you drop from the recipe leaves the card too.

Run the example with `kitshn do nas backup`. Use `kitshn op actions.schedules '{"cardId":"nas"}'` to check the next run, last result and health. A scheduled or triggered Job uses the rights of the Member who defined the Action. A manual Job uses the caller’s rights. A scheduled or triggered Action takes no params. Use `trigger` for `login`, `wake` or `webhook`.

### Command fields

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
| `notify` | When a run pushes a notification: `on-fail`, `always` or `never`. An Action that starts by itself says `on-fail` unless you change it, and [whoever controls its card](actions.md#who-hears-of-a-failure) hears of a failure. `always` also tells the Member who defined it when a run passed. A run by hand says `never` unless you change it, and tells its caller. A failed Job always shows in the bell. |
| `cwd` | The folder of a host Action. An Action with a `service` takes no `cwd`. |
| `secrets` | Up to 10 cards whose keys the process gets as variables, secrets and plain values alike. |
| `hidden` | No button on the card. It still runs by name, and its schedule and Jobs still show. Use it for Actions that only a schedule or a script needs, such as a test of a key. |

## HTTP Actions

An `http` Action calls one HTTPS URL. A run passes when the answer has the expected status and, with `expectJsonPath`, a JSON value at a path. Use it to check that an API key still works, to ping a health endpoint, or to call a webhook of another service on a schedule.

```ts
import { action, cardActions, defineApps } from "kitshn";

export default defineApps({
  keys: cardActions({
    card: "cloudflare-keys", // a vault card: it runs on no machine
    actions: {
      test_token: action({
        kind: "http",
        title: "Test the API token",
        level: "control",
        hidden: true,
        url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
        headers: { authorization: "Bearer {secret:CF_API_TOKEN}" },
        expectJsonPath: { path: "result.status", equals: "active" },
        schedule: "0 */8 * * *", // three times a day
      }),
    },
  }),
});
```

Use `{secret:KEY}` or `{value:KEY}` from this card in headers or a POST body. Keep secrets out of URLs. Only `webhook` can trigger an HTTP Action. Subscribe to `action.failed` and `action.recovered` for health changes.

### HTTP fields

| Field | What it does |
| --- | --- |
| `kind` | `"http"`. |
| `url` | HTTPS on a public name, at most 2048 characters: no IP address, no private name such as `.local`, no port, no user or password, no fragment, and not kitshn itself or a host in its zones. A query is fine. The URL never holds a key and stays plain in the recipe, History, Ask text and map (never put a secret webhook token in the URL; pass credentials in a header with `{secret:KEY}`, or use a machine Action with `secrets`). |
| `method` | `GET` (default), `POST` or `HEAD`. |
| `headers` | Up to 16 headers. `Authorization` is allowed. kitshn refuses hop headers, `host`, `cookie`, `origin`, `referer` and headers that start with `cf-`, `x-kitshn-`, `x-forwarded-`, `proxy-` or `sec-`. |
| `body` | The request body of a `POST`, within the 16 KB `actions` capability config limit (up to 64 KB by the schema). |
| `expectStatus` | One status or a list of statuses that pass. Default: 200 to 299. A redirect fails unless you expect it: kitshn never follows one. |
| `expectJsonPath` | `{ path, equals }`: a dotted path such as `result.status` into the JSON answer, and the string, number or boolean that it must hold. At most 16 parts, and never `__proto__`, `constructor` or `prototype`. |
| `timeoutMs` | 1 to 30 seconds. Default: 15 seconds. |
| `schedule`, `notify`, `concurrency`, `hidden` | As for a command Action. |
| `trigger` | Only `webhook`: an `http` Action runs on no machine, so it has no `login` or `wake`. |

An `http` Action takes no `run`, `service`, `params`, `cwd` or `secrets`, and a command Action takes none of the fields above.

### Keys in headers and the body

`{secret:KEY}` and `{value:KEY}` in a header or the body take a secret or a plain value of the same card at each run. kitshn reads the key as whoever runs the Action and never logs it:

- defining the Action needs `secrets.read.KEY` (or `values.read.KEY`) at `control` on the card, or full `control`;
- a scheduled or webhook run checks that the Member who defined it still holds that read;
- a manual run checks that the caller holds it. A manual run never borrows the rights of the Member who defined the Action.

kitshn reads at most 64 KB of the answer, and never stores it. An error text, a Job summary or the health of the Action never holds a key that the Action sent: kitshn cuts each secret and value of at least 4 characters out first.

Each run is a Job of the card, on `place-edge`. Its summary says how it ended, such as `HTTP 200.` or `HTTP 401, expected 200 to 299.`; it has no other output. A manual run answers at once with that line and an exit code of 0 (passed) or 1 (failed).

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

### Who can define Actions

- The caller needs `control` on the card.
- A host Action runs a command on the machine, so the caller also needs `exec.run` or full `control` on the machine.
- Each card in `secrets` needs `control` with `secrets.read.*`, or full `control`.
- Each `{secret:KEY}` and `{value:KEY}` of an `http` Action needs `secrets.read.KEY` or `values.read.KEY` at `control` on the card.
- Only a signed-in Member defines Actions: not `everyone`, and not a pull request preview.

An Action that runs by itself on the approvals of several people can stop, for example with **End**. The same set once more does not start it again, and neither does a deploy. Send `{"cardId":"nas","again":"backup"}` for that, or press **Ask again** on its card. A call that changes nothing asks nobody.

kitshn records the change in History. Undo does not bring back earlier Actions: run `actions.configure` again. `card.create` and `card.set_capability` refuse the `actions` capability, and an Active Site button cannot call `actions.*` ops.

## Run an Action

On the map, open the card. The Actions section has one button for each Action that you may run, except a `hidden` one. An Action with params opens a form first.

From a terminal:

```sh
kitshn do nas backup
kitshn do riffle migrate step=14 --detach
```

A manual run checks your own Wires: the level of the Action on the card, `control` with `secrets.read.*` on each of its stores, and for an `http` Action the read of each key that it sends. A Wire can grant one Action only, with `ops: ["action.<name>"]`. A hidden Action runs by name like any other.

## Find an Action from TypeScript

Import `kitshn/discovery` in a client with the caller’s current `state.read` result. These helpers run locally. Searching for Groceries never runs a product search or opens an Ask.

```ts
import { choicesFor, describeTarget, findTargets, type VisibleState } from "kitshn/discovery";

function quantityInput(visible: VisibleState) {
  const cards = findTargets(visible, { kind: "card", text: "Groceries" });
  if (!cards.exact) return cards; // Show the matches and let the caller pick an ID.
  const action = describeTarget(visible, { kind: "action", cardId: cards.exact.id, id: "set" });
  const quantity = action?.params.quantity;
  return quantity ? choicesFor(quantity, {}, visible) : null;
}
```

An exact ID takes precedence. A unique name or host can also identify a card. Check `resolution` for `"ambiguous"` or `"none"` before offering suggestions. Use `roomId` or `placeId` to narrow the search. Pass the returned `cursor` with the same query and snapshot for the next page. The default page holds 25 matches, at most 100 with `limit`.

For an Action picker, call `choicesFor({ type: "target", query: { kind: "action" } }, { cardId }, visible)` with the selected card ID. Clear the previous selection when the card changes. Hidden Actions stay out of suggestions. You can describe one by its exact card ID and Action name.

An Action parameter supplies an enum, an integer range or a text pattern and length limit. A visible Action can still require approval or be refused. If you already know the exact inputs, call `action.run` directly. The server checks the current definition and your access on every run.

## How a schedule or a trigger runs

- kitshn runs a scheduled Action as a detached Job of the Member who defined it. kitshn writes that Member into the Action as `grantedBy`; a recipe cannot set it. A later write that leaves an Action as it was keeps its `grantedBy` and webhook token, unless that Member lost access.
- Before each run, kitshn checks that this Member still has `control` on the card and the machine and store rights above, with no passkey and no Ask. When the Member loses one, the run is skipped, and the card offers **Start again**.
- If your share needs your passkey, kitshn asks you for it once when you set the Action up, and each run rests on that. The card says `Runs by itself, with the passkey given on …`. It stops when you lose the share, when somebody changes the Action or presses **End**, and with a Pause. This needs [combined approvals](combined-approvals.md). While they are off, kitshn refuses such an Action, because it would never run.
- An Action that was set up with a passkey before kitshn could keep it never ran by itself. Its card says `Stopped`. Press **Start again** and give your passkey once.
- kitshn skips a run when kitshn is paused, the machine is offline, or the previous run is still active and `concurrency` is `forbid`. It does not catch up on missed runs: the next run is the next cron time. An `http` call cannot be stopped, so `replace` skips it too. A run counts as active from the moment kitshn makes its Job, before the machine confirms the start, so two triggers at once (a tick and a webhook) start one run; `replace` also skips a run while the previous one is already stopping.
- A `login` Action runs when the daemon of its machine reports a new boot id: a boot, or a login of the user that runs the daemon. A `wake` Action runs each time the machine connects to kitshn again.

To start a `webhook` Action from another service, take its token once. It needs `control` on the card:

```sh
kitshn op actions.webhook_token '{"cardId":"nas","action":"sync"}'
curl -X POST -H "Authorization: Bearer <token>" https://kitshn.example.com/join/hooks/actions/nas/sync
```

The route sits below the public Access path `/join`: the token, not an Access login, proves the caller. kitshn keeps no token. A deploy or a new `actions.configure` keeps it. To end a token that leaked, make a new one with `kitshn op actions.webhook_token '{"cardId":"nas","action":"sync","rotate":true}'`; turning the trigger off and on again, or defining the Actions as another Member, also ends it.

`actions.schedules` lists the schedules and triggers of a card. It needs `view` on the card and a login: `everyone` gets no schedules, not even of a public card.

```sh
kitshn op actions.schedules '{"cardId":"nas"}'
```

Each row has `actionName`, `schedule`, `trigger`, `nextRunAt` (null for a trigger only), `lastRunAt`, `lastJobId` and `lastOutcome`. The outcome is `started`, `failed` (the Job did not start), `skipped:paused`, `skipped:unauthorized`, `skipped:ended` (its [approvals](approval-details.md#actions-that-run-by-themselves) ended, which counts as no failure), `skipped:offline`, `skipped:running` or `skipped:unanswered` (the machine did not say whether the run before it started). A skipped run keeps the `lastRunAt` of the run before it. A hidden Action has its row too.

On the map, a scheduled Action shows its cron, its next run, its last run, when it notifies, the method and host of an `http` call, its folder and the names of its stores. The map never shows a store value. The output of each run is under Deploys / Jobs.

## Health: failing and recovered

Each row also keeps the health of its Action: `lastStatus` (`ok`, `failing`, or null before the first run ended), `lastCheckedAt`, `consecutiveFailures` and `lastError`. Every run counts: scheduled, triggered and by hand. A run that was stopped does not.

- A run that passes makes the Action `ok` at once.
- One failure is not enough, so a network blip alerts nobody: the Action becomes `failing` after 2 failures in a row. A `401` or `403` of an `http` Action means that its key is wrong or ended, so it fails at once.
- When an Action becomes `failing`, kitshn publishes `action.failed`.
- When it passes again, kitshn publishes `action.recovered`.
- When an Action is the `testAction` of a key ([key details](cards.md#key-details-expiry-and-tests)), a new production value of that key forgets its failures in a row and runs it once at once, so a rotated key turns `ok` in seconds.

### Who hears of a failure

Each person who controls the card gets a push on their devices when an Action there fails by itself, whoever set it up: "The Action Test the API token on Cloudflare keys is failing". It names the titles only, never the error.

- **When:** a command rings at its first failure, also when its machine lost the run. An `http` Action rings when it becomes `failing`. A run that is skipped because the Member who defined the Action lost access, or that kitshn cannot start, counts as a failure too.
- **How often:** once for each person, and once more after their quiet time if it still fails (6 hours unless they change it in **Settings → Notifications**). Then nothing until a run passed, or somebody changed the Action. Whoever chose **Each time** there hears of each failing run.
- **Who could not hear the first failure** hears at the next one: whoever ended a mute, turned on notifications or got `control` since.
- **A run that its machine never confirmed:** see [below](actions.md#when-a-machine-does-not-confirm-a-start).
- **Before anything fails,** the card says who hears. It also says when nobody would, because nobody who controls it has notifications on a device.
- **For yourself:** press **Mute for me** on the card. To mute it for every card, ignore "Action failing" in Health, or mute Jobs in **Settings → Notifications**.
- **For everybody:** set `notify: "never"` on the Action. The card and Health still show that it fails.
- **Somebody else, or another way:** subscribe to `action.failed`.

Whoever only sees the card gets no push. A failed Job still shows in their bell. A run that somebody starts by hand tells people as any other Job does.

### When a machine does not confirm a start

The connection to a machine can end while a run starts. When the machine is back, it says whether it got that run:

- **It did not:** the run ends as `lost`, because it never ran. That counts as a failure of the Action, unless a trigger such as `wake` starts it anew at once: then that run decides. kitshn starts no other run to catch up.
- **It did:** the run goes on, and the machine reports its end.
- **It cannot say,** because its kitshn is older: no other run starts beside one that may still run. After a minute the next runs say `skipped:unanswered`. They count as failures, so the card and Health show them and people hear of it. You can stop that Job, and the next run starts. It also starts after a change of the Action, or when the `timeoutMs` of the Action is over. kitshn stops the old run first, in case it still goes on. Without any of these, the run counts as lost after one or two days.

### When the one who set it up is gone

The runs go on after an agent ends its work, and stop only when the Member who defined the Action loses access. To take such an Action over, deploy or configure it yourself with a change of it, such as its title. If that Member lost access already, press **Start again** on its card. From then on it runs with your rights.

The health lives outside the card, so a run never changes the card, its History or Undo. On the map, a failing Action shows `Failing · 2 in a row` and its last error; a healthy one shows nothing more.

Subscribe to the events like any other (`control` on the card, or `event:action.failed` in a Wire):

```ts
// In the subscriptions of an app of the recipe: rotate the token when its test starts failing.
rotate: subscribe({
  on: "action.failed",
  where: { subject: "cloudflare-keys", match: { action: "test_token" } },
  run: { op: "action.run", input: { cardId: "cloudflare-keys", action: "rotate_token", detach: true } },
}),
```

`action.failed` carries `action`, `kind` (`command` or `http`), `consecutiveFailures`, `authError` and `error`; `action.recovered` carries `action` and `kind`.
