// A look inside an app or a machine: its logs, its Jobs and how it is doing, for an hour. Whoever may read these only
// with several approvals asks once (`card.look`), and the request covers them until its end. The data of a Site has a
// look of its own, because it holds what other people wrote.
import { said } from "./ask-inputs.ts";
import { hasCapability, workloadDriver } from "./card.ts";
import { isMachineCard } from "./model.ts";
import { cardTarget } from "./model.ts";
import type { Requirement } from "./rule.ts";
import { resourceLogs } from "./drivers.ts";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import type { Card, CardId, Level, MemberId } from "./model.ts";

export const LOOK_MS = 60 * 60 * 1000;

const LINES = said`Reads its logs, the old lines.`;
const JOBS = said`Shows its Jobs, of everybody: what ran, who started it, and how it ended.`;
const EVENTS = said`Shows which events start something here, with their commands, and how it went.`;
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
  "stores.consumers": ["problems", said`Shows which apps use its keys: the names, never a value.`],
  "stores.check": ["problems", said`Shows whether it has the keys that it needs, never a value.`],
  "subscriptions.list": ["jobs", EVENTS],
  "deliveries.list": ["jobs", EVENTS],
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
  "site.rows_list": [
    "data",
    said`Shows the entries of its collections, of everybody, and who wrote them. A collection that shows each person only their own goes on doing that.`,
  ],
  "site.kv_get": ["data", said`Shows its shared state and its keys.`],
  "site.uploads_stats": [
    "data",
    said`Shows how many files people uploaded. The files themselves stay closed.`,
  ],
  "site.visitors": ["data", said`Shows which visitors left something in it: an ID, never an email address.`],
  "site.deliveries": ["data", said`Shows the calls of its hooks and their errors.`],
  "site.time": ["data", said`Shows how far back its data goes, and the last time that somebody went back.`],
} as const;
export type LookOp = keyof typeof LOOKS;
export const LOOK_OPS = Object.keys(LOOKS) as [LookOp, ...LookOp[]];

export const isLook = (op: string): op is LookOp => Object.hasOwn(LOOKS, op);

/** The connections that several approvals open for an hour, as often as the caller likes. */
export const TERMINALS = [
  "exec.ssh",
  "exec.forward",
  "ports.connect",
  "jobs.attach",
  "ports.open_door",
  "localhost.share",
  "exec.ssh_key",
] as const;
export const isTerminal = (op: string) => TERMINALS.some((each) => each === op);
/** kitshn says so to a caller who wants to ask nobody. `kitshn share` reads it, so the words stay as they are. */
export const EACH_ASKS = "This needs approvals of its own, and nobody was asked.";
/** How long the approvals of one of them count. A key opens other servers, so it gets less. */
export const lookMs = (op: string) => (op === "exec.ssh_key" ? 15 * 60 * 1000 : LOOK_MS);
/** Whether the approvals of this operation count for an hour, and not only for one moment. */
export const lastsAnHour = (op: string) => op === "card.look" || isTerminal(op);

/** A look that is open now, or a terminal. */
export interface OpenLook {
  /** Its request. */
  readonly id: string;
  readonly caller: MemberId;
  readonly cardId: CardId;
  readonly ops: readonly string[];
  /** One of `TERMINALS`. It covers no read, and only the same call again. */
  readonly terminal?: string;
  /**
   * `ports.open_door`: the one IP address that the port is open for. `localhost.share`: the port of the machine.
   * `exec.ssh_key`: what it signs, and the key.
   */
  readonly from?: string;
  readonly until: number;
}

/** How the text of a request for the data of a Site starts. */
export const DATA_WORDS = "look into the data of";
/** Whether it reads the data of a Site. One look never opens that together with the logs. */
export const looksIntoData = (op: LookOp) => LOOKS[op][0] === "data";

/** What a look can open on this card. `data`: the look into the data of a Site. */
export function lookOps(card: Card, data = false): readonly LookOp[] {
  const driver = workloadDriver(card);
  if (data) return driver === "site" && hasCapability(card, "data") ? LOOK_OPS.filter(looksIntoData) : [];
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
    "subscriptions.list",
    "deliveries.list",
    ...(hasCapability(card, "values_meta") ? (["stores.consumers"] as const) : []),
    ...(workloadDriver(card) === null || driver === "site" ? [] : (["stores.check"] as const)),
  ];
}
/** What the page of a look says that it opens. */
export const lookSays = (ops: readonly LookOp[], level?: Level) => [
  ...new Set(
    ops.map((op) =>
      op === "site.rows_list" && level !== "control"
        ? said`Shows the entries of its collections that ${level ?? "view"} shows, and who wrote them.`
        : LOOKS[op][1],
    ),
  ),
];
export const lookKind = (op: LookOp) => LOOKS[op][0];
/** The level that its contract asks for. */
export const lookLevel = (op: LookOp): Level => OPERATION_LEVELS[op]!;
/**
 * What a look needs. The rules of a Site show more than `view` only to a share that names no single operations, with or
 * without approvals. So a look above that needs such a share, and nothing works its level out a second time.
 */
export const lookRequires = (cardId: CardId, ops: readonly LookOp[], level?: Level): Requirement[] => [
  ...ops.map((op) => ({ ...cardTarget(cardId), level: lookLevel(op), op })),
  ...(level === undefined || level === "view" ? [] : [{ ...cardTarget(cardId), level, op: null }]),
];
