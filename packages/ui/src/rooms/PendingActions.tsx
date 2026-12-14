// The new cards, Folders and Rooms of this tab that wait for the Worker or a passkey (pending-actions.ts): a dashed
// ghost where each one will land, mini tiles of the cards that a flow moves into it, and a dashed connector from each
// of those cards. A move draws as a pending move instead (PendingMoves.tsx), a delete or a rename as a mark on its tile.
import {
  cardTarget,
  roomTarget,
  targetKey,
  type Card,
  type Graph,
  type Room,
  type RoomId,
  type Target,
} from "@kitshn/core/client";
import type { CSSProperties } from "react";
import { cx } from "../primitives/cx.ts";
import { cardFace } from "./face.ts";
import type { Box } from "./grid.ts";
import type { RoomBox } from "./model.ts";
import { createLabel, markText, markWords, type PendingAction, type PendingMark } from "./pending-actions.ts";
import type { Arrival } from "./pending-moves.ts";
import { connectorPath, itemBox } from "./PendingMoves.tsx";

/** A new card or Folder that waits in a Room. */
export interface ArrivalGhost extends Arrival {
  readonly kind: "card" | "folder";
  readonly name: string;
  /** The cards that the flow moves into the new Folder. */
  readonly cards: readonly Card[];
  readonly label: string;
  readonly passkey: boolean;
}

/** A new top-level Room that waits: the layout gives it the place that the Room will take. */
export interface GhostRoom {
  readonly room: Room;
  readonly cards: readonly Card[];
  readonly label: string;
  readonly passkey: boolean;
}

/** The cards that a flow moves into a new Room or Folder, and where that Room or Folder is drawn now. */
export interface Flow {
  readonly key: string;
  readonly cards: readonly Card[];
  readonly to:
    { readonly kind: "arrival"; readonly key: string } | { readonly kind: "room"; readonly roomId: RoomId };
  readonly passkey: boolean;
}

export interface ActionPlan {
  readonly arrivals: readonly ArrivalGhost[];
  readonly rooms: readonly GhostRoom[];
  readonly flows: readonly Flow[];
  /** The mark of a Room or Folder that a flow already made, while its cards are still on the way. */
  readonly created: ReadonlyMap<string, PendingMark>;
}

/** The id of the ghost of a new top-level Room. It never collides with a Worker id (`room-…`). */
const ghostRoomId = (actionId: number, index: number) => `pending-room-${actionId}-${index}` as RoomId;

/** What the pending actions add to the map: new cards, Folders and Rooms, and the flows of cards into them. */
export function pendingActionPlan(graph: Graph, actions: readonly PendingAction[]): ActionPlan {
  const arrivals: ArrivalGhost[] = [];
  const rooms: GhostRoom[] = [];
  const flows: Flow[] = [];
  const created = new Map<string, PendingMark>();
  for (const action of actions) {
    const { passkey } = action;
    let made = 0;
    action.steps.forEach((step, index) => {
      const key = `${action.id}-${index}`;
      if (step.kind === "create-card") {
        const to = graph.rooms.get(step.roomId);
        if (to)
          arrivals.push({
            key,
            to,
            slot: null,
            kind: "card",
            name: step.name,
            cards: [],
            label: "Creating…",
            passkey,
          });
        return;
      }
      if (step.kind !== "create-room") return;
      // A flow makes its Rooms in step order, so the n-th Room that it made is the n-th `create-room`.
      const realId = action.created[made];
      made += 1;
      const cards = step.cardIds.flatMap((id) => graph.cards.get(id) ?? []);
      const label = createLabel(step);
      if (realId !== undefined && graph.rooms.has(realId)) {
        created.set(targetKey(roomTarget(realId)), { tone: "create", label, passkey });
        if (cards.length > 0) flows.push({ key, cards, to: { kind: "room", roomId: realId }, passkey });
        return;
      }
      if (step.parentRoomId !== null) {
        const to = graph.rooms.get(step.parentRoomId);
        if (!to) return;
        arrivals.push({
          key,
          to,
          slot: step.slot ?? null,
          kind: "folder",
          name: step.name,
          cards,
          label,
          passkey,
        });
        if (cards.length > 0) flows.push({ key, cards, to: { kind: "arrival", key }, passkey });
        return;
      }
      const room: Room = { id: ghostRoomId(action.id, index), parentRoomId: null, name: step.name };
      rooms.push({ room, cards, label, passkey });
      if (cards.length > 0) flows.push({ key, cards, to: { kind: "room", roomId: room.id }, passkey });
    });
  }
  return { arrivals, rooms, flows, created };
}

/**
 * The box of the tile that stands for `target` on the map now: a card in a top-level Room, the Folder tile of a card
 * or Folder in a Folder, or the frame of a top-level Room. null when no box shows it.
 */
