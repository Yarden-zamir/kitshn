// The subscriptions that several people approve in one request: those of an own call (`event-ops.ts`), and those of a
// recipe that a deploy brings along. A deploy stores them when its app is live, together with its Actions (`starts.ts`).
import { publicName } from "./shown-members.ts";
import {
  canonicalJson,
  line,
  said,
  MAX_SUBSCRIPTIONS_PER_MEMBER,
  type CardId,
  type Graph,
  type MemberId,
  type RecipeEvents,
  type Requirement,
  type SubscriptionSpec,
} from "@kitshn/core";
import { oneChance, recipeSubscriptions, replacementPlan } from "@kitshn/core/subscription-rules";
import type { Inputs } from "./ask-names.ts";
import { storable } from "./event-ops.ts";
import { Unchanged } from "../plugins/contract.ts";
import { needText, OpFailure } from "./op.ts";
import type { DeployRequests } from "./operation-requests.ts";
import {
  approvedOf,
  authorizedPlaces,
  checkNeed,
  isSubject,
  runsOnMachine,
  NOT_APPROVED,
  OTHER_EVENT,
  standingName,
  writesCheck,
  type Edited,
  type EventEngine,
  type Subscription,
  type IsOnline,
} from "./pubsub.ts";
import { approvalStands, endedByHand, requestNeeds, standsAlso, type StandingNeeds } from "./standing.ts";
import { standsNever, subscriptionNeeds, subscriptionPage } from "./subscription-page.ts";
import { listed, quoted } from "./things.ts";

const refused = (message: string) => new OpFailure("refused", message);

/** One subscription that a call stores. `old`: the one whose place it takes. */
export interface Change {
  readonly old: Subscription | null;
  readonly spec: SubscriptionSpec;
  /** The one of this name from before, also when a new one takes its place because its event is another one. */
  readonly was?: Subscription | undefined;
}
/** Whether somebody ended this one, and the deploy brings nothing else than the next commit. Then it stays ended. */
export function staysEnded(sql: SqlStorage, { old, spec }: Change): boolean {
  if (old?.request === undefined || approvalStands(sql, old.request, standingName(old.id))) return false;
  const plain = ({ handler, ...rest }: SubscriptionSpec) =>
    canonicalJson({ ...rest, handler: { ...handler, revision: null } });
  return plain(old.spec) === plain(spec);
}

/**
 * Whether a commit shows its run, or what else the subscriber needs for that, when the people who approve the rest can
 * give it too. Nobody else is asked for it, because the run needs it not.
 */
function tellsCommit(
  graph: Graph,
  owner: MemberId,
  spec: SubscriptionSpec,
  asks: readonly Requirement[],
  now: number,
  combined: Pick<DeployRequests, "answerers" | "covers">,
): Requirement | boolean {
  if (!oneChance(spec)) return false;
  const cards = [...graph.cards.values()].filter(({ id }) => isSubject(graph, spec, id));
  if (cards.some(({ id }) => writesCheck(graph, owner, id, now, NOT_APPROVED))) return true;
  const cardId = spec.where.subject;
  if (typeof cardId !== "string") return false;
  const people = (needs: readonly Requirement[]) =>
    JSON.stringify(combined.answerers(owner, needs).toSorted());
  const need = checkNeed(cardId as CardId);
  const all = [...asks, need];
  return combined.covers(owner, all) && people(all) === people(asks) ? need : false;
}

const nameOfSpec = (spec: SubscriptionSpec) => JSON.stringify(spec.recipe?.name ?? spec.on);
/** A recipe has more than this one, so a refusal says which one it is about. */
export const withName = (spec: SubscriptionSpec, error: unknown) =>
  error instanceof OpFailure
    ? new OpFailure(error.code, `${nameOfSpec(spec)}: ${error.message}`, error.verify)
    : error;

/**
 * What only several people can give, of all that a call changes. `given`: what the people whom the caller can ask can
 * give. `recipe`: what somebody ended stays ended with the next commit.
 */
