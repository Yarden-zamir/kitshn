// The places of the map on this page: the last ones that kitshn sent, with the open changes of the person on top. Each
// change holds only what its gesture moved, and the Screen where it began. One goes out at a time, in order.
import { patchTiles, tilesPatch, type MemberId, type ViewTilesPatch } from "@kitshn/core/client";
import { useEffect, useMemo, useReducer, useRef } from "react";
import { EMPTY_LAYOUT, type Layout } from "./grid.ts";
import { useHold } from "../lib/reload.ts";
import { SaidNo } from "../lib/page-questions.ts";

/** A drag sends one change for each pointer move. They are one gesture until the hand rests this long. */
export const SAVE_DELAY_MS = 400;
/** A change that kitshn took stays on top until its places come back, or this long: somebody else can move them first. */
export const ECHO_GRACE_MS = 2000;
/** kitshn did not answer. The next try comes after this time, or with the next places from kitshn. */
export const RETRY_MS = 5000;

/** The write got no answer from kitshn, so nobody refused it. */
export class NoAnswer extends Error {}

/** Hears what became of the tiles that somebody placed: whether kitshn keeps them. */
export type Placed = (kept: boolean) => void;
type Save = (tiles: ViewTilesPatch, by: MemberId | undefined) => Promise<void>;
type Screen = string | null;

interface Change {
  readonly screen: Screen;
  /** The view through which somebody made it. undefined: a panel of kitshn. */
  readonly by: MemberId | undefined;
  readonly save: Save;
  readonly hear: Placed[];
  /** What the person did just before, which stands also when kitshn refuses the place. */
  readonly stands: string[];
  patch: ViewTilesPatch;
  /** `open`: the gesture goes on. `unsure`: no answer came. `taken`: kitshn has it, and its places come next. */
  state: "open" | "waits" | "sent" | "unsure" | "taken";
  /**
   * The places from kitshn when the person went on to a move or an Undo. The next ones are right whatever they say, so
   * they show without this change from their first moment.
   */
  before?: Layout;
  timer?: ReturnType<typeof setTimeout>;
}

const isOver = ({ state, before }: Change, now: Layout) =>
  state === "taken" && before !== undefined && before !== now;

/**
 * The layout to draw and its setter. kitshn alone knows who may place the tiles (`screen.arrange`), so each change goes
 * there. A refused one leaves the list, so its tiles go back, and `onError` says why. One without an answer stays and
 * goes out again.
 */
