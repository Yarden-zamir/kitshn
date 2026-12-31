// What a view may do, as plain data for the page (`access/view`). The kernel works it out on the whole map, because a
// person who sees one Room does not see the Wire above it that gives the view its right. It says only what the view may do
// with what they see: no Wire, nobody who approves, and no Room or card that they do not see. The kernel checks each call
// again with the Wires themselves (`evaluateViewRule`).
import { isActive } from "./audience.ts";
import { isRecord } from "./card.ts";
import {
  AT_PAGE,
  cardTarget,
  inheritanceChain,
  KITSHN_ROOM_ID,
  opPatternCovers,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type Room,
  type Target,
  type Wire,
} from "./model.ts";
import { isOwnPage, type Requirement } from "./rule.ts";
import { ONLY_LOOKS, OPERATION_LEVELS } from "./levels.generated.ts";
import { atLeast } from "./levels.ts";
import { coversScope } from "./rule-scope.ts";
import { VIEW_REQUESTS, type ViewAsk } from "./view-asks.ts";
import { SCREEN_LEVELS, VIEW_LEFT_OUT } from "./view-contract.ts";

/** One thing that a view may do. */
export interface ViewRight {
  /** Where, with all that is in it. null: everywhere. */
  readonly on: Target | null;
  readonly level: Level;
  /** The operations of kitshn and the names of the page that it covers. null: all of them. */
  readonly ops: readonly string[] | null;
  readonly needsPasskey: boolean;
  /** Somebody says yes first. It does not say who. "page": the person at the page. */
  readonly asks: boolean | "page";
}
/** How a view may do something: at once, after a yes at the page, a passkey login or an approval, or not at all. */
export type ViewMay = "run" | "page" | "passkey" | "ask" | "no";

const NAMES: readonly string[] = [
  ...new Set([
    ...Object.values(VIEW_REQUESTS).flat(),
    ...Object.values(VIEW_LEFT_OUT).flatMap((parts) => Object.values(parts)),
    ...Object.keys(OPERATION_LEVELS),
  ]),
];

const LEVEL_OF: Readonly<Record<string, Level>> = {
  ...OPERATION_LEVELS,
  ...SCREEN_LEVELS,
  "action.*": "use",
};
/** What the name of a request needs on its place: the Screen for one of the page. */
export const viewNeed = (op: string, on: Target): Requirement => ({
  ...on,
  level: LEVEL_OF[op] ?? "control",
  op,
});

/** The Actions of these cards, by the names that a Wire uses. */
const actionsOf = (cards: readonly Card[]) => [
  ...new Set(
    cards.flatMap(({ capabilities }) => {
      const actions = capabilities["actions"]?.config;
      return isRecord(actions) ? Object.keys(actions).map((name) => `action.${name}`) : [];
    }),
  ),
];

/** `seen`: what the person at the page sees. `screens`: the Screens, which everybody knows by ID. */
export function viewRights(
  graph: Graph,
  view: MemberId,
  seen: { readonly rooms: readonly Pick<Room, "id">[]; readonly cards: readonly Card[] },
  screens: readonly CardId[],
  now: number,
): readonly ViewRight[] {
  const wires = [...graph.wires.values()].filter((wire) => wire.who === view && isActive(wire, now));
  if (wires.length === 0) return [];
  const targets = [
    ...seen.rooms.map(({ id }) => roomTarget(id)),
    ...[...new Set([...seen.cards.map(({ id }) => id), ...screens])].map(cardTarget),
  ];
  const shown = new Set(targets.map(targetKey));
  // A name that a Wire holds could tell of an Action that this person does not see.
  const names = [...NAMES, ...actionsOf(seen.cards)];
  const rights = new Map<string, ViewRight>();
  for (const { level, ops, needsPasskey, asks, ...wire } of wires) {
    const allowed =
      ops === null ? null : names.filter((name) => ops.some((pattern) => opPatternCovers(pattern, name)));
    if (allowed?.length === 0) continue;
    const at = targetKey(wire);
    const on: readonly (Target | null)[] =
      wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID
        ? [null]
        : shown.has(at)
          ? targets.filter((target) => targetKey(target) === at)
          : // They see something in a Room that they do not see, so the right stands on each of these.
            targets.filter((target) => {
              const [, ...above] = inheritanceChain(graph, target).map(targetKey);
              return above.includes(at) && !above.some((each) => shown.has(each) && each !== at);
            });
    for (const target of on) {
      const right = {
        on: target,
        level,
        ops: allowed,
        needsPasskey,
        asks: asks === AT_PAGE ? "page" : asks !== null,
      } as const;
      rights.set(JSON.stringify(right), right);
    }
  }
  return [...rights.values()];
}

