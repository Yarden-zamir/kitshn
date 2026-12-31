// A deleted card comes back with what works by itself in the name of a Member: its Actions, and the hooks, webhooks and
// buttons of its Site (`recovery/works-again`). Whoever presses Undo sets them up anew, so they need what
// `actions.configure` and `site.configure` need, and use nobody else's access.
import {
  capabilityConfig,
  cardTarget,
  machinePlace,
  roomTarget,
  TARGET,
  type AskLine,
  type AskNames,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import { activeConfigOf, type ActiveConfig } from "@kitshn/core/active-site";
import { allActions } from "../plugins/action-shows.ts";
import { configureNeeds, siteGrants } from "../plugins/site-config.ts";
import type { RowPatch } from "./changes.ts";
import { inputsOf } from "./ask-names.ts";
import { actionsOf } from "./exec.ts";
import { isHttpAction } from "../../../../kitshn/src/v3/recipe.ts";
import { httpActionGrants } from "./http-action.ts";
import { actionGrants, checkActions, stampActions, standingActions } from "./schedules.ts";
import { runsAlone, type StandingNeeds } from "./standing.ts";
import { standingLines } from "./standing-page.ts";
import { entriesPage, siteEntries, standingEntries } from "./site-standing.ts";

/** The cards that this Undo brings back, as they were. */
export function returningCards(graph: Graph, patch: readonly RowPatch[]): readonly Card[] {
  return patch.flatMap((entry) => {
    if (entry.table !== "cards" || entry.before === null || graph.cards.has(entry.id as CardId)) return [];
    const capabilities = Object.fromEntries(
      patch.flatMap((each) =>
        each.table === "card_capabilities" && each.cardId === entry.id && each.before !== null
          ? [[each.capability, each.before] as const]
          : [],
      ),
    );
    return [{ ...entry.before, capabilities } as Card];
  });
}

/** The map with this card on it. A button can start an Action of its own card. */
const withCard = (graph: Graph, card: Card): Graph => ({
  ...graph,
  cards: new Map([...graph.cards, [card.id, card]]),
});

/** What the Actions and the entries of a Site need from whoever sets them up again. A card that is gone stays in it. */
function needsOf(graph: Graph, card: Card, onlyAlone = false): readonly Requirement[] {
  const actions = Object.fromEntries(
    Object.entries(actionsOf(card)).filter(([, action]) => !onlyAlone || runsAlone(action)),
  );
  const active = activeConfigOf(card);
  const entries = active ? [...siteEntries(active).values()] : [];
  const place = machinePlace(card);
  const on = (op: string): Requirement => ({ ...cardTarget(card.id), level: "control", op });
  const commands = Object.values(actions).some((action) => !isHttpAction(action));
  return [
    ...(Object.keys(actions).length > 0 ? [on("actions.configure")] : []),
    ...(commands && place !== null ? actionGrants(graph, place, actions) : []),
    ...Object.values(actions).flatMap((action) =>
      isHttpAction(action) ? httpActionGrants(card.id, action) : [],
    ),
    ...(active && entries.length > 0
      ? [
          on("site.configure"),
          ...(onlyAlone ? [] : configureNeeds({ cardId: card.id, active }).slice(1)).map(
            ({ op = null, ...need }) => ({ ...need, op }) as Requirement,
          ),
          ...entries.flatMap((entry) => entry.needs(withCard(graph, card)) ?? []),
        ]
      : []),
  ];
}

/** A right on a card that is gone, as one on the Room that it returns to. */
const inRoom =
  (card: Card) =>
  (need: Requirement): Requirement =>
    need.targetKind === "card" && need.targetId === card.id ? { ...need, ...roomTarget(card.roomId) } : need;

/**
 * What whoever brings these cards back needs for them. The rights on such a card come from the Room that it returns to.
 * `later`: only for what runs with nobody there.
 */
export const returnNeeds = (graph: Graph, cards: readonly Card[], later = false): readonly Requirement[] =>
  cards.flatMap((card) => {
    let needs: readonly Requirement[];
    try {
      needs = needsOf(graph, card, later);
    } catch {
      // `returnProblem` says it.
      return [];
    }
    return needs
      .map(inRoom(card))
      .filter((need) => need.targetKind !== "card" || graph.cards.has(need.targetId as CardId));
  });

/** Why these cards cannot come back with all that works by itself on them, or null. */
export function returnProblem(graph: Graph, cards: readonly Card[]): string | null {
  const gone = "it brings back an Action or a hook that uses a card that is gone";
  for (const card of cards)
    try {
      const other = (need: Requirement) => need.targetKind === "card" && need.targetId !== card.id;
      if (needsOf(graph, card).some((need) => other(need) && !graph.cards.has(need.targetId as CardId)))
        return gone;
    } catch {
      return gone;
    }
  return null;
}

/** `card` is back on the map, without these two settings. The settings that it gets, in the name of `caller`. */
export function setUpAgain(
  graph: Graph,
  card: Card,
  caller: { readonly memberId: MemberId; readonly passkey: boolean; readonly preview?: boolean },
  /** The request that people approved. `trial`: only to see what would come of it. */
  { request, trial, now }: { request: string | null; trial: boolean; now: number },
) {
  const { memberId } = caller;
  const on = request === null ? {} : { request };
  const before = actionsOf(card);
  // The gate compared what the caller lacks with what everybody approved. Each call checks its address again.
  const lacks = request === null && !trial ? undefined : [];
  checkActions(graph, caller, card, before, now, { hosts: [], zones: [] }, lacks);
  const actions = stampActions(before, memberId, before, () => false, request ?? undefined);
  const was = activeConfigOf(card);
  const { data: _, ...others } = card.capabilities;
  const bare = withCard(graph, { ...card, capabilities: others });
  const grants = siteGrants({
    cards: { get: (id: CardId) => graph.cards.get(id) ?? null } as never,
    graph: () => bare,
  });
  const active: ActiveConfig | null =
    was && siteEntries(was).size > 0
      ? grants(card.id, was, memberId, bare, { ...on, now, ...(trial ? { rests: new Map() } : {}) })
      : was;
  const stands: readonly StandingNeeds[] =
    request === null
      ? []
      : [
          ...standingActions(graph, card, actions, request),
          ...(active ? standingEntries(bare, active, request) : []),
        ].map((each) => ({ ...each, askedAs: inRoom(card) }));
  return { actions, active, stands };
}

const ACTIONS = { cardId: TARGET, actions: allActions };
/** What a request says about them. */
export const returnLines =
  (sql: SqlStorage, graph: Graph, cards: readonly Card[], who: string) =>
  (names: AskNames, titled: boolean): readonly AskLine[] =>
    cards.flatMap((card) => {
      const actions = actionsOf(card);
      // They come back in the name of whoever presses Undo (`setUpAgain`), and the page says so.
      const ofCaller = Object.fromEntries(
        Object.entries(actions).map(([name, action]) => [name, { ...action, grantedBy: names.caller() }]),
      );
      const active = capabilityConfig(card, "data") ? activeConfigOf(card) : null;
      const entries = active ? siteEntries(active) : new Map<string, never>();
      return [
        ...(Object.keys(actions).length > 0
          ? [
              // Each of them with its command, as `actions.configure` says it. The lines below say only what runs by itself.
              ...inputsOf({ shows: ACTIONS }, { cardId: card.id, actions: ofCaller })(names, titled),
              ...standingLines(sql, card, machinePlace(card), actions, who)(names),
            ]
          : []),
        ...(active && entries.size > 0 ? entriesPage(sql, graph, card, active, entries, who, names, []) : []),
      ];
    });