export function entriesOf(
  sql: SqlStorage,
  graph: Graph,
  owner: MemberId,
  changes: readonly Change[],
  recipe: boolean,
  combined: Pick<DeployRequests, "answerers" | "covers" | "sees">,
  now: number,
) {
  const gives = (needs: readonly Requirement[]) => combined.covers(owner, needs);
  const entries = changes.flatMap((change) => {
    if (recipe && staysEnded(sql, change)) return [];
    const { asks, alone } = subscriptionNeeds(graph, owner, change.spec, now);
    if (alone) return [];
    const tells = tellsCommit(graph, owner, change.spec, asks, now, combined);
    const needs = typeof tells === "object" ? [...asks, tells] : asks;
    const { was } = change;
    // Nobody read about one that rests on no approvals.
    const before =
      was?.request === undefined
        ? null
        : {
            spec: was.spec,
            needs: approvedOf(sql, was),
            ended: !approvalStands(sql, was.request, standingName(was.id)),
          };
    // Where the owner holds one machine of a group alone, nobody is asked for the others, so it does not run there.
    const given = new Set(needs.map((need) => canonicalJson(need)));
    const found = authorizedPlaces(graph, owner, change.spec, now, given);
    const places = runsOnMachine(change.spec.handler) && "places" in found ? found.places : [];
    return [{ ...change, asks: needs, tells: tells !== false, before, places }];
  });
  type Entry = (typeof entries)[number];
  const nameIn = ({ spec }: Entry) => nameOfSpec(spec);
  const needsOf = (some: readonly Entry[]) => [
    ...new Map(some.flatMap(({ asks }) => asks.map((need) => [canonicalJson(need), need]))).values(),
  ];
  return {
    entries,
    given: entries.filter(({ asks }) => gives(asks)),
    needsOf,
    requirements: needsOf(entries),
    /** Refuses when nobody can give what one of them needs, and says which one it is. */
    requireAll() {
      const stuck = entries.find(({ asks }) => !gives(asks));
      if (!stuck) return;
      const missing = stuck.asks.find((need) => !gives([need]));
      const what = missing ? `: ${needText(graph, { memberId: owner }, missing, combined)}` : "";
      throw refused(
        `Nobody was asked. The people who approve this cannot give what ${nameIn(stuck)} needs${what}. The others wait for it, because one request covers them all.`,
      );
    },
    /** Refuses what can never work, before anybody is asked. */
    check(engine: EventEngine, some: readonly Entry[] = entries) {
      for (const entry of some) {
        const { old, spec, asks } = entry;
        try {
          const never = standsNever(spec);
          if (never !== null) throw refused(never);
          const approved = new Set(asks.map((need) => canonicalJson(need)));
          storable(sql, graph, engine, owner, recipe ? "recipe" : old, spec, now, approved);
        } catch (error) {
          throw recipe || some.length > 1 ? withName(entry.spec, error) : error;
        }
        // It runs already, exactly like this.
        if (
          old?.request !== undefined &&
          canonicalJson(old.spec) === canonicalJson(spec) &&
          approvalStands(sql, old.request, standingName(old.id))
        )
          throw new Unchanged({});
      }
    },
  };
}

/** Refuses a recipe that can never work, before anybody is asked. `others`: how many the caller has besides it. */
export function checkRecipe(
  others: number,
  names: Set<string>,
  { source, repo, specs }: RecipeEvents & { readonly repo?: CardId | undefined },
): void {
  for (const { recipe: marker, handler } of specs) {
    if (!marker || marker.repo !== repo || marker.source !== source || names.has(marker.name))
      throw new OpFailure("invalid", "Each desired subscription needs a unique name in this recipe.");
    // The page names it, so nobody approves "docs" and runs "deploy".
    if (handler.kind === "recipe" && handler.export !== marker.name)
      throw new OpFailure(
        "invalid",
        `The subscription ${marker.name} runs the function ${handler.export}. Both need one name.`,
      );
    names.add(marker.name);
  }
  if (others + names.size > MAX_SUBSCRIPTIONS_PER_MEMBER)
    throw refused(`A Member holds at most ${MAX_SUBSCRIPTIONS_PER_MEMBER} subscriptions.`);
}

/** One subscription that a deploy brings, with what its people approved for it. */
export interface BroughtEvent {
  readonly id: string;
  readonly spec: SubscriptionSpec;
  readonly needs: readonly Requirement[];
  /** What it takes the place of, as it was at the start. */
  readonly old: (Pick<Subscription, "id" | "version"> & { readonly ended: boolean }) | null;
}
/** The subscriptions of a deploy, as the deploy operations need them. */
export interface Brought {
  /** What the deploy needs for them besides its app. */
  readonly needs: readonly Requirement[];
  readonly adds: Inputs;
  /** How many of them this request covers. The page also names the others. */
  readonly count: number;
  /** Why they can never run like this. */
  check(): void;
  /** Those that this request covers. Any other one stays for `subscriptions.replace`, which asks by itself. */
  on(request: string): readonly BroughtEvent[];
}
/**
 * The plan of a deploy (`OpBase.starts`). It holds the subscriptions only while several people decide about one, so the
 * next commit alone asks nobody about the same app. `or`: a deploy that started with them goes on when that is over, such
 * as after End. Never the other way round: the request of a deploy that started without them did not name them.
 */
export const withEvents = <P extends object>(
  plan: P,
  subscriptions: RecipeEvents | undefined,
  events: Brought | null,
) => {
  if (subscriptions === undefined) return { plan };
  const both = { ...plan, subscriptions };
  return events?.count ? { plan: both } : { plan, or: both };
};
const pressedEnd = (sql: SqlStorage, { id, request }: Subscription) =>
  request !== undefined && endedByHand(sql, request, standingName(id));

