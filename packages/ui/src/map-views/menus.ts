// The menus of kitshn for a card, a Room, a Folder and several cards. Each entry is a request of the view that opened the
// menu, so the frame checks it when somebody chooses it, and not only when the menu opens.
import {
  PRIVATE_ROOM_ID,
  type Card,
  type CardId,
  type Graph,
  type Room,
  type ViewAsk,
  type ViewCard,
  type ViewMenuEntry,
} from "@kitshn/core/client";
import type { MenuItem } from "../primitives/Menu.tsx";
import { GATE_GLYPH, gateSentence } from "../rooms/ActionGate.tsx";
import { cardFace } from "../rooms/face.ts";
import { gateOptionsOf, kernelGate } from "../rooms/impact.ts";
import { cardDeleteBlock, topRooms } from "../rooms/model.ts";
import { checksAddress } from "../rooms/site-face.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";

export interface MenuFacts {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  /** Combined approvals name the sharing panel "Share". */
  readonly shares: boolean;
  readonly history: boolean;
  readonly icons: boolean;
  readonly ask: (request: ViewAsk) => void;
  readonly copy: (text: string) => void;
}

const shareItem = (
  { shares, ask }: MenuFacts,
  of: Extract<ViewAsk, { ask: "open-history" }>["of"],
): MenuItem => ({
  id: "access",
  label: shares ? "Share" : "Access Matrix",
  onSelect: () => ask({ ask: "share", of }),
});
const historyItem = (
  { history, ask }: MenuFacts,
  of: Extract<ViewAsk, { ask: "open-history" }>["of"],
): MenuItem[] =>
  history ? [{ id: "history", label: "View history", onSelect: () => ask({ ask: "open-history", of }) }] : [];

export function cardItems(facts: MenuFacts, card: Card): MenuItem[] {
  const { graph, snapshot, now, ask, copy } = facts;
  const { id: cardId } = card;
  const address = checksAddress(snapshot.siteReleases[cardId]) ? null : cardFace(card).address;
  const edit = { op: "card.set_data", input: { cardId } } as const;
  return [
    { id: "open", label: "Open", onSelect: () => ask({ ask: "open-card", cardId }) },
    // The card panel holds the name and notes (`CardAbout`).
    { id: "rename", label: "Rename or edit notes", onSelect: () => ask({ ask: "open-card", cardId }) },
    ...(facts.icons && kernelGate(graph, snapshot.viewer, edit, now, gateOptionsOf(snapshot)).kind !== "deny"
      ? [{ id: "icon", label: "Change icon…", onSelect: () => ask({ ask: "open-icons", cardId }) }]
      : []),
    shareItem(facts, { cardId }),
    { id: "move", label: "Move to…", onSelect: () => ask({ ask: "choose-room", cardIds: [cardId] }) },
    ...historyItem(facts, { cardId }),
    { id: "copy-id", label: "Copy card ID", onSelect: () => copy(cardId) },
    {
      id: "copy",
      label: "Copy address",
      disabled: address === null,
      onSelect: () => {
        if (address !== null) copy(addressUrl(address) ?? address);
      },
    },
    {
      id: "delete",
      label: "Delete card",
      danger: true,
      ...cardDeleteBlock(graph, card),
      onSelect: () => ask({ ask: "delete-card", cardId }),
    },
  ];
}

/** The `main` of a card, for a view that shows it. */
export const mainItems = ({ ask }: MenuFacts, cardId: CardId, main: ViewCard["main"]): MenuItem[] =>
  main === null
    ? []
    : [
        main.kind === "visit"
          ? { id: "main", label: "Visit", onSelect: () => ask({ ask: "visit", cardId }) }
          : { id: "main", label: main.title, onSelect: () => ask({ ask: "run-action", cardId }) },
      ];

/** Several cards at once. `card`: the one that somebody pressed. */
export function pickedItems({ ask }: MenuFacts, cardIds: readonly CardId[], card: Card): MenuItem[] {
  return [
    {
      id: "move",
      label: `Move ${cardIds.length} cards to…`,
      onSelect: () => ask({ ask: "choose-room", cardIds }),
    },
    {
      id: "one",
      label: `Open ${cardFace(card).title}`,
      onSelect: () => ask({ ask: "open-card", cardId: card.id }),
    },
    { id: "clear", label: "Clear the selection", onSelect: () => ask({ ask: "select", cardIds: [] }) },
  ];
}

