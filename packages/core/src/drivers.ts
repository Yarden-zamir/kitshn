// Resource contracts. A placement chooses an adapter. Only a presenter reads a Card look.
import { workloadDriver, type HasCapabilities, type WorkloadDriver } from "./card.ts";

import type { BuiltinName } from "./builtin-client.ts";

interface DriverContract {
  readonly machine: string | null;
  readonly edge: readonly string[];
  readonly logs: {
    readonly transport: "session" | "tail" | "snapshot";
    readonly ops: readonly [BuiltinName, ...BuiltinName[]];
  } | null;
}

export const DRIVERS = {
  compose: {
    machine: "compose",
    edge: [],
    logs: { transport: "session", ops: ["compose.logs_live", "compose.logs"] },
  },
  service: { machine: "service", edge: [], logs: { transport: "snapshot", ops: ["service.logs"] } },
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