/** What several people decide about the subscriptions that a deploy brings, or null when there is nothing like that. */
export function broughtEvents(
  sql: SqlStorage,
  graph: Graph,
  engine: EventEngine,
  owner: MemberId,
  recipe: RecipeEvents,
  combined: Pick<DeployRequests, "answerers" | "covers" | "sees" | "verifies"> | null,
  now: number,
  /** Whether the request of this deploy can ask its caller to verify. */
  verifies = true,
): Brought | null {
  if (combined === null) return null;
  const own = engine.allSubscriptions().filter((sub) => sub.owner === owner);
  const ids = new Set(recipeSubscriptions(own, owner, { source: recipe.source }).map(({ id }) => id));
  const names = new Set(recipe.specs.map((spec) => spec.recipe?.name));
  // The other apps of the recipe have deploys of their own.
  const mine = own.filter(({ id, spec }) => ids.has(id) && names.has(spec.recipe!.name));
  const changes = replacementPlan(mine, recipe.specs, []).flatMap((step) => {
    // The app does not wait for one that no approvals can cover. `subscriptions.replace` says why.
    if (step.kind === "delete" || standsNever(step.spec) !== null) return [];
    const was = step.kind === "create" ? undefined : mine.find(({ id }) => id === step.id);
    return [{ spec: step.spec, old: step.kind === "update" ? was! : null, was }];
  });
  const asked = entriesOf(sql, graph, owner, changes, true, combined, now);
  // The app does not wait for what nobody can give either. `subscriptions.replace` says afterwards what is missing.
  const left = asked.entries.filter((entry) => !asked.given.includes(entry));
  const apart = verifies ? [] : asked.given.filter(({ asks }) => combined.verifies(owner, asks));
  const entries = asked.given.filter((entry) => !apart.includes(entry));
  const named = (some: typeof entries) =>
    listed(some.map(({ spec }) => quoted(spec.recipe?.name ?? spec.on)));
  // Without a question, `subscriptions.replace` says what is wrong with the recipe, and the app goes live as before.
  if (asked.entries.length === 0) return null;
  if (entries.length > 0) checkRecipe(own.length - mine.length, new Set(), recipe);
  return {
    needs: asked.needsOf(entries),
    count: entries.length,
    adds: (names, titled, sees) => [
      ...(entries.length === 0
        ? []
        : subscriptionPage(sql, graph, entries, publicName(graph, owner), [], "deploy").inputs!(
            names,
            titled,
            sees,
          )),
      ...(left.length === 0
        ? []
        : [
            line.decides(
              `Not part of this: ${named(left)}, because nobody who approves this can give what ${left.length === 1 ? "it needs" : "they need"}.`,
            ),
          ]),
      ...(apart.length === 0
        ? []
        : [
            line.decides(
              `Asked for separately, because ${said`${publicName(graph, owner)}`.text} has to verify for ${apart.length === 1 ? "it" : "them"}: ${named(apart)}.`,
            ),
          ]),
    ],
    check: () => asked.check(engine, entries),
    on(request) {
      const approved = requestNeeds(sql, request);
      return entries.flatMap(({ spec, old, was, asks }) => {
        if (!asks.every((need) => approved.has(canonicalJson(need)))) return [];
        const before = was ? { id: was.id, version: was.version, ended: pressedEnd(sql, was) } : null;
        return [{ id: old?.id ?? crypto.randomUUID(), spec, needs: asks, old: before }];
      });
    },
  };
}

/**
 * Stores them, once the app is live. What somebody changed, deleted or ended since the start stays as they left it. How
 * many it stored.
 */
export function landEvents(
  engine: EventEngine,
  sql: SqlStorage,
  owner: MemberId,
  request: string,
  brought: readonly BroughtEvent[],
  now: number,
  graph: Graph,
  isOnline: IsOnline,
): number {
  const stored: StandingNeeds[] = [];
  const edited: (readonly [string, Edited])[] = [];
  for (const { id, spec, needs, old } of brought) {
    const all = engine.allSubscriptions().filter((sub) => sub.owner === owner);
    const ids = new Set(recipeSubscriptions(all, owner, spec.recipe!).map((sub) => sub.id));
    const own = all.find((sub) => ids.has(sub.id) && sub.spec.recipe!.name === spec.recipe!.name);
    if (own?.id !== old?.id || own?.version !== old?.version) continue;
    if (own && !old!.ended && pressedEnd(sql, own)) continue;
    if (!own && all.length >= MAX_SUBSCRIPTIONS_PER_MEMBER) continue;
    if (own && own.id !== id) engine.deleteSubscription(own.id, now, OTHER_EVENT);
    const createdAt = own?.id === id ? own.createdAt : now;
    edited.push([id, engine.putSubscription(id, owner, spec, now, createdAt, request)]);
    stored.push({ name: standingName(id), needs });
  }
  standsAlso(sql, request, stored);
  for (const [id, open] of edited) engine.carryOver(graph, id, open, now, isOnline);
  return stored.length;
}
