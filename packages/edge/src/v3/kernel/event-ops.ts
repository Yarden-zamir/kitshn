// The ops of events, subscriptions and deliveries (`eventOps` of `@kitshn/core`): the one rule, the Pause and the
// callers that each op takes, around the engine of pubsub.ts.
import type { ChangeSummary } from "@kitshn/core/history";
import { buildReads } from "./app-rights.ts";
import { publicName } from "./shown-members.ts";
import type { Holds } from "./passes.ts";
import { runsOn } from "./pubsub.ts";
import {
  BY_CALL,
  askBinding,
  canonicalJson,
  namesItem,
  BUILT_IN_EVENTS,
  DEFAULT_HANDLER_TIMEOUT_MS,
  EVERYONE_MEMBER_ID,
  capabilityConfig,
  HIDDEN_RUN,
  cardTarget,
  resolveRunOnRef,
  line,
  lookRows,
  lookSays,
  type LookOp,
  type Requirement,
  type RoomId,
  MAX_SUBSCRIPTIONS_PER_MEMBER,
  decodeEventOpInput,
  decodeEventPayload,
  eventOps,
  isEventOpName,
  leavesOf,
  normalizeWireRequirements,
  machinePlace,
  type CardId,
  type ChangeId,
  type SubscriptionSpec,
  type EventEnvelope,
  type EventOpInput,
  type EventOpName,
  type EventOpOutput,
  type EventPayload,
  type Graph,
  type MemberId,
  type Outcome,
  type SubscriptionView,
  type DeliveryView,
  namesCommit,
  type Printed,
  steeringKeyText,
  steersPrograms,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { oneChance, recipeSubscriptions, replacementPlan } from "@kitshn/core/subscription-rules";
import { checkView } from "./commit-checks.ts";
import { decodeOr } from "./decode.ts";
import { repoRunOf } from "./asks.ts";
import { askForBuilds, buildsThatLack } from "./builds.ts";
import { executionContext } from "./events.ts";
import { unattendedGraph } from "./unattended.ts";
import { loadGraph } from "./graph.ts";
import { seenMembers } from "./state.ts";
import { identitySnapshot } from "../db/identity-store.ts";
import { policyMap } from "../sharing/map.ts";
import {
  approvalSeen,
  approvalStands,
  approvalView,
  approvedFor,
  endStanding,
  holdsNeed,
  approvedBy,
  standingBy,
  standsFor,
  type StandingNeeds,
} from "./standing.ts";
import { readOnce, type RecipePart } from "./operation-references.ts";
import type { Page } from "../plugins/contract.ts";
import { stopPage, subscriptionNeeds, subscriptionPage, type StopOp } from "./subscription-page.ts";
import { totalChanges, valueKeys } from "../db/store.ts";
import { Writer } from "./changes.ts";
import {
  NO_ASK_HINT,
  OpFailure,
  PAUSED_MESSAGE,
  commit,
  pauseModeOf,
  severalOf,
  withPage,
  type AnyOpResult,
  type Caller,
  type OpOutcome,
  type PluginRun,
  type Allowed,
  type Gated,
} from "./op.ts";
import { checkUngated } from "./through-view.ts";
import { withName, checkRecipe, entriesOf, staysEnded, type Change } from "./brought-events.ts";
import { inTime } from "./operation-requests.ts";
import {
  APPROVALS_ENDED,
  NOT_APPROVED,
  approvedOf,
  keyNeeds,
  EventEngine,
  EventError,
  OTHER_EVENT,
  codeProblem,
  eventProblem,
  fromMachine,
  keySubscriptionProblem,
  manages,
  readsCommand,
  runOnProblem,
  showsEvent,
  budgetReset,
  showsSubscription,
  missedSites,
  specProblem,
  standingName,
  speaksOfItself,
  subjectTarget,
  subscriberProblem,
  uploadSubscriptionProblem,
  waitsForMachine,
  type Edited,
  type IsOnline,
  type Subscription,
} from "./pubsub.ts";

/** What a machine reads as the subscriber before a run. Nothing else runs on the approvals of a subscription. */
export type SubscriberRead = "secrets.inject" | "github.mint_token";

/** The engine of the Durable Object and the live state of its machines. Without it, the event ops are unknown. */
export interface EventRuntime {
  readonly engine: EventEngine;
  readonly isOnline: IsOnline;
  /** Online machines that have not declined pinned recipe deliveries (defaults to `isOnline`). */
  readonly canRunRecipes?: IsOnline;
  /** Online machines whose version of kitshn runs a command as a Job (defaults to `isOnline`). */
  readonly takesRuns?: IsOnline;
  /** Machines whose update comes before the next run, so `takesRuns` says no. */
  readonly updatesFirst?: IsOnline;
  /** Records whether a claiming machine reported a local recipe runtime (`pinnedRecipes: true | false`). */
  readonly onRecipeCapability?: (placeId: CardId, pinnedRecipes: boolean) => void;
  /** What a run printed, for the check of its commit. No table holds it. */
  readonly onPrinted?: (deliveryId: string, printed: Printed | null) => void;
  /** Runs one op as another Member (`subscriberCaller`), for `deliveries.credentials`. Without it, that op refuses. */
  readonly runAs?: (memberId: MemberId, op: SubscriberRead, input: unknown) => Promise<OpOutcome>;
  /** The same without the ordinary rule: several people approved it with the subscription, and the caller checked that. */
  readonly runCovered?: NonNullable<EventRuntime["runAs"]>;
}

/**
 * A delivery runs as its subscriber, under its own Wires: with no passkey (no session proves one), no Ask (nobody waits
 * to approve it), never as a pull request run and never as an Active Site button.
 */
export const subscriberCaller = (memberId: MemberId, cause?: Caller["cause"]): Caller => ({
  memberId,
  passkey: false,
  preview: false,
  ask: { ...NO_ASK_HINT, noAsk: true },
  plugin: null,
  subscriber: true,
  ...(cause === undefined ? {} : { cause }),
});

/** Why a run as the subscriber ended with no Ask: nobody approves one for a subscription. */
export const NEEDS_ASK = "needs an Ask; a subscription runs with no approver";

/**
 * The end of a delivery of an `op` handler from the answer of its op: done is `ack`; an Ask, a refusal, bad input or a
 * missing card is `term` (another try gets the same answer); anything else, such as a machine that is offline, is a
 * `retry` with backoff.
 */
export function opHandlerOutcome(result: AnyOpResult): Outcome {
  if (result.ok) return { _tag: "ack" };
  if ("askId" in result || result.error.code === "approval") return { _tag: "term", reason: NEEDS_ASK };
  const { code, message } = result.error;
  // A Job may be running even though its dispatch reply was lost. A retry could start it twice.
  if ("unconfirmed" in result.error && result.error.unconfirmed === true)
    return { _tag: "term", reason: message.slice(0, 1000) };
  return code === "invalid" ||
    code === "refused" ||
    code === "not-found" ||
    code === "passkey" ||
    code === "k105"
    ? { _tag: "term", reason: message.slice(0, 1000) }
    : { _tag: "retry" };
}

export const isEventOp = (name: string): name is EventOpName => isEventOpName(name);

export const isMachineEventOp = (name: string) => isEventOpName(name) && "machineOnly" in eventOps[name];

const invalid = (message: string) => new OpFailure("invalid", message);
const refused = (message: string) => new OpFailure("refused", message);

/** The machine of a caller that is a machine's own place leaf (not an attested sub-identity), else null. */
function callerMachine(graph: Graph, caller: Caller): CardId | null {
  const leaf = graph.members.get(caller.memberId);
  if (leaf?.kind !== "leaf" || leaf.verifier !== "place" || leaf.externalId.includes("/")) return null;
  const card = graph.cards.get(leaf.externalId as CardId);
  return card !== undefined && machinePlace(card) === card.id ? card.id : null;
}

const mustBeMachine = (graph: Graph, caller: Caller, name: string): CardId => {
  const placeId = callerMachine(graph, caller);
  if (placeId === null) throw refused(`Only a machine calls ${name}, with its own service token.`);
  return placeId;
};

/** Why a caller may not manage what it named: a passkey helps, or it learns only that nothing there is its own. */
const unmanaged = (
  graph: Graph,
  caller: Caller,
  sub: Subscription | null,
  op: string,
  now: number,
  what: string,
) =>
  sub !== null && !caller.passkey && manages(graph, { ...caller, passkey: true }, sub, op, now)
    ? new OpFailure("passkey", `This op needs a passkey: retry on /op/passkey/${op}.`, [
        { ...subjectTarget(sub.spec), level: "control", op },
      ])
    : new OpFailure("not-found", `No ${what} that you manage.`);

const view = (sub: Subscription): SubscriptionView => ({
  id: sub.id,
  version: sub.version,
  owner: sub.owner,
  spec: sub.spec,
  createdAt: sub.createdAt,
  updatedAt: sub.updatedAt,
});

type EventPlugins = Pick<PluginRun, "events" | "command" | "askKey" | "combined" | "identityRequest">;
/** Runs one event op. The subscriber's rule is the same one that every delivery checks again. */
export async function runEventOp(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  caller: Caller,
  name: EventOpName,
  rawInput: unknown,
  now: number,
  plugins: EventPlugins,
  /** A machine asks a second time in the same call: nothing ordinary was due. */
  rests = false,
): Promise<OpOutcome> {
  const runtime = plugins.events;
  if (runtime === undefined) throw new OpFailure("not-found", `No op ${name}: this kitshn has no events.`);
  const input = decodeOr(() => decodeEventOpInput(name, rawInput));
  // Each delivery runs under the subscriber's own Wires, which an op button of a page must never borrow.
  if (caller.siteButton !== undefined) throw refused("An Active Site op button runs no event op.");
  if (caller.memberId === EVERYONE_MEMBER_ID) throw refused(`${name} needs a signed-in Member.`);
  if (caller.preview) throw refused(caller.wrongRef ?? `A pull request run cannot call ${name}.`);
  const sql = storage.sql;
  if (caller.view) {
    // Only a list of one card says what it is about. Anything else depends on who set it up, or runs later as they do.
    const about =
      name === "subscriptions.list" || name === "deliveries.list"
        ? (input as EventOpInput<"subscriptions.list">).cardId
        : undefined;
    const needs = about === undefined ? [] : [cardTarget(about)];
    const requirements = needs.map((on) => ({ ...on, level: "control", op: name }) as const);
    checkUngated(loadGraph(sql), caller, name, requirements, now, eventOps[name].read && "only looks");
  }
  const sets =
    name === "subscriptions.create" || name === "subscriptions.update" || name === "subscriptions.replace";
  const { engine } = runtime;
  const needsPeople =
    (sets &&
      plugins.combined?.() != null &&
      needsApprovals(sql, engine, caller, input as Parameters<typeof changesOf>[2], now)) ||
    rests ||
    (name === "deliveries.credentials" &&
      engine.rests((input as EventOpInput<"deliveries.credentials">).deliveryId));
  const combined = needsPeople ? plugins.combined?.() : null;
  // Until this ran, a share that needs a verification counts as not there. An ordinary run never waits for it.
  if (needsPeople) await inTime(combined?.prepare());
  const hash = sets ? await askBinding(plugins.askKey, name, rawInput) : "";
  const holds: Holds = (on, at) => combined?.holds(on, at) === true;
  let graph = isMachineEventOp(name) ? unattendedGraph(sql) : loadGraph(sql);
  const paused = pauseModeOf(sql) !== "off";
  if (paused && eventOps[name].read === undefined && eventOps[name].lowersAccess === undefined) {
    // A Pause halts dispatch: a machine claims nothing, and pending deliveries stay for after Resume.
    if (name === "deliveries.claim") return done({ delivery: null });
    // A run that already happened (an offline run, a lease that ends) is recorded; nothing new starts.
    if (
      name !== "events.publish" &&
      name !== "deliveries.heartbeat" &&
      name !== "deliveries.complete" &&
      name !== "deliveries.report"
    )
      throw new OpFailure("paused", PAUSED_MESSAGE);
  }
  try {
    if (name === "deliveries.credentials")
      return done(
        await credentials(
          sql,
          graph,
          runtime,
          caller,
          input as EventOpInput<"deliveries.credentials">,
          now,
          holds,
        ),
      );
    let approved: Given | null = null;
    /** Ends the open request of an older deploy. A deploy that asks does that by itself. */
    let older = () => {};
    if (sets) {
      const given = input as Parameters<typeof changesOf>[2];
      const changes = changesOf(engine, caller, given);
      const recipe = "specs" in given ? given : null;
      const gone = recipe ? goneOf(sql, engine, caller, recipe) : [];
      const key = recipe
        ? {
            key: canonicalJson([recipe.source, recipe.repo ?? null]),
            names: namesOf(engine, caller, recipe),
          }
        : undefined;
      const gated =
        changes &&
        severalPeople(storage, graph, engine, caller, name, changes, gone, key, hash, now, plugins);
      if (gated && "outcome" in gated) return gated.outcome;
      approved = gated;
      if (key !== undefined && approved === null) older = () => plugins.combined?.()?.endRecipe(caller, key);
    }
    const recipe = name === "subscriptions.replace" && (input as EventOpInput<"subscriptions.replace">);
    const askMore =
      recipe &&
      (await askForBuilds(
        storage,
        caller,
        { ...recipe, specs: aloneOf(sql, engine, caller, recipe, approved) },
        now,
        plugins,
      ));
    // An approval gave them their machines just now.
    if (recipe) graph = loadGraph(sql);
    /** Several people let this caller stop what somebody else set up. */
    let stops: Allowed | null = null;
    if (name === "subscriptions.end" || name === "subscriptions.delete" || name === "deliveries.cancel") {
      const gated = await stopsOther(sql, graph, engine, caller, name, rawInput, now, plugins);
      if (gated?.kind === "ask") return gated.outcome;
      stops = gated;
    }
    const card =
      name === "subscriptions.list" || name === "deliveries.list"
        ? (input as EventOpInput<"subscriptions.list">).cardId
        : undefined;
    const need = card && ({ ...cardTarget(card), level: "control", op: name } as const);
    let looksAt = need && plugins.combined?.()?.look(caller, [need]) ? card : undefined;
    // A workflow run opens no hour, so it asks for the one read.
    let read: Allowed | null = null;
    if (need && card !== undefined && caller.oidcRunId !== undefined && graph.cards.has(card)) {
      const gated = await asksToRead(sql, graph, caller, name as LookOp, need, rawInput, now, plugins);
      if (gated?.kind === "ask") return gated.outcome;
      read = gated;
      if (read) looksAt = card;
    }
    const apply = () =>
      storage.transactionSync(() => {
        const done = run(storage, graph, runtime, caller, name, input, now, {
          approved,
          holds: rests ? holds : undefined,
          looksAt,
          stops: stops !== null,
        });
        stops?.use(now);
        read?.use(now);
        return done;
      });
    const command = plugins.command;
    const { data, changeId, due } = command
      ? storage.transactionSync(() => {
          const result = apply();
          command.confirm(result.data);
          return result;
        })
      : apply();
    if (
      name === "deliveries.claim" &&
      !rests &&
      (data as EventOpOutput<"deliveries.claim">).delivery === null &&
      engine.restsDue(
        () => graph,
        () => callerMachine(graph, caller),
        now,
      )
    )
      return runEventOp(storage, caller, name, rawInput, Date.now(), plugins, true);
    if (due !== undefined) return { ...done(data), due };
    older();
    // A change of a subscription is a change of the map: History records it, and every tab hears it at once.
    const changed: OpOutcome["events"] =
      changeId === null ? [] : [{ event: { type: "graph.changed", changeId }, to: "all" }];
    const asked = askMore ? await askMore() : null;
    return {
      result: { ok: true, data: asked ? { ...(data as object), askId: asked.askId } : data },
      events: [...changed, ...(asked?.events ?? [])],
    };
  } catch (error) {
    if (error instanceof EventError) throw new OpFailure(error.code, error.message);
    throw error;
  }
}

/** Whether a call sets up something that its caller may not do alone. An ordinary one never waits for Cloudflare. */
function needsApprovals(
  sql: SqlStorage,
  engine: EventEngine,
  caller: Caller,
  input: Parameters<typeof changesOf>[2],
  now: number,
): boolean {
  const graph = loadGraph(sql);
  return (changesOf(engine, caller, input) ?? []).some(
    ({ spec }) => specProblem(spec) === null && !subscriptionNeeds(graph, caller.memberId, spec, now).alone,
  );
}

/** What several people approved for a call, and for which subscriptions of it. */
interface Given {
  readonly id: string;
  readonly use: (now: number) => void;
  /** What they approved for each of them. */
  readonly specs: ReadonlyMap<SubscriptionSpec, readonly Requirement[]>;
}

/**
 * The subscriptions of the caller from this recipe, and what the call changes about them. Refuses a call that can never
 * work, before anybody is asked about it.
 */
function recipeChange(engine: EventEngine, caller: Caller, input: EventOpInput<"subscriptions.replace">) {
  const own = engine.allSubscriptions().filter((sub) => sub.owner === caller.memberId);
  const ids = new Set(recipeSubscriptions(own, caller.memberId, input).map(({ id }) => id));
  const mine = own.filter(({ id }) => ids.has(id));
  const names = new Set<string>();
  for (const id of input.keep) {
    const name = mine.find((sub) => sub.id === id)?.spec.recipe?.name;
    if (name === undefined || names.has(name))
      throw invalid("A kept subscription must belong to this recipe and have a unique name.");
    names.add(name);
  }
  checkRecipe(own.length - mine.length, names, input);
  const steps = replacementPlan(mine, input.specs, input.keep);
  const expected = new Map(input.expected.map((each) => [each.id, each.version]));
  if (
    steps.length > 0 &&
    (expected.size !== input.expected.length ||
      expected.size !== mine.length ||
      mine.some((each) => expected.get(each.id) !== each.version))
  )
    throw invalid("The recipe subscriptions changed. Read subscriptions.list and try again.");
  return { mine, steps };
}

/**
 * What a call may need people for: all that changes, and what rests on no approvals, because it can need some by now.
 * What stays exactly the same keeps the approvals that it has.
 */
function changesOf(
  engine: EventEngine,
  caller: Caller,
  input:
    | EventOpInput<"subscriptions.create">
    | EventOpInput<"subscriptions.update">
    | EventOpInput<"subscriptions.replace">,
): readonly Change[] | null {
  if ("specs" in input) {
    const { mine, steps } = recipeChange(engine, caller, input);
    const changed = steps.flatMap((step) => {
      if (step.kind === "delete") return [];
      const was = step.kind === "create" ? undefined : mine.find(({ id }) => id === step.id);
      return [{ spec: step.spec, old: step.kind === "update" ? was! : null, was }];
    });
    const same = input.specs.flatMap((spec) => {
      const old = mine.find((each) => each.spec.recipe!.name === spec.recipe!.name);
      return old === undefined || old.request !== undefined || changed.some((each) => each.spec === spec)
        ? []
        : [{ spec, old, was: old }];
    });
    return [...changed, ...same];
  }
  if (!("subscriptionId" in input)) return [{ old: null, spec: input }];
  const old = engine.subscription(input.subscriptionId);
  return old?.owner === caller.memberId ? [{ old, spec: input.spec, was: old }] : null;
}

/** Every name that a call sets or removes. What it keeps for a skipped app is not among them. */
const namesOf = (engine: EventEngine, caller: Caller, input: EventOpInput<"subscriptions.replace">) => [
  ...input.specs.map((spec) => spec.recipe!.name),
  ...recipeChange(engine, caller, input).steps.flatMap(({ kind, name }) => (kind === "delete" ? [name] : [])),
];

/** What leaves the recipe with this call, and runs until then. */
const goneOf = (
  sql: SqlStorage,
  engine: EventEngine,
  caller: Caller,
  input: EventOpInput<"subscriptions.replace">,
) => {
  const { mine, steps } = recipeChange(engine, caller, input);
  return steps.flatMap((step) => {
    const old = step.kind === "delete" && mine.find(({ id }) => id === step.id);
    const runs = old && (old.request === undefined || approvalStands(sql, old.request, standingName(old.id)));
    return runs ? [step.name] : [];
  });
};

/**
 * What only several people can give a subscriber: they approve it once, for each run (standing.ts). One request covers
 * all that the call changes. Null: it needs nobody, or nobody could give it, and `validate` says why.
 */
function severalPeople(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  graph: Graph,
  engine: EventEngine,
  caller: Caller,
  name: "subscriptions.create" | "subscriptions.update" | "subscriptions.replace",
  changes: readonly Change[],
  /** The names that leave the recipe with this call and run until then. */
  gone: readonly string[],
  recipe: RecipePart | undefined,
  hash: string,
  now: number,
  plugins: EventPlugins,
): { readonly outcome: OpOutcome } | Given | null {
  const { sql } = storage;
  // `run` refuses these in its own words.
  if (changes.some(({ spec }) => specProblem(spec) !== null || keylessIn(sql, graph, spec) !== undefined))
    return null;
  const several = severalOf(sql, name, graph, caller, plugins);
  const combined = plugins.combined?.();
  if (!several || !combined) return null;
  const replaces = name === "subscriptions.replace";
  const asked = entriesOf(sql, graph, caller.memberId, changes, replaces, combined, now);
  const { entries, requirements, given } = asked;
  if (entries.length === 0) return null;
  // Nobody can be asked for any of them. One person may give a repository a lasting share instead (builds.ts).
  if (replaces && given.length === 0) return null;
  // One request covers them all, so one that nobody can give holds up the others.
  if (entries.length > 1) asked.requireAll();
  const check = () => asked.check(engine);
  const [event, ...needs] = requirements;
  const said = subscriptionPage(sql, graph, entries, publicName(graph, caller.memberId), gone);
  const page = { ...said, needs, check };
  // It runs with nobody there, so a passkey that the caller gave just now goes into the request too.
  const rule = evaluateRule(graph, { caller: caller.memberId, passkey: false, requirements }, now);
  if (rule.verdict !== "refuse") return null;
  const gated = withPage(several, page, graph, caller, plugins.combined)!(
    { op: name, text: page.headline, hash, requirements: [event!], after: BY_CALL, recipe },
    rule,
  );
  if (gated === null) return null;
  if (gated.kind === "ask") return { outcome: gated.outcome };
  return gated.id === null
    ? null
    : { id: gated.id, use: gated.use, specs: new Map(entries.map(({ spec, asks }) => [spec, asks])) };
}

const done = (data: unknown): OpOutcome => ({ result: { ok: true, data }, events: [] });

/** The output of an op that `credentials` runs as the subscriber, or a refusal that names the op and the card. */
async function asSubscriber(
  runAs: NonNullable<EventRuntime["runAs"]>,
  owner: MemberId,
  op: SubscriberRead,
  input: Readonly<Record<string, unknown>> & { readonly cardId: CardId },
): Promise<unknown> {
  const { result } = await runAs(owner, op, input);
  if (result.ok) return result.data;
  if ("askId" in result || result.error.code === "approval")
    throw refused(`The subscriber cannot run ${op} on ${input.cardId}: ${NEEDS_ASK}`);
  // Preserve transient error codes (e.g. `internal` from a GitHub outage) so the daemon retries instead of dead-lettering.
  throw new OpFailure(
    result.error.code,
    `The subscriber cannot run ${op} on ${input.cardId}: ${result.error.message}`,
    // The passkey of somebody else.
    "in person",
  );
}

/**
 * `deliveries.credentials`: the secrets and the repo token of a delivery, read as its subscriber at this lease, for the
 * machine that holds the lease only. They go to the daemon in the answer and nowhere else.
 */
async function credentials(
  sql: SqlStorage,
  graph: Graph,
  { engine, runAs: ordinary, runCovered }: EventRuntime,
  caller: Caller,
  lease: EventOpInput<"deliveries.credentials">,
  now: number,
  holds: Holds,
): Promise<EventOpOutput<"deliveries.credentials">> {
  const placeId = mustBeMachine(graph, caller, "deliveries.credentials");
  const fenced = () =>
    refused(`Fenced: ${placeId} holds no lease of delivery ${lease.deliveryId} at attempt ${lease.attempt}.`);
  const held = engine.held(placeId, lease, now);
  if (held === null) throw fenced();
  const { owner, spec } = held.sub;
  if (held.row.target !== "machine") throw fenced();
  if (lease.release === true && spec.files === undefined)
    throw refused("This subscription puts no files into a release.");
  const mayRun = (current: Graph, { sub, row }: typeof held, at: number) => {
    const problem = engine.problemOf(current, sub, row, at, placeId);
    if (problem !== null) throw refused(`Refused: ${problem}`);
    // Its keys and its code are a part of the start. What it puts into a release at its end belongs to a run that goes on.
    if (sub.request !== undefined && lease.release !== true) {
      const { needs, stands } = approvedFor(sql, sub.request, standingName(sub.id));
      if (
        !stands ||
        !holds(runsOn(sub), at) ||
        !keyNeeds(spec).every((need) => holdsNeed(current, owner, need, needs, at))
      )
        throw refused(`Refused: ${APPROVALS_ENDED}`);
    }
  };
  const runAs = held.sub.request === undefined ? ordinary : runCovered;
  mayRun(graph, held, now);
  const event = JSON.parse(held.row.event) as EventEnvelope;
  if (runAs === undefined)
    throw new OpFailure("not-found", "This kitshn reads no credentials of deliveries.");
  const secrets: Record<string, string> = {};
  const secretKeys = new Set<string>();
  // In order: a later card wins a key that two give, and with it whether the key is a secret.
  for (const cardId of lease.release === true ? [] : (spec.secrets ?? [])) {
    // `mayRun` below looks at the map again, once the keys are read.
    const reads =
      held.sub.request === undefined && buildReads(graph, owner, spec, cardId, now) ? runCovered : runAs;
    const data = (await asSubscriber(reads ?? runAs, owner, "secrets.inject", { cardId, keys: null })) as {
      readonly values: Readonly<Record<string, string>>;
      readonly secretKeys: readonly string[];
    };
    for (const [key, value] of Object.entries(data.values)) {
      if (steersPrograms(key)) throw refused(steeringKeyText(key, cardId));
      secrets[key] = value;
      secretKeys.delete(key);
    }
    for (const key of data.secretKeys) secretKeys.add(key);
  }
  const access = async (cardId: CardId) => {
    const permission = lease.release === true ? "release" : "read";
    const token = (await asSubscriber(runAs, owner, "github.mint_token", { cardId, permission })) as {
      readonly token: string;
      readonly expiresAt: string;
      readonly defaultBranch: string;
      readonly repo: string;
    };
    const { repo: fullName, expiresAt, defaultBranch } = token;
    return { fullName, token: token.token, expiresAt, defaultBranch };
  };
  const own = spec.handler.kind === "recipe" ? (spec.handler.repo as CardId) : null;
  const commit = oneChance(spec) ? event.subject : null;
  const first = commit ?? own;
  const repo = first === null ? null : await access(first);
  const code =
    commit === null || own === null || own === commit || lease.release === true ? null : await access(own);
  // The runs above awaited, so the lease may have ended meanwhile: its holder gets the credentials, nobody else.
  const at = Date.now();
  const still = engine.held(placeId, lease, at);
  if (still === null || pauseModeOf(sql) !== "off") throw fenced();
  mayRun(unattendedGraph(sql), still, at);
  return { secrets, secretKeys: [...secretKeys], repo, ...(code && { code }) };
}

/** A subscription as `caller` sees it: without its command, unless they may read that. */
const viewFor = (
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  sub: Subscription,
  now: number,
): SubscriptionView =>
  sub.spec.handler.kind !== "command" || readsCommand(graph, caller.memberId, sub, now, approvedOf(sql, sub))
    ? view(sub)
    : view({ ...sub, spec: { ...sub.spec, handler: { kind: "command", run: HIDDEN_RUN } } });

/** Asks several people for one read of a list. null: the caller may read it alone, or nobody can be asked. */
async function asksToRead(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  op: LookOp,
  need: Requirement,
  rawInput: unknown,
  now: number,
  plugins: EventPlugins,
): Promise<Gated | null> {
  const combined = plugins.combined?.();
  await combined?.prepare();
  // The wait can be long, so the map and the time after it count.
  graph = loadGraph(sql);
  now = Date.now();
  const several = severalOf(sql, op, graph, caller, plugins);
  const requirements = [need];
  const rule = evaluateRule(graph, { caller: caller.memberId, passkey: caller.passkey, requirements }, now);
  if (!several || !combined || rule.verdict !== "refuse") return null;
  const page: Page = {
    fields: [],
    restartsRun: true,
    inputs: () => [
      ...lookRows([op]).map(({ text }) => line.decides(text)),
      ...lookSays([op]).map(({ text }) => line.detail(text)),
    ],
  };
  const hash = await askBinding(plugins.askKey, op, rawInput);
  const after = { undo: { lost: "What was read stays known." }, access: "none" } as const;
  return withPage(several, page, graph, caller, plugins.combined)!(
    { op, text: op, hash, requirements, after },
    rule,
  );
}

/** Asks several people for a stop of what somebody else set up. null: the caller may do it alone, or nobody can be asked. */
async function stopsOther(
  sql: SqlStorage,
  graph: Graph,
  engine: EventEngine,
  caller: Caller,
  op: StopOp,
  rawInput: unknown,
  now: number,
  plugins: EventPlugins,
): Promise<Gated | null> {
  const input = rawInput as { readonly subscriptionId?: string; readonly deliveryId?: string };
  const id = input.subscriptionId ?? engine.delivery(input.deliveryId ?? "")?.row.subscription_id;
  const sub = id === undefined ? null : engine.subscription(id);
  if (sub === null || manages(graph, caller, sub, op, now)) return null;
  const own = sub.request !== undefined && standingBy(sql, sub.request)?.by.includes(caller.memberId);
  // Nobody is asked to stop what does not run.
  const over =
    op === "subscriptions.end"
      ? !approvalStands(sql, sub.request, standingName(sub.id)) &&
        "This subscription does not run by itself on approvals any more. Delete it to stop it."
      : op === "deliveries.cancel" &&
        !["pending", "leased"].includes(engine.delivery(input.deliveryId!)!.row.state) &&
        "This run is over already.";
  if (own && op === "subscriptions.end") return null;
  const combined = plugins.combined?.();
  await combined?.prepare();
  // The wait can be long, so the map and the time after it count.
  graph = loadGraph(sql);
  now = Date.now();
  const several = severalOf(sql, op, graph, caller, plugins);
  if (!several || !combined) return null;
  const requirements = [{ ...subjectTarget(sub.spec), level: "control", op } as const];
  const rule = evaluateRule(graph, { caller: caller.memberId, passkey: caller.passkey, requirements }, now);
  if (rule.verdict !== "refuse") return null;
  if (over && combined.readers(caller.memberId, requirements)) throw invalid(over);
  const page = stopPage(op, sub);
  // Somebody can change it after the approvals, and nobody read about the new version. A run stays the run that it is.
  const version = op === "deliveries.cancel" ? null : sub.version;
  const hash = await askBinding(plugins.askKey, op, { input: rawInput, version });
  return withPage(several, page, graph, caller, plugins.combined)!(
    { op, text: page.headline, hash, requirements, after: page.after },
    rule,
  );
}

/** Something that starts or runs on a card that the caller does not see. Only when it starts is left of it. */
const OUTSIDE = { kind: "command", run: "(something outside of this)" } as const;
/** Every name in it. A command is left out, because `viewFor` decides who reads it. */
const namesIn = (value: unknown, key = ""): readonly string[] =>
  typeof value === "string"
    ? key === "run"
      ? []
      : [value]
    : typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([field, each]) => [
          ...(Array.isArray(value) ? [] : [field]),
          ...namesIn(each, field),
        ])
      : [];

