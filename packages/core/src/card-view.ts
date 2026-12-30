// `access/card-view` (docs/internals/access.md): a card can bring a view of kitshn, which is a page of its own in a frame.
// Its capability `view` names the page and what the view needs. Each need becomes a Wire to its Member, so the Wires say
// what it may do, as for the Map. This file knows no graph rule of its own.
import {
  asTarget,
  AT_PAGE,
  cardTarget,
  isView,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  viewOfCard,
} from "./model.ts";
import type { Card, CardId, Graph, Member, Target, Wire } from "./model.ts";
import { capabilityConfig, isJsonObject, OP_PATTERN, type JsonObject } from "./card.ts";
import { higherLevel, LEVELS, type Level } from "./levels.ts";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import { readOperations } from "./receipts.generated.ts";
import { isOwnPage, type Requirement } from "./rule.ts";
import { startScreenId } from "./views.ts";
import { SCREEN_LEVELS } from "./view-contract.ts";

/** One share that a view needs, as its card keeps it. */
export interface ViewNeed {
  /** The Room or card. null: the Screen. */
  readonly on: Target | null;
  readonly level: Level;
  /** The operations and names of the page that it covers. null: all of the level. */
  readonly ops: readonly string[] | null;
  /** kitshn asks the person at the page before each such change. */
  readonly asks: boolean;
}
/** What the `view` capability of a card says. */
export interface CardView {
  /** The name in the switch. The picture there is the icon of the card. */
  readonly name: string;
  /** The page of the view, at the address of the card. */
  readonly path: string;
  /** The websites that the page may load from and send to. kitshn can hold only a Site on Cloudflare to it. */
  readonly loads: readonly string[];
  readonly needs: readonly ViewNeed[];
}

export const VIEW_NAME_MAX = 40;
export const VIEW_LOADS_MAX = 10;
export const VIEW_NEEDS_MAX = 20;
const OPS_MAX = 50;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const FIELDS = ["name", "path", "loads", "needs"];

const isScreenName = (name: string): name is keyof typeof SCREEN_LEVELS => Object.hasOwn(SCREEN_LEVELS, name);

function needProblem(need: unknown): string | null {
  if (!isJsonObject(need) || Object.keys(need).some((key) => !["on", "level", "ops", "asks"].includes(key)))
    return "Each need of a view has the fields on, level, ops and asks.";
  const { on, level, ops, asks } = need;
  if (!LEVELS.some((each) => each === level) || typeof asks !== "boolean")
    return "A need of a view has the level view, use or control, and says whether it asks.";
  if (
    ops !== null &&
    !(
      Array.isArray(ops) &&
      ops.length > 0 &&
      ops.length <= OPS_MAX &&
      ops.every((op) => typeof op === "string" && OP_PATTERN.test(op))
    )
  )
    return "The operations of a need are a list of names, or null for all of its level.";
  if (on === null)
    return ops !== null && (ops as string[]).every(isScreenName)
      ? null
      : "A need without a place is only for the Screen, such as screen.open.";
  const { targetKind, targetId } = isJsonObject(on) ? on : {};
  return (targetKind === "room" || targetKind === "card") && typeof targetId === "string" && targetId !== ""
    ? null
    : "A need of a view names a Room or a card.";
}

/** Why this is no config of a view, or null. */
export function viewConfigProblem(config: JsonObject): string | null {
  const { name, path = "/", loads = [], needs = [] } = config;
  const other = Object.keys(config).find((key) => !FIELDS.includes(key));
  if (other !== undefined) return `A view has no ${JSON.stringify(other)}. It has ${FIELDS.join(", ")}.`;
  if (typeof name !== "string" || name.trim() !== name || name === "" || name.length > VIEW_NAME_MAX)
    return `A view needs a name of 1 to ${VIEW_NAME_MAX} characters.`;
  if (/\p{Cc}|\p{Cf}/u.test(name)) return "The name of a view has no hidden characters.";
  if (typeof path !== "string" || path.length > 200 || !/^\/(?!\/)[!-~]*$/.test(path) || path.includes("\\"))
    return "The path of a view starts with one / and stays on the address of its card.";
  if (!Array.isArray(loads) || loads.length > VIEW_LOADS_MAX)
    return `A view loads from at most ${VIEW_LOADS_MAX} websites.`;
  const wrong = loads.find((host) => typeof host !== "string" || !HOST.test(host));
  if (wrong !== undefined)
    return `${JSON.stringify(wrong)} is no name of a website. Write it like cdn.example.com.`;
  if (!Array.isArray(needs) || needs.length > VIEW_NEEDS_MAX)
    return `A view needs at most ${VIEW_NEEDS_MAX} shares.`;
  return needs.map(needProblem).find((problem) => problem !== null) ?? null;
}

