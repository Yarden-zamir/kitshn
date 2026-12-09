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

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: the importer (`packages/edge/src/v3/migrate/`), a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

- **K-1505** A move joins the revision of the move or drop that started it, when that revision is of the same items, by the same actor, and at most 2 minutes old. Two minutes covers the nudges after a drop. When a move changes a share, the summary is the net summary of the whole revision, because History is the record of who gave access. The server commit does this, so the map, `/api/apply` and agent tools behave the same. An Organize joins nothing. Known limit: any other revision in between starts a new entry. Revisit when drops and their moves split on a busy map.
- **K-1507** "Undo last change to this card" (or circle) undoes only that item's part of the caller's own newest revision that changed it: `POST /api/undo-item`. The rules of K-1506 hold for the item's part. kitshn refuses it when the rest of the revision depends on the item's part. `GET /api/undo-item` answers with the same rule, so the menu and the undo agree. Only a member with control on the admin card calls it. Agent keys have no undo (K-718).
- **K-1509** Each whole-revision Undo records where it came from: the toast, History, or the HTTP API. The History row of the undo says it, so an Undo that the owner did not mean shows how it came.
