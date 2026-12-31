// Resource contracts. A placement chooses an adapter. Only a presenter reads a Card look.
import { workloadDriver, type HasCapabilities, type WorkloadDriver } from "./card.ts";
import { machinePlace, type Card } from "./model.ts";

import type { BuiltinName } from "./builtin-client.ts";

interface DriverContract {
  readonly machine: string | null;
  readonly edge: readonly string[];
  readonly logs: {
    readonly transport: "session" | "tail";
    readonly ops: readonly [BuiltinName, ...BuiltinName[]];
  } | null;
}

export const DRIVERS = {
  compose: {
    machine: "compose",
    edge: [],
    logs: { transport: "session", ops: ["compose.logs_live", "compose.logs"] },
  },
  "cf-worker": {
    machine: null,
    edge: ["cf-app"],
    logs: { transport: "tail", ops: ["cf-app.logs", "cf-app.logs_live"] },
  },
  site: { machine: "site", edge: ["files", "site"], logs: null },
  "local-port": { machine: "localhost", edge: [], logs: null },
  port: { machine: "ports", edge: [], logs: null },
} as const satisfies Record<WorkloadDriver, DriverContract>;

export type EdgeDriverKind = (typeof DRIVERS)[WorkloadDriver]["edge"][number];

export const PLACE_PROVIDERS = ["exec", "beam", "ssh-agent"] as const;

/** What kitshn knows about the driver of the card, or null for no workload and for a driver of a later version. */
export function driverOf(card: HasCapabilities) {
  const driver = workloadDriver(card);
  return driver === null || driver === "unknown" ? null : DRIVERS[driver];
}

export const resourceLogs = (card: HasCapabilities) => driverOf(card)?.logs ?? null;

/** What `card.delete` leaves on a machine, because it only changes the map, so that Undo can bring the card back. */
const LEFT = {
  compose: {
    stays: "Its containers stay as they are, running or stopped. So do its images, its volumes and its data.",
    folder: "apps",
    remove: "compose.remove",
  },
  site: {
    stays: "Its files, its earlier versions and its data stay.",
    folder: "sites",
    remove: "site.remove",
  },
} as const;

/**
 * Why nobody can bring this card back once it is deleted, or null. Whoever deletes it hears this before, and nothing
 * offers Undo. Its access to the machine was approved for this one deploy (`hostAccess`).
 */
export const neverComesBack = ({ capabilities }: Pick<Card, "capabilities">): string | null => {
  const access = capabilities.workload?.config["hostAccess"];
  return Array.isArray(access) && access.length > 0
    ? "Undo cannot bring this card back, because its app reaches more of its machine than other apps. Deploy it again instead."
    : null;
};

/** The app of a card on a machine, which stays there when somebody deletes the card, or null. */
export function leftOnMachine(card: Pick<Card, "id" | "placeId" | "capabilities">) {
  const driver = workloadDriver(card);
  const placeId = machinePlace(card);
  if (placeId === null || (driver !== "compose" && driver !== "site")) return null;
  const { stays, folder, remove } = LEFT[driver];
  /** `folder`: in the data folder of kitshn on that machine. */
  return { driver, placeId, stays, folder: `${folder}/${card.id}`, remove };
}
