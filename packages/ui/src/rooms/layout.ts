// The map arrangement of this tab: it follows the server layout, keeps local edits, and saves them a moment after
// the last change (a drag sends one change per pointer move).
import { tilesPatch, type MemberId, type ViewTilesPatch } from "@kitshn/core/client";
import { useEffect, useRef, useState } from "react";
import { EMPTY_LAYOUT, decodeLayout, type Layout } from "./grid.ts";
import { useHold } from "../lib/reload.ts";
import { SaidNo } from "../lib/page-questions.ts";

export const SAVE_DELAY_MS = 400;
/**
 * How long the tab waits for the echo of its last save after the save answered. Limit: an echo that comes later than
 * this snaps the map back to the older server layout until the echo lands. Revisit if slow sockets show that flicker.
 */
export const ECHO_GRACE_MS = 2000;

/** The JSON of a layout as the server gives it back: decoded, with its keys in the decoder's order. */
const keyOf = (layout: Layout) => JSON.stringify(decodeLayout(layout));

/** Hears what became of the tiles that somebody placed: whether kitshn keeps them. */
export type Placed = (kept: boolean) => void;
/** Tiles that wait for their save, with the view through which somebody placed them. */
interface Edit {
  readonly layout: Layout;
  readonly by: MemberId | undefined;
  readonly heard: readonly Placed[];
}
const NOBODY: readonly Placed[] = [];

interface Synced {
  /** The Screen that these tiles belong to. */
  readonly screen: string | null;
  /** The server layout of the last snapshot that this tab saw. */
  readonly server: Layout | null;
  /** The JSON of the last layout that this tab and the server agreed on: adopted or sent. */
  readonly agreed: string | null;
  /** What the save timer accepted and the save effect did not send yet, the first one first. */
  readonly outbox: readonly Edit[];
  /** The tiles that the server has once each save so far arrived. A save sends only what differs from them. */
  readonly base: Layout;
  /** The saves that this tab sent and that did not answer yet. */
  readonly inFlight: number;
  /** The JSON of the last save that this tab sent, until its echo comes or `ECHO_GRACE_MS` after it answered. */
  readonly awaiting: string | null;
  readonly layout: Layout;
  /** A local edit waits for its save. */
  readonly dirty: boolean;
  /** The view of that edit. undefined: a panel of kitshn. */
  readonly by: MemberId | undefined;
  /** Who waits for that edit. */
  readonly heard: readonly Placed[];
  /** Who placed something that needs no save, so they hear it at once. */
  readonly kept: readonly Placed[];
}

const INITIAL: Synced = {
  screen: null,
  server: null,
  agreed: null,
  outbox: [],
  base: EMPTY_LAYOUT,
  inFlight: 0,
  awaiting: null,
  layout: EMPTY_LAYOUT,
  dirty: false,
  by: undefined,
  heard: NOBODY,
  kept: NOBODY,
};

const whyUnsaved = (error: unknown) =>
  error instanceof SaidNo ? error.message : `Could not save the map layout: ${String(error)}`;

/** A local edit or save is under way, so a server layout from this time is older than what the tab shows. */
const busy = (synced: Synced, saves: boolean) =>
  (saves && synced.dirty) || synced.outbox.length > 0 || synced.inFlight > 0 || synced.awaiting !== null;

/** Adopts the last server layout when nothing is under way and it differs from the layout that the tab agreed on. */
function settle(synced: Synced, saves: boolean): Synced {
  const { server } = synced;
  if (server === null || busy(synced, saves)) return synced;
  const json = keyOf(server);
  if (json === synced.agreed) return synced;
  return { ...synced, agreed: json, base: server, layout: server, dirty: false };
}

/**
 * The state after the server layout `server` arrives. The local layout stays while an edit waits for its save, a save
 * waits for its answer, or the tab waits for the echo of its last save: a server layout from that time is older than
 * this tab's edit (a reload that raced the save, or the echo of an earlier save), and adopting it would snap a dragged
 * Room or card back for a frame. `saves: false`: the edits of this tab never save, so a new server layout replaces them.
 * A layout from another tab that lands in that time waits until the saves of this tab end (`settle`). Each save sends only
 * what changed, so two people who arrange different things keep both.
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
 * Another `screen` starts anew with its own tiles, and an edit of the one before goes to that one.
 * `save: null`: the viewer may not place the tiles of this Screen (`screen.arrange`), so local edits stay in this tab.
 */
