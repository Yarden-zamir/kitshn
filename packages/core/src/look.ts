// A look inside an app or a machine: its logs, its Jobs and how it is doing, for an hour. Whoever may read these only
// with approvals asks once, and gets a share that ends by itself (`card.look`).
import { workloadDriver } from "./card.ts";
import { isMachineCard } from "./model.ts";
import { resourceLogs } from "./drivers.ts";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import type { Card, Level, WireId } from "./model.ts";

export const LOOK_MS = 60 * 60 * 1000;

/** What one look can open. Each is a read, and none of them opens a connection to a process. */
export const LOOKS = {
  "compose.logs_live": "logs",
  "compose.logs": "logs",
  "service.logs": "logs",
  "cf-app.logs": "logs",
  "cf-app.logs_live": "logs",
  "jobs.list": "jobs",
  "jobs.get": "jobs",
  "jobs.output": "jobs",
  "actions.schedules": "jobs",
  "compose.stats": "use",
  "service.status": "use",
  "place.stats": "use",
  "diagnostics.read": "problems",
} as const;
export type LookOp = keyof typeof LOOKS;
export const LOOK_OPS = Object.keys(LOOKS) as [LookOp, ...LookOp[]];

export const isLook = (op: string): op is LookOp => Object.hasOwn(LOOKS, op);

const HOUR = "look-";
/** The share that a look opened. Its ID names the request that it rests on, and it ends with that. */
export const lookWireId = (request: string) => (HOUR + request) as WireId;
/** The request of such a share, or null for any other share. */
export const lookRequest = (id: string) => (id.startsWith(HOUR) ? id.slice(HOUR.length) : null);

/** What a look can open on this card. */
export function lookOps(card: Card): readonly LookOp[] {
  const driver = workloadDriver(card);
  return [
    ...((resourceLogs(card)?.ops ?? []) as readonly LookOp[]),
    ...(driver === "compose" ? (["compose.stats"] as const) : []),
    ...(driver === "service" ? (["service.status"] as const) : []),
    ...(isMachineCard(card) ? (["place.stats"] as const) : []),
    "diagnostics.read",
    "jobs.list",
    "jobs.get",
    "jobs.output",
    "actions.schedules",
  ];
}
/** The level that its contract asks for. */
export const lookLevel = (op: LookOp): Level => OPERATION_LEVELS[op]!;
