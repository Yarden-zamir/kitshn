// What the page holds for the view that is open: the lens, and the commands of the palette and the panels. They belong to
// no view. Each view says what it knows (`knows` in view-contract.ts), and the page says it when a view does not.
import type { Graph, MemberId, ViewAsk, ViewCommand, ViewEntry, ViewState } from "@kitshn/core/client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { liveLens, readLens, writeLens, type BaseLens } from "../rooms/lenses.ts";

/**
 * The lens of this tab, and the lens that a Who pick left: clearing the Member goes back to it, so a pick in the Who
 * panel from another lens is a round trip.
 */
interface LensSlot {
  readonly lens: BaseLens;
  readonly beforeWho: BaseLens | null;
}
type Known = Extract<ViewAsk, { ask: "knows" }>["things"][number];

const WORDS: Readonly<Record<Known, string>> = {
  fit: "Fit",
  arrange: "Arrange Rooms",
  lens: "lenses",
};

/** `say` tells the person why nothing happened. */
export function useViewPage(view: ViewEntry, graph: Graph | null, say: (text: string) => void) {
  const [slot, setSlot] = useState<LensSlot>(() => ({ lens: readLens(), beforeWho: null }));
  const lens = useMemo(() => (graph === null ? slot.lens : liveLens(slot.lens, graph)), [slot.lens, graph]);
  useEffect(() => writeLens(slot.lens), [slot.lens]);
  const setLens = useCallback((next: BaseLens) => setSlot({ lens: next, beforeWho: null }), []);
  /** The Member of the Access lens is the Who highlight: the Who panel, its pill and the lens menu set one state. */
  const highlight = useCallback(
    (value: MemberId | null) =>
      setSlot((before) => {
        if (value !== null)
          return {
            lens: { id: "access", memberId: value },
            beforeWho: before.lens.id === "access" ? before.beforeWho : before.lens,
          };
        if (before.lens.id !== "access") return before;
        return { lens: before.beforeWho ?? { id: "access", memberId: null }, beforeWho: null };
      }),
    [],
  );

  const [known, setKnown] = useState<{ readonly view: string; readonly things: readonly Known[] } | null>(
    null,
  );
  const onKnows = useCallback(
    (things: readonly Known[]) => setKnown({ view: view.id, things: [...things] }),
    [view.id],
  );
  const knows = (thing: Known) => known?.view === view.id && known.things.includes(thing);
  /** Whether the open view does `thing`. If not, it says so. */
  const can = (thing: Known) => {
    if (knows(thing)) return true;
    say(`${view.name} does not know “${WORDS[thing]}”. Choose another view for it.`);
    return false;
  };
  const [command, setCommand] = useState<ViewState["command"]>(null);
  return {
    lens,
    setLens,
    highlight,
    /** The highlighted Member, while the open view shows it. */
    who: knows("lens") && lens.id === "access" ? lens.memberId : null,
    onKnows,
    knows,
    can,
    command,
    run: (run: ViewCommand) => {
      if (can(run)) setCommand((before) => ({ run, turn: (before?.turn ?? 0) + 1 }));
    },
  };
}
export type ViewPageState = ReturnType<typeof useViewPage>;
