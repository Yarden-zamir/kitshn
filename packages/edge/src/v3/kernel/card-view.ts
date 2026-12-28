// What kitshn says and tells about the views that cards bring (`access/card-view`, packages/core/src/card-view.ts).
import {
  APP_VIEW_SENDS,
  type AskLine,
  cardTarget,
  cardView,
  type CardId,
  covers,
  effectiveAudience,
  type Graph,
  line,
  machinePlace,
  type MemberId,
  principalOf,
  showValue,
  VIEW_SENDS,
  viewCardOf,
  viewReads,
  type ViewReads,
  workloadDriver,
} from "@kitshn/core";
import { cardTitle } from "./graph.ts";
import type { Sees } from "./share.ts";
import { publicName } from "./shown-members.ts";

/** Whether kitshn serves the page itself, so it can hold the page to the websites that the view names. */
export const servesView = (graph: Graph, cardId: CardId): boolean => {
  const card = graph.cards.get(cardId);
  return card !== undefined && workloadDriver(card) === "site" && machinePlace(card) === null;
};

/** Each of these puts another page behind the view, or lets it load from other websites. */
const CHANGES = ["release.deploy", "cf-app.deploy", "deploy.start", "service.apply", "card.set_capability"];
/** Who can change what the view does, each person once. */
function whoChanges(graph: Graph, cardId: CardId, now: number): string[] {
  const { grants } = effectiveAudience(graph, cardTarget(cardId), now);
  const ids = grants
    .filter((grant) =>
      CHANGES.some((op) => covers(grant, { ...cardTarget(cardId), level: "control", op }, true)),
    )
    .map(({ leafId }) => principalOf(graph, leafId).id);
  return [...new Set(ids)].map((id) => publicName(graph, id)).sort();
}
const NAMES = 6;

/** What an approver reads about a share with the view of a card, or null for a share with anybody else. */
export function viewLines(graph: Graph, who: MemberId, sees: Sees, now: number): AskLine[] | null {
  const cardId = viewCardOf(who);
  if (cardId === null) return null;
  const card = graph.cards.get(cardId);
  const name = card && sees(cardTarget(cardId)) ? showValue(cardTitle(card)) : "a card that you do not see";
  const loads = cardView(card)?.loads ?? [];
  const names = whoChanges(graph, cardId, now);
  const more = names.length - NAMES;
  return [
    line.change(
      `This is a view: a page of ${name} that shows kitshn. It gets the names, Rooms, addresses and state of what it may read, and of that only what the person who opens it sees too. It can change nothing.`,
    ),
    line.power(servesView(graph, cardId) ? VIEW_SENDS : APP_VIEW_SENDS),
    ...(loads.length > 0 ? [line.power(`It loads from and sends to ${loads.join(", ")}.`)] : []),
    line.power(
      `Whoever can change this page can read the same: ${names.slice(0, NAMES).map(showValue).join(", ")}${more > 0 ? ` and ${more} more` : ""}. A new version goes live without a new request.`,
    ),
  ];
}

/** For each view that this viewer sees: what of their own map its shares let it read. It names nothing that they do not see. */
export function viewsFor(
  graph: Graph,
  visible: { readonly cards: ReadonlySet<string>; readonly rooms: ReadonlySet<string> },
  now: number,
): Record<string, ViewReads> {
  const views: Record<string, ViewReads> = {};
  for (const card of graph.cards.values()) {
    if (!visible.cards.has(card.id) || cardView(card) === null) continue;
    const { cards, rooms } = viewReads(graph, card.id, now);
    views[card.id] = {
      cards: cards.filter((id) => visible.cards.has(id)),
      rooms: rooms.filter((id) => visible.rooms.has(id)),
    };
  }
  return views;
}
