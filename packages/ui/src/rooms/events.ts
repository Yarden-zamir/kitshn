// The Events of a card (docs/v3/architecture.md section 1.6): the subscriptions about it, or about its Room, and their
// deliveries. `subscriptions.list` and `deliveries.list` answer only what the viewer subscribes to or controls, and a
// command shows only to its subscriber (K-2111), so this module never decides who sees what.
import type {
  Card,
  CardId,
  DeliveryState,
  DeliveryView,
  EventOpOutput,
  Graph,
  MemberId,
  RoomId,
  SubscriptionView,
} from "@kitshn/core/client";
import type { PluginOpResult } from "../lib/op.ts";
import { BACKGROUND, callPluginOp, pluginData, type ReadCall } from "../lib/plugin-op.ts";
import type { TagTone } from "../primitives/Tag.tsx";
import { cardFace } from "./face.ts";

export interface EventsSource {
  /** `subscriptions.list` and `deliveries.list`. A refusal throws `PluginOpRefused` with its text. */
  readonly list: (call?: ReadCall) => Promise<{
    readonly subscriptions: readonly SubscriptionView[];
    readonly deliveries: readonly DeliveryView[];
  }>;
  readonly deleteSubscription: (subscriptionId: string) => Promise<PluginOpResult>;
  readonly replay: (deliveryId: string) => Promise<PluginOpResult>;
  readonly cancel: (deliveryId: string) => Promise<PluginOpResult>;
}

/** The deliveries that the panel reads at once: the newest of every subscription that the viewer sees. */
export const DELIVERIES_READ = 200;

export const httpEvents: EventsSource = {
  async list(call = BACKGROUND) {
    const [listed, deliveries] = await Promise.all([
      callPluginOp("subscriptions.list", {}, null, call),
      callPluginOp("deliveries.list", { limit: DELIVERIES_READ }, null, call),
    ]);
    const { subscriptions, needsPasskey } = pluginData(listed) as EventOpOutput<"subscriptions.list">;
    // The Worker left out what only a passkey shows: read both through the passkey route, or show the lock.
    if (needsPasskey && !call.passkey) return httpEvents.list({ ...call, passkey: true });
    return {
      subscriptions,
      deliveries: (pluginData(deliveries) as EventOpOutput<"deliveries.list">).deliveries,
    };
  },
  deleteSubscription: (subscriptionId) => callPluginOp("subscriptions.delete", { subscriptionId }),
  replay: (deliveryId) => callPluginOp("deliveries.replay", { deliveryId }),
  cancel: (deliveryId) => callPluginOp("deliveries.cancel", { deliveryId }),
};

/** Whether a subscription is about the card: the card itself, or its Room or the Room of its Folder. */
export function aboutCard(graph: Graph, card: Card, subscription: SubscriptionView): boolean {
  const subject = subscription.spec.where.subject;
  if (typeof subject === "string") return subject === card.id;
  return (
    card.roomId === subject.room || graph.rooms.get(card.roomId)?.parentRoomId === (subject.room as RoomId)
  );
}

/**
 * The subscriptions about the card and their deliveries of events of this card, newest first. A subscription of a Room
 * shows here with only the events of this card.
 */
export function cardEvents(
  graph: Graph,
  card: Card,
  data: { readonly subscriptions: readonly SubscriptionView[]; readonly deliveries: readonly DeliveryView[] },
): { readonly subscriptions: readonly SubscriptionView[]; readonly deliveries: readonly DeliveryView[] } {
  const subscriptions = data.subscriptions.filter((each) => aboutCard(graph, card, each));
  const ids = new Set(subscriptions.map((each) => each.id));
  const deliveries = data.deliveries
    .filter((each) => ids.has(each.subscriptionId) && each.event.subject === card.id)
    .toSorted((a, b) => b.createdAt - a.createdAt);
  return { subscriptions, deliveries };
}

// The client import of the core is type-only, so the states of `REPLAYABLE` (edge pubsub.ts) and
// `OPEN_DELIVERY_STATES` are written here again; `events.test.ts` checks them against `DELIVERY_STATES` of the core.
/** The final states that `deliveries.replay` runs again; a delivery that succeeded runs no more. */
const REPLAYABLE: ReadonlySet<DeliveryState> = new Set(["failed", "dead", "canceled", "dropped"]);

/** Replay runs the handler again under the subscriber's Wires, so only the subscriber replays (K-2111). */
export const canReplay = (delivery: DeliveryView, subscription: SubscriptionView, viewer: MemberId) =>
  REPLAYABLE.has(delivery.state) &&
  subscription.owner === viewer &&
  delivery.subscriptionVersion === subscription.version &&
  delivery.executions.at(-1)?.state !== "stopping";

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

/** The title of the machine that ran a delivery, as the map shows it; its id when the viewer does not see the card. */
export function placeTitle(graph: Graph, placeId: string): string {
  const card = graph.cards.get(placeId as CardId);
  return card === undefined ? placeId : cardFace(card).title;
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
