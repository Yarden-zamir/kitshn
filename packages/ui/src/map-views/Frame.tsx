// FIRST VERSION, to look at: the frame around the List. In the real one, the menus, dialogs and moves come out of
// RoomsMap.tsx, and the Map gets the same frame.
import { type CardId, type Graph, type MemberId, type Room, type RoomId } from "@kitshn/core/client";
import { useMemo, useState, useSyncExternalStore, type ComponentType } from "react";
import type { AskView } from "../ask/model.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import type { Activity } from "../rooms/activity.ts";
import { cardFace } from "../rooms/face.ts";
import { MoveTo } from "../rooms/MoveTo.tsx";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { moveCards, type useRooms } from "../rooms/store.ts";
import type { ViewProps, ViewRequest } from "@kitshn/core/client";
import { viewStateOf } from "./state.ts";

const media = (query: string) => ({
  subscribe: (onChange: () => void) => {
    const list = window.matchMedia(query);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  },
  now: () => window.matchMedia(query).matches,
});
const PHONE = media("(max-width: 720px)");
const TOUCH = media("(pointer: coarse)");
const STILL = media("(prefers-reduced-motion: reduce)");
export const usePhone = () => useSyncExternalStore(PHONE.subscribe, PHONE.now);

export interface FrameProps {
  readonly view: ComponentType<ViewProps>;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly store: ReturnType<typeof useRooms>;
  readonly selection: ReadonlySet<CardId>;
  readonly openCard: CardId | null;
  readonly search: string;
  readonly spotlight: CardId | null;
  readonly activity: ReadonlyMap<CardId, Activity>;
  readonly asksToAnswer: readonly AskView[];
  readonly myAsks: readonly AskView[];
  readonly onOpenCard: (cardId: CardId) => void;
  readonly onSelect: (cards: ReadonlySet<CardId>) => void;
  readonly onSearch: (text: string) => void;
  readonly onHistory: (init: { readonly cardId?: CardId; readonly roomId?: RoomId }) => void;
  readonly onRequest: (id: AskView["id"]) => void;
  readonly onNew: (what: "card" | "room") => void;
}

export function ViewFrame(props: FrameProps) {
  const { view: View, graph, snapshot, now, store, selection, openCard, search, spotlight, activity } = props;
  const { asksToAnswer, myAsks } = props;
  const [menu, setMenu] = useState<{ label: string; items: readonly MenuItem[]; at: MenuAnchor } | null>(
    null,
  );
  const [moving, setMoving] = useState<readonly CardId[] | null>(null);
  const phone = usePhone();
  const touch = useSyncExternalStore(TOUCH.subscribe, TOUCH.now);
  const stillness = useSyncExternalStore(STILL.subscribe, STILL.now);
  const state = useMemo(
    () =>
      viewStateOf({
        graph,
        snapshot,
        now,
        selection,
        openCard,
        search,
        spotlight,
        activity,
        actions: store.actions,
        asksToAnswer,
        myAsks,
        look: { dark: false, phone, touch, stillness },
      }),
    [
      graph,
      snapshot,
      now,
      selection,
      openCard,
      search,
      spotlight,
      activity,
      store.actions,
      asksToAnswer,
      myAsks,
      phone,
      touch,
      stillness,
    ],
  );
  const cardsOf = (ids: readonly CardId[]) => ids.flatMap((id) => graph.cards.get(id) ?? []);
  const later = (what: string) => () => store.setNotice(`${what}: comes with the real version.`);

  const cardMenu = (id: CardId): MenuItem[] => [
    { id: "open", label: "Open", onSelect: () => props.onOpenCard(id) },
    { id: "share", label: "Share", onSelect: later("Share") },
    { id: "move", label: "Move to…", onSelect: () => setMoving([id]) },
    { id: "history", label: "View history", onSelect: () => props.onHistory({ cardId: id }) },
    { id: "delete", label: "Delete card", danger: true, onSelect: later("Delete") },
  ];
  const roomMenu = (room: Room): MenuItem[] => [
    { id: "share", label: "Share", onSelect: later("Share") },
    { id: "rename", label: "Rename", onSelect: later("Rename") },
    { id: "history", label: "View history", onSelect: () => props.onHistory({ roomId: room.id }) },
    { id: "folder", label: "New folder", onSelect: later("New folder") },
  ];

  const ask = async (request: ViewRequest) => {
    switch (request.ask) {
      case "open-card":
        if (!graph.cards.has(request.cardId)) return "refused";
        props.onOpenCard(request.cardId);
        return "done";
      case "select":
        props.onSelect(new Set(request.cardIds));
        return "done";
      case "main": {
        const card = state.cards.find((each) => each.id === request.cardId);
        if (!card?.main) return "refused";
        if (card.main.kind === "visit") window.open(card.main.url, "_blank", "noopener");
        else later(`${card.main.title} on ${card.name}`)();
        return "done";
      }
      case "move-cards": {
        const { ok } = await moveCards(store, graph, cardsOf(request.cardIds), request.roomId, {
          click: true,
        });
        return ok ? "done" : "refused";
      }
      case "choose-room":
        setMoving(request.cardIds);
        return "done";
      case "menu": {
        if ("cardId" in request.of) {
          const card = graph.cards.get(request.of.cardId);
          if (!card) return "refused";
          setMenu({ label: `${cardFace(card).title} actions`, items: cardMenu(card.id), at: request.at });
          return "done";
        }
        const room = graph.rooms.get(request.of.roomId);
        if (!room) return "refused";
        setMenu({ label: `${room.name} actions`, items: roomMenu(room), at: request.at });
        return "done";
      }
      case "new":
        if (request.what === "folder") return "unknown";
        props.onNew(request.what);
        return "done";
      case "open-request":
        props.onRequest(request.askId);
        return "done";
      case "clear-search":
        props.onSearch("");
        return "done";
      default:
        return "unknown";
    }
  };

  const movingCards = moving === null ? [] : cardsOf(moving);
  const [first] = movingCards;
  return (
    <>
      <View state={state} ask={ask} />
      {menu && (
        <MenuPopover label={menu.label} items={menu.items} anchor={menu.at} onClose={() => setMenu(null)} />
      )}
      {first && (
        <Dialog
          open
          onClose={() => setMoving(null)}
          heading={`Move ${movingCards.length === 1 ? cardFace(first).title : `${movingCards.length} cards`} to…`}
        >
          <MoveTo
            graph={graph}
            cards={movingCards}
            viewer={snapshot.viewer as MemberId}
            now={now}
            admin={snapshot.admin}
            pauseMode={snapshot.pauseMode}
            always
            onMove={(toRoomId, intent) => {
              setMoving(null);
              void moveCards(store, graph, movingCards, toRoomId, { intent });
            }}
          />
        </Dialog>
      )}
    </>
  );
}