/** The view of a config, or null for one that is none. */
export function viewOfConfig(config: unknown): CardView | null {
  if (!isJsonObject(config) || viewConfigProblem(config) !== null) return null;
  const { name, path = "/", loads = [], needs = [] } = config;
  return { name, path, loads, needs } as unknown as CardView;
}
export const cardView = (card: Card | undefined): CardView | null =>
  card === undefined ? null : viewOfConfig(capabilityConfig(card, "view"));

/** What somebody writes for a need: in a recipe, or after `--needs`. `P` names a place. */
export interface ViewWants<P> {
  /** Missing for the names of the page (`screen.*`), which are then about the start Screen. */
  readonly on?: P;
  /** A level, or the names of operations. */
  readonly may: string | readonly string[];
  /** false: a change needs no yes of the person at the page. */
  readonly asks?: boolean;
}

/** The level that a name asks for, or null where kitshn knows no such name. A key or an Action goes by its operation. */
function levelOf(name: string): Level | null {
  if (isScreenName(name)) return SCREEN_LEVELS[name];
  // What an Action needs is in the card that has it.
  if (name === "action.*" || /^action\.[a-z]/.test(name)) return "control";
  if (Object.hasOwn(OPERATION_LEVELS, name)) return OPERATION_LEVELS[name]!;
  const above = name.replace(/\.[^.]+$/, "");
  if (above !== name && Object.hasOwn(OPERATION_LEVELS, above)) return OPERATION_LEVELS[above]!;
  if (!name.endsWith(".*")) return null;
  const within = Object.entries(OPERATION_LEVELS).filter(([op]) => op.startsWith(name.slice(0, -1)));
  return within.length === 0 ? null : within.map(([, level]) => level).reduce(higherLevel);
}
/** The whole map with its people and shares is for whoever controls all of kitshn (kernel/top-room.ts). */
const levelOn = (name: string, on: Target | null): Level =>
  name === "state.read" && on?.targetId === KITSHN_ROOM_ID ? "control" : levelOf(name)!;
/** What changes nothing for anybody: a read, and what somebody does on their own page. */
const changesNothing = (name: string) => readOperations.has(name) || isOwnPage({ op: name });

/**
 * The shares for what somebody wrote. A share that only reads asks nothing. One that changes something starts with "Ask me
 * first", which `asks: false` turns off. So a level that asks comes with a share for reading that does not.
 */
export function viewNeeds<P>(
  { on, may, asks = true }: ViewWants<P>,
  place: (on: P) => Target,
): readonly ViewNeed[] | { readonly problem: string } {
  const level = LEVELS.find((each) => each === may);
  if (level !== undefined) {
    if (on === undefined) return { problem: `Say on which Room or card the view may ${level}.` };
    const at = { on: place(on), ops: null };
    const reads = { ...at, level: "view", asks: false } as const;
    if (level === "view") return [reads];
    return asks ? [reads, { ...at, level, asks: true }] : [{ ...at, level, asks: false }];
  }
  const names = typeof may === "string" ? [may] : may;
  if (names.length === 0) return { problem: "Say what the view may do." };
  const unknown = names.find((name) => levelOf(name) === null);
  if (unknown !== undefined)
    return { problem: `kitshn knows no operation ${JSON.stringify(unknown)}. See \`kitshn ops\`.` };
  // The names of the page are about the start Screen, or about the Screen that somebody names for them alone.
  const named = on !== undefined && names.every(isScreenName);
  const groups = Map.groupBy(names, (name) =>
    JSON.stringify([!named && (on === undefined || isScreenName(name)), asks && !changesNothing(name)]),
  );
  const needs: ViewNeed[] = [];
  for (const [key, ops] of groups) {
    const [onScreen, asksFirst] = JSON.parse(key) as [boolean, boolean];
    if (onScreen && !ops.every(isScreenName))
      return { problem: `Say on which Room or card the view may ${ops.join(", ")}.` };
    const at = onScreen ? null : place(on!);
    needs.push({
      on: at,
      level: ops.map((name) => levelOn(name, at)).reduce(higherLevel),
      ops: [...new Set(ops)].sort(),
      asks: asksFirst,
    });
  }
  return needs;
}

/** The same need, whatever the order of its names. */
export const needKey = ({ on, level, ops, asks }: ViewNeed): string =>
  JSON.stringify([on && [on.targetKind, on.targetId], level, ops && [...ops].sort(), asks]);
