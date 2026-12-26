// The Events section of a card panel (docs/v3/architecture.md section 1.6): the subscriptions about the card or its
// Room, each with what it runs and where, and their deliveries newest first with a state badge, the attempts and the
// error. The subscriber replays a delivery that ended, and whoever controls a repo card builds its commits again; anyone
// who sees one cancels it while it is open. The Worker decides each of them again.
import type { Card, DeliveryView, Graph, MemberId, SubscriptionView } from "@kitshn/core/client";
import { storageText } from "@kitshn/core/client";
import { placeLabel } from "./face.ts";
import { useState } from "react";
import type { PluginOpResult } from "../lib/op.ts";
import { resultNotice } from "../lib/plugin-op.ts";
import { Locked, messageOf, useLoad, when, Blocked } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { approvalText, type ActionApproval } from "./actions.ts";
import {
  DELIVERY_BADGE,
  attemptsText,
  canCancel,
  canReplay,
  cardEvents,
  handlerText,
  runOnText,
  uploadOf,
  type EventsSource,
} from "./events.ts";
import { startedBy } from "./UploadStarts.tsx";
import "./events.css";

export interface CardEventsProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly source: EventsSource;
  /** Changes when the map changes (a subscription made or deleted elsewhere), so the section loads again. */
  readonly refreshKey: string;
  /** The viewer looks inside this card on approvals now, and the look shows its events. */
  readonly looks?: boolean | undefined;
}

/** The deliveries that one card shows at once; the CLI lists more (`deliveries.list`). */
const SHOWN_DELIVERIES = 20;

