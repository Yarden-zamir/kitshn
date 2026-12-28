// The List: every Room with its cards, under each other on a phone and side by side where there is room. It draws the
// state of the contract and asks the frame for everything else, so it imports nothing of the map.
import type { CardId, RoomId } from "@kitshn/core/client";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { readPlace, writePlace } from "../lib/place.ts";
import type { ViewCard, ViewHealth, ViewIcon, ViewProps, ViewRoom } from "@kitshn/core/client";
import "./list.css";

const PLACE = "list";
const LONG_PRESS_MS = 450;
const DRAG_SLOP = 5;
const EDGE = 56;
const NO_CARDS: readonly ViewCard[] = [];
const ROOM_COLORS = ["--info", "--green", "--violet", "--pink", "--warning", "--coral"] as const;
const HEALTH_WORD: Readonly<Record<ViewHealth, string>> = {
  ok: "well",
  attention: "needs a look",
  problem: "has a problem",
  off: "stopped",
  unknown: "",
};

const colorOf = (room: ViewRoom): CSSProperties =>
  room.color === null ? {} : ({ "--rc": `var(${ROOM_COLORS[room.color]})` } as CSSProperties);

function CardIcon({ icon }: { readonly icon: ViewIcon }) {
  const [broken, setBroken] = useState<string | null>(null);
  return (
    <span className="list-icon" data-color={icon.tint ?? undefined} aria-hidden="true">
      {icon.image !== null && icon.image !== broken ? (
        <img src={icon.image} alt="" onError={() => setBroken(icon.image)} />
      ) : icon.text !== null ? (
        <span className="glyph-text">{icon.text}</span>
      ) : (
        <Icon name={icon.symbol as IconName} />
      )}
    </span>
  );
}

/** The part of a name that the search found, marked. */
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

/** How a folded Room or Folder shows what is inside: the worst state, in words and a dot. */
function worst(cards: readonly ViewCard[]): { readonly health: ViewHealth; readonly count: number } | null {
  for (const health of ["problem", "attention"] as const) {
    const count = cards.filter((card) => card.health === health).length;
    if (count > 0) return { health, count };
  }
  return null;
}

interface Lift {
  readonly cardIds: readonly CardId[];
  readonly name: string;
  readonly over: RoomId | null;
}

