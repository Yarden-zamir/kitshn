// What a view may read, in one place (`access/view`). The kernel says it for each view (`snapshot.views`), and the frame
// leaves the rest out before the view gets its state.
import {
  buildGraph,
  cardTarget,
  HIDDEN_PLACE_ID,
  PLACE_EDGE_ID,
  SCREEN_LEVELS,
  viewMay,
  withoutHiddenStores,
  type Card,
  type CardId,
  type Graph,
  type Member,
  type MemberId,
  type ScreenName,
  type ViewCard,
  type ViewFacts,
  type ViewMove,
  type ViewState,
} from "@kitshn/core/client";
import { useMemo } from "react";
import type { ViewReads, ViewSays } from "../lib/state.ts";
import { cardFace } from "../rooms/face.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { moveWords } from "./state.ts";

const NOTHING: ViewReads = { rooms: [], cards: [], members: [], wires: [] };
const NONE = [] as const;

/** The entries of a record of cards that the view may read. */
const only = <T>(record: Readonly<Record<string, T>>, cards: ReadonlySet<string>) =>
  Object.fromEntries(Object.entries(record).filter(([id]) => cards.has(id)));
const onlyIn = <T>(map: ReadonlyMap<CardId, T>, cards: ReadonlySet<string>) =>
  new Map([...map].filter(([id]) => cards.has(id)));

/** The part of the map that these IDs name, which names nothing outside of itself. */
export function cutGraph(graph: Graph, reads: ViewReads, viewer: MemberId): Graph {
  const [rooms, cards, wires] = [reads.rooms, reads.cards, reads.wires].map((ids) => new Set<string>(ids));
  const members = new Set<string>([...reads.members, viewer]);
  const placeOf = ({ placeId }: Card) =>
    placeId === null || placeId === PLACE_EDGE_ID || cards!.has(placeId) ? placeId : HIDDEN_PLACE_ID;
  return buildGraph({
    rooms: [...graph.rooms.values()].filter(({ id }) => rooms!.has(id)),
    cards: [...graph.cards.values()].flatMap((card) =>
      cards!.has(card.id) && rooms!.has(card.roomId)
        ? [
            {
              ...withoutHiddenStores(card, cards!),
              placeId: placeOf(card),
              links: card.links.filter(({ toCardId }) => cards!.has(toCardId)),
            },
          ]
        : [],
    ),
    members: [...graph.members.values()].flatMap((member): Member[] => {
      if (!members.has(member.id)) return [];
      if (member.kind === "leaf") return [member];
      return member.kind === "set"
        ? [{ ...member, memberIds: member.memberIds.filter((id) => members.has(id)) }]
        : [{ ...member, leafIds: member.leafIds.filter((id) => members.has(id)) }];
    }),
    wires: [...graph.wires.values()].filter(
      (wire) =>
        wires!.has(wire.id) &&
        members.has(wire.who) &&
        (wire.targetKind === "card" ? cards! : rooms!).has(wire.targetId) &&
        (wire.asks === null || !graph.members.has(wire.asks as MemberId) || members.has(wire.asks)),
    ),
  });
}

/** Which keys an app has and lacks is an answer of `stores.check`, so the view needs that for each app. */
function withoutEnv(facts: ViewFacts, may: ViewSays["may"]): ViewFacts {
  const checks = (cardId: CardId) =>
    viewMay(may, facts.graph, [{ ...cardTarget(cardId), level: "view", op: "stores.check" }]) === "run";
  const env = [...facts.env].filter(([cardId]) => checks(cardId));
  return env.length === facts.env.size ? facts : { ...facts, env: new Map(env) };
}