/** Events: nothing for a card that no subscription the viewer sees is about. */
export function CardEvents(props: CardEventsProps) {
  const { card, graph, viewer, source, refreshKey, looks = false } = props;
  const loaded = useLoad(
    (call) => source.list(call, looks ? card.id : undefined),
    `${card.id} ${refreshKey} ${looks}`,
    0,
    (data) => (data.locked ? (data.refusal ?? "") : null),
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** The subscription whose Delete waits for its confirm. */
  const [deleting, setDeleting] = useState<SubscriptionView | null>(null);
  if (loaded.state.status === "loading") return null;
  if (loaded.locked || loaded.asks) return <Blocked load={loaded} what="the events of this card" />;
  if (loaded.state.status === "failed")
    return <p className="muted card-ops-hint">Events are hidden: {loaded.state.message}</p>;
  const { subscriptions, deliveries, locked } = cardEvents(graph, card, loaded.state.data);
  // The last Delete leaves a short notice, so the section does not vanish under the pointer with no word.
  if (subscriptions.length === 0 && locked)
    return <Locked what="the events of this card" onUnlock={loaded.unlock} why={loaded.why} />;
  if (subscriptions.length === 0)
    return notice === null ? null : (
      <section className="card-ops card-events" aria-label="Events">
        <div className="label">Events</div>
        <p className="muted card-ops-hint" role="status">
          Last subscription deleted. {notice}
        </p>
      </section>
    );
  const byId = new Map(subscriptions.map((each) => [each.id, each]));

  const act = async (key: string, call: () => Promise<PluginOpResult>, done: string) => {
    setBusy(key);
    try {
      const result = await call();
      setNotice(resultNotice(result) ?? done);
      if (result.ok) loaded.reload();
    } catch (error) {
      setNotice(`Could not reach kitshn: ${messageOf(error)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card-ops card-events" aria-label="Events">
      <div className="label">Events</div>
      {locked && <Locked what="the other events of this card" onUnlock={loaded.unlock} why={loaded.why} />}
      <ul className="ops-list" aria-label="Subscriptions">
        {subscriptions.map((subscription) => (
          <SubscriptionRow
            key={subscription.id}
            graph={graph}
            starts={startedBy(graph, card, subscription, props.now)}
            subscription={subscription}
            busy={busy === subscription.id}
            mine={subscription.owner === viewer}
            onDelete={() => setDeleting(subscription)}
            onEnd={() =>
              void act(
                subscription.id,
                () => source.endSubscription(subscription.id),
                `${subscription.spec.on} starts nothing here any more. A run that goes on now ends by itself.`,
              )
            }
            onAgain={() =>
              void act(
                subscription.id,
                () => source.askAgain(subscription),
                `${subscription.spec.on} runs by itself again.`,
              )
            }
          />
        ))}
      </ul>
      <div className="label card-events-label">Deliveries</div>
      {deliveries.length === 0 ? (
        <p className="muted">No event of this card reached a subscription yet.</p>
      ) : (
        <ul className="ops-list" aria-label="Deliveries">
          {deliveries.slice(0, SHOWN_DELIVERIES).map((delivery) => {
            const subscription = byId.get(delivery.subscriptionId)!;
            return (
              <DeliveryRow
                key={delivery.id}
                graph={graph}
                delivery={delivery}
                busy={busy === delivery.id}
                replay={canReplay(delivery, subscription, viewer)}
                onReplay={() =>
                  void act(delivery.id, () => source.replay(delivery.id), "The delivery runs again.")
                }
                onCancel={() =>
                  void act(delivery.id, () => source.cancel(delivery.id), "Canceled the delivery.")
                }
              />
            );
          })}
        </ul>
      )}
      {notice !== null && (
        <p className="muted card-ops-hint" role="status">
          {notice}
        </p>
      )}
      <Dialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        heading={`Delete the subscription to ${deleting?.spec.on ?? ""}?`}
        footer={
          <>
            <Button onClick={() => setDeleting(null)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                const subscription = deleting;
                setDeleting(null);
                if (subscription !== null)
                  void act(
                    subscription.id,
                    () => source.deleteSubscription(subscription.id),
                    `Deleted the subscription to ${subscription.spec.on}.`,
                  );
              }}
            >
              Delete subscription
            </Button>
          </>
        }
      >
        <p>
          Its deliveries are removed, and no later event runs it. A recipe that declares it adds it again at
          its next deploy.
        </p>
      </Dialog>
    </section>
  );
}

function SubscriptionRow(props: {
  readonly graph: Graph;
  /** Who else can start it. */
  readonly starts: string | null;
  readonly subscription: SubscriptionView;
  readonly busy: boolean;
  /** Only its subscriber asks again. */
  readonly mine: boolean;
  readonly onDelete: () => void;
  readonly onEnd: () => void;
  readonly onAgain: () => void;
}) {
  const { graph, subscription } = props;
  const { spec, approval } = subscription;
  const subject = spec.where.subject;
  const owner = graph.members.get(subscription.owner as MemberId)?.name ?? subscription.owner;
  return (
    <li className="ops-item" aria-label={`Subscription to ${spec.on}`}>
      <div className="ops-item-main">
        <span className="card-panel-row card-events-tags">
          <Tag tone="violet">{spec.on}</Tag>
          <Tag tone="plain">{spec.handler.kind}</Tag>
          {typeof subject !== "string" && (
            <Tag tone="stone">{`Room ${graph.rooms.get(subject.room as Card["roomId"])?.name ?? subject.room}`}</Tag>
          )}
          {spec.offline === true && <Tag tone="accent">offline</Tag>}
          {approval?.ended && <Tag tone="coral">Stopped</Tag>}
        </span>
        <span className="ops-meta mono card-ops-wrap">{handlerText(subscription)}</span>
        {spec.files !== undefined && (
          <span className="ops-meta card-ops-wrap">
            Into the release: <span className="mono">{spec.files.join(", ")}</span>
          </span>
        )}
        <span className="muted ops-meta">{`on ${runOnText(graph, subscription)} · by ${owner}`}</span>
        {spec.fallback !== undefined && (
          <span className="muted ops-meta">
            {"Without a machine: "}
            <span className="mono">{spec.fallback}</span>
            {" on GitHub Actions"}
          </span>
        )}
        {approval && (
          <span className="ops-meta card-ops-wrap">
            {approvalText(approval as ActionApproval, (id) => graph.members.get(id)?.name ?? null)}
          </span>
        )}
        {approval?.dropped !== undefined && (
          <span className="muted ops-meta">
            {approval.dropped === 1
              ? "1 event that waited was dropped."
              : `${approval.dropped} events that waited were dropped.`}
          </span>
        )}
        {props.starts !== null && (
          <p className="everyone-danger" role="note">
            {props.starts}
          </p>
        )}
      </div>
      <span className={`card-panel-row${approval?.ended ? " card-events-stopped" : ""}`}>
        {approval?.ended && props.mine && (
          <Button size="sm" disabled={props.busy} onClick={props.onAgain}>
            Ask again
          </Button>
        )}
        {/* One red button at a time: what still runs ends first. */}
        {approval && !approval.ended ? (
          <Button size="sm" variant="danger" disabled={props.busy} onClick={props.onEnd}>
            End
          </Button>
        ) : (
          <Button size="sm" variant="danger" disabled={props.busy} onClick={props.onDelete}>
            Delete
          </Button>
        )}
      </span>
    </li>
  );
}

function DeliveryRow(props: {
  readonly graph: Graph;
  readonly delivery: DeliveryView;
  readonly busy: boolean;
  readonly replay: boolean;
  readonly onReplay: () => void;
  readonly onCancel: () => void;
}) {
  const { delivery } = props;
  const badge = DELIVERY_BADGE[delivery.state];
  const attempts = attemptsText(delivery);
  const upload = uploadOf(delivery);
  return (
    <li className="ops-item" aria-label={`${delivery.event.type} ${badge.text}`}>
      <div className="ops-item-main">
        <span className="card-panel-row card-events-tags">
          <Tag tone={badge.tone}>{badge.text}</Tag>
          <Tag tone="violet">{delivery.event.type}</Tag>
          {delivery.fallback && <Tag tone="info">GitHub Actions</Tag>}
          {delivery.event.depth > 0 && <Tag tone="plain">{`depth ${delivery.event.depth}`}</Tag>}
        </span>
        {delivery.check !== undefined && (
          <span className="ops-meta card-ops-wrap">
            {delivery.check.title}
            {delivery.check.url !== undefined && (
              <>
                {" · "}
                <a href={delivery.check.url} target="_blank" rel="noreferrer">
                  Open the run ↗
                </a>
              </>
            )}
          </span>
        )}
        {upload !== null && (
          <span className="ops-meta card-ops-wrap">
            {/* A visitor chose the name: `bdi` keeps its direction marks away from the size. */}
            <bdi>{upload.name}</bdi> · {upload.size}
          </span>
        )}
        {delivery.release !== undefined && (
          <span className="ops-meta card-ops-wrap">
            {delivery.release.files.map(({ name, size }) => `${name} (${storageText(size)})`).join(", ")} in{" "}
            <a href={delivery.release.url} target="_blank" rel="noreferrer">
              the release ↗
            </a>
          </span>
        )}
        <span className="muted ops-meta">
          {when(delivery.event.time)}
          {attempts === null ? "" : ` · ${attempts}`}
          {delivery.placeId === null || delivery.fallback
            ? ""
            : ` · on ${placeLabel(props.graph, delivery.placeId)}`}
        </span>
        {delivery.error !== null && <span className="ops-meta mono card-ops-wrap">{delivery.error}</span>}
      </div>
      {props.replay && (
        <Button size="sm" disabled={props.busy} onClick={props.onReplay}>
          {delivery.check === undefined ? "Replay" : "Run again"}
        </Button>
      )}
      {canCancel(delivery) && (
        <Button size="sm" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
      )}
    </li>
  );
}
