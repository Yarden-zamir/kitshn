import { createContext, useContext } from "react";
import type { Card } from "@kitshn/core/client";
import type { KernelState } from "../lib/kernel.ts";
import { cardFace } from "./face.ts";

// Keep the graph intact for editing and policy. Tiles, drag ghosts and favicons
// must not load an address until the active route is verified.
export const SiteReleases = createContext<KernelState["siteReleases"]>({});
export const EmptySites = createContext<KernelState["emptySites"]>(undefined);
/** What a tile says when no file arrived yet, or null. */
export const useNoFile = (card: Card) => (useContext(EmptySites)?.includes(card.id) ? "No file yet" : null);

export function useSiteFace(card: Card) {
  const releases = useContext(SiteReleases);
  const empty = useNoFile(card) !== null;
  const face = cardFace(card);
  return empty || releases[card.id]?.state === "routing" ? { ...face, address: null } : face;
}