const isFilled = (graph: Graph, room: Room) =>
  [...graph.cards.values()].some((card) => card.roomId === room.id) ||
  [...graph.rooms.values()].some((each) => each.parentRoomId === room.id);

function deleteItem({ graph, ask }: MenuFacts, room: Room, label: string): MenuItem {
  const isPrivate = room.id === PRIVATE_ROOM_ID;
  const stays = isPrivate || isFilled(graph, room);
  return {
    id: "delete",
    label,
    danger: true,
    disabled: stays,
    ...(stays
      ? { hint: isPrivate ? "The Private room stays." : "Move its cards and folders out first." }
      : {}),
    onSelect: () => ask({ ask: "delete-room", roomId: room.id }),
  };
}

/** The entries of a top-level Room. `nameHere`: the view draws the field for the name. */
export function roomItems(facts: MenuFacts, room: Room, nameHere: boolean): MenuItem[] {
  const { ask, copy } = facts;
  const { id: roomId } = room;
  // The kernel never wires or renames Private.
  const isPrivate = roomId === PRIVATE_ROOM_ID;
  const of = { roomId };
  return [
    ...(!isPrivate || facts.shares ? [shareItem(facts, of)] : []),
    ...(isPrivate
      ? []
      : [
          {
            id: "rename",
            label: "Rename",
            onSelect: () => ask({ ask: "edit-name", of, here: nameHere }),
          },
        ]),
    ...historyItem(facts, of),
    { id: "copy-id", label: "Copy Room ID", onSelect: () => copy(roomId) },
    { id: "folder", label: "New folder", onSelect: () => ask({ ask: "new-folder", roomId }) },
    deleteItem(facts, room, "Delete room"),
  ];
}

/** The Rooms that a Folder can move into, with the gate of each move under its name. */
export const folderMoveItems = ({ graph, snapshot, now, ask }: MenuFacts, folder: Room): MenuItem[] =>
  topRooms(graph)
    .filter((room) => room.id !== PRIVATE_ROOM_ID && room.id !== folder.parentRoomId)
    .map((room) => {
      const call = { op: "room.move", input: { roomId: folder.id, toParentRoomId: room.id } } as const;
      const gate = kernelGate(graph, snapshot.viewer, call, now, gateOptionsOf(snapshot));
      return {
        id: `move-${room.id}`,
        label: gate.kind === "allow" ? room.name : `${room.name} ${GATE_GLYPH[gate.kind]}`,
        disabled: gate.kind === "deny",
        ...(gate.kind === "allow" ? {} : { hint: gateSentence(gate) }),
        onSelect: () => ask({ ask: "move-room", roomId: folder.id, toRoomId: room.id }),
      };
    });

/** The entries of a Folder. `onMove` opens the list of Rooms in place of the menu. */
export function folderItems(
  facts: MenuFacts,
  folder: Room,
  nameHere: boolean,
  onMove: () => void,
): MenuItem[] {
  const { ask, copy } = facts;
  const { id: roomId } = folder;
  const of = { roomId };
  return [
    shareItem(facts, of),
    { id: "rename", label: "Rename", onSelect: () => ask({ ask: "edit-name", of, here: nameHere }) },
    ...historyItem(facts, of),
    { id: "copy-id", label: "Copy Folder ID", onSelect: () => copy(roomId) },
    { id: "move", label: "Move to…", onSelect: onMove },
    {
      id: "room",
      label: "Turn into Room",
      onSelect: () => ask({ ask: "turn-into-room", folderId: roomId }),
    },
    deleteItem(facts, folder, "Delete folder"),
  ];
}

/** The menu with what the view adds. `open` shows the entries behind one of them. */
export function withEntries(
  items: readonly MenuItem[],
  entries: readonly ViewMenuEntry[],
  open: (more: NonNullable<ViewMenuEntry["more"]>) => void,
): readonly MenuItem[] {
  let all = items;
  for (const { id, label, hint, disabled, before, more } of entries) {
    const item: MenuItem = {
      id,
      label,
      ...(hint !== undefined && { hint }),
      ...(disabled !== undefined && { disabled }),
      onSelect: () => {
        if (more) open(more);
      },
    };
    const same = all.findIndex((each) => each.id === id);
    const at = same !== -1 ? same : all.findIndex((each) => each.id === before);
    all = at === -1 ? [...all, item] : [...all.slice(0, at), item, ...all.slice(same === -1 ? at : at + 1)];
  }
  return all;
}
