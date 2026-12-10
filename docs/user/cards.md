# Cards and their capabilities

A card has no type. It has a name, an icon and notes, and it holds capabilities: a workload that runs (a site, a Compose app, a service, a Worker, a shared port), a place (a machine, or the built-in `place-edge`), a proxy, a repo, a zone, Actions, an Active Site (`data`), or the capability of an external plugin such as T3 Code. The map draws each card from its capabilities. Any card can also hold secrets and values.

## The card panel

Open a card on the map to see its panel. The panel has one section for each capability of the card, so a card shows only what it holds. A section of an external plugin shows the config that the plugin wrote.

## Add or remove a capability

- `+ Add capability` in the panel lists only what the panel can add to the card now: a workload, once per driver that its place runs, and a vault preview policy. A card with no place takes a site or a Worker, which then runs on `place-edge`. A capability that clashes with what the card holds does not show (a machine card takes no workload), nor one with its own op (Actions, a proxy, a repo, Active Site data) or one that kitshn writes (a place, a zone).
- A section has **Remove** when `card.remove_capability` may remove that capability and no other capability of the card needs it. The panel asks first before it removes a capability that Undo cannot restore, such as a workload, and before it removes a preview policy that keeps the keys of the card out of previews.
- Both need `control` on the card, and a Wire that asks makes an Ask, as for any op.
- `card.set_capability` and `card.remove_capability` write a workload, the preview policy of a vault (`values_meta`: whether pull request previews get its keys, per card and per key) and the capability of an external plugin. The keys themselves live in the Secrets & values section, not in `values_meta`, so removing the policy keeps them. Every other capability has its own op, with its own checks, and changes only through it: Actions (`actions.configure`), an Active Site (`site.configure`), a proxy (`proxy.configure`), a machine (`place.set_ingress`; machines group into Member sets, see [places](places.md#which-machine-a-deploy-picks-sets-and-runson)) and a repo (`github.link_repo`). Their sections use that op.
- A workload keeps its driver: to turn a site into a Compose app, remove the workload, then add the new one.

The panel calls the same ops as the CLI, so an agent does the same:

```sh
kitshn op card.set_capability '{"cardId":"<cardId>","capability":"values_meta","config":{"allowInPreviews":false}}'
kitshn op card.remove_capability '{"cardId":"<cardId>","capability":"values_meta"}'
```

## Secrets and values

Every card has a **Secrets & values** section. On a vault (a card with `values_meta`) it is open. On any other card it stays closed until you click **Secrets & values**, so opening a card never lists its keys. Open, it lists the keys that you may read (`secrets.list`): a secret by name only, a plain value with its value. Each key is one or the other, and the add form has a **Secret** switch for a new key. Setting and reading keys needs `control` on the card; a Wire with `ops: ["secrets.read.<KEY>"]` gives one key only. From a terminal, use `kitshn vault` (see [Keep secrets off your disk](local-cli.md#keep-secrets-off-your-disk-kitshn-vault)).

## Places on the map

- `place-edge` is always online. Its card has no machine stats, no shell and no command runner, because no daemon runs there.
- **Change place** in the Workload section moves a workload to another place that runs its driver (`card.set_place`): a `site` moves between `place-edge` and any machine, a Compose app between machines. The panel asks first: the workload stops serving at its old place now, and the new place serves it after its next deploy there. Undo moves it back. A site that holds Active Site data stays where it runs: kitshn refuses to move it either way until its data is copied out and removed.
- A machine card has an ingress control: `Tunnel` (the default, through Cloudflare) or `LAN` (`place.set_ingress`).
- A card on a `LAN` machine that `everyone` can view shows a `LAN · Everyone` badge with its `lanPort` in its panel, and a `LAN` pill on its tile: that port is open to the network of the machine. Lockdown closes it.

[Where a card runs](places.md) explains places, sites on a machine and the LAN.
