// What stands in the place of a view that may read nothing (`access/view`). An owner took its share away, so kitshn says so
// and offers the one that every view of kitshn starts with, to whoever may give it.
import { firstViewWire, type MemberId } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";
import { kernelCall } from "../rooms/apply.ts";
import { gateOptionsOf, kernelGate } from "../rooms/impact.ts";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";
import type { CardViewOf } from "./card-view.ts";
import { Lacking } from "./CardViewSection.tsx";
import type { FrameFacts } from "./frame.tsx";
import { theView, type RoomView } from "./views.ts";

/** Whether the shares of this view leave it nothing of a map that is not empty. */
export function readsNothing(
  { views, graph: { rooms, cards } }: Pick<RoomsSnapshot, "views" | "graph">,
  member: MemberId,
): boolean {
  if (views === undefined || rooms.length + cards.length === 0) return false;
  const reads = Object.hasOwn(views, member) ? views[member]!.reads : undefined;
  return reads !== "all" && (reads === undefined || reads.rooms.length + reads.cards.length === 0);
}

export function NoReads({
  name,
  member,
  graph,
  snapshot,
  now,
  store,
  onOpenCard,
  of,
  onLeave,
  other,
  onOther,
}: Pick<FrameFacts, "graph" | "snapshot" | "now" | "store" | "onOpenCard"> & {
  readonly name: string;
  readonly member: MemberId;
  /** The card that brings the view. null: kitshn brings it. */
  readonly of: CardViewOf | null;
  readonly onLeave: () => void;
  /** Another view that may read something. */
  readonly other: RoomView | null;
  readonly onOther: (id: string) => void;
}) {
  if (of !== null)
    return (
      <div className="view-frame">
        <div className="map-empty view-no-reads" role="status">
          <strong>{name} may read nothing.</strong>
          <span>Nobody shares anything with this view that you see too.</span>
          <Lacking card={of.card} graph={graph} snapshot={snapshot} now={now} store={store} />
          <div className="card-view-buttons">
            <Button onClick={() => onOpenCard(of.card.id)}>Open its card</Button>
            <Button onClick={onLeave}>Leave</Button>
          </div>
        </div>
      </div>
    );
  const call: Call = { name: "wire.set", input: { wireId: null, ...firstViewWire(member) } };
  // Only who sees the Member of the view can know about its shares.
  const may =
    graph.members.has(member) &&
    kernelGate(graph, snapshot.viewer, kernelCall(call), now, gateOptionsOf(snapshot)).kind !== "deny";
  return (
    <div className="view-frame">
      <div className="map-empty view-no-reads" role="status">
        <strong>The {name} may read nothing.</strong>
        <span>
          {may
            ? "Nobody shares your Rooms and cards with it. Its first share lets it do what the person at the page may do."
            : "Nobody shares your Rooms and cards with it. An owner of this kitshn can."}
        </span>
        {other && (
          <Button variant={may ? "default" : "primary"} onClick={() => onOther(other.id)}>
            Open {theView(other)}
          </Button>
        )}
        {may && (
          <Button
            variant="primary"
            disabled={snapshot.pauseMode !== "off"}
            onClick={() => void store.runCall(call, { click: true })}
          >
            Share everything with the {name}
          </Button>
        )}
      </div>
    </div>
  );
}
