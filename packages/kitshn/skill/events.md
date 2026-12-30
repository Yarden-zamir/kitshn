# React to events: `subscribe`

An event is a fact about a card: a machine booted, a person logged in, a service crashed, a commit was pushed. A subscription runs something each time an event of one card, or of every card of a Room, happens. To build commits, read [Build commits on your machines](commit-builds.md) too. The rules are in [docs/internals/events.md](https://github.com/Yarden-zamir/kitshn/blob/main/docs/internals/events.md).

## Events

| Event | About | Level you need | Fires |
| --- | --- | --- | --- |
| `place.boot` | a machine | `control` | once per boot of the machine |
| `place.login` | a machine | `control` | once per desktop login on the machine |
| `place.wake` | a machine | `control` | when the machine wakes from sleep |
| `service.crashed` | a service card | `view` | when its process ends on its own |
| `job.ended` | any card | `view` | when a Job of the card ends |
| `github.pushed` | an app or a repo card | [`view`](commit-builds.md#what-a-github-event-carries) | when commits are pushed to a branch |
| `github.tagged` | an app or a repo card | [`view`](commit-builds.md#what-a-github-event-carries) | when a tag is pushed |
| `github.pr_synced` | an app or a repo card | [`view`](commit-builds.md#what-a-github-event-carries) | when a pull request is opened, updated or reopened |
| `site.submitted` | an Active Site | `use` | when a row is added |
| `site.uploaded` | an Active Site | `use`, or `control` if only `control` reads the uploads | when a visitor finished an upload ([below](events.md#work-on-an-uploaded-file)) |
| `app.event` | a Compose card | `view` | when its app sends a signal on its own mesh socket ([below](events.md#signals-from-a-compose-app)) |
| `action.failed` | any card | `control` | when an Action that starts on its own starts failing: at once on `401` or `403` of an `http` Action, else after 2 failed runs in a row ([Actions](actions.md#health-failing-and-recovered)) |
| `action.recovered` | any card | `control` | when such an Action passes again |
| `value.expiring` | any card | `control` | when a key with an `expiresAt` enters its warning time, and again with 24 hours left ([key details](cards.md#key-details-expiry-and-tests)) |
| `value.expired` | any card | `control` | when a key reaches its `expiresAt` |

You need the event's level on the card, or a Wire that names `event:<type>` (`event:place.login`, `event:place.*`, `event:*`) in its `ops`. A subscription runs with nobody there. So where your Wire needs a passkey, kitshn asks you for it once, and the runs rest on that request. While [combined approvals](combined-approvals.md) are off, such a Wire does not count. For `value.expiring` and `value.expired` you also need `secrets.list` on the card, or the read of that key (`secrets.read.<KEY>` or `values.read.<KEY>`) with `where.match.key` set to it.

## What runs

- **A command** runs in the daemon user’s home folder, or for a GitHub event [in a checkout of its commit](commit-builds.md). On Unix, `sh -c` expands `~`. Windows uses `cmd.exe`. The event is in `$KITSHN_EVENT_JSON`, with `$KITSHN_DELIVERY_ID`, `$KITSHN_ATTEMPT` and `$KITSHN_CHECKPOINT`.
  - **Each run is a Job** of the card that the event is about, with the name of the subscription. The run of a commit also names the pull request, the tag or the branch, and the short commit, if you may see the commits of the app: its card has a link to the repository, or you control it or see a card of the repository. Read its log on the map or with `kitshn jobs logs`. The map shows no times for these lines, because the machine keeps none. **Copy all** copies only what the program wrote. The keys of `secrets` show as `[secret]`. **Stop** ends the run, and no other machine starts it again.
  - Exit 0 is done. **Exit 75 means "not on this machine"**, for example on battery: the next machine of `runOn` gets it. After any other exit, kitshn runs it again later.
  - A Mac does not fall asleep by itself during a run, and an update of kitshn on the machine waits for its end.
- **A function of your recipe** on a machine: `async (event, ctx) => ...` in `kitshn.recipe.ts`. A GitHub event [builds the commit](commit-builds.md#write-the-build-as-a-function) instead.
  - **The code** is the one of your last deploy from the GitHub repository, not of `kitshn apply`. A push alone changes nothing. If no branch or tag of the repo holds that commit any more, the function stops.
  - **The machine** needs Bun, or Node 24 or later. kitshn finds them on the `PATH` of the daemon and in their usual install folders. For Node, use no Bun APIs and only TypeScript that Node can strip. A machine without them leaves the run to the next one of `runOn`. If none has them, the delivery stops until you install one and replay it.
  - **Return** `ack()` or nothing when it is done, `retry("1m")`, `snooze("10m")` to wait without spending an attempt, or `term("reason")`. Each attempt runs in a separate process. In long work, call `ctx.heartbeat(checkpoint)`: it keeps a small JSON checkpoint for the next attempt (`ctx.checkpoint`), and answers `fenced` or `canceled` when you must stop.
- **An op**, with no machine: kitshn runs `{ op, input }` as you. It may not grant access, edit the map or read secrets, and one that needs an approval does not run. A text of the input may name `{event.<field>}`, which kitshn replaces at each run: `pr`, `headSha`, `sha`, `tag`, `baseRef`, `repoId`, `jobId`, `placeId`, `collection`, `rowId` or `uploadId`. Somebody else can choose these values, so never pass `headSha` into a workflow that holds secrets.

A command or a function runs on a machine of `runOn` where you hold `events.run` with `control`. Whoever holds it writes the command that an event starts, so give it like the right to run commands. `secrets` names cards whose keys it gets as variables, read under your Wires each time it runs and never written to disk. A key that changes how programs start, such as `PATH`, `BASH_ENV` or `NODE_OPTIONS`, stops the run before it starts, and the run names the key. Give such a key another name and set the variable in the command: `NODE_OPTIONS="$MY_NODE_OPTIONS" npm test`. That stops [names that kitshn knows](local-cli.md#keep-secrets-off-your-disk-kitshn-vault). Whoever may write to a store is still trusted with what takes it. `secrets: true` in a recipe means the keys that you set on the app itself.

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

`kitshn deploy` and `kitshn apply` update all subscriptions of the recipe in one change, or none if one of them fails. Each name is unique in the recipe, and `where.subject` defaults to the card of the app. Times are `30s`, `10m`, `2h` or `1d`.

The first three can take a `key`, a field of the event: each value then counts for itself.

| Setting | What it does |
| --- | --- |
| `concurrency` | What a new event does while `limit` runs (default 1) go on: `queue`, `cancel-previous` or `drop`. A `queue` looks past at most 100 waiting runs whose key is busy. `perMachine` says how many runs go on at once [on one machine](events.md#one-run-at-a-time-on-a-machine). |
| `debounce: { period }` | A new event replaces the one that waits, and runs after this time of quiet. |
| `throttle: { limit, period }` | At most `limit` runs start in this time. The rest drop. |
| `retry: { maxAttempts }` | How often it tries. The default is 4. |
| `onLost` | What happens when a machine drops its run: `wait-for-place` (default), `retry-elsewhere` or `fail`. |
| `startTimeout` | A run that no machine started in this time drops. Without it, a run waits as long as it takes, or 5 minutes if a build has a `fallback`. |
| `timeout` | How long one run may take before the machine stops it: `15m` by default, at most `6h`. |
| `catchUp` | What happens while every machine of `runOn` is offline. |
| `notify` | `on-fail`, `always` or `never`. |

**`notify` sends a push when a run ended for good.** If you subscribed yourself, it goes to your devices, and `on-fail` is the default. A subscription that a deploy from GitHub makes stays silent unless the recipe sets `notify`. Then everybody who controls the card gets the push, except whoever muted Jobs. It names the function or command and the card, and never the reason or the log.

**While every machine of `runOn` is offline,** each `site.submitted` and `site.uploaded` waits for a machine, because each one names a row or a file of its own. They run oldest first once a machine is back. `catchUp: false` skips them instead. Every other event is skipped, or keeps one run of the newest event with `catchUp: true`. A build of a commit ends as [not checked](commit-builds.md#the-check-on-the-commit), or [goes to GitHub Actions](commit-builds.md#when-no-machine-can).

**An edit or a deploy loses no event that waits.** It runs with the new settings if they still take it. A run that goes on finishes with its old code after a deploy, and after an edit of `timeout`, `retry` or `notify`. Any other edit ends it, and the Events section says so.

### One run at a time on a machine

A machine runs up to two runs at once, of all your subscriptions together. If a run needs the machine for itself, set `perMachine`:

```ts
concurrency: { mode: "cancel-previous", key: "pr", perMachine: 1 },
startTimeout: "2h",
```

The others wait, or go to another machine of `runOn` that has room. `perMachine` counts all runs of this subscription, whatever their `key`. A run that somebody stopped counts until its machine says that it is gone. The time in this line counts for `startTimeout`.

## New rows and uploads of a Site

kitshn publishes `site.submitted` when a visitor, an inbound webhook or `site.rows_mutate` adds a row. When an op handler adds a row or starts a Job, the event counts one step deeper, so a chain of handlers stops at depth 4. For each new row on `inbox`, run a script on `box`:

```sh
kitshn op subscriptions.create '{"on":"site.submitted","where":{"subject":"inbox"},"runOn":"box","handler":{"kind":"command","run":"~/bin/process-row"}}'
```

### Work on an uploaded file

For each file that a visitor uploads to `inbox`, run a script on `box` with the file:

```sh
kitshn op subscriptions.create '{"on":"site.uploaded","where":{"subject":"inbox"},"runOn":"box","handler":{"kind":"command","run":"~/bin/sort-files \"$KITSHN_FILE\""}}'
```

- `$KITSHN_FILE` is the path of a private copy. Its name is that of the upload, with `_` for every character except `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`. The event has the real name. In a recipe function it is `ctx.file.path`. **Move or copy the file to keep it.** kitshn deletes the copy when the run ends, and each attempt gets a new one.
- The visitor chose the name and the content. Keep the quotes around `$KITSHN_FILE` (`"%KITSHN_FILE%"` on Windows), and check a file before you open or run it.
- **Everybody who may upload to the page, or add a row, can start this command,** also strangers if the page is open to everyone or to anyone who signs in. For a row, the `create` rule of its collection decides who can: with `view`, everybody who may open the page. The map says so before you open that, and so does the request of an agent and the first deploy of a recipe. `concurrency` limits how many run at once. A handler that somebody adds later needs no request, because whoever controls the page may add one. Look under **Events**.
- A Wire that is limited to `event:site.uploaded` gives the files too, also from a page where only `control` reads the uploads.
- A photo or video comes without the place where it was taken, unless the Site sets [`keepLocation`](site-examples.md#4-media-gallery-or-drop-box).
- The event carries `uploadId`, `filename`, `contentType` and `sizeBytes`. `"match":{"contentType":"application/pdf"}` in `where` takes only files that the browser of the visitor calls PDF.
- `debounce` keeps only the newest waiting file and **skips the others**. Leave it out to get every file.
- An op handler gets no copy. Its input can name `{event.uploadId}`.
- The page must take `uploads`. An import of data emits no event. If the upload is deleted before the run starts, the delivery ends as `dropped`. The download counts toward `timeout`.
- **A page on a machine** keeps its files there, so `runOn` names that machine. A command for a whole Room gets no files of such a page. Make one handler for each: `where.subject` names the page. kitshn refuses a command that could never get a file, or answers with a `warning`.

## Signals from a Compose app

A Compose app tells kitshn that something happened, with no key and no polling: it POSTs to its own mesh socket, `$KITSHN_MESH_SOCKET` (`/run/kitshn/mesh.sock` in every container, see [proxy cards](proxies.md#call-it-from-a-compose-container)).

```sh
curl --unix-socket "$KITSHN_MESH_SOCKET" http://unix/_kitshn/event \
  -H "content-type: application/json" -d '{"name":"inbox.ready","data":{"items":3}}'
```

kitshn publishes it as `app.event` about the app's card, with `cardId`, `name` and `data`. The socket names the card, so an app never speaks for another card.

- `name`: 1 to 64 of `a-z`, `0-9`, `.`, `_` and `-`. `data`: an optional JSON object of at most 4096 characters. Never put a secret in it: every subscriber with `view` on the card reads it.
- The answer is `202` with `deliveries`, the number of subscriptions that took it. `429` (with `Retry-After`) means more than 20 signals at once, or more than 1 a minute after that. `503` means that kitshn is paused or stays unreachable for 10 seconds, so give the request a longer timeout. kitshn keeps no signal to send later: send it again. If no answer came back, a second one can run your subscriptions twice.
- Only the card's own socket takes a signal, and never the loopback mesh port (`4783`), because any user of the machine can call it.

Subscribe with `match` on the name:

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

The panel of a card has an Events section: the subscriptions about the card or its Room, what each runs and where, and the deliveries with their state, attempts and error. You can cancel open work. The subscriber can replay a failed, dead, canceled or dropped delivery of the current version. **Run again** builds the same commit once more for whoever controls the card. You can delete a subscription that you own or whose card you control. Only its subscriber sees a command.

`kitshn op deliveries.list` shows earlier versions and retired deliveries for seven days. An execution with state `stopping` still awaits confirmation. When the row budget runs out, kitshn resumes due work at midnight UTC.

## Offline

`offline: true` works for a command on `place.boot`, `place.login` or `place.wake`, with no `secrets`. When kitshn does not answer within 30 s of the event, the machine runs the command itself. When it connects again, it reports the run first, so the same subscription does not run twice. It works until the Wires that give it end.

## From the CLI or an agent

```sh
kitshn op subscriptions.create '{"on":"place.wake","where":{"subject":"mac-1"},"runOn":"mac-1","handler":{"kind":"command","run":"say hello"}}'
kitshn op subscriptions.list
kitshn op deliveries.list '{"state":"failed"}'
kitshn op deliveries.replay '{"deliveryId":"<id>"}'
```
