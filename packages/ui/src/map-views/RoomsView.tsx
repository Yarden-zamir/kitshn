// The view of the Rooms that somebody chose. The page hands over the same facts for each, and the Map gets its own few.
import type { CardId } from "@kitshn/core/client";
import type { ComponentProps, ComponentType } from "react";
import type { ViewProps } from "@kitshn/core/client";
import { RoomsMap } from "../rooms/RoomsMap.tsx";
import { ViewFrame, type FrameFacts } from "./frame.tsx";
import { ListView } from "./ListView.tsx";

/** The views that know only the contract, by their ID in the switch. */
const VIEWS: Readonly<Record<string, ComponentType<ViewProps>>> = { list: ListView };

export function RoomsView({
  id,
  linkedId,
  shown,
  map,
  ...facts
}: FrameFacts & {
  readonly id: string;
  /** The card of a link that opened the page. */
  readonly linkedId: CardId | null;
  readonly shown: ComponentProps<typeof ViewFrame>["shown"];
  /** What only the Map takes from the page. */
  readonly map: Pick<
    ComponentProps<typeof RoomsMap>,
    "layout" | "onLayout" | "onArranged" | "onHighlightChange" | "ref" | "lensHost"
  >;
}) {
  const view = VIEWS[id];
  return view === undefined ? (
    <RoomsMap {...facts} {...map} passiveLink={linkedId !== null} />
  ) : (
    <ViewFrame {...facts} view={view} shown={shown} spotlight={facts.spotlight ?? linkedId} />
  );
}