export function useSyncedLayout(
  server: Layout | null,
  save: ((tiles: ViewTilesPatch, by: MemberId | undefined) => Promise<void>) | null,
  onError: (message: string) => void,
  screen: string | null = null,
) {
  const [synced, setSynced] = useState<Synced>({ ...INITIAL, screen });
  const saves = save !== null;
  // A drag that the server does not have yet.
  useHold(saves && busy(synced, saves));

  if (screen !== synced.screen) setSynced(follow({ ...INITIAL, screen }, server, saves));
  else if (server !== synced.server) setSynced(follow(synced, server, saves));

  const last = useRef({ synced, save, onError });
  useEffect(
    () => () => {
      const { synced: left, save: saveLeft, onError: say } = last.current;
      const edit = left.dirty ? { layout: left.layout, by: left.by } : left.outbox.at(-1);
      const patch = edit && tilesPatch(left.base, edit.layout);
      const waiting = [...left.outbox.flatMap(({ heard }) => heard), ...left.heard];
      const tell = (kept: boolean) => {
        for (const hear of waiting) hear(kept);
      };
      if (!patch || !saveLeft) return tell(!patch);
      saveLeft(patch, edit.by).then(
        () => tell(true),
        (error: unknown) => {
          tell(false);
          say(whyUnsaved(error));
        },
      );
    },
    [screen],
  );
  useEffect(() => void (last.current = { synced, save, onError }));

  // The save timer only accepts the layout that is still current; the effect below sends it.
  useEffect(() => {
    if (!synced.dirty || !saves) return;
    const layout = synced.layout;
    const timer = setTimeout(() => {
      setSynced((current) =>
        current.layout === layout && current.dirty
          ? {
              ...current,
              agreed: keyOf(layout),
              outbox: [...current.outbox, { layout, by: current.by, heard: current.heard }],
              dirty: false,
              heard: NOBODY,
            }
          : current,
      );
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [synced.dirty, synced.layout, saves]);

  useEffect(() => {
    const [edit] = synced.outbox;
    if (edit === undefined || synced.inFlight > 0) return;
    if (save === null) {
      // The viewer lost the right to save after the timer accepted the layout.
      for (const each of synced.outbox) for (const hear of each.heard) hear(false);
      setSynced((current) => settle({ ...current, outbox: [] }, false));
      return;
    }
    const { layout, by, heard } = edit;
    const patch = tilesPatch(synced.base, layout);
    if (patch === null) {
      for (const hear of heard) hear(true);
      setSynced((current) => settle({ ...current, outbox: current.outbox.slice(1) }, true));
      return;
    }
    const json = keyOf(layout);
    /** An answer for the tiles of another Screen changes nothing here. */
    const answered = (next: (current: Synced) => Synced) =>
      setSynced((current) => (current.screen === synced.screen ? next(current) : current));
    setSynced((current) => ({
      ...current,
      outbox: current.outbox.slice(1),
      base: layout,
      inFlight: current.inFlight + 1,
      awaiting: json,
    }));
    save(patch, by)
      .then(() => {
        for (const hear of heard) hear(true);
      })
      .catch((error: unknown) => {
        for (const hear of heard) hear(false);
        // No echo comes for a failed save, and the next one has to send this part too.
        answered((current) => ({
          ...current,
          base: current.server ?? EMPTY_LAYOUT,
          awaiting: current.awaiting === json ? null : current.awaiting,
        }));
        onError(whyUnsaved(error));
      })
      .finally(() => answered((current) => settle({ ...current, inFlight: current.inFlight - 1 }, true)));
  }, [synced.outbox, synced.base, synced.inFlight, synced.screen, save, onError]);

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

  useEffect(() => {
    if (synced.kept.length === 0) return;
    for (const hear of synced.kept) hear(true);
    setSynced((current) => ({
      ...current,
      kept: current.kept.filter((hear) => !synced.kept.includes(hear)),
    }));
  }, [synced.kept]);

  /** `by`: the view through which somebody places the tiles. `heard` gets the answer once kitshn has it. */
  const setLayout = (update: (current: Layout) => Layout, by?: MemberId, heard?: Placed) =>
    setSynced((current) => {
      const next = update(current.layout);
      const more = heard ? [heard] : NOBODY;
      // Without the right to place them for everybody, they stay in this tab, and nothing more comes.
      if (next === current.layout) {
        if (!heard) return current;
        return current.dirty && saves
          ? { ...current, heard: [...current.heard, heard] }
          : { ...current, kept: [...current.kept, heard] };
      }
      if (!saves) return { ...current, layout: next, dirty: true, by, kept: [...current.kept, ...more] };
      // Tiles of a view and tiles of a panel are two saves, because kitshn looks at the shares of the view for its own.
      const apart = current.dirty && current.by !== by;
      const { layout: placed, by: whose, heard: waiting } = current;
      return {
        ...current,
        outbox: apart ? [...current.outbox, { layout: placed, by: whose, heard: waiting }] : current.outbox,
        layout: next,
        dirty: true,
        by,
        heard: apart ? more : [...waiting, ...more],
      };
    });

  return [synced.layout, setLayout] as const;
}