const CANCELED = "Canceled by ";
/** The Member who cancelled this run, or no name. */
const cancelledBy = (error: string | null) =>
  error?.startsWith(CANCELED) ? error.slice(CANCELED.length, -1) : "";

/** Which subscriptions a list shows. `looksAt`: the card that this caller looks into on approvals. */
function listed(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  op: "subscriptions.list" | "deliveries.list",
  now: number,
  looksAt: CardId | undefined,
) {
  /** Whoever approved it finds it while they can end it. What its runs did needs a share. */
  const canEnd = ({ id, request }: Subscription) =>
    op === "subscriptions.list" &&
    request !== undefined &&
    approves() &&
    approvedBy(sql, request, caller.memberId) &&
    approvalStands(sql, request, standingName(id));
  /** Whether a share names the caller as an approver. The approvals of anybody else ended with it, so nothing is read. */
  let named: boolean | undefined;
  const approves = () =>
    (named ??= identitySnapshot(sql).wires.some((wire) =>
      normalizeWireRequirements(wire).some(
        (row) => row.kind === "approval" && leavesOf(graph, row.memberId).has(caller.memberId),
      ),
    ));
  const ordinary = (sub: Subscription, passkey = caller.passkey) =>
    manages(graph, { ...caller, passkey }, sub, op, now) || canEnd(sub);
  const looked = (sub: Subscription) => sub.spec.where.subject === looksAt;
  let map: ReadonlySet<string> | undefined;
  const sees = (id: string) =>
    (map ??= new Set(
      Object.values(policyMap(identitySnapshot(sql), caller.memberId, now).visible).flatMap((all) =>
        Array.isArray(all) ? all.map((each: { readonly id: string }) => each.id) : [],
      ),
    )).has(id);
  /** Whether this names a card, a Room, a machine or a group, by its ID or its name, that the caller does not see. */
  const hides = (ref: string): boolean => {
    const member = graph.members.get(ref as MemberId);
    // A machine by its own Member: what counts is its card.
    if (member?.kind === "leaf" && member.verifier === "place")
      return !sees(member.externalId.split("/")[0]!);
    if (member || graph.cards.has(ref as CardId) || graph.rooms.has(ref as RoomId)) return !sees(ref);
    const found = resolveRunOnRef(graph, ref);
    return "member" in found && found.member !== ref && hides(found.member);
  };
  return {
    shows: (sub: Subscription, passkey?: boolean) => ordinary(sub, passkey) || looked(sub),
    /** Only the approvals of a look show it. */
    onlyLooked: (sub: Subscription) => !ordinary(sub) && looked(sub),
    hides,
    // `seenView` hides the source of a recipe by itself, because each recipe names its repository.
    outside: ({ spec: { where, recipe, ...spec } }: Subscription) =>
      [...namesIn(spec), ...namesIn(where.match), ...namesIn(recipe?.repo)].some(hides),
  };
}

