// The map arrangement of this tab: it follows the server layout, keeps local edits, and saves them a moment after
// the last change (a drag sends one change per pointer move).
import { useEffect, useState } from "react";
import { EMPTY_LAYOUT, decodeLayout, type Layout } from "./grid.ts";
import { useHold } from "../lib/reload.ts";

export const SAVE_DELAY_MS = 400;
/**
 * How long the tab waits for the echo of its last save after the save answered. Limit: an echo that comes later than
 * this snaps the map back to the older server layout until the echo lands. Revisit if slow sockets show that flicker.
 */
export const ECHO_GRACE_MS = 2000;

/** The JSON of a layout as the server gives it back: decoded, with its keys in the decoder's order. */
const keyOf = (layout: Layout) => JSON.stringify(decodeLayout(layout));

interface Synced {
  /** The server layout of the last snapshot that this tab saw. */
  readonly server: Layout | null;
  /** The JSON of the last layout that this tab and the server agreed on: adopted or sent. */
  readonly agreed: string | null;
  /** A layout that the save timer accepted and that the save effect did not send yet. */
  readonly outbox: Layout | null;
  /** The saves that this tab sent and that did not answer yet. */
  readonly inFlight: number;
  /** The JSON of the last save that this tab sent, until its echo comes or `ECHO_GRACE_MS` after it answered. */
  readonly awaiting: string | null;
  readonly layout: Layout;
  /** A local edit waits for its save. */
  readonly dirty: boolean;
}

const INITIAL: Synced = {
  server: null,
  agreed: null,
  outbox: null,
  inFlight: 0,
  awaiting: null,
  layout: EMPTY_LAYOUT,
  dirty: false,
};

/** A local edit or save is under way, so a server layout from this time is older than what the tab shows. */
const busy = (synced: Synced, saves: boolean) =>
  (saves && synced.dirty) || synced.outbox !== null || synced.inFlight > 0 || synced.awaiting !== null;

/** Adopts the last server layout when nothing is under way and it differs from the layout that the tab agreed on. */
function settle(synced: Synced, saves: boolean): Synced {
  const { server } = synced;
  if (server === null || busy(synced, saves)) return synced;
  const json = keyOf(server);
  if (json === synced.agreed) return synced;
  return { ...synced, agreed: json, layout: server, dirty: false };
}

/**
 * The state after the server layout `server` arrives. The local layout stays while an edit waits for its save, a save
 * waits for its answer, or the tab waits for the echo of its last save: a server layout from that time is older than
 * this tab's edit (a reload that raced the save, or the echo of an earlier save), and adopting it would snap a dragged
 * Room or card back for a frame. `saves: false`: the edits of this tab never save, so a new server layout replaces them.
 * Limit: a layout from another tab that lands in that time waits until the saves of this tab end (`settle`), and the
 * last save on the server wins. Revisit when two owners arrange the map at the same time.
 */
function follow(synced: Synced, server: Layout | null, saves: boolean): Synced {
  if (server === null) return { ...synced, server };
  // The echo of the last save: the server has every earlier save of this tab too.
  const echo = synced.awaiting !== null && keyOf(server) === synced.awaiting;
  return settle({ ...synced, server, awaiting: echo ? null : synced.awaiting }, saves);
}

/**
 * The layout to draw and its setter. A server layout replaces the local one only when it differs from the last one
 * that this tab adopted or sent and no local edit or save is under way (`follow`), so the echo of its own save
 * (`layout.changed`) and the reload after an op never undo a drag. A save that never echoes (another tab saved after
 * it, or the socket reconnected past it) holds the server layout back for `ECHO_GRACE_MS` at most.
 * `save: null`: the viewer may not write the layout (only an admin may), so local edits stay in this tab.
 */
export function useSyncedLayout(
  server: Layout | null,
  save: ((layout: Layout) => Promise<void>) | null,
  onError: (message: string) => void,
) {
  const [synced, setSynced] = useState<Synced>(INITIAL);
  const saves = save !== null;
  // A drag that the server does not have yet.
  useHold(saves && busy(synced, saves));

  if (server !== synced.server) setSynced(follow(synced, server, saves));

  // The save timer only accepts the layout that is still current; the effect below sends it.
  useEffect(() => {
    if (!synced.dirty || !saves) return;
    const layout = synced.layout;
    const timer = setTimeout(() => {
      setSynced((current) =>
        current.layout === layout && current.dirty
          ? { ...current, agreed: keyOf(layout), outbox: layout, dirty: false }
          : current,
      );
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [synced.dirty, synced.layout, saves]);

  useEffect(() => {
    const layout = synced.outbox;
    if (layout === null || synced.inFlight > 0) return;
    if (save === null) {
      // The viewer lost the right to save after the timer accepted the layout.
      setSynced((current) => settle({ ...current, outbox: null }, false));
      return;
    }
    const json = keyOf(layout);
    setSynced((current) => ({ ...current, outbox: null, inFlight: current.inFlight + 1, awaiting: json }));
    save(layout)
      .catch((error: unknown) => {
        // No echo comes for a failed save.
        setSynced((current) => (current.awaiting === json ? { ...current, awaiting: null } : current));
        onError(`Could not save the map layout: ${String(error)}`);
      })
      .finally(() => setSynced((current) => settle({ ...current, inFlight: current.inFlight - 1 }, true)));
  }, [synced.outbox, synced.inFlight, save, onError]);

  // The last save answered but its echo did not come: stop waiting after a short grace.
  const waitsForEcho = synced.inFlight === 0 && synced.awaiting !== null;
  useEffect(() => {
    if (!waitsForEcho) return;
    const timer = setTimeout(
      () => setSynced((current) => settle({ ...current, awaiting: null }, saves)),
      ECHO_GRACE_MS,
    );
    return () => clearTimeout(timer);
  }, [waitsForEcho, saves]);

  const setLayout = (update: (current: Layout) => Layout) =>
    setSynced((current) => {
      const next = update(current.layout);
      return next === current.layout ? current : { ...current, layout: next, dirty: true };
    });

  return [synced.layout, setLayout] as const;
}
