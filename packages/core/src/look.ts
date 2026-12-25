// A look inside an app or a machine: its logs, its Jobs and how it is doing, for an hour. Whoever may read these only
// with several approvals asks once (`card.look`), and the request covers them until its end.
import { said } from "./ask-inputs.ts";
import { workloadDriver } from "./card.ts";
import { isMachineCard } from "./model.ts";
import { resourceLogs } from "./drivers.ts";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import type { Card, CardId, Level, MemberId } from "./model.ts";

export const LOOK_MS = 60 * 60 * 1000;

const LINES = said`Reads its logs, the old lines.`;
const JOBS = said`Shows its Jobs, of everybody: what ran, who started it, and how it ended.`;
/**
 * What one look can open, and what its page says about it. Each is a read, and none opens a connection to a process.
 * `cf-app.logs_live` is not here: Cloudflare keeps its address open for hours, and nobody can close it.
 */
export const LOOKS = {
  "compose.logs": ["logs", LINES],
  "compose.logs_live": ["logs", said`Follows the new lines of its logs.`],
  "service.logs": ["logs", LINES],
  "cf-app.logs": ["logs", said`Reads its logs, the old lines. The live logs stay closed.`],
  "jobs.list": ["jobs", JOBS],
  "jobs.get": ["jobs", JOBS],
  "jobs.output": ["jobs", said`Reads what its Jobs wrote, also those of other people.`],
  "actions.schedules": ["jobs", said`Shows when its Actions run next, and how they ran last.`],
  "compose.stats": ["use", said`Shows the memory and processor time that it uses, and its deploys.`],
  "service.status": ["use", said`Shows whether it runs.`],
  "place.stats": [
    "use",
    said`Shows the memory, processor time and disk of the machine, and the deploys of all its apps.`,
  ],
  "diagnostics.read": [
    "problems",
    said`Shows its settings, its addresses, and its last changes and Jobs. For a machine, those of all its apps.`,
  ],
} as const;
export type LookOp = keyof typeof LOOKS;
export const LOOK_OPS = Object.keys(LOOKS) as [LookOp, ...LookOp[]];

export const isLook = (op: string): op is LookOp => Object.hasOwn(LOOKS, op);

/** A look that is open now. */
export interface OpenLook {
  /** Its request. */
  readonly id: string;
  readonly caller: MemberId;
  readonly cardId: CardId;
  readonly ops: readonly string[];
  readonly until: number;
}

/** What a look can open on this card. */
export function lookOps(card: Card): readonly LookOp[] {
  const driver = workloadDriver(card);
  return [
    ...((resourceLogs(card)?.ops ?? []) as readonly string[]).filter(isLook),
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
/** What the page of a look says that it opens. */
export const lookSays = (ops: readonly LookOp[]) => [...new Set(ops.map((op) => LOOKS[op][1]))];
export const lookKind = (op: LookOp) => LOOKS[op][0];
/** The level that its contract asks for. */
export const lookLevel = (op: LookOp): Level => OPERATION_LEVELS[op]!;