/**
 * Whether a share that asks the person at the page asks them before this operation: before every change, and before
 * somebody reads a secret. A key or an Action has a name of its own behind the one of its operation.
 */
export const asksBefore = (op: string | null): boolean =>
  op === null || !(isOwnPage({ op }) || ONLY_LOOKS.has(op.split(".").slice(0, 2).join(".")));
/** Whether a share holds anything that can ask its person. */
export const holdsQuestions = ({ level, ops }: Pick<Wire, "level" | "ops">): boolean => {
  const asking = NAMES.filter(
    (name) => asksBefore(name) && !name.endsWith(".*") && !name.startsWith("event:"),
  );
  const reached = asking.filter((name) => atLeast(level, LEVEL_OF[name] ?? "control"));
  return (ops ?? [null]).some(
    (mine) =>
      reached.some((name) => mine === null || opPatternCovers(mine, name)) ||
      // Only this kitshn knows the name, such as of an Action.
      (mine !== null && !NAMES.some((name) => opPatternCovers(mine, name)) && asksBefore(mine)),
  );
};

const MAY = ["run", "page", "passkey", "ask", "no"] as const satisfies readonly ViewMay[];
/** The answer of a call is the worst of its parts. */
const worst = (all: readonly ViewMay[]): ViewMay =>
  MAY[Math.max(0, ...all.map((each) => MAY.indexOf(each)))]!;

/** Whether these rights let a view do all of `needs`. `graph`: the map as the person at the page sees it. */
export function viewMay(rights: readonly ViewRight[], graph: Graph, needs: readonly Requirement[]): ViewMay {
  const above = (target: Target): readonly string[] => {
    const known =
      target.targetKind === "card" ? graph.cards.has(target.targetId) : graph.rooms.has(target.targetId);
    return known ? inheritanceChain(graph, target).map(targetKey) : [targetKey(target)];
  };
  return worst(
    needs.map((need) => {
      const chain = above(need);
      const how = rights
        .filter(({ on }) => on === null || chain.includes(targetKey(on)))
        .filter((right) => coversScope(right, need.level, need.op))
        .map(({ needsPasskey, asks }): ViewMay => {
          if (asks === true) return "ask";
          if (needsPasskey) return "passkey";
          return asks === "page" && asksBefore(need.op) ? "page" : "run";
        });
      return MAY.find((each) => how.includes(each)) ?? "no";
    }),
  );
}

/**
 * The requests that these rights let a view make somewhere (`may` of the contract). What stays on the page meets nobody who
 * could ask, so there only an outright share counts.
 */
export function viewMayAsk(
  rights: readonly ViewRight[],
  graph: Graph,
  screen: CardId,
): readonly ViewAsk["ask"][] {
  const may = (name: string) => {
    const need = viewNeed(name, cardTarget(screen));
    if (!Object.hasOwn(SCREEN_LEVELS, name))
      return rights.some(
        ({ level, ops }) =>
          atLeast(level, need.level) &&
          (ops ?? [name]).some((op) => opPatternCovers(op, name) || opPatternCovers(name, op)),
      );
    const says = viewMay(rights, graph, [need]);
    return name === "screen.arrange" ? says !== "no" : says === "run";
  };
  const known = Object.keys(VIEW_REQUESTS) as (keyof typeof VIEW_REQUESTS)[];
  return [...known.filter((ask) => VIEW_REQUESTS[ask].every(may)), "call"];
}
