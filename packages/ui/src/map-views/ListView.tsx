// The List: every Room with its cards, under each other on a phone and side by side where there is room. It draws the
// state of the contract and asks the frame for everything else, so it imports nothing of the Map.
import type {
  CardId,
  RoomId,
  ViewAsk,
  ViewCard,
  ViewHealth,
  ViewIcon,
  ViewPage,
  ViewPending,
  ViewProps,
  ViewRoom,
  ViewSpot,
} from "@kitshn/core/client";
import {
  memo,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { plural } from "../lib/format.ts";
import { readPlace, writePlace } from "../lib/place.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { MoveSticker } from "../primitives/MoveSticker.tsx";
import { ProblemSign } from "../primitives/ProblemSign.tsx";
import { glyph, ImageMark } from "../rooms/CardMark.tsx";
import { CardPreview } from "../rooms/CardPreview.tsx";
import { useListDrag, type Lift } from "./list-drag.ts";
import { useAsk } from "./view.ts";
import "./list.css";

const PLACE = "list";
const LONG_PRESS_MS = 450;
const LATE_CLICK_MS = 350;
/** A finger that moves this far scrolls, and presses nothing. */
const TOUCH_SLOP = 8;
/** A Room with more cards than this shows the first few, so no Room pushes all others away. */
const LONG_ROOM = 12;
const FIRST_CARDS = 8;
const NO_CARDS: readonly ViewCard[] = [];
const NOT_COVERED = { bottom: 0 } as const;
/** How far from the arrow of a Room a press still counts for it: half of what a finger needs. */
const ARROW_REACH = 22;
const ROOM_COLORS = ["--info", "--green", "--violet", "--pink", "--warning", "--coral"] as const;
const HEALTH_WORD: Readonly<Record<ViewHealth, string>> = {
  ok: "well",
  attention: "can wait",
  problem: "fix now",
  off: "stopped",
  unknown: "",
};

const LAN_WORDS = "only in the network of its machine";

const colorOf = (room: ViewRoom): CSSProperties =>
  room.color === null ? {} : ({ "--rc": `var(${ROOM_COLORS[room.color]})` } as CSSProperties);
/** Not a Room, Folder or card that this tab makes just now: nobody can open or move that one yet. */
const exists = (id: string) => !id.startsWith("pending:");

interface Kept {
  readonly folded: ReadonlySet<string>;
  /** Folders start folded, so these are the open ones. */
  readonly opened: ReadonlySet<string>;
  /** The long Rooms that show all their cards. */
  readonly full: ReadonlySet<string>;
}
/** What this device remembers of the List. */
function readKept(): Kept & { readonly top: number; readonly left: number } {
  const kept = readPlace(PLACE);
  const ids = (value: unknown) =>
    new Set(Array.isArray(value) ? value.filter((each) => typeof each === "string") : []);
  const px = (value: unknown) => (typeof value === "number" && value >= 0 ? value : 0);
  return {
    folded: ids(kept["folded"]),
    opened: ids(kept["opened"]),
    full: ids(kept["full"]),
    top: px(kept["top"]),
    left: px(kept["left"]),
  };
}
const toggled = <T,>(set: ReadonlySet<T>, value: T): ReadonlySet<T> => {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
};
const including = <T,>(set: ReadonlySet<T>, value: T): ReadonlySet<T> =>
  set.has(value) ? set : new Set([...set, value]);
const excluding = <T,>(set: ReadonlySet<T>, value: T): ReadonlySet<T> =>
  set.has(value) ? new Set([...set].filter((each) => each !== value)) : set;

/** Scrolls `inner` into the part of its scrollers that shows. Never the page: that pushes the topbar off a phone. */
function reveal(inner: HTMLElement, root: HTMLElement, covered: { readonly bottom: number }, center = false) {
  const head = inner.closest(".list-section")?.querySelector<HTMLElement>(".list-head");
  for (let box = inner.parentElement; box !== null && root.contains(box); box = box.parentElement) {
    const style = getComputedStyle(box);
    const at = inner.getBoundingClientRect();
    const view = box.getBoundingClientRect();
    if (
      box.scrollHeight > box.clientHeight &&
      style.overflowY !== "visible" &&
      style.overflowY !== "hidden"
    ) {
      // The title of the Room stays on top of its cards, and the room for a panel is no place to show one.
      const top = view.top + (box === root && head && !head.contains(inner) ? head.offsetHeight : 0) + 6;
      const bottom = view.bottom - (box === root ? covered.bottom : 0) - 6;
      // A sheet can leave less than one row: then the row stands right under the title of its Room.
      if (bottom - top < at.height) box.scrollTop += at.top - top;
      else if (center) box.scrollTop += at.top + at.height / 2 - (top + bottom) / 2;
      else if (at.top < top) box.scrollTop += at.top - top;
      else if (at.bottom > bottom) box.scrollTop += at.bottom - bottom;
    }
    if (box.scrollWidth > box.clientWidth && style.overflowX !== "visible" && style.overflowX !== "hidden") {
      const column = inner.closest<HTMLElement>(".list-section")?.getBoundingClientRect() ?? at;
      const left = view.left + Number.parseFloat(style.paddingLeft);
      const right = view.right - Number.parseFloat(style.paddingRight);
      if (column.left < left) box.scrollLeft += column.left - left;
      else if (column.right > right) box.scrollLeft += column.right - right;
    }
  }
}

function CardIcon({ icon }: { readonly icon: ViewIcon }) {
  const { image, text, symbol } = icon;
  const basic =
    text === null
      ? ({ kind: "glyph", name: symbol as IconName } as const)
      : ({ kind: "text", text } as const);
  return (
    <span className="list-icon" data-color={icon.tint ?? undefined} aria-hidden="true">
      {image === null ? glyph(basic) : <ImageMark key={image} src={image} fallback={basic} />}
    </span>
  );
}

/** `1 Room, 7 cards found`. */
function foundWords({ cards, rooms }: NonNullable<ViewProps["state"]["found"]>, top: readonly ViewRoom[]) {
  const named = top.filter((room) => rooms.includes(room.id)).length;
  const folders = rooms.length - named;
  const parts = [
    ...(named > 0 ? [plural(named, "Room")] : []),
    ...(folders > 0 ? [plural(folders, "Folder")] : []),
    ...(cards.length > 0 || rooms.length === 0 ? [plural(cards.length, "card")] : []),
  ];
  return `${parts.join(", ")} found`;
}

/** A name with the part that the search found marked. */
function Name({ name, find }: { readonly name: string; readonly find: string | null }) {
  const at = find === null ? -1 : name.toLowerCase().indexOf(find.toLowerCase());
  if (find === null || at === -1) return <>{name}</>;
  return (
    <>
      {name.slice(0, at)}
      <mark>{name.slice(at, at + find.length)}</mark>
      {name.slice(at + find.length)}
    </>
  );
}

/** Where a waiting card or Folder goes, as the Map says it. A press opens the request behind it. */
function Waits({
  pending,
  to,
  brief,
  onOpen,
}: {
  readonly pending: ViewPending;
  readonly to: string | null;
  /** Beside the name of a Folder, which needs the room: only the sign, and the words for a screen reader. */
  readonly brief?: boolean | undefined;
  readonly onOpen: (request: ViewAsk) => void;
}) {
  const { askId } = pending;
  const sticker =
    pending.toRoomId === null ? (
      <span className="pending-sticker mark">
        {pending.waits === "passkey" ? "🔑" : "⏳"}
        {!brief && <span className="clip">{pending.label}</span>}
      </span>
    ) : (
      <MoveSticker
        to={pending.mayAnswer ? null : to}
        mine={!pending.mayAnswer}
        passkey={pending.waits === "passkey"}
        brief={brief === true}
      />
    );
  if (askId === null)
    return (
      <span className="list-waits">
        {sticker}
        {brief && <span className="sr-only">{pending.label}</span>}
      </span>
    );
  return (
    <button
      type="button"
      className="list-waits"
      aria-label={`${pending.label}: open the request`}
      onClick={() => onOpen({ ask: "open-request", askId })}
    >
      {sticker}
    </button>
  );
}

/** What waits to come to this place. There is no card here yet, so a press anywhere on it opens the request. */
function ComingRow({
  icon,
  name,
  pending,
  onOpen,
}: {
  readonly icon: ViewIcon;
  readonly name: string;
  readonly pending: ViewPending;
  readonly onOpen: (request: ViewAsk) => void;
}) {
  const { askId } = pending;
  const inside = (
    <>
      <CardIcon icon={icon} />
      <span className="list-text">
        <span className="list-name" dir="auto">
          {name}
        </span>
      </span>
      <MoveSticker to={null} mine={!pending.mayAnswer} />
    </>
  );
  // A move of this tab is on its way and has no request.
  if (askId === null) return <span className="list-row">{inside}</span>;
  return (
    <button
      type="button"
      className="list-row"
      data-stop="request"
      aria-label={`${name}, ${pending.label}: open the request`}
      onClick={() => onOpen({ ask: "open-request", askId })}
    >
      {inside}
    </button>
  );
}

/** A line of the List: the heading of a Room, a card or "Show more". Its `data-stop` is what the arrow keys go to. */
const LINE = ".list-card, .list-head, .list-all";
const headOf = (id: RoomId) =>
  document.querySelector<HTMLElement>(`.list-view [data-head="${CSS.escape(id)}"]`);
const stopOf = (line: HTMLElement) =>
  line.dataset["stop"] === undefined ? line.querySelector<HTMLElement>("[data-stop]") : line;

/** What a row does. One object for the life of the List, so a row draws again only when its card changes. */
interface RowActs {
  readonly down: (card: ViewCard, event: ReactPointerEvent<HTMLElement>) => void;
  readonly move: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly end: () => void;
  readonly click: (card: ViewCard, event: ReactMouseEvent<HTMLElement>) => void;
  readonly menu: (card: ViewCard, event: ReactMouseEvent<HTMLElement>) => void;
  readonly ask: (request: ViewAsk) => void;
}

interface RowProps {
  readonly card: ViewCard;
  readonly acts: RowActs;
  readonly find: string | null;
  readonly picked: boolean;
  /** Presses pick cards: each row shows a check mark in place of its icon. */
  readonly picking: boolean;
  readonly open: boolean;
  readonly lifted: boolean;
  /** The website of the card, where it shows. */
  readonly page: ViewPage | undefined;
  /** The name of the Room that it waits to move to. */
  readonly to: string | null;
}

const Row = memo(function Row(props: RowProps) {
  const { card, acts, find, picked, picking, open, lifted, page, to } = props;
  const { pending, main } = card;
  const real = exists(card.id);
  // Where it runs says more than what it is, which its icon shows.
  const line =
    card.on !== null && (card.line === "" || card.line === card.kind) ? `on ${card.on.name}` : card.line;
  const words = [
    card.kind,
    HEALTH_WORD[card.health],
    line === card.kind ? "" : line,
    pending?.label,
    card.running?.label,
    card.isPublic ? "public" : "",
    card.lan === null ? "" : LAN_WORDS,
  ].filter(Boolean);
  return (
    <li
      className={cx(
        "list-card",
        picked && "picked",
        open && "open",
        card.isAlone && "alone",
        lifted && "lifted",
        !real && "coming",
      )}
      onContextMenu={(event) => acts.menu(card, event)}
    >
      <button
        type="button"
        className="list-row"
        data-stop="card"
        data-card={card.id}
        aria-label={`${card.name}, ${words.join(", ")}`}
        aria-pressed={picking ? picked : undefined}
        aria-disabled={!real || undefined}
        onPointerDown={(event) => acts.down(card, event)}
        onPointerMove={acts.move}
        onPointerUp={acts.end}
        onPointerCancel={acts.end}
        onClick={(event) => acts.click(card, event)}
      >
        {picking ? (
          <span className={cx("list-icon", "list-check", picked && "on")} aria-hidden="true">
            {picked && <Icon name="check" />}
          </span>
        ) : (
          <CardIcon icon={card.icon} />
        )}
        <span className="list-text">
          <span className="list-name" dir="auto">
            <Name name={card.name} find={find} />
          </span>
          {(line !== "" || card.isPublic || card.lan !== null) && (
            <span className={cx("list-line", card.health === "problem" && "loud")}>
              {card.health !== "unknown" && <i className={cx("list-led", card.health)} />}
              {card.isPublic && <Icon name="globe" />}
              {card.lan !== null && <span className="list-lan">LAN</span>}
              <span className="clip" dir="auto">
                {line === "" ? (card.isPublic ? "Public" : LAN_WORDS) : line}
              </span>
            </span>
          )}
        </span>
        {card.running && <span className={cx("list-run", card.running.state)}>{card.running.label}</span>}
      </button>
      {!picking && card.advice !== null && (
        <ProblemSign
          tone={card.health === "problem" ? "coral" : "warning"}
          text={`${card.name}, ${card.wrong ?? ""}`}
          onPress={() => acts.ask({ ask: "what-to-do", cardId: card.id })}
        />
      )}
      {pending !== null && <Waits pending={pending} to={to} onOpen={acts.ask} />}
      {!picking && main !== null && (
        <Button
          icon
          className="list-main"
          aria-label={main.kind === "visit" ? `Visit ${card.name}` : `${main.title}, ${card.name}`}
          onClick={() => acts.ask({ ask: main.kind === "visit" ? "visit" : "run-action", cardId: card.id })}
        >
          <Icon name={main.kind === "visit" ? "out" : "bolt"} />
        </Button>
      )}
      {page !== undefined && card.preview !== null && (
        // For a pointer it is a part of the row. The keyboard and a screen reader have the row itself.
        <div
          className="list-preview"
          aria-hidden="true"
          onPointerDown={(event) => acts.down(card, event)}
          onPointerMove={acts.move}
          onPointerUp={acts.end}
          onPointerCancel={acts.end}
          onClick={(event) => acts.click(card, event)}
        >
          {/* A picture says enough in a List, and runs nothing. */}
          <CardPreview shows={page.about?.ogImage ? "image" : card.preview} page={page} title={card.name} />
        </div>
      )}
    </li>
  );
});

export function ListView(props: ViewProps) {
  const { state } = props;
  const ask = useAsk(props);
  const { rooms, look, found: search } = state;
  const { covered } = look;
  const root = useRef<HTMLDivElement>(null);
  const [first] = useState(readKept);
  const [kept, setKept] = useState<Kept>(first);
  const place = useRef({ top: first.top, left: first.left });
  const latest = useRef(kept);
  useEffect(() => {
    latest.current = kept;
    const save = () =>
      writePlace(PLACE, {
        folded: [...latest.current.folded],
        opened: [...latest.current.opened],
        full: [...latest.current.full],
        ...place.current,
      });
    save();
    window.addEventListener("pagehide", save);
    return () => {
      save();
      window.removeEventListener("pagehide", save);
    };
  }, [kept]);
  /**
   * Where the List should stand, until somebody touches it. It aims again when its size changes: the first styles can come
   * after the first drawing, and a phone can turn.
   */
  const settle = useRef<(() => void) | null>(null);
  /** Where the List stood when a card opened, to go back there when it closes. A touch of the List forgets it. */
  const before = useRef<{ readonly top: number; readonly left: number } | null>(null);
  useLayoutEffect(() => {
    const box = root.current;
    if (!box) return;
    const restore = () => {
      [box.scrollTop, box.scrollLeft] = [first.top, first.left];
    };
    settle.current = restore;
    restore();
    const touched = () => {
      settle.current = null;
      before.current = null;
    };
    const events = ["wheel", "pointerdown", "keydown"] as const;
    for (const event of events) box.addEventListener(event, touched, { capture: true, passive: true });
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => settle.current?.());
    sizes?.observe(box);
    return () => {
      sizes?.disconnect();
      for (const event of events) box.removeEventListener(event, touched, { capture: true });
    };
  }, [first]);

  const [pickedNow, setPicking] = useState<ReadonlySet<CardId> | null>(null);
  /** Where the picked cards were when their panel opened. null: it is closed. */
  const [grouped, setGrouped] = useState<string | null>(null);

  // --- what shows -------------------------------------------------------------------------------------------
  const found = useMemo(() => (search === null ? null : new Set(search.cards)), [search]);
  const cardById = useMemo(() => new Map(state.cards.map((card) => [card.id, card])), [state.cards]);
  /** The picked cards, also those of the panel that another view left open. null: a press opens a card. */
  const picking = useMemo(() => {
    const all = pickedNow ?? (state.selected.length > 1 ? state.selected : []);
    const there = [...all].filter((id) => cardById.has(id));
    return there.length === 0 ? null : new Set(there);
  }, [pickedNow, state.selected, cardById]);
  // The icon of a website comes with its page, and only a view that wants it asks for it.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const cardIds = state.cards.flatMap(({ id, main }) => {
      const key = main?.kind === "visit" ? `${id} ${main.url}` : null;
      if (key === null || state.facts.pages[id] !== undefined || asked.current.has(key)) return [];
      asked.current.add(key);
      return [id];
    });
    if (cardIds.length > 0) void ask({ ask: "read-pages", cardIds });
  }, [state.cards, state.facts.pages, ask]);
  const roomById = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms]);
  const inRoom = useMemo(() => {
    const map = new Map<RoomId, ViewCard[]>();
    for (const card of state.cards) {
      if (found !== null && !found.has(card.id)) continue;
      const list = map.get(card.roomId);
      if (list) list.push(card);
      else map.set(card.roomId, [card]);
    }
    return map;
  }, [state.cards, found]);
  const cardsIn = (room: ViewRoom) => inRoom.get(room.id) ?? NO_CARDS;
  const foldersIn = (room: ViewRoom) => rooms.filter((each) => each.parentId === room.id);
  const allIn = (room: ViewRoom) => [...foldersIn(room).flatMap(cardsIn), ...cardsIn(room)];
  // A Folder whose Room this viewer does not see stands on its own.
  const top = rooms.filter((room) => room.parentId === null || !roomById.has(room.parentId));
  /** The Rooms and Folders that the search finds by their own name, also empty ones. */
  const named = new Set(search?.rooms);
  const isFound = (room: ViewRoom) =>
    found === null || named.has(room.id) || cardsIn(room).length > 0 || foldersIn(room).some(isFound);
  const shown = top.filter(isFound);

  // The frame points at a card or a Room, for example the one of a link: what holds it opens first.
  const { show } = state;
  const wanted = show === null ? null : `${show.cardId}|${show.roomId}|${show.turn}`;
  const [seen, setSeen] = useState<string | null>(null);
  if (wanted !== seen) {
    setSeen(wanted);
    const card = show?.cardId == null ? undefined : cardById.get(show.cardId);
    const room = roomById.get(card?.roomId ?? show?.roomId ?? ("" as RoomId));
    if (room)
      setKept((current) => {
        const outer = room.parentId ?? room.id;
        const index = card === undefined ? -1 : cardsIn(room).indexOf(card);
        return {
          ...current,
          folded: excluding(current.folded, outer),
          opened: room.parentId === null ? current.opened : including(current.opened, room.id),
          full: index >= FIRST_CARDS ? including(current.full, room.id) : current.full,
        };
      });
  }
  // A search opens what it finds, and changes nothing that somebody folded.
  const isFolded = (room: ViewRoom) =>
    found === null && (top.includes(room) ? kept.folded.has(room.id) : !kept.opened.has(room.id));
  const fold = (room: ViewRoom) =>
    setKept((current) =>
      top.includes(room)
        ? { ...current, folded: toggled(current.folded, room.id) }
        : { ...current, opened: toggled(current.opened, room.id) },
    );
  /** Folds or opens all Rooms. `at`: the heading that somebody pressed stays under their finger. */
  const foldAll = (closes: boolean, at: HTMLElement | null) => {
    const from = at?.getBoundingClientRect();
    flushSync(() =>
      setKept((current) => ({ ...current, folded: new Set(closes ? top.map(({ id }) => id) : []) })),
    );
    const to = at?.getBoundingClientRect();
    if (!from || !to || !root.current) return;
    root.current.scrollTop += to.top - from.top;
    root.current.scrollLeft += to.left - from.left;
  };
  const foldsAll = (room: ViewRoom) => found === null && top.length > 1 && top.includes(room);
  const allFolded = found === null && top.length > 0 && top.every((room) => kept.folded.has(room.id));
  /** The cards of a Room that show: a long one starts with a few, and with the one whose panel is open. */
  const shownIn = (room: ViewRoom) => {
    const cards = cardsIn(room);
    if (found !== null || cards.length <= LONG_ROOM || kept.full.has(room.id)) return cards;
    return cards.filter((card, index) => index < FIRST_CARDS || card.id === state.openCard);
  };

  // --- selection --------------------------------------------------------------------------------------------
  const placesOf = (ids: Iterable<CardId>) =>
    JSON.stringify([...ids].map((id) => [id, cardById.get(id)?.roomId ?? null]));
  // The panel of the picked cards leaves cards out, and closes. What is picked follows it, and stays when it closed with
  // every card where it was.
  if (grouped !== null && picking !== null) {
    const inPanel = state.selected;
    if (inPanel.length === 0) {
      setGrouped(null);
      if (placesOf(picking) !== grouped) setPicking(null);
    } else if (inPanel.length !== picking.size && inPanel.every((id) => picking.has(id))) {
      setPicking(new Set(inPanel));
      setGrouped(placesOf(inPanel));
    }
  } else if (grouped !== null) setGrouped(null);
  const anchor = useRef<CardId | null>(null);
  /** The Rooms and Folders that stand open, in the order of the screen. */
  const openOnes = () =>
    shown.flatMap((room) =>
      isFolded(room) ? [] : [...foldersIn(room).filter((each) => !isFolded(each)), room],
    );
  /** What is picked from now on. Nothing ends it. */
  const pick = (next: ReadonlySet<CardId>) => {
    setPicking(next.size === 0 ? null : next);
    // The open panel of the picked cards shows the same ones.
    if (state.selected.length < 2) return;
    setGrouped(next.size < 2 ? null : placesOf(next));
    void ask({ ask: "select", cardIds: next.size < 2 ? [] : [...next] });
  };
  const toggle = (id: CardId) => pick(toggled(picking ?? new Set<CardId>(), id));
  /** The cards that "All" adds. A search or a folded Room leaves some out. */
  const others = () =>
    openOnes()
      .flatMap(cardsIn)
      .filter(({ id }) => exists(id) && !picking?.has(id));
  const pickAll = () => {
    // A long Room shows the rest of its cards too, so nobody picks one that they do not see.
    const full = openOnes().map(({ id }) => id);
    if (found === null) setKept((current) => ({ ...current, full: new Set([...current.full, ...full]) }));
    pick(new Set([...(picking ?? []), ...others().map(({ id }) => id)]));
  };
  const choose = (card: ViewCard, event: ReactMouseEvent<HTMLElement>) => {
    if (!exists(card.id)) return;
    if (event.shiftKey && anchor.current !== null) {
      const list = openOnes().flatMap(shownIn);
      const [a, b] = [anchor.current, card.id].map((id) => list.findIndex((each) => each.id === id));
      if (a !== undefined && b !== undefined && a !== -1 && b !== -1) {
        pick(new Set(list.slice(Math.min(a, b), Math.max(a, b) + 1).map((each) => each.id)));
        return;
      }
    }
    anchor.current = card.id;
    if (picking !== null || event.metaKey || event.ctrlKey || event.shiftKey) toggle(card.id);
    else void ask({ ask: "open-card", cardId: card.id });
  };

  /** The menu of a card, or of all picked cards when it is one of several. */
  const menuOf = async (cardId: CardId, at: ViewSpot) => {
    const several = picking !== null && picking.size > 1 && picking.has(cardId);
    const of = several ? { cardIds: [cardId, ...[...picking].filter((id) => id !== cardId)] } : { cardId };
    const entries = several
      ? [{ id: "clear", label: "Clear the selection" }]
      : picking?.has(cardId)
        ? []
        : [{ id: "select", label: "Select", before: "move" }];
    const answer = await ask({ ask: "menu", of, at, also: ["main"], entries });
    if (typeof answer !== "object" || !("picked" in answer)) return;
    if (answer.picked === "clear") pick(new Set());
    if (answer.picked === "select") toggle(cardId);
  };
  const roomMenuOf = async (room: ViewRoom, at: ViewSpot) => {
    const closed = isFolded(room);
    const entries = foldsAll(room)
      ? [{ id: "fold-all", label: closed ? "Unfold all Rooms" : "Fold all Rooms", before: "delete" }]
      : [];
    const answer = await ask({ ask: "menu", of: { roomId: room.id }, at, also: ["new-card"], entries });
    if (typeof answer === "object" && "picked" in answer && answer.picked === "fold-all")
      foldAll(!closed, headOf(room.id));
  };

  // --- drag with a mouse: a finger scrolls, and holds a card to select it -----------------------------------
  const ghost = useRef<HTMLDivElement>(null);
  const ghostStack = useRef<HTMLDivElement>(null);
  const drag = useListDrag(
    root,
    ghost,
    ghostStack,
    (cardIds, roomId) => void ask({ ask: "move-cards", cardIds, roomId }),
  );
  const { lift } = drag;
  const lifted = useMemo(() => new Set(lift?.cardIds), [lift?.cardIds]);
  const member = state.dropMember?.over;
  /** A drop goes here now: of cards, of a file from outside, or of a Member. */
  const isOver = (roomId: RoomId) =>
    lift?.over === roomId ||
    state.dropRoom === roomId ||
    (member && "roomId" in member && member.roomId === roomId);

  /** A press that became something else, so the click that ends it opens nothing. */
  const spent = useRef(false);
  const press = useRef<{ readonly x: number; readonly y: number; readonly timer: number } | null>(null);
  /**
   * The click comes right after the press ends, or not at all, as after a drag to another Room. `late`: a browser can send
   * the click of a finger a moment later.
   */
  const spend = (late: number) => {
    spent.current = true;
    const over = () => {
      window.removeEventListener("pointerup", over, true);
      window.removeEventListener("pointercancel", over, true);
      setTimeout(() => (spent.current = false), late);
    };
    window.addEventListener("pointerup", over, true);
    window.addEventListener("pointercancel", over, true);
  };
  const endPress = () => {
    if (press.current !== null) clearTimeout(press.current.timer);
    press.current = null;
  };
  /** Runs `then` when the finger stays where it is, and the click after it does nothing more. */
  const hold = (event: ReactPointerEvent<HTMLElement>, then: () => void) => {
    const timer = window.setTimeout(() => {
      press.current = null;
      spend(LATE_CLICK_MS);
      then();
      navigator.vibrate?.(10);
    }, LONG_PRESS_MS);
    press.current = { x: event.clientX, y: event.clientY, timer };
  };
  const doing = {
    down(card: ViewCard, event: ReactPointerEvent<HTMLElement>) {
      spent.current = false;
      if (!exists(card.id)) return;
      if (event.pointerType === "touch") {
        hold(event, () => {
          anchor.current = card.id;
          pick(including(picking ?? new Set<CardId>(), card.id));
        });
        return;
      }
      if (event.button !== 0 || state.paused !== null || !state.may.includes("move-cards")) return;
      const cardIds = picking !== null && picking.has(card.id) ? [...picking] : [card.id];
      drag.press(event, {
        cardIds,
        name: cardIds.length === 1 ? card.name : plural(cardIds.length, "card"),
        // A drop where every card already is moves nothing.
        stays: (roomId) => cardIds.every((id) => cardById.get(id)?.roomId === roomId),
        onLift: () => spend(0),
      });
    },
    move(event: ReactPointerEvent<HTMLElement>) {
      const start = press.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > TOUCH_SLOP) endPress();
    },
    end: endPress,
    click(card: ViewCard, event: ReactMouseEvent<HTMLElement>) {
      // A key and a screen reader press with no pointer (`detail` 0), so their click never belongs to the press before.
      if (spent.current && event.detail !== 0) spent.current = false;
      else choose(card, event);
    },
    menu(card: ViewCard, event: ReactMouseEvent<HTMLElement>) {
      event.preventDefault();
      // Android sends it for the press that starts a selection.
      if (press.current !== null || spent.current || !exists(card.id)) return;
      void menuOf(card.id, { x: event.clientX, y: event.clientY });
    },
    ask: (request: ViewAsk) => void ask(request),
  } satisfies RowActs;
  const doingRef = useRef(doing);
  useLayoutEffect(() => {
    doingRef.current = doing;
  });
  const [acts] = useState<RowActs>(() => ({
    down: (card, event) => doingRef.current.down(card, event),
    move: (event) => doingRef.current.move(event),
    end: () => doingRef.current.end(),
    click: (card, event) => doingRef.current.click(card, event),
    menu: (card, event) => doingRef.current.menu(card, event),
    ask: (request) => doingRef.current.ask(request),
  }));

  // --- keyboard: up and down through what shows, left and right between Rooms, or to fold -------------------------
  /**
   * The List is one Tab stop: the line where somebody was last, with the buttons in it. A screen reader still finds every
   * button, because a `tabindex` of -1 only leaves the Tab order.
   */
  const line = useRef<{ element: HTMLElement | null; index: number }>({ element: null, index: 0 });
  const standAt = (element: HTMLElement | null) => {
    const box = root.current;
    if (!box) return;
    const lines = [...box.querySelectorAll<HTMLElement>(LINE)].filter((each) => stopOf(each) !== null);
    // The line can go, with a deleted card, a fold or a search. Then the next one takes its place.
    const index =
      element !== null && lines.includes(element)
        ? lines.indexOf(element)
        : search === null
          ? Math.min(line.current.index, lines.length - 1)
          : 0;
    const now = lines[index] ?? null;
    line.current = { element: now, index: Math.max(index, 0) };
    for (const each of lines)
      for (const button of each.matches("button") ? [each] : each.querySelectorAll("button"))
        button.tabIndex = each === now ? 0 : -1;
  };
  useLayoutEffect(() => standAt(line.current.element));
  const focusLine = () => {
    const at = line.current.element;
    if (at !== null) stopOf(at)?.focus({ preventScroll: true });
  };
  const standHere = (event: { readonly target: EventTarget }) => {
    const at = (event.target as HTMLElement).closest<HTMLElement>(LINE);
    if (at !== null && at !== line.current.element) standAt(at);
  };

  // The bar is gone, or a part of it, and the focus with it.
  const isPicking = picking !== null;
  const wasPicking = useRef(false);
  useLayoutEffect(() => {
    // Not from a dialog or a card that has the focus.
    const left = document.activeElement === null || document.activeElement === document.body;
    if (!isPicking && wasPicking.current && left) focusLine();
    wasPicking.current = isPicking;
  }, [isPicking]);

  const outer = useRef<HTMLDivElement>(null);
  /** Safari gives a button that somebody clicks no focus, so these keys come from the page itself too. */
  const onPageKey = useEffectEvent((event: KeyboardEvent) => {
    const { target } = event;
    const isOver = (what: string) => document.querySelector(what) !== null;
    if (!(target instanceof Node) || isOver("dialog[open], [role=menu]")) return;
    if (target !== document.body && !outer.current?.contains(target)) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === "a") {
      event.preventDefault();
      pickAll();
      // A panel closes first.
    } else if (event.key === "Escape" && picking !== null && !isOver("[role=dialog]")) pick(new Set());
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onPageKey(event);
    // First of all: a dialog that Escape closes is still open now, and keeps the key.
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, []);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const inLine = target.closest<HTMLElement>(LINE);
    const here = inLine && stopOf(inLine);
    const box = root.current;
    if (!here || !box || event.altKey || event.metaKey || event.ctrlKey) return;
    const stops = [...box.querySelectorAll<HTMLElement>("[data-stop]")];
    const at = stops.indexOf(here);
    const go = (to: HTMLElement | undefined) => {
      if (!to) return;
      event.preventDefault();
      to.focus({ preventScroll: true });
      reveal(to, box, covered);
    };
    const heads = stops.filter((stop) => stop.dataset["stop"] === "room");
    const room = heads.findLastIndex((head) => stops.indexOf(head) <= at);
    const isHead = here.dataset["stop"] !== "card";
    const isOpen = here.getAttribute("aria-expanded") === "true";
    // The other buttons of a line keep their own keys.
    if (!here.contains(target) && !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const stacked = look.phone;
    const foldHere = () => {
      event.preventDefault();
      here.click();
    };
    // In a script that runs from right to left, the keys follow the screen.
    const forward = getComputedStyle(box).direction === "rtl" ? "ArrowLeft" : "ArrowRight";
    switch (event.key) {
      case "ArrowDown":
        return go(stops[at + 1]);
      case "ArrowUp":
        return go(stops[at - 1]);
      case "Home":
        return go(stops[0]);
      case "End":
        return go(stops.at(-1));
      case "ArrowRight":
      case "ArrowLeft":
        if (event.key === forward) {
          if (isHead && !isOpen) return foldHere();
          return go(stacked ? (isHead ? stops[at + 1] : undefined) : heads[room + 1]);
        }
        if (isHead && isOpen && (stacked || here.dataset["stop"] === "folder")) return foldHere();
        return go(here === heads[room] ? heads[room - 1] : heads[room]);
      case "F10":
      case "ContextMenu": {
        if (event.key === "F10" && !event.shiftKey) return;
        // Not every browser and system turns these keys into a menu of the focused element.
        const spot = here.getBoundingClientRect();
        const cardId = here.dataset["card"] as CardId | undefined;
        const room = roomById.get((here.dataset["head"] ?? "") as RoomId);
        if (!exists(cardId ?? room?.id ?? "")) return;
        event.preventDefault();
        const at = { x: spot.left + 12, y: spot.bottom };
        if (cardId !== undefined) void menuOf(cardId, at);
        else if (room) void roomMenuOf(room, at);
        return;
      }
      case " ": {
        const card = cardById.get((here.dataset["card"] ?? "") as CardId);
        if (!card || !exists(card.id)) return;
        event.preventDefault();
        anchor.current = card.id;
        toggle(card.id);
      }
    }
  };

  const standFor = useEffectEvent((target: HTMLElement | undefined) => {
    if (target) standHere({ target });
  });
  // What the frame points at comes into view, and so does the card whose panel opens.
  const shownCard = show?.cardId ?? null;
  const shownRoom = show?.roomId ?? null;
  useLayoutEffect(() => {
    const box = root.current;
    if (wanted === null || !box) return;
    const aim = () => {
      const target =
        shownCard !== null
          ? box.querySelector<HTMLElement>(`[data-card="${CSS.escape(shownCard)}"]`)
          : box.querySelector<HTMLElement>(`[data-head="${CSS.escape(shownRoom ?? "")}"]`);
      if (!target) return;
      reveal(target, box, NOT_COVERED, shownCard !== null);
      return target;
    };
    settle.current = aim;
    standFor(aim());
  }, [wanted, shownCard, shownRoom]);
  useLayoutEffect(() => {
    const box = root.current;
    if (!box) return;
    const { openCard } = state;
    if (openCard === null) {
      if (before.current !== null)
        [box.scrollTop, box.scrollLeft] = [before.current.top, before.current.left];
      before.current = null;
      return;
    }
    if (before.current === null) before.current = { top: box.scrollTop, left: box.scrollLeft };
    const aim = () => {
      const target = box.querySelector<HTMLElement>(`[data-card="${CSS.escape(openCard)}"]`);
      if (!target) return;
      reveal(target, box, { bottom: covered.bottom });
      return target;
    };
    // The room that the panel takes changes the size of the List, which then aims again: at this card, and not back at
    // the place of the last visit. A screen reader presses with no pointer, so nothing else said that somebody is here.
    settle.current = aim;
    standFor(aim());
  }, [state.openCard, covered.right, covered.bottom]);

  // --- drawing ----------------------------------------------------------------------------------------------
  const find = state.searchText;
  const row = (card: ViewCard) => (
    <Row
      key={card.id}
      card={card}
      acts={acts}
      find={find}
      picked={picking?.has(card.id) === true}
      picking={picking !== null}
      open={state.openCard === card.id || (state.selected.length === 1 && state.selected[0] === card.id)}
      lifted={lifted.has(card.id)}
      page={card.preview !== null ? state.facts.pages[card.id] : undefined}
      to={card.pending?.toRoomId == null ? null : (roomById.get(card.pending.toRoomId)?.name ?? null)}
    />
  );

  const head = (room: ViewRoom) => {
    const all = allIn(room);
    const closed = isFolded(room);
    const isFolder = !top.includes(room);
    const real = exists(room.id);
    const count = (health: ViewHealth) => (closed ? all.filter((card) => card.health === health).length : 0);
    const bad = count("problem");
    const soon = count("attention");
    const waiting = closed ? [...all, ...foldersIn(room)].filter((each) => each.pending !== null).length : 0;
    const H = isFolder ? "h3" : "h2";
    const menuAt = (x: number, y: number) => void roomMenuOf(room, { x, y });
    const foldFrom = (at: HTMLElement, all: boolean) =>
      all && foldsAll(room) ? foldAll(!closed, at) : fold(room);
    return (
      <div className={cx("list-head", isFolder && "folder")}>
        <H>
          <button
            type="button"
            data-stop={isFolder ? "folder" : "room"}
            data-head={room.id}
            aria-expanded={!closed}
            onPointerDown={(event) => {
              spent.current = false;
              const at = event.currentTarget;
              const arrow = at.querySelector(".icon")!.getBoundingClientRect();
              const away = (from: number, size: number, to: number) => Math.abs(from + size / 2 - to);
              if (
                event.button === 0 &&
                away(arrow.left, arrow.width, event.clientX) <= ARROW_REACH &&
                away(arrow.top, arrow.height, event.clientY) <= ARROW_REACH
              )
                hold(event, () => foldFrom(at, true));
            }}
            onPointerMove={acts.move}
            onPointerUp={acts.end}
            onPointerLeave={acts.end}
            onPointerCancel={acts.end}
            onClick={(event) => {
              if (spent.current && event.detail !== 0) spent.current = false;
              else foldFrom(event.currentTarget, event.altKey);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              // Android sends it for the press that folds all Rooms.
              if (real && press.current === null && !spent.current) menuAt(event.clientX, event.clientY);
            }}
          >
            <Icon name="down" />
            {isFolder ? (
              <Icon name="folder" />
            ) : room.isPrivate ? (
              <Icon name="lock" />
            ) : (
              <i className="list-color" />
            )}
            <span className="list-room clip" dir="auto">
              {room.name}
            </span>
            {room.isPublic && (
              <>
                <Icon name="globe" />
                <span className="sr-only">, public</span>
              </>
            )}
            <span className="list-sums">
              {waiting > 0 && (
                <span>
                  <span aria-hidden="true">⏳{waiting}</span>
                  <span className="sr-only">, {plural(waiting, "waits", "wait")}</span>
                </span>
              )}
              {bad > 0 && (
                <span>
                  <i className="list-led problem" />
                  {bad}
                  <span className="sr-only"> to fix now</span>
                </span>
              )}
              {soon > 0 && (
                <span>
                  <i className="list-led attention" />
                  {soon}
                  <span className="sr-only"> to look at later</span>
                </span>
              )}
              <span className="list-count">
                {all.length}
                <span className="sr-only">{all.length === 1 ? " card" : " cards"}</span>
              </span>
            </span>
          </button>
        </H>
        {room.pending !== null && (
          <Waits
            pending={room.pending}
            brief
            to={room.pending.toRoomId === null ? null : (roomById.get(room.pending.toRoomId)?.name ?? null)}
            onOpen={acts.ask}
          />
        )}
        {real && (
          <Button
            icon
            size="sm"
            className="list-more"
            aria-label={`${room.name} actions`}
            aria-haspopup="menu"
            onClick={(event) => {
              const at = event.currentTarget.getBoundingClientRect();
              menuAt(at.left, at.bottom + 4);
            }}
          >
            ⋯
          </Button>
        )}
      </div>
    );
  };

  /** What waits to come here: it shows pale, with the request behind it. */
  const coming = (key: string, icon: ViewIcon, name: string, pending: ViewPending) => (
    <li key={key} className="list-card coming">
      <ComingRow icon={icon} name={name} pending={pending} onOpen={acts.ask} />
    </li>
  );

  const body = (room: ViewRoom) => {
    const own = cardsIn(room);
    const rows = shownIn(room);
    const comingCards =
      found === null ? state.cards.filter((card) => card.pending?.toRoomId === room.id) : NO_CARDS;
    const comingFolders = found === null ? rooms.filter((each) => each.pending?.toRoomId === room.id) : [];
    const folders = foldersIn(room).filter(isFound);
    const waits = comingCards.length + comingFolders.length;
    return (
      <>
        {folders.map((folder) => (
          <div
            key={folder.id}
            className={cx("list-folder", isOver(folder.id) && "over")}
            data-into={exists(folder.id) ? folder.id : undefined}
          >
            {head(folder)}
            {!isFolded(folder) && body(folder)}
          </div>
        ))}
        {waits + own.length > 0 && (
          <ul>
            {comingFolders.map((folder) =>
              coming(
                `to-${folder.id}`,
                { symbol: "folder", tint: null, text: null, image: null },
                folder.name,
                folder.pending!,
              ),
            )}
            {comingCards.map((card) => coming(`to-${card.id}`, card.icon, card.name, card.pending!))}
            {rows.map(row)}
          </ul>
        )}
        {found === null && own.length > LONG_ROOM && (
          <button
            type="button"
            className="list-all"
            data-stop="more"
            onClick={() => setKept((current) => ({ ...current, full: toggled(current.full, room.id) }))}
          >
            {kept.full.has(room.id)
              ? `Show the first ${FIRST_CARDS}`
              : `Show ${own.length - rows.length} more`}
          </button>
        )}
        {waits + own.length + folders.length === 0 && (
          <p className="list-empty">{top.includes(room) ? "Nothing here yet." : "Empty folder."}</p>
        )}
      </>
    );
  };

  const nothing = state.cards.length === 0 && top.every((room) => room.isPrivate);
  const hasOthers = picking !== null && others().length > 0;
  const only = picking?.size === 1 ? [...picking][0] : undefined;
  return (
    <div
      ref={outer}
      className={cx(
        "list-view",
        look.phone ? "stacked" : "columns",
        !look.phone && allFolded && "compact",
        lift !== null && "dragging",
      )}
      style={
        {
          "--covered-right": `${covered.right}px`,
          "--covered-bottom": `${covered.bottom}px`,
        } as CSSProperties
      }
    >
      {search !== null && shown.length > 0 && (
        <p className="list-found muted" role="status">
          {foundWords(search, top)}
        </p>
      )}
      <div
        ref={root}
        className="list-rooms"
        onKeyDown={onKeyDown}
        // Safari gives a button that somebody clicks no focus.
        onPointerDownCapture={standHere}
        onFocusCapture={standHere}
        onScroll={(event) => {
          if (event.target !== event.currentTarget) return;
          const { scrollTop, scrollLeft } = event.currentTarget;
          place.current = { top: scrollTop, left: scrollLeft };
        }}
      >
        {!nothing &&
          shown.map((room) => {
            const closed = isFolded(room);
            return (
              <section
                key={room.id}
                className={cx(
                  "list-section",
                  room.isPrivate && "private",
                  closed && "folded",
                  isOver(room.id) && "over",
                )}
                style={colorOf(room)}
                aria-label={`Room ${room.name}`}
                data-into={exists(room.id) ? room.id : undefined}
              >
                {head(room)}
                {!closed && <div className="list-body">{body(room)}</div>}
              </section>
            );
          })}
        {search !== null && shown.length === 0 && (
          <div className="list-none" role="status">
            <strong>
              {state.searchText === null ? "Nothing matches." : `Nothing matches “${state.searchText}”.`}
            </strong>
            <Button size="sm" onClick={() => void ask({ ask: "search", text: "" })}>
              Clear the search
            </Button>
          </div>
        )}
        {/* With no Room at all nothing is shared yet, and the page says so. */}
        {search === null && nothing && rooms.length > 0 && (
          <div className="list-none">
            <strong>No cards yet.</strong>
            <span className="muted">
              A card is a page, an app, a machine or anything else that you keep here.
            </span>
            <Button variant="primary" onClick={() => void ask({ ask: "new", what: "card", roomId: null })}>
              Make the first one
            </Button>
          </div>
        )}
      </div>
      {picking !== null && (
        <div className="list-bar" role="toolbar" aria-label="Selection">
          <Button icon aria-label="Cancel" onClick={() => pick(new Set())}>
            ✕
          </Button>
          <span className={cx("list-picked", hasOthers && picking.size > 99 && "tight")}>
            <strong aria-live="polite">
              {picking.size}
              <span> selected</span>
            </strong>
            {hasOthers && (
              <button
                type="button"
                className="list-pick-all"
                aria-label="Select all"
                onClick={(event) => {
                  pickAll();
                  // The button goes with its own press.
                  if (event.detail === 0) focusLine();
                }}
              >
                All
              </button>
            )}
          </span>
          <Button
            icon
            aria-label="More actions"
            onClick={(event) => {
              const at = event.currentTarget.getBoundingClientRect();
              if (only !== undefined) void menuOf(only, { x: at.left, y: at.top });
              else {
                setGrouped(placesOf(picking));
                void ask({ ask: "select", cardIds: [...picking] });
              }
            }}
          >
            ⋯
          </Button>
          <Button
            variant="primary"
            onClick={() =>
              // The selection stays until the cards are on their way.
              void ask({ ask: "choose-room", cardIds: [...picking] }).then((answer) => {
                if (answer !== "refused") pick(new Set());
              })
            }
          >
            Move to…
          </Button>
        </div>
      )}
      <DragGhost ghostRef={ghost} stackRef={ghostStack} lift={lift} cards={cardById} rooms={roomById} />
    </div>
  );
}

/** The card under the pointer, as it looks in the List, with where a drop puts it. */
function DragGhost({
  ghostRef,
  stackRef,
  lift,
  cards,
  rooms,
}: {
  readonly ghostRef: RefObject<HTMLDivElement | null>;
  readonly stackRef: RefObject<HTMLDivElement | null>;
  readonly lift: Lift | null;
  readonly cards: ReadonlyMap<CardId, ViewCard>;
  readonly rooms: ReadonlyMap<RoomId, ViewRoom>;
}) {
  const card = lift === null ? undefined : cards.get(lift.cardIds[0]!);
  if (lift === null || !card) return null;
  const room = rooms.get(card.roomId);
  const to = lift.over === null ? null : rooms.get(lift.over);
  return (
    <div ref={ghostRef} className="list-ghost" style={room && colorOf(room)} aria-hidden="true">
      <div ref={stackRef} className={cx("list-ghost-card", lift.cardIds.length > 1 && "many")}>
        <CardIcon icon={card.icon} />
        <span className="list-name">{lift.name}</span>
      </div>
      <span className="ghost-pill">{to ? `${lift.name} → ${to.name}` : "Drop on a Room"}</span>
    </div>
  );
}