/** What a new version of a view needs besides what its card said before. A Wire that somebody took away stays away. */
export const newNeeds = (before: CardView | null, next: CardView | null): readonly ViewNeed[] => {
  const known = new Set(before?.needs.map(needKey));
  return [...new Map((next?.needs ?? []).map((need) => [needKey(need), need])).entries()].flatMap(
    ([key, need]) => (known.has(key) ? [] : [need]),
  );
};

/** The Wire of a need. `screen`: where a need without a place goes, or null where this kitshn has no Screen. */
export function needWire(
  need: ViewNeed,
  screen: CardId | null,
): (Target & Omit<Wire, "id" | "who" | keyof Target>) | null {
  const on = need.on ?? (screen === null ? null : cardTarget(screen));
  return (
    on && {
      ...on,
      level: need.level,
      ops: need.ops,
      needsPasskey: false,
      asks: need.asks ? AT_PAGE : null,
      endsAt: null,
    }
  );
}

/**
 * What somebody needs to give a view these shares: to share there, and to hold all of it. An approver needs the same, so a
 * request for a view is never answered by somebody who could not share it.
 */
export function needRequirements(needs: readonly ViewNeed[], screen: CardId | null): Requirement[] {
  const all = needs.flatMap((need): Requirement[] => {
    const wire = needWire(need, screen);
    if (wire === null) return [];
    const on = asTarget(wire);
    return [
      { ...on, level: "control", op: "wire.set" },
      ...(wire.ops ?? [null]).map((op) => ({ ...on, level: wire.level, op })),
    ];
  });
  return [...new Map(all.map((need) => [JSON.stringify(need), need])).values()];
}
/** The same for a config that takes the place of `before` on a card. */
export const viewRequirements = (
  cards: ReadonlyMap<CardId, Card>,
  before: Card | undefined,
  config: unknown,
): Requirement[] =>
  needRequirements(newNeeds(cardView(before), viewOfConfig(config)), startScreenId(cards.values()));

/** The card whose view keeps its shares, for `newNeeds`. Without its Member they are gone, so each one is new again. */
export const viewBefore = (graph: Pick<Graph, "members" | "cards">, cardId: CardId): Card | undefined =>
  viewMemberOf(graph, cardId) && graph.cards.get(cardId);

/** Why these shares cannot be made on this map, or null. */
export function needsProblem(
  needs: readonly ViewNeed[],
  { rooms, cards }: Pick<Graph, "rooms" | "cards">,
): string | null {
  const screen = startScreenId(cards.values());
  for (const need of needs) {
    const wire = needWire(need, screen);
    if (wire === null) return "This kitshn has no Screen, so a view cannot use one.";
    if (wire.targetKind === "room" && wire.targetId === PRIVATE_ROOM_ID)
      return "The Private room holds no Wires. Name a card in it for the view.";
    if (wire.targetKind === "room" ? !rooms.has(wire.targetId) : !cards.has(wire.targetId))
      return "The view needs a Room or card that is not there.";
  }
  return null;
}

/** The name of the Member of a view. It says what it is, so nobody takes it for a person. */
export const viewMemberName = (name: string) => `View: ${name}`;
/** The Member of the view of this card. Its ID says nothing of the card, for whoever does not see that. */
export const viewMemberOf = (graph: Pick<Graph, "members">, cardId: CardId): Member | undefined =>
  [...graph.members.values()].find((member) => isView(member) && member.externalId === viewOfCard(cardId));
/** The card whose view this Member is, or null for any other Member. */
export const cardOfView = (member: Member | undefined): CardId | null =>
  isView(member) && member?.kind === "leaf" && member.externalId.startsWith(viewOfCard("" as CardId))
    ? (member.externalId.slice(viewOfCard("" as CardId).length) as CardId)
    : null;

/** What an approver reads about a view that kitshn serves. */
export const VIEW_SENDS = "This view can send away what it reads.";
/** The same for an app of its own (a Worker, or anything on a machine), whose page kitshn does not serve. */
export const APP_VIEW_SENDS =
  "This view is an app of its own. It can send what it reads to any website, and kitshn cannot limit that.";

/** What a page of a view may load in a frame: its own address, and `loads`. It sends nothing elsewhere over the web. */
export function viewPolicy(loads: readonly string[]): string {
  const from = ["'self'", ...loads.map((host) => `https://${host}`)].join(" ");
  return [
    `default-src ${from}`,
    `script-src ${from} 'unsafe-inline'`,
    `style-src ${from} 'unsafe-inline'`,
    `img-src ${from} data: blob:`,
    `font-src ${from} data:`,
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}