/** The History summary of a subscription change: the op, the subscription, the event and its subject. */
const summaryOf = (
  op: `subscriptions.${"create" | "update" | "end" | "delete"}`,
  id: string,
  spec: SubscriptionSpec,
): ChangeSummary => {
  const subject = subjectTarget(spec);
  return `${op} ${id} ${spec.on} ${subject.targetKind}:${subject.targetId}`;
};

/** Every card may hold its own keys. A vault can be empty, because its keys may come later. One answer for a card that is not there. */
const keylessIn = (sql: SqlStorage, graph: Graph, { secrets }: SubscriptionSpec) =>
  secrets?.find((id) => {
    const card = graph.cards.get(id);
    if (card === undefined) return true;
    return capabilityConfig(card, "values_meta") === null && valueKeys(sql, id).length === 0;
  });

/**
 * Refuses a subscription that nobody may store. `approved`: what several people give. `rule`: `eventProblem` leaves the
 * machines to a request (builds.ts).
 */
export function validate(
  sql: SqlStorage,
  graph: Graph,
  owner: MemberId,
  spec: SubscriptionSpec,
  now: number,
  approved: ReadonlySet<string>,
  rule: typeof eventProblem = subscriberProblem,
) {
  const problem = specProblem(spec);
  if (problem !== null) throw invalid(problem);
  const keyless = keylessIn(sql, graph, spec);
  const lacks =
    (keyless === undefined ? null : `secrets: ${keyless} holds no keys here.`) ??
    runOnProblem(graph, spec) ??
    rule(graph, owner, spec, now, approved) ??
    keySubscriptionProblem(graph, owner, spec, now) ??
    uploadSubscriptionProblem(graph, owner, spec, now, approved) ??
    codeProblem(graph, owner, spec);
  if (lacks !== null) throw refused(`Refused: ${lacks}`);
}

