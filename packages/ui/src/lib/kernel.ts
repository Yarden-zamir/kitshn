// The JSON reads of the KitshnV3 Durable Object (packages/edge/src/v3/kernel/do.ts) and their decoders. The
// shapes mirror `V3State` (kernel/state.ts) and `askView` (kernel/asks.ts).
import {
  LEVELS,
  PAUSE_MODES,
  VERIFIERS,
  type AskDuration,
  type AskId,
  type Card,
  type CardId,
  type GraphInput,
  type Member,
  type MemberId,
  type PauseMode,
  type Requirement,
  type Room,
  type Verifier,
  type Wire,
} from "@kitshn/core/client";
// `ASK_DURATIONS` lives in the core ops module, which holds `effect`; the strip order of the Approval UI is the same list.
import { DURATION_ORDER } from "../ask/model.ts";
import { isRedirectResponse } from "./op.ts";

/** The `ui_layout` scope of the Rooms map. It matches `LAYOUT_SCOPE` of packages/edge/src/v3/migrate/import.ts. */
export const LAYOUT_SCOPE = "map";

export interface KernelState {
  readonly rooms: readonly Room[];
  readonly cards: readonly Card[];
  readonly members: readonly Member[];
  readonly memberEdges: readonly { readonly setId: MemberId; readonly memberId: MemberId }[];
  readonly wires: readonly Wire[];
  readonly uiLayout: Readonly<Record<string, unknown>>;
  readonly paused: boolean;
  /** `lockdown` also closes public cards behind Access (K-1504). */
  readonly pauseMode: PauseMode;
  /** The leaf Member of the viewer. */
  readonly viewer: MemberId;
  /** The viewer reads the whole map through the top Room. Only such a viewer writes the layout. */
  readonly admin: boolean;
  readonly pendingAsksCount: number;
  /** Optional warm cached site metadata per visible card id (omitted by older Workers). */
  readonly siteMeta?: Readonly<Record<string, unknown>>;
}

export const ASK_STATES = ["pending", "approved", "denied", "expired"] as const;

/** One machine that a deploy Ask can run on, resolved live from the graph and machine status. */
export interface KernelPlaceChoice {
  readonly id: CardId;
  readonly label: string;
  readonly detail: string;
  readonly labels: readonly string[];
  /** Derived from the machine, such as `os:linux` and `arch:arm64`. */
  readonly factLabels: readonly string[];
  readonly online: boolean;
  /** The viewer has control of this machine for the op. */
  readonly canApprove: boolean;
}

