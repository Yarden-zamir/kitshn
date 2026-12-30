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
/** Who waits for the answer about their tiles, and what they did just before that stands also without it. */
interface Waits {
  readonly hear: Placed | undefined;
  readonly stands: string | undefined;
}
/** Tiles that wait for their save, with the view through which somebody placed them. */
interface Edit {
  readonly layout: Layout;
  readonly by: MemberId | undefined;
  readonly waits: readonly Waits[];
}
const NOBODY: readonly Waits[] = [];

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
  readonly waits: readonly Waits[];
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
  waits: NOBODY,
};

/** Why the tiles went back, after what stands all the same. */
const whyUnsaved = (error: unknown, waits: readonly Waits[]) => {
  const why = error instanceof Error ? error.message : String(error);
  if (error instanceof SaidNo) return why;
  const stands = waits.flatMap((each) => each.stands ?? []);
  return [...(stands.length > 0 ? stands : ["The tiles are back where they were."]), why].join(" ");
};
const tell = (waits: readonly Waits[], kept: boolean) => {
  for (const { hear } of waits) hear?.(kept);
};

/** A local edit or save is under way, so a server layout from this time is older than what the tab shows. */
const busy = (synced: Synced) =>
  synced.dirty || synced.outbox.length > 0 || synced.inFlight > 0 || synced.awaiting !== null;

/** Adopts the last server layout when nothing is under way and it differs from the layout that the tab agreed on. */
function settle(synced: Synced): Synced {
  const { server } = synced;
  if (server === null || busy(synced)) return synced;
  const json = keyOf(server);
  if (json === synced.agreed) return synced;
  return { ...synced, agreed: json, base: server, layout: server, dirty: false };
}

/**
 * The state after the server layout `server` arrives. The local layout stays while an edit waits for its save, a save
 * waits for its answer, or the tab waits for the echo of its last save: a server layout from that time is older than
 * this tab's edit (a reload that raced the save, or the echo of an earlier save), and adopting it would snap a dragged
 * Room or card back for a frame. A layout from another tab that lands in that time waits until the saves of this tab end (`settle`). Each save sends only
 * what changed, so two people who arrange different things keep both.
 */
function follow(synced: Synced, server: Layout | null): Synced {
  if (server === null) return { ...synced, server };
  // The echo of the last save: the server has every earlier save of this tab too.
  const echo = synced.awaiting !== null && keyOf(server) === synced.awaiting;
  return settle({ ...synced, server, awaiting: echo ? null : synced.awaiting });
}

/**
 * The layout to draw and its setter. A server layout replaces the local one only when it differs from the last one
 * that this tab adopted or sent and no local edit or save is under way (`follow`), so the echo of its own save
 * (`layout.changed`) and the reload after an op never undo a drag. A save that never echoes (another tab saved after
 * it, or the socket reconnected past it) holds the server layout back for `ECHO_GRACE_MS` at most.
 * Another `screen` starts anew with its own tiles, and an edit of the one before goes to that one.
 * Each edit goes to the server, which alone knows who may place the tiles (`screen.arrange`). If it refuses, they go
 * back and `onError` says why.
 */
export function useSyncedLayout(
  server: Layout | null,
  save: (tiles: ViewTilesPatch, by: MemberId | undefined) => Promise<void>,
  onError: (message: string) => void,
  screen: string | null = null,
) {
  const [synced, setSynced] = useState<Synced>({ ...INITIAL, screen });
  // A drag that the server does not have yet.
  useHold(busy(synced));

  if (screen !== synced.screen) setSynced(follow({ ...INITIAL, screen }, server));
  else if (server !== synced.server) setSynced(follow(synced, server));

  const last = useRef({ synced, save, onError });
  useEffect(
    () => () => {
      const { synced: left, save: saveLeft, onError: say } = last.current;
      const edit = left.dirty ? { layout: left.layout, by: left.by } : left.outbox.at(-1);
      const patch = edit && tilesPatch(left.base, edit.layout);
      const waits = [...left.outbox.flatMap((each) => each.waits), ...left.waits];
      if (!patch) return tell(waits, true);
      saveLeft(patch, edit.by).then(
        () => tell(waits, true),
        (error: unknown) => {
          tell(waits, false);
          say(whyUnsaved(error, waits));
        },
      );
    },
    [screen],
  );
  useEffect(() => void (last.current = { synced, save, onError }));

  // The save timer only accepts the layout that is still current; the effect below sends it.
  useEffect(() => {
    if (!synced.dirty) return;
    const layout = synced.layout;
    const timer = setTimeout(() => {
      setSynced((current) =>
        current.layout === layout && current.dirty
          ? {
              ...current,
              agreed: keyOf(layout),
              outbox: [...current.outbox, { layout, by: current.by, waits: current.waits }],
              dirty: false,
              waits: NOBODY,
            }
          : current,
      );
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [synced.dirty, synced.layout]);

  useEffect(() => {
    const [edit] = synced.outbox;
    if (edit === undefined || synced.inFlight > 0) return;
    const { layout, by, waits } = edit;
    const patch = tilesPatch(synced.base, layout);
    if (patch === null) {
      tell(waits, true);
      setSynced((current) => settle({ ...current, outbox: current.outbox.slice(1) }));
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
      .then(() => tell(waits, true))
      .catch((error: unknown) => {
        tell(waits, false);
        // No echo comes for a failed save, and the next one has to send this part too.
        answered((current) => ({
          ...current,
          base: current.server ?? EMPTY_LAYOUT,
          awaiting: current.awaiting === json ? null : current.awaiting,
        }));
        onError(whyUnsaved(error, waits));
      })
      .finally(() => answered((current) => settle({ ...current, inFlight: current.inFlight - 1 })));
  }, [synced.outbox, synced.base, synced.inFlight, synced.screen, save, onError]);

  // The last save answered but its echo did not come: stop waiting after a short grace.
  const waitsForEcho = synced.inFlight === 0 && synced.awaiting !== null;
  useEffect(() => {
    if (!waitsForEcho) return;
    const timer = setTimeout(
      () => setSynced((current) => settle({ ...current, awaiting: null })),
      ECHO_GRACE_MS,
    );
    return () => clearTimeout(timer);
  }, [waitsForEcho]);

  /**
   * `by`: the view through which somebody places the tiles. `hear` gets the answer once kitshn has it. `stands`: what
   * they did just before, for the message if kitshn refuses the place.
   */
  const setLayout = (update: (current: Layout) => Layout, by?: MemberId, hear?: Placed, stands?: string) =>
    setSynced((current) => {
      const next = update(current.layout);
      if (next === current.layout && !hear) return current;
      const more: readonly Waits[] = hear || stands ? [{ hear, stands }] : NOBODY;
      // Tiles of a view and tiles of a panel are two saves, because kitshn looks at the shares of the view for its own.
      const apart = current.dirty && current.by !== by;
      const { layout: placed, by: whose, waits: waiting } = current;
      return {
        ...current,
        outbox: apart ? [...current.outbox, { layout: placed, by: whose, waits: waiting }] : current.outbox,
        layout: next,
        dirty: true,
        by,
        waits: apart ? more : [...waiting, ...more],
      };
    });

  return [synced.layout, setLayout] as const;
}
