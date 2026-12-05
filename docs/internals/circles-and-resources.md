# Circles, shares and resources (kitshn 2)

v3 has no circles and no shares: Rooms, Wires and Members replace them ([architecture.md section 2.1](../v3/architecture.md#21-four-nouns--public-boolean)). These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: the importer (`packages/edge/src/v3/migrate/`), a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

## Circles and shares

- **K-201** A circle has a name, a colour, a default level, members, a match mode, an optional end date, and the flag "needs passkey".
- **K-202** A circle holds actors (K-1778) and rules: an email domain, an IP range, and "everyone". "Everyone" means anyone who can reach the address, with no login.
- **K-204** A card stores its explicit set of circles (`memberships`). Position (`places`) is layout only and never changes access. A card can belong to any combination of circles with no geometric constraint. Migration 50 computes each card's initial set once from its legacy position inside circles so no share changes on upgrade.
- **K-205** A share uses the default level of its circle. One card can override the level for one circle.
- **K-206** A level that the resource kind does not have becomes the next lower level of that kind. A circle with the default `control` thus gives a file `view`.
- **K-209** A share can have an end date. At the end date, kitshn removes that circle from the card's membership set as a new revision. An Undo of the expiry restores the membership without the passed end date, so the share stays. Any other Undo that brings back a passed end date keeps it, so the share ends at once.
- **K-211** The Owner circle and the Everyone circle exist from the start. The owner can rename them, and cannot delete the Owner circle. A delete of another circle runs at once, without a confirm, and Undo restores it (K-1502).
- **K-212** A card can have an end time, as a timed card. The share ends of K-209 and the card end share one expiry step. At the end time every share of the card ends at once, also before the alarm runs. The alarm then moves the card to the tray in one revision, as the actor who set the time, so that actor's Undo (K-1506) brings it back. The map, `POST /api/cards/<card>/time`, `POST /agent/cards/<card>/time` and `kitshn time` (K-1714) call one service. An agent sets the time only of a card that it manages (K-718). The admin card cannot have an end time. During a pause, an end time cannot move later or go (K-1504).

## Resources

- **K-301** Built-in resource kinds and their levels:

  | Kind           | Levels             | What it is                                                  |
  | -------------- | ------------------ | ----------------------------------------------------------- |
  | `kitshn.admin` | control            | kitshn administration (K-104)                               |
  | `machine`      | view, use, control | a machine with a daemon                                     |
  | `site.static`  | view               | a static site on Workers static assets                      |
  | `site.worker`  | view               | a Worker app                                                |
  | `site.compose` | view               | a Compose app on a machine                                  |
  | `site.live`    | view               | a local site of a machine, through its tunnel (K-1104)      |
  | `page`         | view               | an HTML page in the library                                 |
  | `file`         | view               | a file in R2                                                |
  | `repo`         | view               | a repo that has a recipe; its environments are its children |
  | `repo.group`   | view               | the repos of one owner or of a name pattern (K-1733)        |
  | `port`         | view               | ports of a service on a machine (K-2001)                    |
- **K-302** A provider adds kinds through the daemon (K-704). Each kind has an id with the provider prefix (for example `t3.thread`), its levels, and how it is enforced.
