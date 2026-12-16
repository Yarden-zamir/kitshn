import { createContext, useContext } from "react";
import type { Card } from "@kitshn/core/client";
import type { KernelState } from "../lib/kernel.ts";
import { cardFace } from "./face.ts";

// Keep the graph intact for editing and policy. Tiles, drag ghosts and favicons
// must not load an address until the active route is verified.
export const SiteReleases = createContext<KernelState["siteReleases"]>({});
export function useSiteFace(card: Card) {
  const releases = useContext(SiteReleases);
  const face = cardFace(card);
  return releases[card.id]?.state === "routing" ? { ...face, address: null } : face;
}
