import { createContext, useContext } from "react";
import type { Card } from "@kitshn/core/client";
import type { KernelState, SiteReleaseStatus } from "../lib/state.ts";
import { cardFace } from "./face.ts";

// Keep the graph intact for editing and policy. Tiles, drag ghosts and favicons
// must not load an address until the active route is verified.
export const SiteReleases = createContext<KernelState["siteReleases"]>({});
export const EmptySites = createContext<KernelState["emptySites"]>(undefined);
/** Whether the map holds an address back: nobody saw it answer yet, and it is not the one of the version before. */
export const checksAddress = (release: SiteReleaseStatus | undefined) =>
  release?.state === "routing" && !release.known;
/** What a tile says when no file arrived yet, or null. */
export const useNoFile = (card: Card) => (useContext(EmptySites)?.includes(card.id) ? "No file yet" : null);

export function useSiteFace(card: Card) {
  const releases = useContext(SiteReleases);
  const empty = useNoFile(card) !== null;
  const face = cardFace(card);
  return empty || checksAddress(releases[card.id]) ? { ...face, address: null } : face;
}
