// The map arrangement of this tab: it follows the server layout, keeps local edits, and saves them a moment after
// the last change (a drag sends one change per pointer move).
import { useEffect, useState } from "react";
import { EMPTY_LAYOUT, decodeLayout, type Layout } from "./grid.ts";

export const SAVE_DELAY_MS = 400;

/** The JSON of a layout as the server gives it back: decoded, with its keys in the decoder's order. */
const keyOf = (layout: Layout) => JSON.stringify(decodeLayout(layout));

interface Synced {
  /** The server layout of the last snapshot that this tab saw. */
  readonly server: Layout | null;
  /** The JSON of the last layout that this tab and the server agreed on: adopted or sent. */
  readonly agreed: string | null;
  /** The JSON of each save that this tab sent and whose echo it did not see yet, oldest first. */
  readonly sent: readonly string[];
  readonly layout: Layout;
  /** A local edit waits for its save. */
  readonly dirty: boolean;
}

/**
 * The state after the server layout `server` arrives. The local layout stays while an edit waits for its save or a
 * save waits for its echo: a server layout from that time is older than this tab's edit (a reload that raced the save,
 * or the echo of an earlier save), and adopting it would snap a dragged Room or card back for a frame. `saves: false`:
 * the edits of this tab never save, so a new server layout replaces them.
 * Limit: a layout from another tab that lands in that time is dropped, and the save of this tab wins. Echoes match by
 * their decoded JSON (`keyOf`). Revisit when two owners arrange the map at the same time.
 */
function follow(synced: Synced, server: Layout | null, saves: boolean): Synced {
  if (server === null) return { ...synced, server };
  const json = keyOf(server);
  const echo = synced.sent.indexOf(json);
  // The server has this save, so it has every earlier save of this tab too.
  if (echo !== -1) return { ...synced, server, sent: synced.sent.slice(echo + 1) };
  if ((saves && synced.dirty) || synced.sent.length > 0 || json === synced.agreed)
    return { ...synced, server };
  return { server, agreed: json, sent: [], layout: server, dirty: false };
}

/**
 * The layout to draw and its setter. A server layout replaces the local one only when it differs from the last one
 * that this tab adopted or sent and no local edit or save is under way (`follow`), so the echo of its own save
 * (`layout.changed`) and the reload after an op never undo a drag.
 * `save: null`: the viewer may not write the layout (only an admin may), so local edits stay in this tab.
 */
export function useSyncedLayout(
  server: Layout | null,
  save: ((layout: Layout) => Promise<void>) | null,
  onError: (message: string) => void,
) {
  const [synced, setSynced] = useState<Synced>({
    server: null,
    agreed: null,
    sent: [],
    layout: EMPTY_LAYOUT,
    dirty: false,
  });

  if (server !== synced.server) setSynced(follow(synced, server, save !== null));

  useEffect(() => {
    if (!synced.dirty || save === null) return;
    const layout = synced.layout;
    const timer = setTimeout(() => {
      const json = keyOf(layout);
      setSynced((current) =>
        current.layout === layout
          ? { ...current, agreed: json, sent: [...current.sent, json], dirty: false }
          : current,
      );
      save(layout).catch((error: unknown) => {
        // No echo comes for a failed save, so the tab follows the server again.
        setSynced((current) => ({ ...current, sent: current.sent.filter((each) => each !== json) }));
        onError(`Could not save the map layout: ${String(error)}`);
      });
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [synced.dirty, synced.layout, save, onError]);

  const setLayout = (update: (current: Layout) => Layout) =>
    setSynced((current) => ({ ...current, layout: update(current.layout), dirty: true }));

  return [synced.layout, setLayout] as const;
}