const namesIn = ({ members, rooms, cards }: Graph) => [
  ...[...members.values(), ...rooms.values()].map(({ name }) => name),
  ...[...cards.values()].map((card) => cardFace(card).title),
];
/** Every kitshn has these, so they tell nobody anything. And each sentence about kitshn has the name of its top Room. */
const OF_KITSHN = ["kitshn", "Private", "Everyone", "Screen"];
/** Whether a text of kitshn names somebody or something that the view may not read. */
export function namesHidden(whole: Graph, read: Graph): (text: string) => boolean {
  const known = new Set([...OF_KITSHN, ...namesIn(read)]);
  const hidden = namesIn(whole).filter((name) => name.trim() !== "" && !known.has(name));
  if (hidden.length === 0) return () => false;
  const any = hidden.map((name) => name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|");
  const names = new RegExp(`(?<![\\p{L}\\p{N}])(?:${any})(?![\\p{L}\\p{N}])`, "u");
  return (text) => names.test(text);
}

/** Who asks and who answers, by name only where the view reads that Member. */
function cutAsk(ask: ViewMove["ask"], graph: Graph): ViewMove["ask"] {
  const known = new Set([...graph.members.values()].map(({ name }) => name));
  const named = (name: string) => (known.has(name) ? name : "somebody");
  // Several people can have to say yes.
  const all = known.has(ask.approver) ? [ask.approver] : ask.approver.split(/, and |, | and /);
  const approver = new Intl.ListFormat("en").format(new Set(all.map(named)));
  return { ...ask, approver, caller: { name: named(ask.caller.name) } };
}

/** What kitshn says of a view. An older one says nothing of any. One that names others and not this one gives it nothing. */
function readsOf(id: MemberId, views: RoomsSnapshot["views"]) {
  const says = views && Object.hasOwn(views, id) ? views[id]! : undefined;
  return { says, reads: views === undefined ? ("all" as const) : (says?.reads ?? NOTHING) };
}

function cutFacts(facts: ViewFacts, graph: Graph, hides: (text: string) => boolean): ViewFacts {
  const cards = new Set<string>(graph.cards.keys());
  const wires = new Set<string>(graph.wires.keys());
  const about = (all: readonly string[]) => all.every((id) => cards.has(id) || graph.rooms.has(id as never));
  return {
    ...facts,
    graph,
    moreWires: graph.wires.size < facts.graph.wires.size,
    // A "no" that the view works out from a part of the map is not final.
    complete: false,
    approvers: Object.fromEntries(Object.entries(facts.approvers).filter(([id]) => wires.has(id))),
    looks: facts.looks.filter(({ cardId }) => cards.has(cardId)),
    health: only(facts.health, cards),
    alerts: only(facts.alerts, cards),
    needs: Object.fromEntries(
      Object.entries(only(facts.needs, cards)).map(([id, all]) => [
        id,
        all.filter((each) => cards.has(each)),
      ]),
    ),
    placements: Object.fromEntries(
      Object.entries(only(facts.placements, cards)).filter(
        ([, { lastDeploy }]) => !lastDeploy || lastDeploy === PLACE_EDGE_ID || cards.has(lastDeploy),
      ),
    ),
    releases: only(facts.releases, cards),
    emptySites: facts.emptySites.filter((id) => cards.has(id)),
    machines: onlyIn(facts.machines, cards),
    // The words of a job come from a machine, and can name anything.
    activity: new Map(
      [...onlyIn(facts.activity, cards)].map(([id, job]) => [
        id,
        job.text !== null && hides(job.text) ? { ...job, text: null } : job,
      ]),
    ),
    env: new Map(
      [...onlyIn(facts.env, cards)].map(([id, { keys, ...env }]) => [
        id,
        {
          ...env,
          keys: keys.map((key) => ({
            ...key,
            source: key.source && cards.has(key.source.storeId) ? key.source : null,
            candidates: key.candidates.filter((each) => cards.has(each)),
          })),
        },
      ]),
    ),
    pages: only(facts.pages, cards),
    moves: facts.moves
      .filter(({ subject, from, to }) =>
        about([subject.kind === "card" ? subject.card.id : subject.room.id, from.id, to.id]),
      )
      .map((move) => ({ ...move, ask: cutAsk(move.ask, graph) })),
    // Which changes are on their way can name anything, so the view sees them once they are there.
    changes: NONE,
  };
}

/** Why a call did not run, as the view hears it. The person at the page reads the whole reason in kitshn. */
export function reasonFor(why: string, view: MemberId, graph: Graph, snapshot: RoomsSnapshot): string {
  const { says, reads } = readsOf(view, snapshot.views);
  if (reads === "all") return why;
  const hides = namesHidden(graph, cutGraph(graph, reads, snapshot.viewer as MemberId));
  // Its own name says nothing new.
  return hides(says ? why.replaceAll(says.name, "") : why)
    ? "kitshn refused it. The reason names something that this view may not read."
    : why;
}

/** The state that a view gets. */
export function useCut(
  /** The Member of the view. */
  view: MemberId,
  state: ViewState,
  { views, screen }: Pick<RoomsSnapshot, "views" | "screen">,
): ViewState {
  const { says, reads } = readsOf(view, views);
  const { facts: all, rooms, cards, tiles } = state;
  const may = views === undefined ? null : (says?.may ?? NONE);
  const facts = useMemo(() => (may === null ? all : withoutEnv(all, may)), [all, may]);
  const cutPart = useMemo(() => {
    if (reads === "all") return null;
    const graph = cutGraph(facts.graph, reads, facts.viewer);
    const hides = namesHidden(facts.graph, graph);
    const read = cutFacts(facts, graph, hides);
    const seen = (id: string) => graph.cards.has(id as CardId) || graph.rooms.has(id as never);
    const moves = new Map(read.moves.map((move) => [move.ask.id, move]));
    /** A change that names what the view may not read says only that it waits. */
    const pendingOf = <T extends ViewCard["pending"]>(pending: T): T => {
      if (!pending) return pending;
      if (pending.toRoomId !== null && !seen(pending.toRoomId))
        return { ...pending, toRoomId: null, label: "A change waits" };
      const move = pending.askId === null ? undefined : moves.get(pending.askId);
      const label = move ? moveWords(move) : pending.label;
      return { ...pending, label: move || !hides(label) ? label : "A change waits" };
    };
    const keyed = <T>(record: Readonly<Record<string, T>>) =>
      Object.fromEntries(Object.entries(record).filter(([key]) => seen(key.replace(/^(card|room):/, ""))));
    return {
      facts: read,
      seen,
      rooms: rooms
        .filter((room) => graph.rooms.has(room.id))
        .map((room) => ({ ...room, pending: pendingOf(room.pending) })),
      cards: cards
        .filter((card) => graph.cards.has(card.id))
        .map((card) => ({
          ...card,
          on: card.on && seen(card.on.cardId) ? card.on : null,
          pending: pendingOf(card.pending),
        })),
      tiles: {
        ...tiles,
        rooms: keyed(tiles.rooms),
        slots: keyed(tiles.slots),
        windows: keyed(tiles.windows),
        display: keyed(tiles.display),
      },
    };
  }, [reads, facts, rooms, cards, tiles]);
  const onScreen = (op: ScreenName) =>
    views === undefined ||
    (screen !== undefined &&
      viewMay(says?.may ?? NONE, facts.graph, [
        { ...cardTarget(screen.id), level: SCREEN_LEVELS[op], op },
      ]) === "run");
  const [readsPage, readsSearch] = [onScreen("screen.read"), onScreen("screen.search")];
  if (cutPart === null && readsPage && readsSearch) return facts === all ? state : { ...state, facts };
  const { seen, ...part } = cutPart ?? { seen: () => true };
  const known = <T extends object>(of: T | null): T | null =>
    of && Object.values(of).every((each) => typeof each !== "string" || seen(each)) ? of : null;
  return {
    ...state,
    facts,
    ...part,
    found: state.found && {
      cards: state.found.cards.filter(seen),
      rooms: state.found.rooms.filter(seen),
    },
    spotlight: state.spotlight !== null && seen(state.spotlight) ? state.spotlight : null,
    moved: state.moved && { ...state.moved, cardIds: state.moved.cardIds.filter(seen) },
    made: state.made && seen(state.made.roomId) ? state.made : null,
    // What somebody has open and selected is a right of its own, and so is what they typed.
    ...(readsPage
      ? {
          selected: state.selected.filter(seen),
          openCard: state.openCard !== null && seen(state.openCard) ? state.openCard : null,
          share: state.share && known(state.share.of) ? state.share : null,
        }
      : { selected: NONE, openCard: null, share: null }),
    ...(readsSearch ? {} : { searchText: null }),
  };
}
