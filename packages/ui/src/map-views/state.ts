// Makes the Rooms and cards that a view reads (view-contract.ts of core) from what the page holds: in one order, and each
// in words for a person. `facts` has the same with all fields.
import {
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  cardTarget,
  isMachineCard,
  parseCardIcon,
  roomTarget,
  suppliedIcon,
  targetKey,
  workloadDriver,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type ViewCard,
  type ViewHealth,
  type ViewIcon,
  type ViewMain,
  type ViewPending,
  type ViewRoom,
  type ViewState,
} from "@kitshn/core/client";
import type { DotState } from "../primitives/Dot.tsx";
import { actionsOf, manualActions } from "../rooms/actions.ts";
import { activityLabel, isRunning, type Activity } from "../rooms/activity.ts";
import { iconUrl } from "../rooms/CardMark.tsx";
import { cardFace, cardTitle, lookName, lookOf } from "../rooms/face.ts";
import { effectiveStatus, healthOf } from "../rooms/health.ts";
import { gateOptionsOf } from "../rooms/impact.ts";
import {
  ROOM_COLORS,
  directPublicTargetKeys,
  litCardIds,
  orderedRooms,
  publicRoomIds,
  searchReach,
  topRooms,
} from "../rooms/model.ts";
import { markWords, pendingMarks, type MarkTone, type PendingAction } from "../rooms/pending-actions.ts";
import { pendingActionPlan } from "../rooms/PendingActions.tsx";
import { flightMoves, type MovePath, type PendingMove } from "../rooms/pending-moves.ts";
import { placementWarning } from "../rooms/placement.ts";
import { checksAddress } from "../rooms/site-face.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import type { EnvChecks } from "../rooms/use-env-checks.ts";
import { plural } from "../lib/format.ts";
import { kindLabel, type Issue } from "../views/health.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";

/** How the machines of the page are connected now: the dot and the words that their tiles show. */
export type MachineBadges = ReadonlyMap<CardId, { readonly dot: DotState; readonly label: string }>;

export interface DrawnFacts {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly activity: ReadonlyMap<CardId, Activity>;
  readonly actions: readonly PendingAction[];
  readonly pending: readonly PendingMove[];
  readonly machines: MachineBadges;
  /** What Health says now, the worst first, so the List and Health never disagree. */
  readonly issues: readonly Pick<Issue, "kind" | "when" | "text" | "cardId">[];
  readonly checks: EnvChecks;
}

const HEALTH: Readonly<Record<DotState, ViewHealth>> = {
  online: "ok",
  offline: "problem",
  stopped: "off",
  unknown: "unknown",
};
/** The issues whose text says what is wrong with the card alone. The text of another one can name a card or a person. */
const OWN_TEXT: ReadonlySet<string> = new Set([
  "app_health",
  "app_missing",
  "site_closed",
  "key_expired",
  "key_expiring",
  "action_failing",
  "job_failed",
]);
const SHORT_TEXT: Readonly<Record<string, string>> = {
  machine_offline: "Offline",
  machine_disk: "Disk nearly full",
  app_drift: "Runs with old settings",
  wire_expiring: "A share ends soon",
  wire_public: "Strangers can do more than look",
};
const issueText = ({ kind, text }: Pick<Issue, "kind" | "text">) =>
  OWN_TEXT.has(kind) ? text.replace(/\.$/, "") : (SHORT_TEXT[kind] ?? kindLabel(kind));

/** Nothing watches these, so "well" would say nothing: files and pages that Cloudflare serves, and Cloudflare itself. */
const cannotBeIll = (card: Card) => card.id === PLACE_EDGE_ID || workloadDriver(card) === "site";

