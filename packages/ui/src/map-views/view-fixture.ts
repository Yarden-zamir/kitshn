// A view for the tests that stands beside the Map and the List, with the same shares as the Map.
import { viewMemberId } from "@kitshn/core/client";
import type { RoomsSnapshot, RoomsSource } from "../rooms/source.ts";

export const withView = (snapshot: RoomsSnapshot, id: string): RoomsSnapshot => ({
  ...snapshot,
  views: {
    ...snapshot.views,
    [viewMemberId(id)]: { ...snapshot.views![viewMemberId("map")]!, name: `View: ${id}` },
  },
});
/** The source of a kitshn that has this view. */
export const sourceWithView = (source: RoomsSource, id: string): RoomsSource => {
  const { load } = source;
  return Object.assign(source, { load: async () => withView(await load(), id) });
};
/** What a call of the Map brings besides its input. */
export const BY_MAP = { view: viewMemberId("map") };