/** The specs of a recipe that rest on approvals already and go on with them: nothing changed, or they stay ended. */
function restsOf(
  sql: SqlStorage,
  engine: EventEngine,
  caller: Caller,
  input: EventOpInput<"subscriptions.replace">,
): ReadonlyMap<SubscriptionSpec, Subscription & { readonly request: string }> {
  const { mine } = recipeChange(engine, caller, input);
  return new Map(
    input.specs.flatMap((spec) => {
      const old = mine.find((each) => each.spec.recipe!.name === spec.recipe?.name);
      const rests =
        old?.request !== undefined &&
        (canonicalJson(old.spec) === canonicalJson(spec) || staysEnded(sql, { old, spec }));
      return rests ? [[spec, { ...old, request: old.request! }] as const] : [];
    }),
  );
}
/** The specs of a recipe that rest on no approvals of several people, so one person can give a share for them. */
function aloneOf(
  sql: SqlStorage,
  engine: EventEngine,
  caller: Caller,
  input: EventOpInput<"subscriptions.replace">,
  approved: Given | null,
) {
  const rests = restsOf(sql, engine, caller, input);
  return input.specs.filter((spec) => !approved?.specs.has(spec) && !rests.has(spec));
}

/** Refuses each change that nobody may store, whoever approves it. Answers which Sites it gets no files of. */
export function storable(
  sql: SqlStorage,
  graph: Graph,
  engine: EventEngine,
  owner: MemberId,
  /** A recipe has its own rules for these (`subscriptions.replace`). */
  old: Subscription | null | "recipe",
  spec: SubscriptionSpec,
  now: number,
  approved: ReadonlySet<string>,
) {
  // Its open deliveries carry events of one type and subject; another event or subject is a new subscription.
  if (
    old !== null &&
    old !== "recipe" &&
    (old.spec.on !== spec.on || JSON.stringify(old.spec.where.subject) !== JSON.stringify(spec.where.subject))
  )
    throw invalid(
      "A subscription keeps its event and subject. Subscribe again for another, and delete this one.",
    );
  validate(sql, graph, owner, spec, now, approved);
  if (
    old === null &&
    engine.allSubscriptions().filter((sub) => sub.owner === owner).length >= MAX_SUBSCRIPTIONS_PER_MEMBER
  )
    throw refused(`A Member holds at most ${MAX_SUBSCRIPTIONS_PER_MEMBER} subscriptions. Delete one first.`);
  // Nobody loses anything by a refusal here. With another Site in the Room the handler still has work.
  const missed = missedSites(graph, owner, spec, now, approved);
  if (missed?.all) throw refused(missed.text);
  return missed;
}

