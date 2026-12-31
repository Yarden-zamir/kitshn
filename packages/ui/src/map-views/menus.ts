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
  type ViewSubject,
} from "@kitshn/core/client";
import type { MenuItem } from "../primitives/Menu.tsx";
import { GATE_GLYPH, gateSentence } from "../rooms/ActionGate.tsx";
import { cardFace, cardLink } from "../rooms/face.ts";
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
  /** Why this person or the view that opened the menu may not do this, or null (`refusalOf`). */
  readonly stops: (request: ViewAsk) => string | null;
  readonly copy: (text: string) => void;
}

const off = (why: string | null) => (why === null ? {} : { disabled: true, hint: why });

/** Why the view may do none of these, or null. */
function stopsAll({ stops }: MenuFacts, requests: readonly ViewAsk[]): string | null {
  const whys = requests.map(stops);
  return whys.every((why) => why !== null) ? (whys[0] ?? null) : null;
}

/** What "Move to…" can lead to. */
const movesOf = ({ graph }: MenuFacts, cardIds: readonly CardId[]): ViewAsk[] =>
  [...graph.rooms.keys()]
    .filter((roomId) => cardIds.some((id) => graph.cards.get(id)?.roomId !== roomId))
    .map((roomId) => ({ ask: "move-cards", cardIds, roomId }));

/**
 * An entry that asks for something. It looks off, with the reason, where the person or the view may not do it. `then`:
 * what the person can go on to there. The entry is off too when none of that is allowed.
 */
function entry(
  facts: MenuFacts,
  item: Omit<MenuItem, "onSelect">,
  request: ViewAsk,
  then: readonly ViewAsk[] = [],
): MenuItem {
  const why = item.disabled === true ? null : (facts.stops(request) ?? stopsAll(facts, then));
  return { ...item, ...off(why), onSelect: () => facts.ask(request) };
}

const shareItem = (facts: MenuFacts, of: ViewSubject): MenuItem =>
  entry(facts, { id: "access", label: facts.shares ? "Share" : "Access Matrix" }, { ask: "share", of });
const historyItem = (facts: MenuFacts, of: ViewSubject): MenuItem[] =>
  facts.history ? [entry(facts, { id: "history", label: "View history" }, { ask: "open-history", of })] : [];

export function cardItems(facts: MenuFacts, card: Card): MenuItem[] {
  const { graph, snapshot, now, copy } = facts;
  const { id: cardId } = card;
  const address = checksAddress(snapshot.siteReleases[cardId]) ? null : cardFace(card).address;
  const edit = { op: "card.set_data", input: { cardId } } as const;
  return [
    entry(facts, { id: "open", label: "Open" }, { ask: "open-card", cardId }),
    // The card panel holds the name and notes (`CardAbout`).
    entry(facts, { id: "rename", label: "Rename or edit notes" }, { ask: "open-card", cardId }, [
      { ask: "rename-card", cardId, name: card.name },
    ]),
    ...(facts.icons && kernelGate(graph, snapshot.viewer, edit, now, gateOptionsOf(snapshot)).kind !== "deny"
      ? [entry(facts, { id: "icon", label: "Change icon…" }, { ask: "open-icons", cardId })]
      : []),
    shareItem(facts, { cardId }),
    entry(
      facts,
      { id: "move", label: "Move to…" },
      { ask: "choose-room", cardIds: [cardId] },
      movesOf(facts, [cardId]),
    ),
    ...historyItem(facts, { cardId }),
    { id: "copy-id", label: "Copy card ID", onSelect: () => copy(cardId) },
    address === null
      ? { id: "copy", label: "Copy link", onSelect: () => copy(cardLink(cardId)) }
      : { id: "copy", label: "Copy address", onSelect: () => copy(addressUrl(address) ?? address) },
    entry(
      facts,
      { id: "delete", label: "Delete card", danger: true, ...cardDeleteBlock(graph, card) },
      { ask: "delete-card", cardId },
    ),
  ];
}

/** The `main` of a card, for a view that shows it. */
export const mainItems = (facts: MenuFacts, cardId: CardId, main: ViewCard["main"]): MenuItem[] =>
  main === null
    ? []
    : [
        main.kind === "visit"
          ? entry(facts, { id: "main", label: "Visit" }, { ask: "visit", cardId })
          : entry(facts, { id: "main", label: main.title }, { ask: "run-action", cardId }),
      ];