function iconOf(card: Card): ViewIcon {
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

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const KIND_OF_MARK: Readonly<Record<MarkTone, ViewPending["kind"]>> = {
  source: "move",
  access: "access",
  edit: "change",
  create: "new",
  promote: "move",
  delete: "delete",
};

function pendingOf({ graph, actions, pending }: DrawnFacts): {
  readonly byTarget: ReadonlyMap<string, ViewPending>;
  readonly plan: ReturnType<typeof pendingActionPlan>;
} {
  const byTarget = new Map<string, ViewPending>();
  const plan = pendingActionPlan(graph, actions);
  const marks = pendingMarks(actions, (cardId) => cardTitle(graph, cardId));
  for (const [key, mark] of plan.created) marks.set(key, mark);
  for (const [key, mark] of marks)
    byTarget.set(key, {
      kind: KIND_OF_MARK[mark.tone],
      toRoomId: null,
      waits: mark.passkey ? "passkey" : "kitshn",
      label: mark.label === "" ? "Moves…" : markWords(mark),
      askId: null,
      mayAnswer: false,
    });
  const put = (
    { subject, to }: MovePath,
    more: Pick<ViewPending, "waits" | "askId" | "mayAnswer">,
    tail: string,
  ) => {
    const key = targetKey(
      subject.kind === "card" ? cardTarget(subject.card.id) : roomTarget(subject.room.id),
    );
    // The first request wins when two move the same card.
    if (byTarget.get(key)?.toRoomId != null) return;
    byTarget.set(key, { kind: "move", toRoomId: to.id, ...more, label: `Moves to ${to.name}${tail}` });
  };
  for (const move of pending)
    put(
      move,
      { waits: "approval", askId: move.ask.id, mayAnswer: !move.mine },
      move.mine ? `, waits for ${move.ask.approver}` : `, ${move.ask.caller.name} asks you`,
    );
  for (const move of flightMoves(graph, actions))
    put(
      move,
      { waits: move.flight.passkey ? "passkey" : "kitshn", askId: null, mayAnswer: false },
      move.flight.passkey ? ", waits for your passkey" : "…",
    );
  return { byTarget, plan };
}

/** The Rooms and cards of the state, in the order of every view. */
export function roomsAndCards(facts: DrawnFacts): Pick<ViewState, "rooms" | "cards"> {
  const { graph, snapshot, now, activity, machines } = facts;
  const { byTarget, plan } = pendingOf(facts);
  const lit = litCardIds(graph, now);
  const publicRooms = publicRoomIds(graph, now);
  const publicTargets = directPublicTargetKeys(graph, now, publicRooms);
  const gates = gateOptionsOf(snapshot);

  const top = topRooms(graph);
  const colors = new Map(
    top
      .filter((room) => room.id !== PRIVATE_ROOM_ID)
      .map((room, index) => [room.id, index % ROOM_COLORS.length]),
  );
  const making = (
    key: string,
    name: string,
    label: string,
    passkey: boolean,
    parentId: RoomId | null,
  ): ViewRoom => ({
    id: `pending:${key}` as RoomId,
    name,
    parentId,
    isPrivate: false,
    isPublic: false,
    color: parentId === null ? null : (colors.get(parentId) ?? null),
    pending: {
      kind: "new",
      toRoomId: null,
      waits: passkey ? "passkey" : "kitshn",
      label,
      askId: null,
      mayAnswer: false,
    },
  });
  const madeRooms: ViewRoom[] = orderedRooms(graph).map((room) => ({
    id: room.id,
    name: room.name,
    parentId: room.parentRoomId,
    isPrivate: room.id === PRIVATE_ROOM_ID,
    isPublic: publicRooms.has(room.id),
    color: colors.get(room.parentRoomId ?? room.id) ?? null,
    pending: byTarget.get(targetKey(roomTarget(room.id))) ?? null,
  }));
  for (const each of plan.arrivals)
    if (each.kind === "folder")
      madeRooms.push(making(each.key, each.name, each.label, each.passkey, each.to.id));
  for (const each of plan.rooms)
    madeRooms.push(making(each.room.id, each.room.name, each.label, each.passkey, null));

  const rooms = [
    ...madeRooms.filter((room) => !room.isPrivate),
    ...madeRooms.filter((room) => room.isPrivate),
  ];

  const mainOf = (card: Card, address: string | null): ViewMain | null => {
    const url = address === null ? null : addressUrl(address);
    if (url !== null) return { kind: "visit", url };
    const [first] = manualActions(actionsOf(card), graph, snapshot.viewer as MemberId, card, now, gates);
    if (!first) return null;
    const gate =
      first.gate.kind === "allow" ? "none" : first.gate.kind === "passkey" ? "passkey" : "approval";
    return { kind: "action", name: first.action.name, title: first.action.title, gate };
  };

  /** The first of each card is the worst one. */
  const ill = new Map<CardId, (typeof facts.issues)[number]>();
  for (const issue of facts.issues)
    if (issue.cardId !== null && !ill.has(issue.cardId)) ill.set(issue.cardId, issue);
  const cardOf = (card: Card): ViewCard => {
    const face = cardFace(card);
    const job = activity.get(card.id);
    const status: DotState = isMachineCard(card)
      ? (machines.get(card.id)?.dot ?? "unknown")
      : effectiveStatus(face.status, healthOf(snapshot.cardHealth, card.id));
    const issue = ill.get(card.id);
    const down = card.placeId === null ? undefined : ill.get(card.placeId);
    const blocked = facts.checks.get(card.id)?.blocksDeploy.length ?? 0;
    // What Health says comes first, then what no page of Health counts.
    const waits =
      blocked > 0
        ? `${plural(blocked, "env key blocks", "env keys block")} the next deploy`
        : snapshot.emptySites?.includes(card.id)
          ? "No file yet"
          : (placementWarning(card, snapshot.placements) ?? (status === "offline" ? "Offline" : null));
    const sign: readonly [ViewHealth, string] | null =
      issue?.when === "now"
        ? ["problem", issueText(issue)]
        : down?.kind === "machine_offline" && workloadDriver(card) !== null
          ? // Health says it once, on the machine. Red here too would count one problem twice.
            ["attention", "Its machine is offline"]
          : issue
            ? ["attention", issueText(issue)]
            : waits !== null
              ? ["attention", waits]
              : status === "stopped"
                ? ["off", "Stopped"]
                : null;
    const kind = lookName(lookOf(card));
    const address = checksAddress(snapshot.siteReleases[card.id]) ? null : face.address;
    const place = card.placeId === null ? undefined : graph.cards.get(card.placeId);
    return {
      id: card.id,
      roomId: card.roomId,
      name: face.title,
      icon: iconOf(card),
      kind,
      health: sign?.[0] ?? (cannotBeIll(card) ? "unknown" : HEALTH[status]),
      // Cloudflare is no machine that somebody could look after.
      on: place && place.id !== PLACE_EDGE_ID ? { cardId: place.id, name: cardFace(place).title } : null,
      line: sign?.[1] ?? [address, kind].find((text) => text !== null && !sameText(text, face.title)) ?? "",
      running: job
        ? {
            label: activityLabel(job).toLowerCase(),
            state: isRunning(job) ? "active" : job.state === "succeeded" ? "done" : "failed",
          }
        : null,
      isPublic: publicRooms.has(card.roomId) || publicTargets.has(targetKey(cardTarget(card.id))),
      isAlone: !lit.has(card.id),
      main: mainOf(card, address),
      pending: byTarget.get(targetKey(cardTarget(card.id))) ?? null,
    };
  };
  const cards = [...graph.cards.values()].map(cardOf);
  for (const each of plan.arrivals)
    if (each.kind === "card")
      cards.push({
        id: `pending:${each.key}` as CardId,
        roomId: each.to.id,
        name: each.name,
        icon: { symbol: "card", tint: null, text: null, image: null },
        kind: "Card",
        health: "unknown",
        on: null,
        line: "",
        running: null,
        isPublic: false,
        isAlone: false,
        main: null,
        pending: {
          kind: "new",
          toRoomId: null,
          waits: each.passkey ? "passkey" : "kitshn",
          label: each.label,
          askId: null,
          mayAnswer: false,
        },
      });
  return { rooms, cards: cards.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** What the search field finds. */
export function searchOf(graph: Graph, text: string): NonNullable<ViewState["found"]> {
  const { cards, rooms } = searchReach(graph, text);
  return { cards: [...cards.keys()], rooms: [...rooms] };
}
