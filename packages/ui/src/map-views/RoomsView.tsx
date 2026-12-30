// The view of the Rooms that somebody chose, in the frame that every view stands in.
import type { CardId, ViewProps } from "@kitshn/core/client";
import type { ComponentType } from "react";
import { RoomsMap } from "../rooms/RoomsMap.tsx";
import { cardViewOf } from "./card-view.ts";
import { CardView, CardViewContext } from "./CardView.tsx";
import { ViewFrame, type FrameFacts } from "./frame.tsx";
import { ListView } from "./ListView.tsx";
import { NoReads, readsNothing } from "./NoReads.tsx";
import type { RoomView } from "./views.ts";

/** The views that are part of kitshn. Every other one is a page that a card brings. */
const VIEWS: Readonly<Record<string, ComponentType<ViewProps>>> = { map: RoomsMap, list: ListView };

/** Each view starts fresh, so nothing that one left open shows over the next. */
export function RoomsView({
  view,
  onLeave,
  ...facts
}: FrameFacts & {
  readonly view: RoomView;
  /** Goes to the Map or the List. */
  readonly onLeave: () => void;
}) {
  const { graph, snapshot, onOpenCard } = facts;
  const { id, name, member } = view;
  const card = graph.cards.get(id as CardId);
  const of = Object.hasOwn(VIEWS, id) || card === undefined ? null : cardViewOf(card);
  if (readsNothing(snapshot, member))
    return <NoReads name={name} member={member} of={of} onLeave={onLeave} {...facts} />;
  const says = snapshot.views?.[member];
  return (
    <CardViewContext value={of && { of, member, says, graph, onOpenCard, onLeave }}>
      <ViewFrame key={id} member={member} view={VIEWS[id] ?? CardView} {...facts} />
    </CardViewContext>
  );
}