/** Several cards at once. `card`: the one that somebody pressed. */
export function pickedItems(facts: MenuFacts, cardIds: readonly CardId[], card: Card): MenuItem[] {
  return [
    entry(
      facts,
      { id: "move", label: `Move ${cardIds.length} cards to…` },
      { ask: "choose-room", cardIds },
      movesOf(facts, cardIds),
    ),
    entry(facts, { id: "one", label: `Open ${cardFace(card).title}` }, { ask: "open-card", cardId: card.id }),
    entry(facts, { id: "clear", label: "Clear the selection" }, { ask: "select", cardIds: [] }),
  ];
}

const isFilled = (graph: Graph, room: Room) =>
  [...graph.cards.values()].some((card) => card.roomId === room.id) ||
  [...graph.rooms.values()].some((each) => each.parentRoomId === room.id);

function deleteItem(facts: MenuFacts, room: Room, label: string): MenuItem {
  const { graph } = facts;
  const isPrivate = room.id === PRIVATE_ROOM_ID;
  const stays = isPrivate || isFilled(graph, room);
  const item = {
    id: "delete",
    label,
    danger: true,
    disabled: stays,
    ...(stays
      ? { hint: isPrivate ? "The Private room stays." : "Move its cards and folders out first." }
      : {}),
  };
  return entry(facts, item, { ask: "delete-room", roomId: room.id });
}

const renameItem = (facts: MenuFacts, { id: roomId, name }: Room, nameHere: boolean) =>
  entry(facts, { id: "rename", label: "Rename" }, { ask: "edit-name", of: { roomId }, here: nameHere }, [
    { ask: "rename-room", roomId, name },
  ]);

/** The entries of a top-level Room. `nameHere`: the view draws the field for the name. */
export function roomItems(facts: MenuFacts, room: Room, nameHere: boolean): MenuItem[] {
  const { copy } = facts;
  const { id: roomId } = room;
  // The kernel never wires or renames Private.
  const isPrivate = roomId === PRIVATE_ROOM_ID;
  const of = { roomId };
  return [
    ...(!isPrivate || facts.shares ? [shareItem(facts, of)] : []),
    ...(isPrivate ? [] : [renameItem(facts, room, nameHere)]),
    ...historyItem(facts, of),
    { id: "copy-id", label: "Copy Room ID", onSelect: () => copy(roomId) },
    entry(facts, { id: "folder", label: "New folder" }, { ask: "new-folder", roomId }),
    deleteItem(facts, room, "Delete room"),
  ];
}

const homesOf = ({ graph }: MenuFacts, folder: Room) =>
  topRooms(graph).filter((room) => room.id !== PRIVATE_ROOM_ID && room.id !== folder.parentRoomId);

/** The Rooms that a Folder can move into, with the gate of each move under its name. */
export const folderMoveItems = (facts: MenuFacts, folder: Room): MenuItem[] => {
  const { graph, snapshot, now } = facts;
  return homesOf(facts, folder).map((room) => {
    const call = { op: "room.move", input: { roomId: folder.id, toParentRoomId: room.id } } as const;
    const gate = kernelGate(graph, snapshot.viewer, call, now, gateOptionsOf(snapshot));
    const item = {
      id: `move-${room.id}`,
      label: gate.kind === "allow" ? room.name : `${room.name} ${GATE_GLYPH[gate.kind]}`,
      disabled: gate.kind === "deny",
      ...(gate.kind === "allow" ? {} : { hint: gateSentence(gate) }),
    };
    return entry(facts, item, { ask: "move-room", roomId: folder.id, toRoomId: room.id });
  });
};

/** The entries of a Folder. `onMove` opens the list of Rooms in place of the menu. */
export function folderItems(
  facts: MenuFacts,
  folder: Room,
  nameHere: boolean,
  onMove: () => void,
): MenuItem[] {
  const { copy } = facts;
  const { id: roomId } = folder;
  const of = { roomId };
  return [
    shareItem(facts, of),
    renameItem(facts, folder, nameHere),
    ...historyItem(facts, of),
    { id: "copy-id", label: "Copy Folder ID", onSelect: () => copy(roomId) },
    {
      id: "move",
      label: "Move to…",
      ...off(
        stopsAll(
          facts,
          homesOf(facts, folder).map((home) => ({ ask: "move-room", roomId, toRoomId: home.id })),
        ),
      ),
      onSelect: onMove,
    },
    entry(facts, { id: "room", label: "Turn into Room" }, { ask: "turn-into-room", folderId: roomId }),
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
