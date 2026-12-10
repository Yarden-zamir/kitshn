// The ops of events, subscriptions and deliveries (`eventOps` of `@kitshn/core`): the one rule, the Pause and the
// callers that each op takes, around the engine of pubsub.ts.
import {
  BUILT_IN_EVENTS,
  EVERYONE_MEMBER_ID,
  MAX_SUBSCRIPTIONS_PER_MEMBER,
  decodeEventOpInput,
  decodeEventPayload,
  eventOps,
  evaluateRule,
  isEventOpName,
  machinePlace,
  type CardId,
  type ChangeId,
  type SubscriptionSpec,
  type EventEnvelope,
  type EventOpInput,
  type EventOpName,
  type EventOpOutput,
  type Graph,
  type SubscriptionView,
} from "@kitshn/core";
import { loadGraph } from "./graph.ts";
import { Writer } from "./changes.ts";
import {
  OpFailure,
  PAUSED_MESSAGE,
  commit,
  pauseModeOf,
  type Caller,
  type OpOutcome,
  type PluginRun,
} from "./op.ts";
import {
  EventEngine,
  EventError,
  specProblem,
  subjectTarget,
  subscriberProblem,
  type IsOnline,
  type Subscription,
} from "./pubsub.ts";

/** The engine of the Durable Object and the live state of its machines. Without it, the event ops are unknown. */
export interface EventRuntime {
  readonly engine: EventEngine;
  readonly isOnline: IsOnline;
}

export const isEventOp = (name: string): name is EventOpName => isEventOpName(name);

const invalid = (message: string) => new OpFailure("invalid", message);
const refused = (message: string) => new OpFailure("refused", message);

const decodeOr = <T>(decode: () => T): T => {
  try {
    return decode();
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : String(error));
  }
};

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

/** The subscriber, or a caller with `control` on the subject (for this op), manages a subscription. */
const manages = (graph: Graph, caller: Caller, sub: Subscription, op: string, now: number) =>
  sub.owner === caller.memberId ||
  evaluateRule(
    graph,
    {
      caller: caller.memberId,
      passkey: caller.passkey,
      requirements: [{ ...subjectTarget(sub.spec), level: "control", op }],
    },
    now,
  ).verdict === "run";

const view = (sub: Subscription): SubscriptionView => ({
  id: sub.id,
  owner: sub.owner,
  spec: sub.spec,
  createdAt: sub.createdAt,
  updatedAt: sub.updatedAt,
});

/** Runs one event op. The subscriber's rule is the same one that every delivery checks again. */
export async function runEventOp(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  caller: Caller,
  name: EventOpName,
  rawInput: unknown,
  now: number,
  plugins: PluginRun,
): Promise<OpOutcome> {
  const runtime = plugins.events;
  if (runtime === undefined) throw new OpFailure("not-found", `No op ${name}: this kitshn has no events.`);
  const input = decodeOr(() => decodeEventOpInput(name, rawInput));
  // Each delivery runs under the subscriber's own Wires, which an op button of a page must never borrow.
  if (caller.siteButton !== undefined) throw refused("An Active Site op button runs no event op.");
  if (caller.memberId === EVERYONE_MEMBER_ID) throw refused(`${name} needs a signed-in Member.`);
  if (caller.preview) throw refused(`A pull request run cannot call ${name}.`);
  const sql = storage.sql;
  const graph = loadGraph(sql);
  const paused = pauseModeOf(sql) !== "off";
  if (paused && eventOps[name].read === undefined && eventOps[name].lowersAccess === undefined) {
    // A Pause halts dispatch: a machine claims nothing, and pending deliveries stay for after Resume.
    if (name === "deliveries.claim") return done({ delivery: null });
    if (name !== "events.publish" && name !== "deliveries.heartbeat" && name !== "deliveries.complete")
      throw new OpFailure("paused", PAUSED_MESSAGE);
  }
  try {
    const { data, changeId } = run(storage, graph, runtime, caller, name, input, now);
    // A change of a subscription is a change of the map: History records it, and every tab hears it at once.
    return changeId === null
      ? done(data)
      : { result: { ok: true, data }, events: [{ event: { type: "graph.changed", changeId }, to: "all" }] };
  } catch (error) {
    if (error instanceof EventError) throw new OpFailure(error.code, error.message);
    throw error;
  }
}

