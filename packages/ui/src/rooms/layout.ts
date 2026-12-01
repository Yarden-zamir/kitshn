// The map arrangement of this tab: it follows the server layout, keeps local edits, and saves them a moment after
// the last change (a drag sends one change per pointer move).
import { useEffect, useState } from "react";
import { EMPTY_LAYOUT, type Layout } from "./grid.ts";

export const SAVE_DELAY_MS = 400;

interface Synced {
  /** The server layout of the last snapshot that this tab saw. */
  readonly server: Layout | null;
  /** The JSON of the last layout that this tab and the server agreed on: adopted or sent. */
  readonly agreed: string | null;
  readonly layout: Layout;
  /** A local edit waits for its save. */
  readonly dirty: boolean;
}

/**
 * The layout to draw and its setter. A server layout replaces the local one only when it differs from the last one
 * that this tab adopted or sent, so the echo of its own save (`layout.changed`) and the reload after an op never undo a
 * drag. Limit: the last writer wins between two tabs. Revisit when two owners arrange the map at the same time.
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
    layout: EMPTY_LAYOUT,
    dirty: false,
  });

  if (server !== synced.server) {
    const json = server === null ? null : JSON.stringify(server);
    setSynced(
      server !== null && json !== synced.agreed
        ? { server, agreed: json, layout: server, dirty: false }
        : { ...synced, server },
    );
  }

  useEffect(() => {
    if (!synced.dirty || save === null) return;
    const layout = synced.layout;
    const timer = setTimeout(() => {
      setSynced((current) =>
        current.layout === layout ? { ...current, agreed: JSON.stringify(layout), dirty: false } : current,
      );
      save(layout).catch((error: unknown) => onError(`Could not save the map layout: ${String(error)}`));
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [synced.dirty, synced.layout, save, onError]);

  const setLayout = (update: (current: Layout) => Layout) =>
    setSynced((current) => ({ ...current, layout: update(current.layout), dirty: true }));

  return [synced.layout, setLayout] as const;
}
