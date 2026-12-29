# History, Undo and the Pause

[History](../../packages/edge/src/v3/kernel/history.ts) combines changes, Jobs and Asks. The receipt answers whether kitshn accepted a command. Check the target for external effects.

## Receipts

- **commands/one-commit** A retry can arrive after the first change deleted its own source. Resolve it before planning and again after any asynchronous proof. Write the result in the transaction that consumes approval and changes the graph. Keep only keyed bindings and safe results. See [command recovery](../../packages/edge/test/v3-kernel.test.ts) and [Room organization](../../packages/edge/test/v3-organize.test.ts).
- **recovery/irreversible-purge** Once the kernel claims an expired Site, deletion can be partial. Block Undo through retries even if the target loses its reply. See [Site retention tests](../../packages/edge/test/v3-active-site.test.ts).
- **recovery/deleted-site** SQLite deletes the releases of a Site with its Card. Without the live one, Undo gives back files without their rules. So the [marker of the deleted Site](../../packages/edge/src/v3/kernel/site-retention.ts) keeps that row without its list of files, and Undo writes it back. The marker ends with Undo, and History stays small. Other versions and drafts lose their rows, so the clean-up removes their files, except the version before. See the [tests](../../packages/edge/test/v3-undo-site.test.ts).

[Command receipts](../../packages/edge/src/v3/kernel/commands.ts) distinguish a confirmed result from an accepted dispatch and an unknown outcome. For eligible signed-in commands, the same transaction links up to eight distinct request IDs to a pending Ask. Further IDs get `requestRecovery: "unavailable"` and the Ask link. A dispatch receipt takes precedence over that link. A missing receipt proves no outcome. The daily sweep removes receipts at least seven days old in bounded batches.

## History and Undo

The first History page includes running and failed counts for the visible scope, with `moreRunning` or `moreFailed` where kitshn stopped counting. A page can end early or empty and still have a `next`: older entries can follow (`budget/full-tables`). Set `counts=false` to skip both queries. Later pages always return `counts: null`. Health skips counts. Activity and History keep them. Indexed Undo links and bounded patch reads preserve the same checks for later edits.

A row says what a share was at that time. The change keeps each Wire as it was before, and the next change of the same Wire keeps what this one made of it, so nothing more is stored (`shareOf`). Somebody who was deleted keeps their name in it, from the change that took them, for whoever reads the changes. Anybody else reads "A deleted Member". See the [tests](../../packages/edge/test/v3-history-says.test.ts).

Undo restores eligible graph rows. A compensating operation, such as a new deployment, needs fresh authority. Deploy prior files as a new Site release. To replace withdrawn consent, grant access again. Neither action restores deleted external data.

- **K-1502** Every reversible graph write goes through a Writer, which records the state of each row before the write as the patch of one change. "Undo" makes a new change that puts those rows back. Store values leave no patch.
- **K-1503** kitshn deletes changes older than 90 days and beyond the newest 5,000.
- **history/old-requests** kitshn deletes a request 90 days after somebody made it, as it does with a change, because every list and every call that asks got dearer with each old one. A deleted request does not come back, so it stays while something still reads it: a share that it gave and that still stands, or that Undo can bring back; a release or a move that is not done; the start of a deploy; a page that still waits for its first files; the change of its answer in History; and the answer to the first deploy of an app, because the next one goes by what its approver changed or refused. A request of several people goes 90 days after its end. A week after the end only its page is left. While combined approvals are off, nothing makes that page, so the whole request stays until it goes. Each new reader of old requests belongs into [`stillNeeded`](../../packages/edge/src/v3/kernel/ask-prune.ts) first. Nobody can tell a deleted request from one that never was or that belongs to somebody else, so a link says for how long kitshn keeps them. See the [test](../../packages/edge/test/v3-old-requests.test.ts).
- **K-1506** A later change that touches a row of a change blocks its undo, so an undo never reverts newer work.

## The Pause

- **K-1504** A Pause only lowers access, and Resume undoes it. Rules:
  - `pause` leaves Access as the graph says and takes no new Asks. `lockdown` also closes public cards behind a login, and on machines it closes the ports of public port cards and every LAN door.
  - A read op still runs. An op that only takes access away still runs too, so an operator can close a leaking card: `card.move` to `Private`, `wire.delete` (also of an `everyone` Wire), `member.delete`, `machine.join` with `cutOff`, and plugin ops with `lowersAccess`. The Worker honours `lowersAccess` only from edge plugins and built-in machine plugins, so an external plugin cannot opt out of the Pause.
  - A Pause ends each open request and each unused approval, of one person or of several. While it lasts, the mode says so and nothing of them counts. Resume is the only way out, so its transaction closes them for good (`kernel/pause-end.ts`). The Pause writes none of it, because it has to work at the daily limit too. Closing them at the next look would let the result depend on who opened what.
  - Every other change is refused. A device invite exchange gets 423 and keeps its code, and so does a machine that joins or connects again, also after a cut off during the Pause, if the code needed no approval. A Pause ends a code that somebody approved (K-1706). The daemon update still runs (K-627).
  - Resume needs a fresh passkey: it posts to `/op/passkey`, whose Access application takes a login of at most 10 minutes (K-1723).
