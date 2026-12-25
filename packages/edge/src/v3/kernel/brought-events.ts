// The subscriptions that several people approve in one request: those of an own call (`event-ops.ts`), and those of a
// recipe that a deploy brings along. A deploy stores them when its app is live, together with its Actions (`starts.ts`).
import {
  canonicalJson,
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
import { nameOf } from "./graph.ts";
import { Unchanged } from "../plugins/contract.ts";
import { needText, OpFailure } from "./op.ts";
import type { DeployRequests } from "./operation-requests.ts";
import {
  checkNeed,
  isSubject,
  NOT_APPROVED,
  standingName,
  writesCheck,
  type EventEngine,
  type Subscription,
} from "./pubsub.ts";
import { approvalStands, approvedFor, standsAlso } from "./standing.ts";
import { standsNever, subscriptionNeeds, subscriptionPage } from "./subscription-page.ts";

const refused = (message: string) => new OpFailure("refused", message);

/** One subscription that a call stores. `old`: the one whose place it takes. */
export interface Change {
  readonly old: Subscription | null;
  readonly spec: SubscriptionSpec;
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
  combined: Pick<DeployRequests, "readers">,
): Requirement | boolean {
  if (!oneChance(spec)) return false;
  const cards = [...graph.cards.values()].filter(({ id }) => isSubject(graph, spec, id));
  if (cards.some(({ id }) => writesCheck(graph, owner, id, now, NOT_APPROVED))) return true;
  const cardId = spec.where.subject;
  if (typeof cardId !== "string") return false;
  const readers = (needs: readonly Requirement[]) =>
    JSON.stringify(combined.readers(owner, needs)?.toSorted() ?? null);
  const need = checkNeed(cardId as CardId);
  const all = readers([...asks, need]);
  return all !== "null" && all === readers(asks) ? need : false;
}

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
  combined: Pick<DeployRequests, "readers" | "sees">,
  now: number,
) {
  const gives = (needs: readonly Requirement[]) => combined.readers(owner, needs) !== null;
  const entries = changes.flatMap((change) => {
    if (recipe && staysEnded(sql, change)) return [];
    const { asks, alone } = subscriptionNeeds(graph, owner, change.spec, now);
    if (alone) return [];
    const tells = tellsCommit(graph, owner, change.spec, asks, now, combined);
    return [{ ...change, asks: typeof tells === "object" ? [...asks, tells] : asks, tells: tells !== false }];
  });
  type Entry = (typeof entries)[number];
  const nameIn = ({ spec }: Entry) => JSON.stringify(spec.recipe?.name ?? spec.on);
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
          if (!(error instanceof OpFailure) || some.length === 1) throw error;
          throw new OpFailure(error.code, `${nameIn(entry)}: ${error.message}`);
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

/** One subscription that a deploy brings. `old`: what it takes the place of, as it was at the start. */
export interface BroughtEvent {
  readonly id: string;
  readonly spec: SubscriptionSpec;
  readonly old: Pick<Subscription, "id" | "version"> | null;
}
/** The subscriptions of a deploy, as the deploy operations need them. */
export interface Brought {
  /** What the deploy needs for them besides its app. */
  readonly needs: readonly Requirement[];
  readonly adds: Inputs;
  /** Why they can never run like this. */
  check(): void;
  /** Those that this request covers. Any other one stays for `subscriptions.replace`, which asks by itself. */
  on(request: string): readonly BroughtEvent[];
}

/** What several people decide about the subscriptions that a deploy brings, or null when there is nothing like that. */
export function broughtEvents(
  sql: SqlStorage,
  graph: Graph,
  engine: EventEngine,
  owner: MemberId,
  { source, specs }: RecipeEvents,
  combined: Pick<DeployRequests, "readers" | "sees"> | null,
  now: number,
): Brought | null {
  if (combined === null) return null;
  const names = new Set(specs.map(({ recipe }) => recipe?.name));
  if (
    names.size !== specs.length ||
    specs.some(({ recipe }) => recipe?.source !== source || recipe.repo !== undefined)
  )
    throw new OpFailure("invalid", "Each subscription of a deploy needs a unique name in its recipe.");
  const own = engine.allSubscriptions().filter((sub) => sub.owner === owner);
  // The other apps of the recipe have deploys of their own.
  const mine = recipeSubscriptions(own, owner, { source }).filter(({ spec }) => names.has(spec.recipe!.name));
  const olds = new Map<SubscriptionSpec, Subscription>();
  const changes = replacementPlan(mine, specs, []).flatMap((step) => {
    if (step.kind === "delete") return [];
    const old = step.kind === "create" ? undefined : own.find(({ id }) => id === step.id);
    if (old) olds.set(step.spec, old);
    return [{ spec: step.spec, old: step.kind === "update" ? old! : null }];
  });
  const asked = entriesOf(sql, graph, owner, changes, true, combined, now);
  const member = graph.members.get(owner);
  const repo = member?.kind === "leaf" && member.verifier === "repo";
  // One person may give a repository a lasting share for its builds, and `subscriptions.replace` asks for it.
  const entries = repo ? asked.given : asked.entries;
  if (entries.length === 0) return null;
  return {
    // `check` says which one nobody can give.
    needs: asked.needsOf(asked.given),
    adds: (names, titled, sees) =>
      subscriptionPage(sql, graph, entries, nameOf(graph, owner), "deploy").inputs!(names, titled, sees),
    check() {
      if (!repo) asked.requireAll();
      asked.check(engine, entries);
    },
    on(request) {
      const { needs } = approvedFor(sql, request, "");
      return entries.flatMap(({ spec, old, asks }) => {
        if (!asks.every((need) => needs.has(canonicalJson(need)))) return [];
        const before = olds.get(spec);
        // A second try of the same deploy finds the same name.
        const id = old?.id ?? `${request}_${spec.recipe!.name}`;
        return [{ id, spec, old: before ? { id: before.id, version: before.version } : null }];
      });
    },
  };
}

/** Stores them, once the app is live. What somebody changed since the start stays as they left it. How many it stored. */
export function landEvents(
  engine: EventEngine,
  sql: SqlStorage,
  owner: MemberId,
  request: string,
  brought: readonly BroughtEvent[],
  now: number,
): number {
  let stored = 0;
  for (const { id, spec, old } of brought) {
    const [own] = recipeSubscriptions(engine.allSubscriptions(), owner, spec.recipe!).filter(
      (sub) => sub.spec.recipe!.name === spec.recipe!.name,
    );
    if (own?.id !== old?.id || own?.version !== old?.version) continue;
    if (own && own.id !== id) engine.deleteSubscription(own.id, now);
    engine.putSubscription(id, owner, spec, now, own?.id === id ? own.createdAt : now, request);
    standsAlso(sql, request, standingName(id));
    stored += 1;
  }
  return stored;
}
