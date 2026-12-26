// The Events of a card (docs/v3/architecture.md section 1.6): the subscriptions about it, or about its Room, and their
// deliveries. `subscriptions.list` and `deliveries.list` answer only what the viewer subscribes to or controls, and a
// command shows only to who may read it (K-2111), so this module never decides who sees what.
import type {
  Card,
  CardId,
  DeliveryState,
  DeliveryView,
  EventOpOutput,
  Graph,
  MemberId,
  SubscriptionView,
} from "@kitshn/core/client";
import { coversCard, storageText } from "@kitshn/core/client";
import type { PluginOpResult } from "../lib/op.ts";
import { BACKGROUND, callPluginOp, pluginData, type ReadCall } from "../lib/plugin-op.ts";
import { message } from "../lib/stream.ts";
import type { TagTone } from "../primitives/Tag.tsx";

type Subject = SubscriptionView["spec"]["where"]["subject"];

export interface EventsRead {
  readonly subscriptions: readonly SubscriptionView[];
  readonly deliveries: readonly DeliveryView[];
  /** What the subscriptions are about that only a passkey shows. */
  readonly locked?: readonly Subject[] | undefined;
  /** Why the passkey route did not show them. */
  readonly refusal?: string;
}

export interface EventsSource {
  /**
   * `subscriptions.list` and `deliveries.list`. A refusal throws `PluginOpRefused` with its text. `looksAt`: the card
   * that the viewer looks into on approvals, for the events that only the look shows.
   */
  readonly list: (call?: ReadCall, looksAt?: CardId) => Promise<EventsRead>;
  readonly deleteSubscription: (subscriptionId: string) => Promise<PluginOpResult>;
  readonly endSubscription: (subscriptionId: string) => Promise<PluginOpResult>;
  /** The same once more, for one whose approvals ended. */
  readonly askAgain: (subscription: SubscriptionView) => Promise<PluginOpResult>;
  readonly replay: (deliveryId: string) => Promise<PluginOpResult>;
  readonly cancel: (deliveryId: string) => Promise<PluginOpResult>;
}

/** The deliveries that the panel reads at once: the newest of every subscription that the viewer sees. */
export const DELIVERIES_READ = 200;

async function readEvents(call: ReadCall, looksAt?: CardId): Promise<EventsRead> {
  const card = looksAt === undefined ? {} : { cardId: looksAt };
  const [subscriptions, deliveries] = await Promise.all([
    callPluginOp("subscriptions.list", card, null, call),
    callPluginOp("deliveries.list", { ...card, limit: DELIVERIES_READ }, null, call),
  ]);
  return {
    ...(pluginData(subscriptions) as EventOpOutput<"subscriptions.list">),
    ...(pluginData(deliveries) as EventOpOutput<"deliveries.list">),
  };
}

export const httpEvents: EventsSource = {
  async list(call = BACKGROUND, looksAt) {
    const plain = await readEvents({ ...call, passkey: false }, looksAt);
    // The passkey route shows the rest. Without it, what needs no passkey stays on screen beside the lock.
    if (!plain.locked) return plain;
    return readEvents({ ...call, passkey: true }, looksAt).catch((error: unknown) => ({
      ...plain,
      refusal: message(error),
    }));
  },
  deleteSubscription: (subscriptionId) => callPluginOp("subscriptions.delete", { subscriptionId }),
  endSubscription: (subscriptionId) => callPluginOp("subscriptions.end", { subscriptionId }),
  askAgain: ({ id, spec }) => callPluginOp("subscriptions.update", { subscriptionId: id, spec }),
  replay: (deliveryId) => callPluginOp("deliveries.replay", { deliveryId }),
  cancel: (deliveryId) => callPluginOp("deliveries.cancel", { deliveryId }),
};

/**
 * The subscriptions about the card and their deliveries of events of this card, newest first. A subscription of a Room
 * shows here with only the events of this card. `locked`: a passkey shows more subscriptions about this card.
 */