export function tileBox(graph: Graph, boxes: readonly RoomBox[], target: Target): Box | null {
  const topOf = (roomId: RoomId) => graph.rooms.get(roomId)?.parentRoomId ?? roomId;
  if (target.targetKind === "room") {
    const top = boxes.find((box) => box.room.id === target.targetId);
    if (top) return top;
  }
  const roomId =
    target.targetKind === "card"
      ? graph.cards.get(target.targetId)?.roomId
      : graph.rooms.get(target.targetId)?.parentRoomId;
  if (roomId == null) return null;
  const box = boxes.find((each) => each.room.id === topOf(roomId));
  if (!box) return null;
  const key =
    target.targetKind === "card" && roomId === box.room.id
      ? targetKey(cardTarget(target.targetId))
      : targetKey(roomTarget(target.targetKind === "room" ? target.targetId : roomId));
  const item = box.items.find((each) => each.rect.id === key);
  return item ? itemBox(box, item.rect) : null;
}

/** The connectors of the flows: one from each card (or its Folder) to where the new Room or Folder is drawn. */
export function flowLinks(
  graph: Graph,
  boxes: readonly RoomBox[],
  flows: readonly Flow[],
  arrivalBoxes: ReadonlyMap<string, Box>,
): { readonly key: string; readonly path: string }[] {
  return flows.flatMap((flow) => {
    const to =
      flow.to.kind === "arrival"
        ? arrivalBoxes.get(flow.to.key)
        : (tileBox(graph, boxes, roomTarget(flow.to.roomId)) ?? undefined);
    if (to === undefined) return [];
    const seen = new Set<string>();
    return flow.cards.flatMap((card) => {
      if (flow.to.kind === "room" && card.roomId === flow.to.roomId) return [];
      const from = tileBox(graph, boxes, cardTarget(card.id));
      // Two cards of one Folder start at its tile: one connector is enough. A card already inside draws none.
      const id = from === null ? "" : `${from.x},${from.y}`;
      if (from === null || seen.has(id) || (from.x === to.x && from.y === to.y)) return [];
      seen.add(id);
      return [{ key: `${flow.key}-${card.id}`, path: connectorPath(from, to) }];
    });
  });
}

const at = (box: Box): CSSProperties => ({ left: box.x, top: box.y, width: box.width, height: box.height });

/** The names of up to three cards of a ghost, and `+2` for the rest. */
function MiniCards({ cards }: { readonly cards: readonly Card[] }) {
  if (cards.length === 0) return null;
  const shown = cards.slice(0, 3);
  return (
    <span className="pending-minis" aria-hidden="true">
      {shown.map((card) => (
        <span key={card.id} className="pending-mini clip">
          {cardFace(card).title}
        </span>
      ))}
      {cards.length > shown.length && (
        <span className="pending-mini more">+{cards.length - shown.length}</span>
      )}
    </span>
  );
}

const cardsWords = (cards: readonly Card[]) =>
  cards.length === 0 ? "" : ` with ${cards.map((card) => cardFace(card).title).join(", ")}`;

/** The ghosts and connectors of the new cards, Folders and Rooms under way. None takes a click: each ends by itself. */
export function PendingActionLayer({
  arrivals,
  rooms,
  links,
}: {
  readonly arrivals: readonly { readonly ghost: ArrivalGhost; readonly box: Box }[];
  readonly rooms: readonly { readonly ghost: GhostRoom; readonly box: Box }[];
  readonly links: readonly { readonly key: string; readonly path: string }[];
}) {
  if (arrivals.length === 0 && rooms.length === 0 && links.length === 0) return null;
  return (
    <>
      {rooms.map(({ ghost, box }) => (
        <section
          key={ghost.room.id}
          role="status"
          className={cx("pending-room", ghost.passkey && "mark-passkey")}
          style={at(box)}
          aria-label={`New Room ${ghost.room.name}${cardsWords(ghost.cards)}: ${markWords(ghost)}`}
        >
          <span className="pending-room-tab clip">{ghost.room.name}</span>
          <MiniCards cards={ghost.cards} />
          <span className="tag pending-tag clip">{markText(ghost)}</span>
        </section>
      ))}
      {links.length > 0 && (
        <svg className="pending-links" aria-hidden="true">
          <defs>
            <marker
              id="action-arrow"
              viewBox="-1 -1 12 12"
              refX="7"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" className="pending-arrow mine" />
            </marker>
          </defs>
          {links.map(({ key, path }) => (
            <g key={key} className="pending-link mine flight">
              <path d={path} className="pending-case" />
              <path d={path} className="pending-line" markerEnd="url(#action-arrow)" />
            </g>
          ))}
        </svg>
      )}
      {arrivals.map(({ ghost, box }) => (
        <div
          key={ghost.key}
          role="status"
          className={cx("pending-ghost", "mine", "flight", "arrival", ghost.kind)}
          style={at(box)}
          aria-label={`New ${ghost.kind === "folder" ? "Folder" : "card"} ${ghost.name}${cardsWords(ghost.cards)} in ${ghost.to.name}: ${markWords(ghost)}`}
        >
          <span className="pending-ghost-title clip">{ghost.name}</span>
          {ghost.to.parentRoomId !== null && (
            <span className="pending-ghost-into clip">into {ghost.to.name}</span>
          )}
          <MiniCards cards={ghost.cards} />
          <span className="tag pending-tag clip">{markText(ghost)}</span>
        </div>
      ))}
    </>
  );
}
