# Where a card runs: place-edge, machines and the LAN

Every workload runs on a place. A place is the Cloudflare edge (`place-edge`, built in) or a machine that joined kitshn.

| Workload | place-edge | A machine |
| --- | --- | --- |
| `site` | Files in R2, served by the kitshn Worker; an Active Site keeps its data in a `SiteDO` | Releases on the disk of the machine, served by its daemon |
| `cf-worker` | Your Worker JS (`cfApp`, with `main`) | No |
| `compose`, `service`, `local-port`, `port` | No | Yes |

A new `site` or `cf-worker` card with no place runs on `place-edge`. `place-edge` is always online. It has no daemon, so it has no stats, no Session and no Jobs of its own.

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

Known limit: an Active Site (`kv`, rows, uploads, live) runs on `place-edge` only. `card.set_place` refuses to move a site that holds data. Copy the data out with `site.export` first.

## A machine on the LAN only: `ingress: "lan"`

By default a machine serves its cards through a Cloudflare Tunnel, behind Access (`ingress: "tunnel"`). On a corporate network or a private VM, turn Cloudflare off for every card of the machine:

```sh
kitshn op place.set_ingress '{"placeId":"<machine>","ingress":"lan"}'
```

Then kitshn makes no DNS record, Tunnel route or Access application for any card of that machine. A card stays on its loopback port or socket. You reach it:

- on the same machine, through the loopback mesh (`http://<card>.kitshn.localhost:4783`, see [the loopback mesh](local-cli.md#reach-your-cards-from-local-tools-kitshn-mesh)),
- from another machine, with `kitshn forward` or a Session.

To open a card to the LAN, give `everyone` a `view` Wire on it and set `lanPort` in its workload. The daemon then listens on that port of every address of the machine (`LAN · Everyone`) and passes each connection to the card. Remove the Wire, and the port closes. `kitshn status` on the machine lists the open LAN ports.

The session host of the machine keeps its Tunnel, so Sessions, `kitshn run` and `kitshn ssh` keep working.