const done = (data: unknown): OpOutcome => ({ result: { ok: true, data }, events: [] });

/** The text of a command handler that only its subscriber reads: a controller of the subject sees what it is not. */
const HIDDEN_RUN = "(only its subscriber reads the command)";

/** A subscription as `caller` sees it: the whole spec for its subscriber, the spec with no command for anyone else. */
const viewFor = (caller: Caller, sub: Subscription): SubscriptionView =>
  sub.owner === caller.memberId || sub.spec.handler.kind !== "command"
    ? view(sub)
    : view({ ...sub, spec: { ...sub.spec, handler: { kind: "command", run: HIDDEN_RUN } } });

/** The History summary of a subscription change: the op, the subscription, the event and its subject. */
const summaryOf = (op: string, id: string, spec: SubscriptionSpec) => {
  const subject = subjectTarget(spec);
  return `${op} ${id} ${spec.on} ${subject.targetKind}:${subject.targetId}`;
};

function run(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  graph: Graph,
  { engine, isOnline }: EventRuntime,
  caller: Caller,
  name: EventOpName,
  rawInput: EventOpInput<EventOpName>,
  now: number,
): { readonly data: EventOpOutput<EventOpName>; readonly changeId: ChangeId | null } {
  const plain = (data: EventOpOutput<EventOpName>) => ({ data, changeId: null });
  switch (name) {
    case "events.publish": {
      const input = rawInput as EventOpInput<"events.publish">;
      const def = BUILT_IN_EVENTS[input.type];
      if (def.publishedBy !== "place") throw refused(`kitshn publishes ${input.type} itself.`);
      const placeId = mustBeMachine(graph, caller, name);
      const subject = graph.cards.get(input.subject);
      if (subject === undefined) throw new OpFailure("not-found", `No card ${input.subject}.`);
      if (machinePlace(subject) !== placeId)
        throw refused(`${input.subject} runs on another machine, so ${placeId} publishes no event of it.`);
      const data = decodeOr(() => decodeEventPayload(input.type, input.data));
      // A machine speaks only of itself: its place card is the subject of a `place.*` event and names it.
      if (
        input.type.startsWith("place.") &&
        (input.subject !== placeId || (data as { readonly placeId?: string }).placeId !== placeId)
      )
        throw refused(`A ${input.type} event of ${placeId} names ${placeId} as its subject and its placeId.`);
      let depth = 0;
      if (input.causationId !== undefined) {
        const cause = engine.depthOf(input.causationId);
        if (cause === null || cause.placeId !== placeId)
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
      return plain({ id: input.id, ...engine.publish(graph, event, now, isOnline) });
    }
    case "subscriptions.create":
    case "subscriptions.update": {
      const update =
        name === "subscriptions.update" ? (rawInput as EventOpInput<"subscriptions.update">) : null;
      const spec = update?.spec ?? (rawInput as EventOpInput<"subscriptions.create">);
      const old = update === null ? null : engine.subscription(update.subscriptionId);
      if (update !== null && old === null)
        throw new OpFailure("not-found", `No subscription ${update.subscriptionId}.`);
      if (old !== null && old.owner !== caller.memberId)
        throw refused("Only its subscriber changes a subscription. Delete it and subscribe as yourself.");
      // Its open deliveries carry events of one type and subject; another event or subject is a new subscription.
      if (
        old !== null &&
        (old.spec.on !== spec.on ||
          JSON.stringify(old.spec.where.subject) !== JSON.stringify(spec.where.subject))
      )
        throw invalid(
          "A subscription keeps its event and subject. Subscribe again for another, and delete this one.",
        );
      const problem = specProblem(spec);
      if (problem !== null) throw invalid(problem);
      // Known limit: the kernel has no runner of op handlers yet, so their deliveries would wait forever. Revisit with
      // the op runner of events PR B.
      if (spec.handler.kind === "op")
        throw invalid("kitshn runs no op handler yet: use a command or recipe handler on a machine (runOn).");
      if (
        old === null &&
        engine.allSubscriptions().filter((sub) => sub.owner === caller.memberId).length >=
          MAX_SUBSCRIPTIONS_PER_MEMBER
      )
        throw refused(
          `A Member holds at most ${MAX_SUBSCRIPTIONS_PER_MEMBER} subscriptions. Delete one first.`,
        );
      const lacks = subscriberProblem(graph, caller.memberId, spec, now);
      if (lacks !== null) throw refused(`Refused: ${lacks}`);
      const id = old?.id ?? crypto.randomUUID();
      const changeId = storage.transactionSync(() => {
        engine.putSubscription(id, caller.memberId, spec, now, old?.createdAt ?? now);
        return commit(
          storage.sql,
          new Writer(storage.sql),
          caller.memberId,
          summaryOf(name, id, spec),
          now,
          null,
        );
      });
      return { data: update === null ? { subscriptionId: id } : {}, changeId };
    }
    case "subscriptions.delete": {
      const input = rawInput as EventOpInput<"subscriptions.delete">;
      const sub = engine.subscription(input.subscriptionId);
      if (sub === null || !manages(graph, caller, sub, name, now))
        throw new OpFailure("not-found", `No subscription ${input.subscriptionId} that you manage.`);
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
    case "subscriptions.list":
      return plain({
        subscriptions: engine
          .allSubscriptions()
          .filter((sub) => manages(graph, caller, sub, name, now))
          .map((sub) => viewFor(caller, sub)),
      });
    case "deliveries.list": {
      const input = rawInput as EventOpInput<"deliveries.list">;
      const ids = engine
        .allSubscriptions()
        .filter(
          (sub) =>
            (input.subscriptionId === undefined || sub.id === input.subscriptionId) &&
            manages(graph, caller, sub, name, now),
        )
        .map((sub) => sub.id);
      return plain({
        deliveries: engine.deliveries(ids, {
          ...(input.state === undefined ? {} : { state: input.state }),
          limit: input.limit ?? 50,
        }),
      });
    }
    case "deliveries.replay":
    case "deliveries.cancel": {
      const input = rawInput as EventOpInput<"deliveries.replay">;
      const found = engine.delivery(input.deliveryId);
      const sub = found === null ? null : engine.subscription(found.row.subscription_id);
      if (found === null || sub === null || !manages(graph, caller, sub, name, now))
        throw new OpFailure("not-found", `No delivery ${input.deliveryId} that you manage.`);
      // A replay runs the subscriber's handler again under its Wires: only the subscriber starts that.
      if (name === "deliveries.replay" && sub.owner !== caller.memberId)
        throw refused("Only its subscriber replays a delivery; a controller of the subject may cancel it.");
      const changed =
        name === "deliveries.replay"
          ? engine.replay(input.deliveryId, now)
          : engine.cancel(input.deliveryId, now, `Canceled by ${caller.memberId}.`);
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
      const leased = engine.claim(graph, placeId, now, isOnline);
      if (leased === null) return plain({ delivery: null });
      return plain({
        delivery: {
          deliveryId: leased.row.id,
          attempt: leased.row.attempt,
          leaseUntil: leased.leaseUntil,
          event: JSON.parse(leased.row.event) as EventEnvelope,
          handler: leased.sub.spec.handler,
          checkpoint: leased.row.checkpoint === null ? null : (JSON.parse(leased.row.checkpoint) as never),
        },
      });
    }
    case "deliveries.heartbeat": {
      const input = rawInput as EventOpInput<"deliveries.heartbeat">;
      return plain({ status: engine.heartbeat(graph, mustBeMachine(graph, caller, name), input, now) });
    }
    case "deliveries.complete": {
      const input = rawInput as EventOpInput<"deliveries.complete">;
      return plain({
        status: engine.complete(mustBeMachine(graph, caller, name), input, input.outcome, now),
      });
    }
  }
}