export function ListView({ state, ask }: ViewProps) {
  const { rooms, look, search } = state;
  const root = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(
    () => new Set((readPlace(PLACE)["folded"] as string[] | undefined) ?? []),
  );
  const [opened, setOpened] = useState<ReadonlySet<string>>(
    () => new Set((readPlace(PLACE)["opened"] as string[] | undefined) ?? []),
  );
  useEffect(() => writePlace(PLACE, { folded: [...folded], opened: [...opened] }), [folded, opened]);
  /** On a phone, taps pick cards until Done or Cancel. */
  const [picking, setPicking] = useState<ReadonlySet<CardId> | null>(null);
  const [lift, setLift] = useState<Lift | null>(null);
  const press = useRef<{ x: number; y: number; card: ViewCard; timer: number | null } | null>(null);
  const pressed = useRef(false);

  const found = useMemo(() => (search === null ? null : new Set(search.cards)), [search]);
  const inRoom = useMemo(() => {
    const map = new Map<RoomId, ViewCard[]>();
    for (const card of state.cards)
      if (found === null || found.has(card.id)) map.set(card.roomId, [...(map.get(card.roomId) ?? []), card]);
    return map;
  }, [state.cards, found]);
  const cardsIn = (room: ViewRoom) => inRoom.get(room.id) ?? NO_CARDS;
  const foldersIn = (room: ViewRoom) => rooms.filter((each) => each.parentId === room.id);
  const arriving = (room: ViewRoom) => state.cards.filter((card) => card.pending?.toRoomId === room.id);
  const top = rooms.filter((room) => room.parentId === null);
  const shown = top.filter(
    (room) =>
      found === null || cardsIn(room).length > 0 || foldersIn(room).some((each) => cardsIn(each).length > 0),
  );
  // A search opens what it finds, and changes nothing that somebody folded.
  const isFolded = (room: ViewRoom) =>
    found === null && (room.parentId === null ? folded.has(room.id) : !opened.has(room.id));
  const fold = (room: ViewRoom) => {
    const set = room.parentId === null ? setFolded : setOpened;
    set((current) => {
      const next = new Set(current);
      if (!next.delete(room.id)) next.add(room.id);
      return next;
    });
  };
  const allFolded = top.every((room) => folded.has(room.id));

  const selected = useMemo(() => picking ?? new Set(state.selected), [picking, state.selected]);
  /** The cards in the order of the screen, for a range with Shift. */
  const order = shown.flatMap((room) =>
    isFolded(room)
      ? []
      : [...foldersIn(room).flatMap((each) => (isFolded(each) ? [] : cardsIn(each))), ...cardsIn(room)],
  );
  const anchor = useRef<CardId | null>(null);
  const toggle = (id: CardId, from: ReadonlySet<CardId>) => {
    const next = new Set(from);
    if (!next.delete(id)) next.add(id);
    return next;
  };
  const choose = (card: ViewCard, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    if (picking !== null) return setPicking(toggle(card.id, picking));
    if (event.shiftKey && anchor.current !== null) {
      const [a, b] = [anchor.current, card.id].map((id) => order.findIndex((each) => each.id === id));
      if (a !== undefined && b !== undefined && a !== -1 && b !== -1)
        return void ask({
          ask: "select",
          cardIds: order.slice(Math.min(a, b), Math.max(a, b) + 1).map((each) => each.id),
        });
    }
    anchor.current = card.id;
    if (event.metaKey || event.ctrlKey || event.shiftKey)
      return void ask({ ask: "select", cardIds: [...toggle(card.id, selected)] });
    void ask({ ask: "open-card", cardId: card.id });
  };

  // --- drag, with a mouse only: a finger scrolls, and has the menu and Select ------------------------------
  const drop = (next: Lift | null) => {
    if (next?.over == null) return;
    void ask({ ask: "move-cards", cardIds: next.cardIds, roomId: next.over });
  };
  const liftRef = useRef<Lift | null>(null);
  const put = (next: Lift | null) => {
    liftRef.current = next;
    setLift(next);
  };
  const onRowDown = (card: ViewCard, event: ReactPointerEvent<HTMLElement>) => {
    pressed.current = false;
    const start = { x: event.clientX, y: event.clientY, card, timer: null as number | null };
    press.current = start;
    if (event.pointerType === "touch") {
      start.timer = window.setTimeout(() => {
        if (press.current !== start) return;
        pressed.current = true;
        setPicking((current) => new Set([...(current ?? []), card.id]));
        navigator.vibrate?.(10);
      }, LONG_PRESS_MS);
      return;
    }
    if (event.button !== 0 || state.paused !== null) return;
    const cardIds = selected.has(card.id) && selected.size > 1 ? [...selected] : [card.id];
    const name = cardIds.length === 1 ? card.name : `${cardIds.length} cards`;
    const move = (at: PointerEvent) => {
      if (liftRef.current === null && Math.hypot(at.clientX - start.x, at.clientY - start.y) < DRAG_SLOP)
        return;
      pressed.current = true;
      const target = document.elementFromPoint(at.clientX, at.clientY)?.closest<HTMLElement>("[data-into]");
      const over = (target?.dataset["into"] ?? null) as RoomId | null;
      const stays = cardIds.length === 1 && over === card.roomId;
      if (liftRef.current === null || liftRef.current.over !== (stays ? null : over))
        put({ cardIds, name, over: stays ? null : over });
      ghost.current?.style.setProperty("translate", `${at.clientX + 10}px ${at.clientY + 8}px`);
      const box = root.current?.getBoundingClientRect();
      if (box && at.clientX > box.right - EDGE) root.current!.scrollLeft += 14;
      if (box && at.clientX < box.left + EDGE) root.current!.scrollLeft -= 14;
    };
    const end = (done: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("keydown", escape, true);
      if (done) drop(liftRef.current);
      put(null);
    };
    const up = () => end(true);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || liftRef.current === null) return;
      event.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("keydown", escape, true);
  };
  const cancelPress = () => {
    if (press.current?.timer) clearTimeout(press.current.timer);
    press.current = null;
  };

  // --- keyboard: up and down through what shows, left and right between Rooms or to fold ------------------------
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && picking !== null) return setPicking(null);
    const here = (event.target as HTMLElement).closest<HTMLElement>("[data-stop]");
    if (!here || !root.current || event.altKey || event.metaKey || event.ctrlKey) return;
    const stops = [...root.current.querySelectorAll<HTMLElement>("[data-stop]")];
    const at = stops.indexOf(here);
    const go = (to: HTMLElement | undefined) => {
      if (!to) return;
      event.preventDefault();
      to.focus();
      to.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    const heads = stops.filter((stop) => stop.dataset["stop"] === "room");
    const room = heads.findLastIndex((head) => stops.indexOf(head) <= at);
    const isHead = here.dataset["stop"] !== "card";
    const isOpen = here.getAttribute("aria-expanded") === "true";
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
        if (isHead && !isOpen) return here.click();
        return look.phone ? go(isHead ? stops[at + 1] : undefined) : go(heads[room + 1]);
      case "ArrowLeft":
        if (look.phone && isHead && isOpen) return here.click();
        return go(here === heads[room] ? heads[room - 1] : heads[room]);
      case " ": {
        const card = state.cards.find((each) => each.id === here.dataset["card"]);
        if (!card || picking !== null) return;
        event.preventDefault();
        return void ask({ ask: "select", cardIds: [...toggle(card.id, selected)] });
      }
    }
  };

  // The frame points at a card, for example the one of a link: its Room opens, and it comes into view.
  const show = state.show;
  useLayoutEffect(() => {
    if (show?.cardId == null) return;
    root.current
      ?.querySelector<HTMLElement>(`[data-card="${CSS.escape(show.cardId)}"]`)
      ?.scrollIntoView({ block: "center", inline: "center" });
  }, [show]);

  const row = (card: ViewCard) => {
    const isPicked = selected.has(card.id);
    const words = [
      card.kind,
      HEALTH_WORD[card.health],
      card.pending?.label ?? card.line,
      card.on === null ? "" : `on ${card.on.name}`,
      card.running?.label,
      card.isPublic ? "public" : "",
    ].filter(Boolean);
    return (
      <li
        key={card.id}
        className={cx(
          "list-card",
          isPicked && "picked",
          state.openCard === card.id && "open",
          card.isAlone && "alone",
          card.pending !== null && "pending",
          lift?.cardIds.includes(card.id) === true && "lifted",
        )}
        onContextMenu={(event) => {
          event.preventDefault();
          if (!pressed.current)
            void ask({ ask: "menu", of: { cardId: card.id }, at: { x: event.clientX, y: event.clientY } });
        }}
      >
        <button
          type="button"
          className="list-row"
          data-stop="card"
          data-card={card.id}
          aria-label={`${card.name}, ${words.join(", ")}`}
          aria-pressed={picking !== null || state.selected.length > 1 ? isPicked : undefined}
          onPointerDown={(event) => onRowDown(card, event)}
          onPointerMove={(event) => {
            const start = press.current;
            if (start?.timer && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8)
              cancelPress();
          }}
          onPointerUp={cancelPress}
          onPointerCancel={cancelPress}
          onClick={(event) => {
            if (pressed.current) {
              pressed.current = false;
              return;
            }
            choose(card, event);
          }}
        >
          {picking === null ? (
            <CardIcon icon={card.icon} />
          ) : (
            <span className={cx("list-icon", "list-check", isPicked && "on")} aria-hidden="true">
              {isPicked && <Icon name="check" />}
            </span>
          )}
          <span className="list-text">
            <span className="list-name" dir="auto">
              <Name name={card.name} find={search?.text ?? null} />
            </span>
            <span className={cx("list-line", card.health === "problem" && "loud")}>
              {card.health !== "unknown" && <i className={cx("list-led", card.health)} />}
              <span className="clip">{card.pending ? `⏳ ${card.pending.label}` : card.line}</span>
            </span>
          </span>
          {card.running && <span className={cx("list-run", card.running.state)}>{card.running.label}</span>}
          {card.isPublic && <Icon name="globe" />}
        </button>
        {picking === null && card.main !== null && (
          <Button
            icon
            className="list-main"
            aria-label={
              card.main.kind === "visit" ? `Visit ${card.name}` : `${card.main.title}, ${card.name}`
            }
            onClick={() => void ask({ ask: "main", cardId: card.id })}
          >
            <Icon name={card.main.kind === "visit" ? "out" : "bolt"} />
          </Button>
        )}
      </li>
    );
  };

  const head = (room: ViewRoom, all: readonly ViewCard[]) => {
    const closed = isFolded(room);
    const bad = closed ? worst(all) : null;
    const isFolder = room.parentId !== null;
    const H = isFolder ? "h3" : "h2";
    return (
      <div className={cx("list-head", isFolder && "folder")} data-into={room.id}>
        <H>
          <button
            type="button"
            data-stop={isFolder ? "folder" : "room"}
            aria-expanded={!closed}
            onClick={() => fold(room)}
            onContextMenu={(event) => {
              event.preventDefault();
              void ask({ ask: "menu", of: { roomId: room.id }, at: { x: event.clientX, y: event.clientY } });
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
            {room.isPublic && <Icon name="globe" />}
            {bad && (
              <span className="list-bad">
                <i className={cx("list-led", bad.health)} />
                {bad.count}
                <span className="sr-only"> {bad.health === "problem" ? "with a problem" : "to look at"}</span>
              </span>
            )}
            <span className="list-count">
              {all.length}
              <span className="sr-only">{all.length === 1 ? " card" : " cards"}</span>
            </span>
          </button>
        </H>
        <Button
          icon
          size="sm"
          className="list-more"
          aria-label={`${room.name} actions`}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            void ask({ ask: "menu", of: { roomId: room.id }, at: { x: box.left, y: box.bottom + 4 } });
          }}
        >
          ⋯
        </Button>
      </div>
    );
  };

  const body = (room: ViewRoom) => {
    const own = cardsIn(room);
    const coming = found === null ? arriving(room) : NO_CARDS;
    const folders = foldersIn(room).filter((each) => found === null || cardsIn(each).length > 0);
    return (
      <>
        {folders.map((folder) => (
          <div
            key={folder.id}
            className={cx("list-folder", lift?.over === folder.id && "over")}
            data-into={folder.id}
          >
            {head(folder, cardsIn(folder))}
            {!isFolded(folder) && body(folder)}
          </div>
        ))}
        {(own.length > 0 || coming.length > 0) && (
          <ul>
            {coming.map((card) => (
              <li key={`to-${card.id}`} className="list-card coming">
                <button
                  type="button"
                  className="list-row"
                  data-stop="card"
                  onClick={() =>
                    void (card.pending?.askId
                      ? ask({ ask: "open-request", askId: card.pending.askId })
                      : ask({ ask: "open-card", cardId: card.id }))
                  }
                >
                  <CardIcon icon={card.icon} />
                  <span className="list-text">
                    <span className="list-name" dir="auto">
                      {card.name}
                    </span>
                    <span className="list-line">
                      <span className="clip">
                        ⏳ {card.pending?.waits === "approval" ? "Comes here after a yes" : "On its way here"}
                      </span>
                    </span>
                  </span>
                </button>
              </li>
            ))}
            {own.map(row)}
          </ul>
        )}
        {own.length === 0 && coming.length === 0 && folders.length === 0 && (
          <p className="list-empty">{room.parentId === null ? "Nothing here yet." : "Empty folder."}</p>
        )}
      </>
    );
  };

  const only = picking?.size === 1 ? [...picking][0] : undefined;
  return (
    <div className={cx("list-view", look.phone ? "stacked" : "columns", lift !== null && "dragging")}>
      <div className="list-tools" role="toolbar" aria-label="List">
        <span className="muted">
          {search !== null
            ? `${search.cards.length} found`
            : `${top.length} ${top.length === 1 ? "Room" : "Rooms"} · ${state.cards.length} ${state.cards.length === 1 ? "card" : "cards"}`}
        </span>
        <span className="grow" />
        {look.touch && picking === null && state.cards.length > 0 && (
          <Button size="sm" onClick={() => setPicking(new Set())}>
            Select
          </Button>
        )}
        {search === null && top.length > 1 && (
          <Button
            size="sm"
            onClick={() => setFolded(allFolded ? new Set() : new Set(top.map(({ id }) => id)))}
          >
            {allFolded ? "Unfold all" : "Fold all"}
          </Button>
        )}
      </div>
      <div ref={root} className="list-rooms" onKeyDown={onKeyDown}>
        {shown.map((room) => {
          const all = [...cardsIn(room), ...foldersIn(room).flatMap(cardsIn)];
          const closed = isFolded(room);
          return (
            <section
              key={room.id}
              className={cx("list-section", closed && "folded", lift?.over === room.id && "over")}
              style={colorOf(room)}
              aria-label={`Room ${room.name}`}
              data-into={room.id}
            >
              {head(room, all)}
              {!closed && <div className="list-body">{body(room)}</div>}
            </section>
          );
        })}
        {search !== null && shown.length === 0 && (
          <div className="list-none" role="status">
            <strong>{search.text === null ? "No card matches." : `No card matches “${search.text}”.`}</strong>
            <Button size="sm" onClick={() => void ask({ ask: "clear-search" })}>
              Clear the search
            </Button>
          </div>
        )}
        {search === null && state.cards.length === 0 && (
          <div className="list-none">
            <strong>No cards yet.</strong>
            <Button
              size="sm"
              variant="primary"
              onClick={() => void ask({ ask: "new", what: "card", roomId: null })}
            >
              Make the first one
            </Button>
          </div>
        )}
      </div>
      {picking !== null && (
        <div className="list-bar" role="toolbar" aria-label="Selection">
          <Button onClick={() => setPicking(null)}>Cancel</Button>
          <strong aria-live="polite">{picking.size === 0 ? "Tap cards" : `${picking.size} selected`}</strong>
          {only !== undefined && (
            <Button
              icon
              aria-label="Actions"
              onClick={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                void ask({ ask: "menu", of: { cardId: only }, at: { x: box.left, y: box.top } });
              }}
            >
              ⋯
            </Button>
          )}
          <Button
            variant="primary"
            disabled={picking.size === 0}
            onClick={() => {
              void ask({ ask: "choose-room", cardIds: [...picking] });
              setPicking(null);
            }}
          >
            Move to…
          </Button>
        </div>
      )}
      {lift !== null && (
        <div ref={ghost} className="list-ghost" aria-hidden="true">
          {lift.over === null
            ? lift.name
            : `${lift.name} → ${rooms.find((room) => room.id === lift.over)?.name ?? ""}`}
        </div>
      )}
    </div>
  );
}
