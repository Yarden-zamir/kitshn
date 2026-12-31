// Whether a request of a view may go on: what it names is there for this viewer, the one rule lets this viewer do it, and the
// shares of the view allow it too (`access/view`). The frame asks it once for each request, at the moment of the change. So a
// right that somebody took away while a menu or a list of Rooms was open is gone here too. The kernel looks again.
import {
  isRecord,
  PRIVATE_ROOM_ID,
  SCREEN_LEVELS,
  VIEW_LEFT_OUT,
  VIEW_REQUESTS,
  firstViewWire,
  kernelRequirements,
  organizeRequirements,
  refusalMessage,
  refusalSentence,
  viewCall,
  viewMay,
  viewMayAsk,
  viewNames,
  viewNeed,
  viewRefusal,
  cardTarget,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type KernelCall,
  type MemberId,
  type PageAsk,
  type Requirement,
  type RoomId,
  type ScreenName,
  type Target,
  type ViewAsk,
  type ViewSubject,
} from "@kitshn/core/client";
import { actionOp, actionsOf, manualActions } from "../rooms/actions.ts";
import { kernelCall, newWireCall } from "../rooms/apply.ts";
import { gateOptionsOf, kernelGate, moveGate } from "../rooms/impact.ts";
import { sumWires } from "../rooms/model.ts";
import { movesOf, organizeGate } from "../rooms/organize.ts";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";

export interface Rights {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  /** The Member of the view, or null for what somebody does in a panel. */
  readonly view: MemberId | null;
}

/** Stands for the Screen where a kitshn has none. A request that names it goes on, and the page says that nothing keeps the tiles. */
export const NO_SCREEN = "no-screen" as CardId;

/** The same words for what is gone and for what this viewer may not see. */
export const GONE = "This is not here any more, so nothing changed.";
const ROOM_GONE = "The Room is gone, so nothing moved.";

export const targetOf = (of: ViewSubject): Target =>
  "cardId" in of ? cardTarget(of.cardId) : roomTarget(of.roomId);
export const subjectOf = (target: Target): ViewSubject =>
  target.targetKind === "card" ? { cardId: target.targetId } : { roomId: target.targetId };
export const sameSubject = (a: ViewSubject, b: ViewSubject) =>
  targetKey(targetOf(a)) === targetKey(targetOf(b));

export const isHere = (graph: Graph, of: ViewSubject) =>
  "cardId" in of ? graph.cards.has(of.cardId) : graph.rooms.has(of.roomId);

/** The request that changes a name. */
export const renameOf = (of: ViewSubject, name: string) =>
  "cardId" in of
    ? ({ ask: "rename-card", cardId: of.cardId, name } as const)
    : ({ ask: "rename-room", roomId: of.roomId, name } as const);

/** The one call that this request is, or null. */
export const callOf = (request: ViewAsk): Call | null => {
  const call = viewCall(request);
  return call && ({ name: call.op, input: call.input } as Call);
};

/** A new Folder in a Room out of cards. */
export const folderPlan = (cards: readonly Card[], roomId: RoomId) => ({
  name: "New folder",
  parentRoomId: roomId,
  cards: movesOf(cards),
  wires: [],
  promoteWireIds: [],
});
/** A Room of its own for a card, with the Wires of its Room and of another one. */
export const roomPlan = (graph: Graph, card: Card, other: RoomId, now: number) => {
  const nameOf = (id: RoomId) => graph.rooms.get(id)?.name ?? id;
  return {
    name: `${nameOf(card.roomId)} + ${nameOf(other)}`.slice(0, 80),
    parentRoomId: null,
    cards: movesOf([card]),
    wires: sumWires(graph, card.roomId, other, now),
    promoteWireIds: [],
  };
};

/** The requests that are exactly one operation, so the rule for that operation is enough. */
type OneCall =
  "turn-into-room" | "rename-card" | "rename-room" | "new-folder" | "delete-card" | "delete-room";

const ALL_ASKS = Object.keys(VIEW_REQUESTS) as (keyof typeof VIEW_REQUESTS)[];
const cardsOf = (graph: Graph, ids: readonly CardId[]) => ids.flatMap((id) => graph.cards.get(id) ?? []);

