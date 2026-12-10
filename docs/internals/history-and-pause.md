# History, Undo and the Pause

Every write is a change, Undo reverses a change, and the Pause closes access at once. This file holds those rules (K-15xx).

## History and Undo

- **K-1502** Every kernel write goes through a Writer, which records the state of each row before the write as the patch of one change. "Undo" makes a new change that puts those rows back. Store values leave no patch.
- **K-1503** kitshn deletes changes older than 90 days and beyond the newest 5,000.
- **K-1506** A later change that touches a row of a change blocks its undo, so an undo never reverts newer work.

## The Pause

- **K-1504** A Pause only lowers access, and Resume undoes it. Rules:
  - `pause` leaves Access as the graph says and takes no new Asks. `lockdown` also closes public cards behind a login, and on machines it closes the ports of public port cards and every LAN door.
  - A read op still runs. An op that only takes access away still runs too, so an operator can close a leaking card: `card.move` to `Private`, `wire.delete` (also of an `everyone` Wire), `member.delete`, and plugin ops with `lowersAccess`. The Worker honours `lowersAccess` only from edge plugins and built-in machine plugins, so an external plugin cannot opt out of the Pause.
  - Every other change is refused. A device invite exchange gets 423 and keeps its code, and a rekey waits for Resume. The daemon update still runs (K-627).
  - Resume needs a fresh passkey: it posts to `/op/passkey`, whose Access application takes a login of at most 10 minutes (K-1723).

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

