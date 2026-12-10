# Where a card runs: place-edge, machines and the LAN

Every workload runs on a place. A place is the Cloudflare edge (`place-edge`, built in) or a machine that joined kitshn.

| Workload | place-edge | A machine |
| --- | --- | --- |
| `site` | Files in R2, served by the kitshn Worker; an Active Site keeps its data in a `SiteDO` | Releases on the disk of the machine, served by its daemon; an Active Site keeps its data in `site.db` beside them |
| `cf-worker` | Your Worker JS (`cfApp`, with `main`) | No |
| `compose`, `service`, `local-port`, `port` | No | Yes |

A new `site` or `cf-worker` card with no place runs on `place-edge`. `place-edge` is always online. It has no daemon, so it has no stats, no Session and no Jobs of its own. On the map, a `site` card moves between `place-edge` and a machine in its panel ([the card panel](cards.md#places-on-the-map)).

## Which machine a deploy picks: sets and `runsOn`

Machines have no labels. Member sets group them.

- **Deploy machines** is the set of machines that you offer to the apps of repos. A first deploy lands only on a machine of it. Add a machine to it in the Who panel, as to any set. It stays: you cannot delete it.
- **Automated sets** follow what each daemon reports when it connects: `place:os-macos`, `place:os-linux`, `place:os-windows`, `place:arch-arm64`, `place:arch-x86_64`, `place:docker` (`docker info` answers) and `place:gpu` (an NVIDIA GPU, or Apple Silicon). The daemon checks Docker and the GPU again every 10 minutes. A machine reports them about itself, so they only pick machines: they hold no Wire, approve none and sit in no other set. The kernel keeps `all:people`, `all:machines` and `all:repos` from the verified identity of each Member; you may wire those. Nobody edits an automated set. The Who panel lists them in a collapsed Auto sets group, and no picker offers a `place:*` set for a Wire, an approver or a set.
- `runsOn` names Members by id (`place:arch-arm64`, `place:os-linux`, `place:docker`, a machine's card id) or by name in any case: one Member, an ordered list (the first entry with an online machine wins), or `{ allOf: [...] }` for the machines in every Member.

```ts
compose({ runsOn: "Docker" });                                 // any Deploy machine with Docker
compose({ runsOn: ["bigmac", "Macs"] });                       // bigmac, else a machine of the set Macs
compose({ runsOn: { allOf: ["place:docker", "arm64"] } });     // Docker and arm64
```

Your machine labels became sets in place: `deploy` became Deploy machines, a label such as `docker` or `arm64` the automated set of that fact, and every other label (`server`) a set of its own (`label:server`). A list in `runsOn` means "this one, else that one", so write a recipe that needs all of several sets with `{ allOf: [...] }`, such as `{ allOf: ["place:docker", "label:server"] }`. A name that no Member has, or that two Members share, fails the deploy.

## A site on a machine

Make the card on the machine, or move a card there, then deploy it. Each deploy is one release:

```ts
docs: site({ output: "dist", hostname: "docs", spa: true, card: "docs-card" }),
```

```sh
kitshn op card.set_place '{"cardId":"docs-card","placeId":"<machine>"}'
kitshn deploy --app docs
```

- `kitshn deploy` sends the whole folder to the machine over a Session. Nothing passes through R2, and no size cap applies.
- The machine keeps the release in its own folder and switches to it in one step, so a visitor never sees half a release.
- `spa: true` answers `index.html` for a path with no file. `autoindex: true` lists a folder with no `index.html`. `headers` adds headers to each answer, but never `Set-Cookie` or transport headers.
- The machine keeps the last 3 releases. Go back with `kitshn op site.rollback '{"cardId":"docs-card"}'`.

An Active Site works on a machine too: give the `site()` its Active Site fields and deploy, and the daemon serves `/_kitshn/*` from `site.db` on the machine, with uploads in a folder beside it. Each backup of the site takes that data.

Known limits:

- A site on a machine has state, KV, live, collections, queries and uploads. Hooks, op buttons, inbound webhooks, notify and crons run on `place-edge` only, and `kitshn check` refuses them for a `site()` with `runsOn`.
- The data stays where the site runs: `card.set_place` refuses to move a site that holds data. Copy it out first (`site.export` on `place-edge`, a backup on a machine).
- The `site.*` data ops (`kv_get`, `rows_list`, `export`, ...) work on `place-edge` only; a site on a machine is reached through its own `/_kitshn/*` routes.
- On a machine every login is its own person: an identity does not join a person's logins, and a passkey Wire does not count.

## Move an app to a site

A static app that runs as a Worker (`cfApp`) or a Compose app moves to `site()` with one recipe change:

1. Change the app in `kitshn.recipe.ts` to `site({ output: "dist", hostname: ... })`, with the same app key.
2. Merge the change. The deploy of the default branch exits with code 3 and prints an `/ask` link.
3. Approve on `/ask`. The page shows the driver and place before and after, what kitshn retires, what it deletes for good, and the hostnames. Approve it in the card's own Room: the approver picks no other Room and adds no Wires.

kitshn then reruns the workflow, and the deploy:

- keeps the id, Room, Wires, links and keys of the card,
- makes it a site on `place-edge`, or with `runsOn` on the machine that runs its Compose app,
- stops the old Compose project and keeps its volumes, or deletes the old Worker script, its KV namespaces and any Durable Object data of the Worker,
- routes the hostnames to the site, and publishes its files.

The data of a Worker is gone after the move, and Undo cannot bring the Worker back: copy out what you need first. The CLI builds the site before it moves the card, so a failed build leaves the Worker or Compose app running.

When the machine of the Compose app is offline, or kitshn cannot delete the Worker script, the deploy prints what is left to remove. Who may move a card:

- The move needs `control` on the card and on its Room, as a first deploy does, and the op that retires the old app on the card (`cf-app.teardown` or `compose.remove`). A Wire for `deploy.ensure_card` alone does not do. A repo with an `asks` Wire on the Room gets the Ask, and an Owner moves it at once.
- A repo moves only a card that it deployed.
- kitshn refuses the move while a preview card of the app runs: close those pull requests first.
- The pull request that makes the change gets no preview: its deploy skips the app with a note, and its check passes.
- An app with `card` set never moves: its deploy fails with a hint. Remove `card` from the app so that its deploy moves the card.
- kitshn moves no Worker onto a machine, and no Compose app to another machine.

## A machine on the LAN only: `ingress: "lan"`

By default a machine serves its cards through a Cloudflare Tunnel, behind Access (`ingress: "tunnel"`). On a corporate network or a private VM, turn Cloudflare off for every card of the machine:

```sh
kitshn op place.set_ingress '{"placeId":"<machine>","ingress":"lan"}'
```

On the map, the ingress control of the machine card does the same. With `lan`, kitshn makes no DNS record, Tunnel route or Access application for any card of that machine. A card stays on its loopback port or socket. You reach it:

- on the same machine, through the loopback mesh (`http://<card>.kitshn.localhost:4783`, see [the loopback mesh](local-cli.md#reach-your-cards-from-local-tools-kitshn-mesh)),
- from another machine, with `kitshn forward` or a Session.

To open a card to the LAN, give `everyone` a `view` Wire on it and set `lanPort` in its workload. The daemon then listens on that port of every address of the machine and passes each connection to the card. The map shows such a card with a `LAN · Everyone` badge and its port. Remove the Wire, or enter Lockdown, and the port closes. `kitshn status` on the machine lists the open LAN ports.

The session host of the machine keeps its Tunnel, so Sessions, `kitshn run` and `kitshn ssh` keep working.