/** One Ask as `askView` (kernel/asks.ts) sends it: with the names, so `/ask/<askId>` needs no `/api/state`. */
export interface KernelAsk {
  readonly id: AskId;
  readonly caller: MemberId;
  readonly callerName: string;
  /** null: the caller is a set, or a Member that is gone. */
  readonly callerVerifier: Verifier | null;
  readonly approver: MemberId;
  readonly approverName: string;
  readonly op: string;
  /** The exact text that the approval binds to (K-1714). */
  readonly text: string;
  readonly requirements: readonly Requirement[];
  /** The requirements that only an `asks` Wire covers. */
  readonly pending: readonly { readonly requirement: Requirement; readonly needsPasskey: boolean }[];
  /** null: the Ask acts on a whole Room. */
  readonly cardId: string | null;
  readonly cardName: string | null;
  /** null: the card is gone. */
  readonly roomId: string | null;
  readonly roomName: string | null;
  readonly reason: string | null;
  readonly requestedDuration: AskDuration;
  /** The labels that a deploy machine needs besides `deploy`; null: the Ask does not pick a machine. */
  readonly placeRunsOn: readonly string[] | null;
  /** The machines that match `placeRunsOn`; null: the Ask does not pick a machine. */
  readonly choices: readonly KernelPlaceChoice[] | null;
  /** The machine that the approver picked; null while pending or with no choices. */
  readonly chosenPlaceId: CardId | null;
  /** Who answered; null while pending. */
  readonly answeredBy: string | null;
  readonly answeredByName: string | null;
  /** The window of an approval; null while pending and for a denial. */
  readonly chosenDuration: AskDuration | null;
  readonly state: (typeof ASK_STATES)[number];
  readonly createdAt: number;
  readonly expiresAt: number;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A failed read. `status` 404 means that the thing does not exist for this viewer. */
export class KernelReadError extends Error {
  readonly status: number;
  constructor(path: string, status: number) {
    super(`${path}: HTTP ${status}`);
    this.status = status;
  }
}

export async function getJson(path: string): Promise<unknown> {
  const response = await fetch(path, { credentials: "same-origin", redirect: "manual" });
  if (isRedirectResponse(response)) {
    throw new KernelReadError(path, 401);
  }
  if (!response.ok) throw new KernelReadError(path, response.status);
  return response.json();
}

const records = (value: unknown, what: string): Record<string, unknown>[] => {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error(`${what} is not a list of objects`);
  return value;
};

/**
 * Checks the frame of `GET /api/state`. Limit: the fields of each Room, card, Member and Wire are not checked one by
 * one; `buildGraph` checks their references. Revisit when the kernel shares a client-safe schema of `V3State`.
 */
export function decodeState(body: unknown): KernelState {
  const where = "/api/state";
  if (!isRecord(body)) throw new Error(`${where}: the answer is not an object`);
  for (const noun of ["rooms", "cards", "members", "wires"] as const) records(body[noun], `${where} ${noun}`);
  const edges = records(body.memberEdges, `${where} memberEdges`);
  if (!edges.every((edge) => typeof edge.setId === "string" && typeof edge.memberId === "string"))
    throw new Error(`${where}: a member edge has no setId or memberId`);
  if (!isRecord(body.uiLayout)) throw new Error(`${where}: uiLayout is not an object`);
  if (typeof body.paused !== "boolean") throw new Error(`${where}: paused is not a boolean`);
  if (!PAUSE_MODES.some((mode) => mode === body.pauseMode))
    throw new Error(`${where}: pauseMode is not a pause mode`);
  if (typeof body.admin !== "boolean") throw new Error(`${where}: admin is not a boolean`);
  if (typeof body.viewer !== "string") throw new Error(`${where}: viewer is not a Member id`);
  if (typeof body.pendingAsksCount !== "number")
    throw new Error(`${where}: pendingAsksCount is not a number`);
  return body as unknown as KernelState;
}

/**
 * The graph of a state. A set takes its members from `memberEdges`, which hold only the Members that this viewer
 * sees, so the graph never names a Member that the snapshot lacks.
 */
export function graphOf(state: KernelState): GraphInput {
  const edges = Map.groupBy(state.memberEdges, (edge) => edge.setId);
  return {
    rooms: state.rooms,
    cards: state.cards,
    wires: state.wires,
    members: state.members.map((member) =>
      member.kind === "set"
        ? { ...member, memberIds: (edges.get(member.id) ?? []).map((edge) => edge.memberId) }
        : member,
    ),
  };
}

const isRequirement = (value: unknown): value is Requirement =>
  isRecord(value) &&
  (value.targetKind === "card" || value.targetKind === "room") &&
  typeof value.targetId === "string" &&
  LEVELS.some((level) => level === value.level) &&
  (value.op === null || typeof value.op === "string");

const stringOrNull = (value: unknown) => value === null || typeof value === "string";
const isDuration = (value: unknown): value is AskDuration => DURATION_ORDER.some((each) => each === value);

const isStrings = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

const isPlaceChoice = (value: unknown): value is KernelPlaceChoice =>
  isRecord(value) &&
  ["id", "label", "detail"].every((key) => typeof value[key] === "string") &&
  isStrings(value.labels) &&
  isStrings(value.factLabels) &&
  typeof value.online === "boolean" &&
  typeof value.canApprove === "boolean";

/**
 * Checks one Ask of `GET /api/asks/pending` or `GET /api/asks/<askId>`. The machine fields are optional on the
 * wire (an older Worker omits them) and decode to null when absent.
 */
export function decodeAsk(value: unknown): KernelAsk {
  const ok =
    isRecord(value) &&
    ["id", "caller", "callerName", "approver", "approverName", "op", "text"].every(
      (key) => typeof value[key] === "string",
    ) &&
    ["cardId", "cardName", "roomId", "roomName", "reason", "answeredBy", "answeredByName"].every((key) =>
      stringOrNull(value[key]),
    ) &&
    (value.callerVerifier === null || VERIFIERS.some((each) => each === value.callerVerifier)) &&
    isDuration(value.requestedDuration) &&
    (value.chosenDuration === null || isDuration(value.chosenDuration)) &&
    typeof value.createdAt === "number" &&
    typeof value.expiresAt === "number" &&
    ASK_STATES.some((state) => state === value.state) &&
    Array.isArray(value.requirements) &&
    value.requirements.every(isRequirement) &&
    Array.isArray(value.pending) &&
    value.pending.every(
      (entry) =>
        isRecord(entry) && isRequirement(entry.requirement) && typeof entry.needsPasskey === "boolean",
    );
  if (!ok) throw new Error("The answer is not a kernel Ask");
  const { placeRunsOn = null, choices = null, chosenPlaceId = null } = value;
  if (placeRunsOn !== null && !isStrings(placeRunsOn)) throw new Error("The Ask placeRunsOn is not a list");
  if (choices !== null && !(Array.isArray(choices) && choices.every(isPlaceChoice)))
    throw new Error("The Ask choices are not machine choices");
  if (!stringOrNull(chosenPlaceId)) throw new Error("The Ask chosenPlaceId is not a string");
  return { ...value, placeRunsOn, choices, chosenPlaceId } as unknown as KernelAsk;
}
