# Circles, shares and resources (kitshn 2)

v3 has no circles and no shares: Rooms, Wires and Members replace them ([architecture.md section 2.1](../v3/architecture.md#21-four-nouns)). These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

## Circles and shares

- **K-206** A level that the resource kind does not have becomes the next lower level of that kind. A circle with the default `control` thus gives a file `view`.
- **K-209** A share can have an end date. At the end date, kitshn removes that circle from the card's membership set as a new revision. An Undo of the expiry restores the membership without the passed end date, so the share stays. Any other Undo that brings back a passed end date keeps it, so the share ends at once.
- **K-212** A card can have an end time, as a timed card. The share ends of K-209 and the card end share one expiry step. At the end time every share of the card ends at once, also before the alarm runs. The alarm then moves the card to the tray in one revision, as the actor who set the time, so that actor's Undo (K-1506) brings it back. The map, `POST /api/cards/<card>/time`, `POST /agent/cards/<card>/time` and `kitshn time` (K-1714) call one service. An agent sets the time only of a card that it manages (K-718). The admin card cannot have an end time. During a pause, an end time cannot move later or go (K-1504).
