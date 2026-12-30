// The view of the Rooms that somebody chose, in the frame that every view stands in.
import { viewMemberId, type ViewProps } from "@kitshn/core/client";
import type { ComponentType } from "react";
import { RoomsMap } from "../rooms/RoomsMap.tsx";
import { ViewFrame, type FrameFacts } from "./frame.tsx";
import { ListView } from "./ListView.tsx";
import { NoReads, readsNothing } from "./NoReads.tsx";

const VIEWS = { map: RoomsMap, list: ListView } satisfies Readonly<Record<string, ComponentType<ViewProps>>>;

/** Each view starts fresh, so nothing that one left open shows over the next. */
export const RoomsView = ({
  id,
  name,
  ...facts
}: FrameFacts & { readonly id: keyof typeof VIEWS; readonly name: string }) =>
  readsNothing(facts.snapshot, viewMemberId(id)) ? (
    <NoReads name={name} member={viewMemberId(id)} {...facts} />
  ) : (
    <ViewFrame key={id} id={id} view={VIEWS[id]} {...facts} />
  );
