// Makes the state of a view (contract.ts) from what the page holds. Each view gets the same one, so none of them reads
// the map, its Wires or its Members itself.
import {
  effectiveAudience,
  everyoneViews,
  cardTarget,
  parseCardIcon,
  PRIVATE_ROOM_ID,
  suppliedIcon,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
} from "@kitshn/core/client";
import type { AskView } from "../ask/model.ts";
import type { DotState } from "../primitives/Dot.tsx";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { actionsOf, manualActions } from "../rooms/actions.ts";
import { activityLabel, isRunning, type Activity } from "../rooms/activity.ts";
import { cardFace, lookName, lookOf } from "../rooms/face.ts";
import { alertBadge, alertsOf, effectiveStatus, healthOf, healthText } from "../rooms/health.ts";
import { iconUrl } from "../rooms/CardMark.tsx";
import { gateOptionsOf } from "../rooms/impact.ts";
import { litCardIds, mapRooms, publicRoomIds, searchReach } from "../rooms/model.ts";
import type { PendingAction } from "../rooms/pending-actions.ts";
import { flightMoves, pendingMoves, type MovePath } from "../rooms/pending-moves.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import {
  VIEW_CONTRACT,
  type ViewCard,
  type ViewHealth,
  type ViewIcon,
  type ViewMain,
  type ViewPending,
  type ViewRoom,
  type ViewState,
} from "@kitshn/core/client";

export interface FrameFacts {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly selection: ReadonlySet<CardId>;
  readonly openCard: CardId | null;
  readonly search: string;
  readonly spotlight: CardId | null;
  readonly activity: ReadonlyMap<CardId, Activity>;
  readonly actions: readonly PendingAction[];
  readonly asksToAnswer: readonly AskView[];
  readonly myAsks: readonly AskView[];
  readonly look: ViewState["look"];
}

const HEALTH: Readonly<Record<DotState, ViewHealth>> = {
  online: "ok",
  offline: "problem",
  stopped: "off",
  unknown: "unknown",
};

export function iconOf(card: Card): ViewIcon {
  const choice = parseCardIcon(card.icon);
  const basic = cardFace(card).icon;
  const own = basic.kind === "text" ? basic.text : null;
  const symbol = basic.kind === "glyph" ? basic.name : "card";
  if (choice?.kind === "symbol")
    return { symbol: choice.symbol, tint: choice.color, text: null, image: null };
  if (choice?.kind === "emoji") return { symbol, tint: null, text: choice.text, image: null };
  if (choice?.kind === "cap")
    return { symbol, tint: null, text: suppliedIcon(card, choice.key) ?? own, image: null };
  return { symbol, tint: null, text: own, image: choice?.kind === "image" ? iconUrl(card) : null };
}