export function useSyncedLayout(
  server: Layout | null,
  save: Save,
  onError: (message: string) => void,
  screen: Screen = null,
) {
  const [version, draw] = useReducer((count: number) => count + 1, 0);
  const changes = useRef<Change[]>([]);
  /** The last places of each Screen: a card can land after somebody went to another one. */
  const places = useRef(new Map<Screen, Layout>());
  const say = useRef(onError);
  /** The person knows that kitshn does not answer. */
  const silent = useRef(false);

  const onTop = (of: Screen, base: Layout, until?: Change) =>
    changes.current.reduce(
      (tiles, change) =>
        change.screen === of && change !== until && !isOver(change, base)
          ? patchTiles(tiles, change.patch)
          : tiles,
      base,
    );
  const layout = useMemo(() => onTop(screen, server ?? EMPTY_LAYOUT), [version, server, screen]);
  // A reload would lose what kitshn does not have yet.
  useHold(changes.current.some(({ state }) => state !== "taken"));

  /** Who waits until kitshn has these places, or does not answer. */
  const waiting = useRef<{ readonly places: readonly Change[]; readonly go: () => void }[]>([]);
  const heard = () => {
    waiting.current = waiting.current.filter(({ places, go }) => {
      const states = places.flatMap((each) => (changes.current.includes(each) ? [each.state] : []));
      if (!states.includes("unsure") && states.some((state) => state !== "taken")) return true;
      go();
      return false;
    });
  };
  const leave = (change: Change) => {
    clearTimeout(change.timer);
    changes.current = changes.current.filter((each) => each !== change);
    heard();
    draw();
  };
  const send = () => {
    const change = changes.current.find(({ state }) => state !== "taken");
    if (change?.state !== "waits" && change?.state !== "unsure") return;
    clearTimeout(change.timer);
    change.state = "sent";
    // Once the places of kitshn showed it, it is done, and its answer says nothing new.
    const done = () => !changes.current.includes(change);
    change.save(change.patch, change.by).then(
      () => {
        silent.current = false;
        if (done()) return;
        change.state = "taken";
        change.timer = setTimeout(leave, ECHO_GRACE_MS, change);
        for (const hear of change.hear) hear(true);
        send();
        heard();
      },
      (error: unknown) => {
        if (done()) return;
        if (error instanceof NoAnswer) {
          change.state = "unsure";
          if (!silent.current)
            say.current("Not saved yet: kitshn does not answer. This page tries again by itself.");
          silent.current = true;
          change.timer = setTimeout(send, RETRY_MS);
          heard();
          return;
        }
        leave(change);
        for (const hear of change.hear) hear(false);
        const why = error instanceof Error ? error.message : String(error);
        const stands = change.stands.length > 0 ? change.stands : ["The tiles are back where they were."];
        say.current(error instanceof SaidNo ? why : [...stands, why].join(" "));
        send();
      },
    );
  };
  const rest = (change: Change) => {
    clearTimeout(change.timer);
    change.state = "waits";
    send();
  };

  useEffect(() => void (say.current = onError));
  useEffect(() => {
    if (server === null) return;
    places.current.set(screen, server);
    const here = changes.current.filter((change) => change.screen === screen);
    const had = here.findLastIndex(
      ({ state, patch }) =>
        state !== "open" && state !== "waits" && tilesPatch(server, patchTiles(server, patch)) === null,
    );
    if (had >= 0) silent.current = false;
    for (const change of here) if (isOver(change, server)) leave(change);
    // They went out in order, so kitshn has each one before the last that it shows.
    for (const change of here.slice(0, had + 1)) {
      leave(change);
      if (change.state !== "taken") for (const hear of change.hear) hear(true);
    }
    send();
  }, [server, screen]);
  useEffect(() => () => changes.current.filter(({ state }) => state === "open").forEach(rest), []);

  /**
   * `by`: the view through which somebody places the tiles. `hear` gets the answer once kitshn has it. `stands`: what
   * they did just before, for the message if kitshn refuses the place.
   */
  const setLayout = (update: (current: Layout) => Layout, by?: MemberId, hear?: Placed, stands?: string) => {
    const base = places.current.get(screen) ?? EMPTY_LAYOUT;
    const next = update(onTop(screen, base));
    const last = changes.current.findLast((each) => each.screen === screen);
    // kitshn looks at the shares of a view for its own tiles, so they never go out with those of somebody else.
    const going = last?.state === "open" && last.by === by ? last : undefined;
    const patch = tilesPatch(onTop(screen, base, going), next);
    if (patch === null && !going && last && last.state !== "taken") {
      // The same places again: what becomes of them is not known yet.
      if (hear) last.hear.push(hear);
      return;
    }
    const change: Change = going ?? { screen, by, save, hear: [], stands: [], patch: {}, state: "open" };
    if (hear) change.hear.push(hear);
    if (stands) change.stands.push(stands);
    if (patch === null) {
      // Nothing moved, or all of it is back where the gesture began.
      if (going) leave(going);
      for (const each of change.hear) each(true);
      return;
    }
    change.patch = patch;
    if (!going) changes.current = [...changes.current, change];
    clearTimeout(change.timer);
    change.timer = setTimeout(rest, SAVE_DELAY_MS, change);
    draw();
  };

  /**
   * Sends the places that wait. A move keeps the place that kitshn has, and Undo brings that one back, so both go out
   * after them. undefined: none waits. It waits no longer than `ECHO_GRACE_MS`, because a question can stand open for a place.
   */
  const settle = (): Promise<void> | undefined => {
    // What somebody places while this waits goes out after the move, so it shows until kitshn has it.
    const first = changes.current;
    const end = () => {
      for (const change of first) change.before = places.current.get(change.screen) ?? EMPTY_LAYOUT;
    };
    for (const change of changes.current.filter(({ state }) => state === "open")) rest(change);
    if (changes.current.every(({ state }) => state === "taken")) {
      end();
      return undefined;
    }
    return new Promise<void>((resolve) => {
      const late = setTimeout(resolve, ECHO_GRACE_MS);
      waiting.current.push({ places: first, go: () => (clearTimeout(late), resolve()) });
      heard();
    }).then(end);
  };

  return [layout, setLayout, settle] as const;
}
