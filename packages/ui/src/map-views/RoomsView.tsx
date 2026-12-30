// The view of the Rooms that somebody chose, in the frame that every view stands in.
import type { ViewProps } from "@kitshn/core/client";
import type { ComponentType } from "react";
import { RoomsMap } from "../rooms/RoomsMap.tsx";
import { ViewFrame, type FrameFacts } from "./frame.tsx";
import { ListView } from "./ListView.tsx";

const VIEWS = { map: RoomsMap, list: ListView } satisfies Readonly<Record<string, ComponentType<ViewProps>>>;

/** Each view starts fresh, so nothing that one left open shows over the next. */
export const RoomsView = ({ id, ...facts }: FrameFacts & { readonly id: keyof typeof VIEWS }) => (
  <ViewFrame key={id} id={id} view={VIEWS[id]} {...facts} />
);
