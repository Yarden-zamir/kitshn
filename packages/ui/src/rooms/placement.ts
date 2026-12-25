import { workloadDriver, type Card } from "@kitshn/core/client";
import { createContext, useContext } from "react";
import type { KernelState } from "../lib/state.ts";

export type PlacementRecords = KernelState["placements"];
export const Placements = createContext<PlacementRecords>(undefined);

/** Another computer took over the machine of the app ("Connect again"), and the app is not on it. */
export const NOT_HERE = "Not on this computer yet";

/** What brings an app back that is `NOT_HERE`. */
export const howToReturn = (card: Card) => {
  const driver = workloadDriver(card);
  return driver === "local-port" || driver === "port"
    ? "Start the app and connect its port again. This machine was set up again."
    : "Deploy the app again. This machine was set up again.";
};

/** No fault: kitshn knows the place, and the share of this viewer does not show it. */
export const HIDDEN_PLACE = "Runs on a machine that you do not see";

// Neither a place that the viewer cannot see nor a different machine confirms the status at the configured place.
export function placementWarning(card: Card, records: PlacementRecords) {
  const record = records && Object.hasOwn(records, card.id) ? records[card.id] : undefined;
  if (record?.missing) return NOT_HERE;
  if (record?.unconfirmed) return "Service activation unconfirmed";
  if (!record?.deployed) return null;
  if (record.hidden) return HIDDEN_PLACE;
  if (!record.lastDeploy) return "Deployment place unknown";
  return record.lastDeploy === card.placeId ? null : "Place differs from last deployment";
}

export function usePlacementWarning(card: Card) {
  return placementWarning(card, useContext(Placements));
}
