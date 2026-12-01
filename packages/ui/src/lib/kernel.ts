// The JSON reads of the KitshnV3 Durable Object (packages/edge/src/v3/kernel/do.ts) and their decoders. The
// shapes mirror `V3State` (kernel/state.ts) and `askView` (kernel/asks.ts).
import {
  LEVELS,
  type AskId,
  type Card,
  type GraphInput,
  type Member,
  type MemberId,
  type Requirement,
  type Room,
  type Wire,
} from "@kitshn/core/client";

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
  readonly pendingAsksCount: number;
}

export const ASK_STATES = ["pending", "approved", "denied", "expired"] as const;

export interface KernelAsk {
  readonly id: AskId;
  readonly caller: MemberId;
  readonly approver: MemberId;
  readonly op: string;
  /** The exact text that the approval binds to (K-1714). */
  readonly text: string;
  readonly requirements: readonly Requirement[];
  /** The requirements that only an `asks` Wire covers. */
  readonly pending: readonly { readonly requirement: Requirement; readonly needsPasskey: boolean }[];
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
  const response = await fetch(path, { credentials: "same-origin" });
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

/** Checks one Ask of `GET /api/asks/pending` or `GET /api/asks/<askId>`. */
export function decodeAsk(value: unknown): KernelAsk {
  const ok =
    isRecord(value) &&
    ["id", "caller", "approver", "op", "text"].every((key) => typeof value[key] === "string") &&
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
  return value as unknown as KernelAsk;
}