/** Why nobody can give a Member access here, or null. */
export function accessRefusal(
  { graph, snapshot }: Pick<Rights, "graph" | "snapshot">,
  of: ViewSubject,
  memberId: MemberId,
  level: Parameters<typeof newWireCall>[2],
): string | null {
  if (!isHere(graph, of) || !graph.members.has(memberId)) return GONE;
  if ("roomId" in of && of.roomId === PRIVATE_ROOM_ID)
    return "The Private room holds no Wires. Drop on a card instead.";
  const call = kernelCall(newWireCall(targetOf(of), memberId, level));
  const gate = kernelGate(graph, snapshot.viewer, call, Date.now(), gateOptionsOf(snapshot));
  return gate.kind === "deny" ? gate.reason : null;
}

const isScreenName = (name: string): name is ScreenName => Object.hasOwn(SCREEN_LEVELS, name);
const onScreen = ({ snapshot }: Rights, names: readonly string[]): Requirement[] =>
  names.filter(isScreenName).map((op) => viewNeed(op, cardTarget(snapshot.screen?.id ?? NO_SCREEN)));

/** A Folder that is in this Room already does not move. */
const staysThere = (
  { roomId, toRoomId }: { readonly roomId: RoomId; readonly toRoomId: RoomId },
  { rooms }: Graph,
) => rooms.get(roomId)?.parentRoomId === toRoomId;

/** What a request needs of its view: each name of `VIEW_ASKS`, on what it changes. The kernel looks at the same. */
export function needsOf(request: ViewAsk, rights: Rights): readonly Requirement[] {
  const { graph } = rights;
  const own = viewCall(request);
  switch (request.ask) {
    case "read-pages":
      return request.cardIds.map((cardId) => viewNeed("state.read", cardTarget(cardId)));
    case "show-previews":
      return request.previews.map(({ cardId }) => viewNeed("state.read", cardTarget(cardId)));
    case "run-action": {
      const card = graph.cards.get(request.cardId);
      const { viewer } = rights.snapshot;
      // The one that a view shows as the `main` of the card (state.ts).
      const [first] = card
        ? manualActions(actionsOf(card), graph, viewer, card, Date.now(), gateOptionsOf(rights.snapshot))
        : [];
      return first
        ? [{ ...cardTarget(request.cardId), level: first.action.level, op: actionOp(first.action.name) }]
        : [];
    }
    case "move-cards":
      return cardsOf(graph, request.cardIds)
        .filter(({ roomId }) => roomId !== request.roomId)
        .flatMap(({ id }) =>
          kernelRequirements(graph, { op: "card.move", input: { cardId: id, toRoomId: request.roomId } }),
        );
    case "move-room":
      return staysThere(request, graph) ? [] : kernelRequirements(graph, own!);
    case "make-folder":
      return organizeRequirements(graph, folderPlan(cardsOf(graph, request.cardIds), request.roomId));
    case "make-room": {
      const card = graph.cards.get(request.cardId);
      return card ? organizeRequirements(graph, roomPlan(graph, card, request.wiresOf, Date.now())) : [];
    }
    case "give-access":
      return kernelRequirements(
        graph,
        kernelCall(newWireCall(targetOf(request.of), request.memberId, request.level)),
      );
    // The kernel knows what each operation needs, and the page does not.
    case "call":
      return [];
    default:
      // A new request of several operations does not compile here before it says what it needs.
      request satisfies { readonly ask: PageAsk | OneCall };
      return own ? kernelRequirements(graph, own) : onScreen(rights, viewNames(request));
  }
}

/** What the shares of the view say to these needs. An older kitshn says nothing of its views. */
function saysOf({ graph, snapshot, view }: Rights, needs: readonly Requirement[]) {
  if (view === null || snapshot.views === undefined) return null;
  const says = Object.hasOwn(snapshot.views, view) ? snapshot.views[view] : undefined;
  if (!says) return { may: "no" as const, name: view };
  return { may: viewMay(says.may, graph, needs), name: says.name };
}

/**
 * Why the view may not do this, in words that name it. null: it may, perhaps after a passkey or an approval, which the
 * change asks for as ever. What stays on the page meets no kernel that could ask, so there only an outright share counts.
 */
export function viewRefusalOf(request: ViewAsk, rights: Rights, say = refusalSentence): string | null {
  const says = saysOf(rights, needsOf(request, rights));
  if (says === null || says.may === "run") return null;
  const onPage = viewNames(request).every(isScreenName) && request.ask !== "place-tiles";
  if (says.may !== "no") {
    if (!onPage) return null;
    const what = says.may === "passkey" ? "passkey" : "approval";
    return say({ reason: "view-asks-on-page", view: says.name, for: what });
  }
  return say(viewRefusal({ lacks: "view", passkeyHelps: false }, says.name));
}

