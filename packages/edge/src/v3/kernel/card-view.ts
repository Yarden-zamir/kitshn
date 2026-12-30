// What somebody reads before they say yes to a view that a card brings (`access/card-view`): what it may do and whether it
// asks, that it can send away what it reads, and who can change its page.
import {
  APP_VIEW_SENDS,
  asTarget,
  type AskLine,
  type Card,
  cardTarget,
  type CardId,
  type CardView,
  covers,
  effectiveAudience,
  type Graph,
  isOwnPage,
  KITSHN_ROOM_ID,
  line,
  machinePlace,
  mayDo,
  needWire,
  principalOf,
  readOperations,
  type RoomId,
  type Said,
  said,
  roomTarget,
  startScreenId,
  showValue,
  type Target,
  VIEW_SENDS,
  type ViewNeed,
  type ViewOffer,
  workloadDriver,
} from "@kitshn/core";
import { cardTitle } from "./graph.ts";
import { publicName } from "./shown-members.ts";

/** Whether kitshn serves the page itself, so it can hold the page to the websites that the view names. */
export const servesView = (card: Pick<Card, "capabilities" | "placeId">): boolean =>
  workloadDriver(card as Card) === "site" && machinePlace(card as Card) === null;

/** Each of these puts another page behind the view, or lets it load from other websites. */
const CHANGES = ["release.deploy", "cf-app.deploy", "deploy.start", "service.apply", "card.set_capability"];
const NAMES = 6;
/** Who can change what the view does, each person once. `on`: its card, or the Room of a new one. */
function whoChanges(graph: Graph, on: Target, now: number): string {
  const ids = effectiveAudience(graph, on, now)
    .grants.filter((grant) => CHANGES.some((op) => covers(grant, { ...on, level: "control", op }, true)))
    .map(({ leafId }) => principalOf(graph, leafId).id);
  const names = [...new Set(ids)].map((id) => showValue(publicName(graph, id))).sort();
  const more = names.length - NAMES;
  return `${names.slice(0, NAMES).join(", ") || "nobody"}${more > 0 ? ` and ${more} more` : ""}`;
}

/** What one share lets the view do, for whoever may see the place. It decides the answer, so the page never folds it. */
function needLine(graph: Graph, need: ViewNeed, screen: CardId | null, sees: (target: Target) => boolean) {
  const wire = needWire(need, screen);
  if (wire === null)
    return line.decides("It uses the page of kitshn, and this kitshn has no Screen for that.");
  const on = asTarget(wire);
  const kind = on.targetKind;
  const name = !sees(on)
    ? `a ${kind === "room" ? "Room" : "card"} that you do not see`
    : on.targetKind === "card"
      ? showValue(cardTitle(graph.cards.get(on.targetId)!))
      : on.targetId === KITSHN_ROOM_ID
        ? "all of kitshn"
        : showValue(graph.rooms.get(on.targetId)?.name ?? on.targetId);
  if (wire.ops === null && wire.level === "view") return line.decides(`It sees everything in ${name}.`);
  const does =
    wire.ops === null
      ? `do anything with ${name} that ${wire.level === "control" ? "the person at the page may do" : `the level "${wire.level}" allows`}`
      : wire.ops
          .map((op) =>
            op === "screen.open"
              ? "open cards and panels on your page"
              : mayDo(op, { kind, name, whole: on.targetId === KITSHN_ROOM_ID }),
          )
          .join(", ");
  const changes = wire.ops === null || wire.ops.some((op) => !readOperations.has(op) && !isOwnPage({ op }));
  return need.asks
    ? line.decides(`It may ${does}, but only after a yes of the person at the page each time.`)
    : (changes ? line.power : line.decides)(
        `It may ${does}${changes ? ", without asking the person at the page" : ""}.`,
      );
}

export interface ViewAsked {
  readonly view: CardView;
  /** What it does not have yet. */
  readonly needs: readonly ViewNeed[];
  /** Its card, or the Room that a new one goes to. */
  readonly on: { readonly cardId: CardId } | { readonly roomId: RoomId };
  readonly served: boolean;
  /** The card brought a view before. */
  readonly had?: boolean;
}
/** What a request to change the view of a card is about. */
export const viewHeadline = ({ view, needs, had }: ViewAsked, card: Said): string =>
  (had
    ? needs.length > 0
      ? said`Let the view ${view.name} of ${card} do more`
      : said`Change the view ${view.name} of ${card}`
    : said`Make ${card} a view of kitshn`
  ).text;
/** What the page of the request offers to whoever says yes. */
export const viewOffer = ({ view, on }: Pick<ViewAsked, "view" | "on">): ViewOffer => ({
  name: view.name,
  ...on,
});
export function viewLines(
  graph: Graph,
  { view, needs, on, served }: ViewAsked,
  sees: (target: Target) => boolean,
  now: number,
): AskLine[] {
  const { loads } = view;
  const screen = startScreenId(graph.cards.values());
  const place = "cardId" in on ? cardTarget(on.cardId) : roomTarget(on.roomId);
  return [
    line.decides(
      `It is a view of kitshn with the name ${showValue(view.name)}: a page beside the Map and the List. Everybody adds it for themselves, and through it each person sees and does at most what they may do anyway.`,
    ),
    ...needs.map((need) => needLine(graph, need, screen, sees)),
    line.power(served ? VIEW_SENDS : APP_VIEW_SENDS),
    ...(loads.length > 0 ? [line.power(`It loads from and sends to ${loads.join(", ")}.`)] : []),
    line.power(
      `Whoever can change its page can do the same with it: ${whoChanges(graph, place, now)}. A new version goes live without a new request.`,
    ),
  ];
}
