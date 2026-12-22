import { workloadDriver, type Card } from "@kitshn/core/client";
import { createContext, useContext } from "react";
import type { KernelState } from "../lib/kernel.ts";

export type PlacementRecords = KernelState["placements"];
export const Placements = createContext<PlacementRecords>(undefined);

/** Another computer took over the machine of the app ("Connect again"), and the app is not on it. */
export const NOT_HERE = "Not on this computer yet";

/** What brings an app back that is `NOT_HERE`. */
export const howToReturn = (card: Card) => {
  const driver = workloadDriver(card);
  return `Another computer runs this machine now. ${
    driver === "local-port" || driver === "port"
      ? "Start the app there and connect its port again."
      : "Deploy the app again."
  }`;
};

// The Worker also redacts a deployment place the viewer cannot see. Neither
// that nor a different machine confirms the status at the configured place.
export function placementWarning(card: Card, records: PlacementRecords) {
  const record = records && Object.hasOwn(records, card.id) ? records[card.id] : undefined;
  if (record?.missing) return NOT_HERE;
  if (record?.unconfirmed) return "Service activation unconfirmed";
  if (!record?.deployed) return null;
  if (!record.lastDeploy) return "Deployment place unknown";
  return record.lastDeploy === card.placeId ? null : "Place differs from last deployment";
}

export function usePlacementWarning(card: Card) {
  return placementWarning(card, useContext(Placements));
}