function run(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  graph: Graph,
  {
    engine,
    isOnline,
    canRunRecipes,
    takesRuns = isOnline,
    updatesFirst = () => false,
    onRecipeCapability,
    onPrinted,
  }: EventRuntime,
  caller: Caller,
  name: EventOpName,
  rawInput: EventOpInput<EventOpName>,
  now: number,
  {
    approved,
    holds,
    looksAt,
    stops,
  }: {
    readonly approved: Given | null;
    readonly holds: Holds | undefined;
    /** The card of a list that several people let this caller look into. */
    readonly looksAt: CardId | undefined;
    /** Several people let this caller end, delete or cancel it. */
    readonly stops: boolean;
  },
): Pick<OpOutcome, "due"> & {
  readonly data: EventOpOutput<EventOpName>;
  readonly changeId: ChangeId | null;
} {
  const plain = (data: EventOpOutput<EventOpName>) => ({ data, changeId: null });
  switch (name) {
    case "events.publish": {
      const input = rawInput as EventOpInput<"events.publish">;
      const def = BUILT_IN_EVENTS[input.type];
      const subject = graph.cards.get(input.subject);
      if (subject === undefined ? def.publishedBy !== "place" : !fromMachine(input.type, subject))
        throw refused(`kitshn publishes ${input.type} itself.`);
      const placeId = mustBeMachine(graph, caller, name);
      if (subject === undefined) throw new OpFailure("not-found", `No card ${input.subject}.`);
      if (machinePlace(subject) !== placeId)
        throw refused(`${input.subject} runs on another machine, so ${placeId} publishes no event of it.`);
      const data = decodeOr(() => decodeEventPayload(input.type, input.data));
      // A machine speaks only of itself: its place card is the subject of a `place.*` event and names it.
      if (!speaksOfItself(input.type, input.subject as CardId, data, placeId))
        throw refused(`A ${input.type} event of ${placeId} names ${placeId} as its subject and its placeId.`);
      if (input.type === "app.event") {
        // An app speaks only of its own card (the daemon stamps it from the card's mesh socket), and a Pause or a
        // Lockdown stops it: unlike a run that already happened, an app signal is new work.
        if ((data as EventPayload<"app.event">).cardId !== input.subject)
          throw refused(`An app.event of ${input.subject} names ${input.subject} as its cardId.`);
        if (pauseModeOf(storage.sql) !== "off") throw new OpFailure("paused", PAUSED_MESSAGE);
      }
      let depth = 0;
      if (input.causationId !== undefined) {
        const cause = engine.depthOf(input.causationId);
        // An op handler runs in kitshn, also when it adds a row to a Site on this machine.
        if (cause === null || (cause.placeId !== placeId && !namesItem(input.type)))
          throw refused(`No delivery ${input.causationId} ran on ${placeId}.`);
        depth = cause.depth + 1;
      }
      const event: EventEnvelope = {
        id: input.id,
        source: `place:${placeId}`,
        type: input.type,
        v: def.version,
        subject: input.subject,
        time: now,
        seq: input.seq ?? 0,
        causationId: input.causationId ?? null,
        depth,
        data: data as EventEnvelope["data"],
      };
      const origin = input.causationId === undefined ? executionContext(storage.sql, caller) : undefined;
      return plain({ id: input.id, ...engine.publish(graph, event, now, isOnline, origin) });
    }
    case "subscriptions.replace": {
      const input = rawInput as EventOpInput<"subscriptions.replace">;
      const { mine, steps: planned } = recipeChange(engine, caller, input);
      const steps = [
        ...planned,
        // The same as before, on approvals from now on.
        ...[...(approved?.specs.keys() ?? [])].flatMap((spec) => {
          const { name } = spec.recipe!;
          const old = planned.some((step) => step.name === name)
            ? undefined
            : mine.find((each) => each.spec.recipe!.name === name);
          return old ? [{ kind: "update" as const, name, spec, id: old.id }] : [];
        }),
      ];
      const current = new Map(mine.map((sub) => [sub.id, sub]));
      const kept = restsOf(storage.sql, engine, caller, input);
      const requestOf = (spec: SubscriptionSpec) =>
        approved?.specs.has(spec) ? approved.id : kept.get(spec)?.request;
      const givenTo = (spec: SubscriptionSpec) => {
        const own = approved?.specs.get(spec);
        if (own) return new Set(own.map((need) => canonicalJson(need)));
        const old = kept.get(spec);
        return old ? approvedOf(storage.sql, old) : NOT_APPROVED;
      };
      const { stopped, texts } = readOnce(storage.sql, () => {
        for (const spec of input.specs) {
          const old = kept.get(spec);
          // Nothing of it runs, so what it lacks by now holds up no other one.
          if (old && !approvalStands(storage.sql, old.request, standingName(old.id))) continue;
          try {
            validate(storage.sql, graph, caller.memberId, spec, now, givenTo(spec));
          } catch (error) {
            throw withName(spec, error);
          }
        }
        return {
          stopped: [...kept].flatMap(([spec, { id, request }]) =>
            approvalStands(storage.sql, request, standingName(id)) ? [] : [spec.recipe!.name],
          ),
          texts: (steps.length === 0 ? [] : input.specs).flatMap(
            (spec) => missedSites(graph, caller.memberId, spec, now, givenTo(spec))?.text ?? [],
          ),
        };
      });
      const says = stopped.length === 0 ? {} : { stopped };
      if (!steps.length) return plain({ changed: 0, ...says });
      const changeId = storage.transactionSync(() => {
        const stand: StandingNeeds[] = [];
        const edited: (readonly [string, Edited])[] = [];
        for (const step of steps) {
          if (step.kind === "delete") engine.deleteSubscription(step.id, now);
          if (step.kind === "replace") engine.deleteSubscription(step.id, now, OTHER_EVENT);
          if (step.kind === "delete") continue;
          const old = step.kind === "update" ? current.get(step.id) : undefined;
          const id = old?.id ?? crypto.randomUUID();
          const needs = approved?.specs.get(step.spec);
          if (needs) stand.push({ name: standingName(id), needs });
          const createdAt = old?.createdAt ?? now;
          const open = engine.putSubscription(
            id,
            caller.memberId,
            step.spec,
            now,
            createdAt,
            requestOf(step.spec),
          );
          edited.push([id, open]);
        }
        if (approved) {
          approved.use(now);
          standsFor(storage.sql, approved.id, stand);
        }
        for (const [id, open] of edited) engine.carryOver(graph, id, open, now, isOnline);
        return commit(
          storage.sql,
          new Writer(storage.sql),
          caller.memberId,
          `subscriptions.replace ${steps.length} changes`,
          now,
          null,
        );
      });
      const warning = [...new Set(texts)].join(" ");
      return { data: { changed: steps.length, ...says, ...(warning && { warning }) }, changeId };
    }
    case "subscriptions.create":
    case "subscriptions.update": {
      const update =
        name === "subscriptions.update" ? (rawInput as EventOpInput<"subscriptions.update">) : null;
      const spec = update?.spec ?? (rawInput as EventOpInput<"subscriptions.create">);
      const old = update === null ? null : engine.subscription(update.subscriptionId);
      // As `subscriptions.delete`: a caller who does not manage it never learns that the subscription exists.
      if (update !== null && (old === null || !manages(graph, caller, old, name, now)))
        throw new OpFailure("not-found", `No subscription ${update.subscriptionId} that you manage.`);
      if (old !== null && old.owner !== caller.memberId)
        throw refused("Only its subscriber changes a subscription. Delete it and subscribe as yourself.");
      const id = old?.id ?? crypto.randomUUID();
      // A call that sets up one of them has one entry.
      const needs = approved ? [...approved.specs.values()].flat() : [];
      const given = new Set(needs.map((need) => canonicalJson(need)));
      const missed = storable(storage.sql, graph, engine, caller.memberId, old, spec, now, given);
      const changeId = storage.transactionSync(() => {
        if (approved) {
          approved.use(now);
          standsFor(storage.sql, approved.id, [{ name: standingName(id), needs }]);
        }
        const createdAt = old?.createdAt ?? now;
        const open = engine.putSubscription(id, caller.memberId, spec, now, createdAt, approved?.id);
        engine.carryOver(graph, id, open, now, isOnline);
        return commit(
          storage.sql,
          new Writer(storage.sql),
          caller.memberId,
          summaryOf(name, id, spec),
          now,
          null,
        );
      });
      const warned = missed === null ? {} : { warning: missed.text };
      return { data: { ...(update === null && { subscriptionId: id }), ...warned }, changeId };
    }
    case "subscriptions.end": {
      const input = rawInput as EventOpInput<"subscriptions.end">;
      const sub = engine.subscription(input.subscriptionId);
      const approval = sub?.request;
      const own =
        approval !== undefined && standingBy(storage.sql, approval)?.by.includes(caller.memberId) === true;
      if (sub === null || !(own || stops || manages(graph, caller, sub, name, now)))
        throw unmanaged(graph, caller, sub, name, now, `subscription ${input.subscriptionId}`);
      const end = { at: now, why: "end", by: caller.memberId } as const;
      const changeId = storage.transactionSync(() => {
        if (approval === undefined || !endStanding(storage.sql, approval, standingName(sub.id), end))
          throw invalid(
            "This subscription does not run by itself on approvals any more. Delete it to stop it.",
          );
        engine.dropEnded(now);
        return commit(
          storage.sql,
          new Writer(storage.sql),
          caller.memberId,
          summaryOf(name, sub.id, sub.spec),
          now,
          null,
        );
      });
      return { data: {}, changeId };
    }
    case "subscriptions.delete": {
      const input = rawInput as EventOpInput<"subscriptions.delete">;
      const sub = engine.subscription(input.subscriptionId);
      if (sub === null || !(stops || manages(graph, caller, sub, name, now)))
        throw unmanaged(graph, caller, sub, name, now, `subscription ${input.subscriptionId}`);
      const changeId = storage.transactionSync(() => {
        engine.deleteSubscription(sub.id, now);
        return commit(
          storage.sql,
          new Writer(storage.sql),
          caller.memberId,
          summaryOf(name, sub.id, sub.spec),
          now,
          null,
        );
      });
      return { data: {}, changeId };
    }
    case "subscriptions.list": {
      // K-2119: `control` on the subject (even narrowed to this op) does not name its keys.
      const list = listed(storage.sql, graph, caller, name, now, looksAt);
      const shows = (sub: Subscription, passkey: boolean) =>
        list.shows(sub, passkey) && showsSubscription(graph, caller.memberId, sub, now, passkey);
      const seenView = (sub: Subscription): SubscriptionView => {
        if (!list.onlyLooked(sub)) return viewFor(storage.sql, graph, caller, sub, now);
        const { on, where, handler } = sub.spec;
        const owner = (list.hides(sub.owner) ? "" : sub.owner) as MemberId;
        if (list.outside(sub))
          return view({ ...sub, owner, spec: { on, where: { subject: where.subject }, handler: OUTSIDE } });
        // The input of an operation can hold a command.
        const plain = handler.kind === "op" ? { ...sub.spec, handler: { ...handler, input: {} } } : sub.spec;
        const { recipe } = plain;
        const spec =
          recipe && list.hides(recipe.source)
            ? { ...plain, recipe: { ...recipe, source: OUTSIDE.run } }
            : plain;
        return { ...viewFor(storage.sql, graph, caller, { ...sub, spec }, now), owner };
      };
      const all = engine.allSubscriptions();
      let members: ReadonlySet<string> | undefined;
      const seen = () => (members ??= seenMembers(storage.sql, caller.memberId, now));
      const own = all.filter((sub) => sub.owner === caller.memberId);
      const lacks = repoRunOf(graph, caller) === undefined ? [] : buildsThatLack(graph, own, now);
      const shown = all.filter((sub) => shows(sub, caller.passkey));
      const locked = caller.passkey
        ? []
        : all.filter((sub) => !shown.includes(sub) && shows(sub, true)).map((sub) => sub.spec.where.subject);
      return plain({
        subscriptions: readOnce(storage.sql, () =>
          shown.map((sub) => ({
            ...seenView(sub),
            ...(sub.request === undefined
              ? {}
              : {
                  approval: approvalSeen(
                    approvalView(storage.sql, sub.request, standingName(sub.id)),
                    seen(),
                  ),
                }),
          })),
        ),
        ...(locked.length > 0 && {
          locked: [...new Map(locked.map((subject) => [JSON.stringify(subject), subject])).values()],
        }),
        ...(lacks.length > 0 && { lacks }),
      });
    }
    case "deliveries.list": {
      const input = rawInput as EventOpInput<"deliveries.list">;
      const list = listed(storage.sql, graph, caller, name, now, looksAt);
      const ids = engine
        .allSubscriptions()
        .filter(
          (sub) => (input.subscriptionId === undefined || sub.id === input.subscriptionId) && list.shows(sub),
        )
        .map((sub) => sub.id);
      ids.push(
        ...engine
          .retiredIds(caller.memberId)
          .filter((id) => input.subscriptionId === undefined || input.subscriptionId === id),
      );
      // K-2119: a delivery of an event that names a key or an upload shows only to a caller who may read it now. A page
      // that hides some reads on, or its length would tell that there are any.
      const limit = input.limit ?? 50;
      const page = (size: number): DeliveryView[] => {
        const read = engine.deliveries(ids, {
          ...(input.state === undefined ? {} : { state: input.state }),
          limit: size,
        });
        const shown = read.filter((each) =>
          showsEvent(graph, caller.memberId, each.event, now, caller.passkey),
        );
        return shown.length >= limit || read.length < size || size >= 3200
          ? shown.slice(0, limit)
          : page(size * 4);
      };
      return plain({
        deliveries: page(limit).map((delivery) => {
          const sub = engine.subscription(delivery.subscriptionId);
          const waits =
            sub === null
              ? null
              : waitsForMachine(
                  graph,
                  sub,
                  delivery,
                  now,
                  isOnline,
                  takesRuns,
                  approvedOf(storage.sql, sub),
                  updatesFirst,
                );
          const check = namesCommit(delivery.event.type) ? checkView(storage.sql, delivery.id) : null;
          return {
            ...delivery,
            ...(waits === null ? {} : { error: waits }),
            ...(check === null ? {} : { check }),
            // Its error can name what runs there, or who cancelled it.
            ...(sub !== null &&
            list.onlyLooked(sub) &&
            (list.outside(sub) ||
              [delivery.placeId, ...delivery.executions.map(({ owner }) => owner)].some(
                (id) => id !== null && list.hides(id),
              ))
              ? { placeId: null, executions: [], error: null }
              : sub !== null && list.onlyLooked(sub) && list.hides(cancelledBy(delivery.error))
                ? { error: "Canceled." }
                : {}),
          };
        }),
      });
    }
    case "deliveries.replay":
    case "deliveries.cancel": {
      const input = rawInput as EventOpInput<"deliveries.replay">;
      const found = engine.delivery(input.deliveryId);
      const sub = found === null ? null : engine.subscription(found.row.subscription_id);
      // A delivery that `deliveries.list` hides is unknown here too.
      const shows = (passkey: boolean) =>
        found !== null && showsEvent(graph, caller.memberId, found.view.event, now, passkey);
      // Whoever controls the repo card builds its commits again. Any other run belongs to its subscriber.
      const shared = name === "deliveries.cancel" || (sub !== null && oneChance(sub.spec));
      if (
        found === null ||
        sub === null ||
        !(stops || (manages(graph, caller, sub, name, now) && shows(caller.passkey)))
      )
        // A subscriber needs no passkey here.
        throw unmanaged(
          graph,
          caller,
          shared && shows(true) ? sub : null,
          name,
          now,
          `delivery ${input.deliveryId}`,
        );
      // A replay runs the subscriber's handler again under its Wires: only the subscriber starts that.
      if (!shared && sub.owner !== caller.memberId)
        throw refused("Only its subscriber replays a delivery; a controller of the subject may cancel it.");
      if (
        name === "deliveries.replay" &&
        sub.request !== undefined &&
        !approvalStands(storage.sql, sub.request, standingName(sub.id))
      )
        throw refused(`${APPROVALS_ENDED} Ask again first (subscriptions.update with the same spec).`);
      if (name === "deliveries.replay" && shared)
        return plain({
          deliveryId: engine.again(graph, input.deliveryId, crypto.randomUUID(), now, isOnline),
        });
      const changed =
        name === "deliveries.replay"
          ? engine.replay(input.deliveryId, now)
          : engine.cancel(input.deliveryId, now, `${CANCELED}${caller.memberId}.`);
      if (!changed)
        throw invalid(
          name === "deliveries.replay"
            ? `Delivery ${input.deliveryId} is ${found.row.state}; only one that failed, died, was canceled or dropped runs again.`
            : `Delivery ${input.deliveryId} is ${found.row.state}; only an open one cancels.`,
        );
      return plain({});
    }
    case "deliveries.claim": {
      const placeId = mustBeMachine(graph, caller, name);
      const input = rawInput as EventOpInput<"deliveries.claim">;
      if (typeof input.pinnedRecipes === "boolean") onRecipeCapability?.(placeId, input.pinnedRecipes);
      const mode = input.pinnedRecipes === true ? true : input.pinnedRecipes === false ? "missing" : false;
      const waiting = engine.waiting(placeId, now);
      if (waiting?.size === 0) return { ...plain({ delivery: null }), due: null };
      const before = totalChanges(storage.sql);
      const leased = engine.claim(
        graph,
        placeId,
        now,
        isOnline,
        mode,
        canRunRecipes ?? isOnline,
        takesRuns,
        holds,
        waiting,
      );
      if (leased === null || leased.target.kind !== "machine")
        // It can have ended a run that nobody may start any more.
        return {
          ...plain({ delivery: null }),
          ...(!holds && totalChanges(storage.sql) === before ? { due: null } : {}),
        };
      // The check never shows what an earlier machine printed.
      onPrinted?.(leased.row.id, null);
      return {
        // Only the end of the lease is new, and its rows can be the last of the day: then what waits needs the alarm at
        // midnight. GitHub hears of the start right after this (`notifyEnded`). A look at the approvals (`holds`) can
        // change more.
        ...(holds ? {} : { due: Math.min(leased.leaseUntil, budgetReset(now)) }),
        ...plain({
          delivery: {
            deliveryId: leased.row.id,
            attempt: leased.row.attempt,
            leaseUntil: leased.leaseUntil,
            event: JSON.parse(leased.row.event) as EventEnvelope,
            handler: leased.target.handler,
            execution: leased.execution,
            checkpoint: leased.row.checkpoint === null ? null : (JSON.parse(leased.row.checkpoint) as never),
            credentials:
              (leased.sub.spec.secrets?.length ?? 0) > 0 ||
              leased.target.handler.kind === "recipe" ||
              oneChance(leased.sub.spec),
            timeoutMs: leased.sub.spec.timeout ?? DEFAULT_HANDLER_TIMEOUT_MS,
            ...(leased.sub.spec.files === undefined ? {} : { files: leased.sub.spec.files }),
            ...(leased.sub.spec.prerelease === undefined ? {} : { prerelease: leased.sub.spec.prerelease }),
          },
        }),
      };
    }
    case "deliveries.report": {
      const input = rawInput as EventOpInput<"deliveries.report">;
      return plain({ results: engine.report(graph, mustBeMachine(graph, caller, name), input.runs, now) });
    }
    case "deliveries.credentials":
      throw new Error("deliveries.credentials awaits, so runEventOp runs it before this switch.");
    case "deliveries.heartbeat": {
      const input = rawInput as EventOpInput<"deliveries.heartbeat">;
      const status = engine.heartbeat(graph, mustBeMachine(graph, caller, name), input, now);
      const leaseUntil =
        status === "ok" ? (engine.delivery(input.deliveryId)?.row.lease_until ?? null) : null;
      return plain({
        status,
        ...(leaseUntil === null ? {} : { remainingMs: Math.max(0, leaseUntil - now) }),
      });
    }
    case "deliveries.stopped": {
      const input = rawInput as EventOpInput<"deliveries.stopped">;
      return plain({ status: engine.stopped(mustBeMachine(graph, caller, name), input, now) });
    }
    case "deliveries.complete": {
      const input = rawInput as EventOpInput<"deliveries.complete">;
      const status = engine.complete(mustBeMachine(graph, caller, name), input, input.outcome, now);
      if (status === "ok" && input.printed !== undefined) onPrinted?.(input.deliveryId, input.printed);
      return plain({ status });
    }
  }
}