export function cardEvents(
  graph: Graph,
  card: Card,
  data: EventsRead,
): Omit<EventsRead, "locked"> & { readonly locked: boolean } {
  const subscriptions = data.subscriptions.filter((each) => coversCard(graph, card, each.spec.where.subject));
  const ids = new Set(subscriptions.map((each) => each.id));
  const deliveries = data.deliveries
    .filter((each) => ids.has(each.subscriptionId) && each.event.subject === card.id)
    .toSorted((a, b) => b.createdAt - a.createdAt);
  const locked = data.locked?.some((subject) => coversCard(graph, card, subject)) ?? false;
  return { subscriptions, deliveries, locked };
}

// The client import of the core is type-only, so the states that `replay` of edge pubsub.ts takes and
// `OPEN_DELIVERY_STATES` are written here again; `events.test.ts` checks them against `DELIVERY_STATES` of the core.
/** The final states that `deliveries.replay` runs again. */
const REPLAYABLE: ReadonlySet<DeliveryState> = new Set(["failed", "dead", "canceled", "dropped"]);

/**
 * Replay runs the handler again under the subscriber's Wires, so only the subscriber replays (K-2111). A build of a
 * commit starts again for whoever controls the card, which is who sees it here, also after it passed.
 */
export const canReplay = (delivery: DeliveryView, subscription: SubscriptionView, viewer: MemberId) =>
  delivery.executions.at(-1)?.state !== "stopping" &&
  (delivery.check !== undefined
    ? !canCancel(delivery)
    : REPLAYABLE.has(delivery.state) &&
      subscription.owner === viewer &&
      delivery.subscriptionVersion === subscription.version);

/** A delivery that is open cancels; a running handler learns it at its next heartbeat. */
export const canCancel = (delivery: DeliveryView) =>
  delivery.state === "pending" || delivery.state === "leased";

/** The badge of each state: a word for people and its color. `leased` runs now. */
export const DELIVERY_BADGE: Readonly<
  Record<DeliveryState, { readonly text: string; readonly tone: TagTone }>
> = {
  pending: { text: "pending", tone: "info" },
  leased: { text: "running", tone: "warning" },
  succeeded: { text: "succeeded", tone: "green" },
  failed: { text: "failed", tone: "coral" },
  dead: { text: "dead", tone: "coral" },
  canceled: { text: "canceled", tone: "stone" },
  dropped: { text: "dropped", tone: "stone" },
};

/** What runs for a subscription, in a few words. A command that the viewer may not read says so. */
export function handlerText(subscription: SubscriptionView): string {
  const { handler } = subscription.spec;
  if (handler.kind === "command") return handler.run;
  if (handler.kind === "recipe") return `recipe function ${handler.export}`;
  return `op ${handler.op}`;
}

/** Where a subscription runs: the machines of `runOn`, or kitshn itself for an op. */
export function runOnText(graph: Graph, subscription: SubscriptionView): string {
  const { runOn } = subscription.spec;
  if (runOn === undefined) return "kitshn";
  const name = (id: string) => graph.members.get(id as MemberId)?.name ?? id;
  if (typeof runOn === "string") return name(runOn);
  if (Array.isArray(runOn)) return runOn.map(name).join(" → ");
  return `all of ${(runOn as { readonly allOf: readonly string[] }).allOf.map(name).join(" + ")}`;
}

/** The attempts and snoozes of a delivery, or null before its first lease. */
export function attemptsText(delivery: DeliveryView): string | null {
  if (delivery.attempt === 0) return null;
  const tries = delivery.attempt - delivery.snoozes;
  const parts = [`${tries} ${tries === 1 ? "attempt" : "attempts"}`];
  if (delivery.snoozes > 0)
    parts.push(`${delivery.snoozes} ${delivery.snoozes === 1 ? "snooze" : "snoozes"}`);
  return parts.join(" · ");
}

/** The file of an upload event, with its size, or null for every other event. */
export function uploadOf(delivery: DeliveryView): { readonly name: string; readonly size: string } | null {
  if (delivery.event.type !== "site.uploaded") return null;
  const { filename, sizeBytes } = delivery.event.data as { filename: string; sizeBytes: number };
  return { name: filename, size: storageText(sizeBytes) };
}