export function viewStateOf(facts: FrameFacts): ViewState {
  const { graph, snapshot, now, activity } = facts;
  const lit = litCardIds(graph, now);
  const publicRooms = publicRoomIds(graph, now);
  const gates = gateOptionsOf(snapshot);
  const pending = new Map<string, ViewPending>();
  const noteMove = ({ subject, to }: MovePath, more: Pick<ViewPending, "waits" | "askId">, tail: string) =>
    pending.set(subject.kind === "card" ? subject.card.id : subject.room.id, {
      kind: "move",
      toRoomId: to.id,
      ...more,
      label: `Moves to ${to.name}${tail}`,
    });
  for (const move of pendingMoves(graph, facts.asksToAnswer, facts.myAsks, now))
    noteMove(
      move,
      { waits: "approval", askId: move.ask.id },
      move.mine ? `, waits for ${move.ask.approver}` : `, ${move.ask.caller.name} asks you`,
    );
  for (const move of flightMoves(graph, facts.actions))
    noteMove(
      move,
      { waits: move.flight.passkey ? "passkey" : "kitshn", askId: null },
      move.flight.passkey ? ", waits for your passkey" : "…",
    );

  // The order of the pager of the Map: Private first, then by name, and Folders by name.
  const all = mapRooms(graph).sort(
    (a, b) =>
      Number(b.id === PRIVATE_ROOM_ID) - Number(a.id === PRIVATE_ROOM_ID) || a.name.localeCompare(b.name),
  );
  const top = all.filter((room) => room.parentRoomId === null);
  const colors = new Map<RoomId, number>(
    top.filter((room) => room.id !== PRIVATE_ROOM_ID).map((room, index) => [room.id, index % 6]),
  );
  const rooms = top
    .flatMap((room) => [room, ...all.filter((folder) => folder.parentRoomId === room.id)])
    .map((room): ViewRoom => ({
      id: room.id,
      name: room.name,
      parentId: room.parentRoomId,
      isPrivate: room.id === PRIVATE_ROOM_ID,
      isPublic: publicRooms.has(room.id),
      color: colors.get(room.parentRoomId ?? room.id) ?? null,
      pending: pending.get(room.id) ?? null,
    }));

  const cardOf = (card: Card): ViewCard => {
    const face = cardFace(card);
    const kernel = healthOf(snapshot.cardHealth, card.id);
    const alerts = alertsOf(snapshot.cardAlerts, card.id);
    const badge = alerts && alertBadge(alerts);
    const job = activity.get(card.id);
    const status = effectiveStatus(face.status, kernel);
    const health: ViewHealth =
      status === "offline" || badge?.tone === "coral" || job?.state === "failed"
        ? "problem"
        : badge || kernel?.state === "unhealthy" || kernel?.state === "restarting"
          ? "attention"
          : HEALTH[status];
    const kind = lookName(lookOf(card));
    const place = card.placeId === null ? undefined : graph.cards.get(card.placeId);
    const problem = kernel
      ? healthText(kernel)
      : status === "offline"
        ? "Offline"
        : (badge?.text.replace(/\.$/, "") ?? null);
    return {
      id: card.id,
      roomId: card.roomId,
      name: face.title,
      icon: iconOf(card),
      kind,
      health,
      on: place ? { cardId: place.id, name: cardFace(place).title } : null,
      line: problem ?? (status === "stopped" ? "Stopped" : null) ?? face.address ?? kind,
      running: job
        ? {
            label: activityLabel(job).toLowerCase(),
            state: isRunning(job) ? "active" : job.state === "succeeded" ? "done" : "failed",
          }
        : null,
      isPublic:
        publicRooms.has(card.roomId) || everyoneViews(effectiveAudience(graph, cardTarget(card.id), now)),
      isAlone: !lit.has(card.id),
      main: mainOf(card, face.address),
      pending: pending.get(card.id) ?? null,
    };
  };
  const mainOf = (card: Card, address: string | null): ViewMain | null => {
    const url = address === null ? null : addressUrl(address);
    if (url) return { kind: "visit", url };
    const [first] = manualActions(actionsOf(card), graph, snapshot.viewer as MemberId, card, now, gates);
    if (!first) return null;
    const gate =
      first.gate.kind === "allow" ? "none" : first.gate.kind === "passkey" ? "passkey" : "approval";
    return { kind: "action", name: first.action.name, title: first.action.title, gate };
  };
  const cards = [...graph.cards.values()].map(cardOf).sort((a, b) => a.name.localeCompare(b.name));
  const text = facts.search.trim();
  return {
    contract: VIEW_CONTRACT,
    rooms,
    cards,
    selected: [...facts.selection],
    openCard: facts.openCard,
    search: text === "" ? null : { text, cards: [...searchReach(graph, text).cards.keys()] },
    show: facts.spotlight === null ? null : { cardId: facts.spotlight, roomId: null, turn: 0 },
    paused: snapshot.pauseMode === "off" ? null : snapshot.pauseMode === "pause" ? "pause" : "lockdown",
    look: facts.look,
  };
}
