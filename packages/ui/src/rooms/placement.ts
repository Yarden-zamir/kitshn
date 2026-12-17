import type { Card } from "@kitshn/core/client";
import { createContext, useContext } from "react";
import type { KernelState } from "../lib/kernel.ts";

export type PlacementRecords = KernelState["placements"];
export const Placements = createContext<PlacementRecords>(undefined);

// The Worker also redacts a deployment place the viewer cannot see. Neither
// that nor a different machine confirms the status at the configured place.
export function placementWarning(card: Card, records: PlacementRecords) {
  const record = records && Object.hasOwn(records, card.id) ? records[card.id] : undefined;
  if (record?.unconfirmed) return "Service activation unconfirmed";
  if (!record?.deployed) return null;
  if (!record.lastDeploy) return "Deployment place unknown";
  return record.lastDeploy === card.placeId ? null : "Place differs from last deployment";
}

export function usePlacementWarning(card: Card) {
  return placementWarning(card, useContext(Placements));
}