/** A view can ask for the pages or the previews of many cards at once, and gets those that it may read. */
export function readableOnly(request: ViewAsk, rights: Rights): object {
  const may = (cardId: CardId) => refusalOf({ ask: "read-pages", cardIds: [cardId] }, rights) === null;
  if (request.ask === "read-pages") {
    const cardIds = request.cardIds.filter(may);
    return cardIds.length > 0 ? { cardIds } : {};
  }
  if (request.ask === "show-previews") {
    const previews = request.previews.filter(({ cardId }) => may(cardId));
    return previews.length > 0 ? { previews } : {};
  }
  return {};
}

/** Whether the view may do a part that its request can go on without (`VIEW_LEFT_OUT`). */
export function viewMayPart<Request extends keyof typeof VIEW_LEFT_OUT>(
  request: Request,
  part: keyof (typeof VIEW_LEFT_OUT)[Request] & string,
  rights: Rights,
  on: Target | null = null,
): boolean {
  const name = (VIEW_LEFT_OUT[request] as Readonly<Record<string, string>>)[part]!;
  const needs = on === null ? onScreen(rights, [name]) : [{ ...on, level: "control" as const, op: name }];
  const says = saysOf(rights, needs);
  return says === null || says.may !== "no";
}

/** Whether this person may change what the view may do. Only who sees its Member can know. */
export function mayShareView(
  { graph, snapshot }: Pick<Rights, "graph" | "snapshot">,
  view: MemberId,
): boolean {
  if (!graph.members.has(view)) return false;
  const first = firstViewWire(view);
  const wires = [...graph.wires.values()]
    .filter(({ who }) => who === view)
    .map(({ id: _id, ...wire }) => wire);
  return [first, ...wires].some((wire) => {
    const call = kernelCall({ name: "wire.set", input: { wireId: null, ...wire } });
    return kernelGate(graph, snapshot.viewer, call, Date.now(), gateOptionsOf(snapshot)).kind !== "deny";
  });
}

/** The requests that the shares of the view allow somewhere (`may` of the contract). An older kitshn names no views. */
export function mayAsk({ graph, snapshot, view }: Rights): readonly ViewAsk["ask"][] {
  const says = snapshot.views;
  if (view === null || says === undefined) return [...ALL_ASKS, "call"];
  return viewMayAsk(
    Object.hasOwn(says, view) ? says[view]!.may : [],
    graph,
    snapshot.screen?.id ?? NO_SCREEN,
  );
}

/**
 * Whether the share of the view leaves this to the person alone, so a dialog of kitshn is enough. Not where it asks a Member
 * or needs a passkey: the dialog does neither.
 */
export const leavesToPerson = (op: string, on: Target, rights: Rights): boolean =>
  ["run", "page"].includes(saysOf(rights, [{ ...on, level: "control", op }])?.may ?? "run");

/**
 * Whether the view asks the person at the page for this move and for its place too. Then one yes counts for both. Each tile
 * that it places has to be one that they said yes to: the view can name others, and not each move of a group asks.
 */
export function asksForBoth(request: ViewAsk, rights: Rights): boolean {
  const asks = (needs: readonly Requirement[]) => saysOf(rights, needs)?.may === "page";
  const asked =
    request.ask === "move-cards"
      ? (request.slots ?? []).every(
          ({ cardId }) =>
            request.cardIds.includes(cardId) && asks(needsOf({ ...request, cardIds: [cardId] }, rights)),
        )
      : asks(needsOf(request, rights));
  return asked && asks(onScreen(rights, ["screen.arrange"]));
}

/** Why `request` does not go on, in words for a person. null: it does. A passkey or an approval is no refusal. */
export const refusalOf = (request: ViewAsk, rights: Rights, say = refusalSentence): string | null =>
  unreadBy(request, rights) ?? personRefusalOf(request, rights) ?? viewRefusalOf(request, rights, say);

/** The same without what to do next, where the share of the view is the only thing in the way. Else null. */
export const viewRefusesOnly = (request: ViewAsk, rights: Rights): string | null =>
  (unreadBy(request, rights) ?? personRefusalOf(request, rights)) === null
    ? viewRefusalOf(request, rights, refusalMessage)
    : null;

