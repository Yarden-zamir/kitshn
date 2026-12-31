import { ASK_HOLD_MS, holdPage } from "./reload.ts";

/** What the person reads when a change that waited is not sent. */
export const REQUEST_DENIED = "Somebody said no to this change, so nothing changed.";
export const REQUEST_TAKEN_BACK = "The request was taken back, so nothing changed.";
export const REQUEST_CLOSED = "The request closed. Check the map before trying again.";

/**
 * The changes that this page sends once somebody approves them, by the id of their request. Each one holds the page.
 * Several signals can report the same answer: an event, a read after a reconnect, a return to the tab. The first one
 * takes the change off the list before it is sent, so no other signal can send it again.
 */
export function waitingChanges<T>() {
  const held = new Map<string, { readonly change: T; readonly release: () => void }>();
  /** Ends a wait, and sends the change with `send`. False when nothing waits for `id` any more. */
  const end = (id: string, send?: (change: T) => Promise<unknown>): boolean => {
    const entry = held.get(id);
    if (entry === undefined) return false;
    held.delete(id);
    // The hold ends with the answer: a reload before it would lose the approved change.
    if (send) void send(entry.change).finally(entry.release);
    else entry.release();
    return true;
  };
  return {
    add(id: string, change: T) {
      end(id);
      held.set(id, { change, release: holdPage(ASK_HOLD_MS) });
    },
    end,
    has: (id: string) => held.has(id),
    entries: () => [...held].map(([id, { change }]) => [id, change] as const),
    clear() {
      for (const id of held.keys()) end(id);
    },
  };
}
