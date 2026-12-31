import {
  KITSHN_ROOM_ID,
  holdsGrant,
  organizeRequirements,
  organizeGrants,
  roomTarget,
  type AskId,
  type Card,
  type Graph,
  type GraphInput,
  type MemberId,
  type OpName,
  type OpResult,
  type Organization,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { listenTo } from "../lib/map-requests.ts";
import { gateOptionsOf, gateOf, type Gate, type GateOptions } from "./impact.ts";
import type { RoomsSnapshot } from "./source.ts";
import type { FlightSlot, RoomsStore } from "./store.ts";

export const movesOf = (cards: readonly Card[]) =>
  cards.map(({ id, roomId }) => ({ cardId: id, fromRoomId: roomId }));

export function organizeGate(
  graph: Graph,
  snapshot: RoomsSnapshot,
  input: Organization,
  now: number,
  options: GateOptions = gateOptionsOf(snapshot),
): Gate {
  if ((options.pauseMode ?? snapshot.pauseMode) !== "off")
    return { kind: "deny", label: "Paused", reason: "kitshn is paused." };
  const parent = input.parentRoomId ?? KITSHN_ROOM_ID;
  if (!graph.rooms.has(parent)) return { kind: "deny", reason: `Needs control on ${parent}.` };
  const gate = gateOf(graph, snapshot.viewer, organizeRequirements(graph, input), now, options);
  if (gate.kind === "deny" || options.complete === false) return gate;
  const grants = organizeGrants(input);
  const canGrant = (passkey: boolean) =>
    grants.every((wire) => holdsGrant(graph, snapshot.viewer, passkey, wire, now));
  if (!canGrant(true)) return { kind: "deny", reason: "A Wire gives more access than you hold." };
  if (!canGrant(false)) return { kind: "passkey", reason: "A Wire needs your passkey." };
  return gate;
}

/**
 * The last approval makes the Room without this page. While the page is open it sends the same call again, which only
 * answers what was made, for what belongs to the page: the place of the Room there and its name.
 */
function onceApproved(store: Pick<RoomsStore, "run">, askId: AskId, read: () => void) {
  const stop = listenTo(askId, {
    waits: () => {},
    lost: () => {},
    // It can end before `listenTo` answers.
    ended: () =>
      queueMicrotask(() => {
        stop();
        void store.run("ask.read", { askId }, { quiet: true }).then((answer) => {
          if (answer.ok && answer.data.nextAction?.kind === "done") read();
        });
      }),
    beside: true,
  });
}

/** Allocate one id on the gesture. Retries and approval continuations keep this input. */
export async function organize(
  store: Pick<RoomsStore, "run" | "runBatch" | "setNotice">,
  input: Organization,
  options: {
    gate?: Gate;
    slot?: FlightSlot;
    onCommit?: (roomId: RoomId) => void;
    onAnswer?: (result: OpResult<OpName> | undefined) => void;
    intent?: string | undefined;
    view?: MemberId | undefined;
  } = {},
): Promise<RoomId | null> {
  if (options.gate?.kind === "deny") {
    store.setNotice(options.gate.reason);
    return null;
  }
  const call = {
    name: "organize.createRoomAndMove",
    input: { ...input, requestId: crypto.randomUUID() },
  } as const;
  const send = (click: boolean) =>
    store.runBatch([call], {
      click,
      intent: options.intent,
      view: options.view,
      passkey: options.gate === undefined ? undefined : options.gate.kind === "passkey",
      folderSlot: options.slot,
      onCommit: ([done]) => {
        if (done?.ok && "roomId" in done.data) options.onCommit?.(done.data.roomId);
      },
    });
  const [result] = await send(true);
  if (result && !result.ok && "askId" in result && options.onCommit)
    onceApproved(store, result.askId as AskId, () => void send(false));
  options.onAnswer?.(result);
  return result?.ok && "roomId" in result.data ? result.data.roomId : null;
}

/** Project the same card and Wire changes for the matrix preview and demo. */
export function organizedGraph(
  graph: GraphInput,
  plan: Pick<Organization, "name" | "parentRoomId" | "wires" | "cards"> & {
    folders: readonly RoomId[];
    remove: readonly WireId[];
  },
  roomId: RoomId,
): GraphInput {
  const moving = new Set(plan.cards.map(({ cardId }) => cardId));
  const remove = new Set(plan.remove);
  return {
    ...graph,
    rooms: [
      ...graph.rooms.filter((room) => !plan.folders.includes(room.id)),
      { id: roomId, name: plan.name, parentRoomId: plan.parentRoomId },
    ],
    cards: graph.cards.map((card) => (moving.has(card.id) ? { ...card, roomId } : card)),
    wires: [
      ...graph.wires.filter((wire) => !remove.has(wire.id)),
      ...plan.wires.map((fields, index) => ({
        ...fields,
        ...roomTarget(roomId),
        id: `${roomId}-wire-${index}` as WireId,
      })),
    ],
  };
}