/** The fields that name a Room, a card or a Member, and what they name. null: in what they hold. */
const NAMES = {
  cardId: "cards",
  cardIds: "cards",
  roomId: "rooms",
  toRoomId: "rooms",
  folderId: "rooms",
  wiresOf: "rooms",
  memberId: "members",
  of: null,
  previews: null,
} as const;
type Named = readonly [kind: "cards" | "rooms" | "members", id: string];
const namedBy = (request: object): readonly Named[] =>
  Object.entries(request).flatMap(([key, value]: [string, unknown]) => {
    if (!Object.hasOwn(NAMES, key)) return [];
    const kind = NAMES[key as keyof typeof NAMES];
    return [value].flat().flatMap((each: unknown): readonly Named[] => {
      if (kind !== null) return typeof each === "string" ? [[kind, each]] : [];
      return isRecord(each) ? namedBy(each) : [];
    });
  });
/**
 * What the view may not read is not there for it, in the words for what is gone. Otherwise it could try the ID of a card
 * and learn from the answer whether there is one.
 */
function unreadBy(request: ViewAsk, { snapshot, view }: Rights): string | null {
  if (view === null || snapshot.views === undefined || request.ask === "call") return null;
  const reads = Object.hasOwn(snapshot.views, view) ? snapshot.views[view]!.reads : null;
  if (reads === "all" || reads === null) return null;
  const known = { ...reads, members: [...reads.members, snapshot.viewer] };
  return namedBy(request).every(([kind, id]) => (known[kind] as readonly string[]).includes(id))
    ? null
    : GONE;
}

/** These leave out what is not there. */
const GOES_ON: ReadonlySet<ViewAsk["ask"]> = new Set(["select", "read-pages", "show-previews"]);

function personRefusalOf(request: ViewAsk, rights: Rights): string | null {
  if (GOES_ON.has(request.ask)) return null;
  const { graph, snapshot } = rights;
  const now = Date.now();
  const options = gateOptionsOf(snapshot);
  const rule = (call: KernelCall | null) => {
    const gate = call && kernelGate(graph, snapshot.viewer, call, now, options);
    return gate?.kind === "deny" ? gate.reason : null;
  };
  const plan = (input: ReturnType<typeof folderPlan> | ReturnType<typeof roomPlan>) => {
    const gate = organizeGate(graph, snapshot, input, now, options);
    return gate.kind === "deny" ? gate.reason : null;
  };
  const gone = namedBy(request).filter(
    ([kind, id]) => !(graph[kind] as ReadonlyMap<string, unknown>).has(id),
  );
  const parentOf = (roomId: RoomId) => graph.rooms.get(roomId)?.parentRoomId;
  switch (request.ask) {
    // One of several cards is enough.
    case "menu":
    case "choose-room": {
      const { cardIds = null } = request.ask === "menu" ? { cardIds: null, ...request.of } : request;
      if (cardIds !== null) return cardsOf(graph, cardIds).length > 0 ? null : GONE;
      break;
    }
    case "make-folder":
      if (request.cardIds.length === 0 || gone.some(([kind]) => kind === "cards")) return GONE;
      if (parentOf(request.roomId) !== null) return ROOM_GONE;
      return plan(folderPlan(cardsOf(graph, request.cardIds), request.roomId));
    case "make-room":
      if (gone.some(([kind]) => kind === "cards")) return GONE;
      if (gone.length > 0) return ROOM_GONE;
      return plan(roomPlan(graph, graph.cards.get(request.cardId)!, request.wiresOf, now));
    default:
  }
  if (gone.length > 0) return GONE;
  switch (request.ask) {
    case "edit-name":
      return request.of && personRefusalOf(renameOf(request.of, ""), rights);
    case "rename-room":
      if (request.roomId === PRIVATE_ROOM_ID) return "The Private room keeps its name.";
      break;
    case "move-cards": {
      const gate = moveGate(
        graph,
        snapshot.viewer,
        cardsOf(graph, request.cardIds),
        request.roomId,
        now,
        options,
      );
      return gate.kind === "deny" ? gate.reason : null;
    }
    case "move-room":
      if (staysThere(request, graph)) return null;
      break;
    case "turn-into-room":
      if (parentOf(request.folderId) === null) return GONE;
      break;
    case "new-folder":
      if (parentOf(request.roomId) !== null) return GONE;
      break;
    case "give-access":
      return accessRefusal(rights, request.of, request.memberId, request.level);
    default:
      // What it names is there, and that is enough for these. A new request that changes something says here what it needs.
      request satisfies {
        readonly ask:
          | PageAsk
          | OneCall
          | "run-action"
          | "make-folder"
          | "make-room"
          | "read-pages"
          | "show-previews"
          | "call";
      };
  }
  return rule(viewCall(request));
}
