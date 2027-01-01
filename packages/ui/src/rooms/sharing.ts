import {
  approverProblem,
  leavesOf,
  cardTarget,
  roomTarget,
  approverList,
  approverText,
  distinctName,
  type BuiltinOutput,
  type Graph,
  type Level,
  type MemberId,
  type RoomId,
  type CardId,
  type Wire,
  AT_PAGE,
  AT_PAGE_NAME,
  scopeWords,
} from "@kitshn/core/client";
import { cardFace } from "./face.ts";
import { gateOf } from "./impact.ts";
import type { RoomsSource } from "./source.ts";

type Access = BuiltinOutput<"state.access">;
/** The share as the Worker compares it (`reviewedWire`), without what only its page adds, such as its conditions in full. */
export const comparedWire = (wire: Wire): Wire => {
  const { id, who, level, ops, needsPasskey, asks, endsAt } = wire;
  const fields = {
    id,
    who,
    level,
    ops,
    needsPasskey,
    asks,
    endsAt,
    ...(wire.self === false && { self: false as const }),
  };
  return wire.targetKind === "room"
    ? { ...fields, targetKind: "room", targetId: wire.targetId }
    : { ...fields, targetKind: "card", targetId: wire.targetId };
};

export type Lookup = Extract<Access, { kind: "card" | "room" }>;
export type ReadAccess = NonNullable<RoomsSource["access"]>;
export const nameOf = (graph: Graph, id: string) => distinctName(graph, id);
export function titleOf(graph: Graph, target: { targetKind: string; targetId: string }) {
  if (target.targetKind === "room") return graph.rooms.get(target.targetId)?.name ?? target.targetId;
  const card = graph.cards.get(target.targetId);
  return card ? cardFace(card).title : target.targetId;
}
export const lifetime = (endsAt: number | null) =>
  endsAt === null
    ? "No expiry"
    : "Ends " +
      new Intl.DateTimeFormat(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        timeZoneName: "short",
      }).format(endsAt);
type Limits = Pick<Lookup["wires"][number], "ops" | "asks" | "needsPasskey"> &
  Partial<Pick<Wire, "self">> & {
    readonly requirements?: Lookup["wires"][number]["requirements"] | undefined;
  };
/** What a Wire asks for besides its level, or "". */
export function limits(graph: Graph, wire: Limits) {
  // `asks` names only the first of several.
  const all = (wire.requirements ?? []).flatMap((row) => (row.kind === "approval" ? [row.memberId] : []));
  return [
    wire.ops?.map(scopeWords).join(", "),
    all.length > 1
      ? "Approval by " + approverList(all as MemberId[], (id) => nameOf(graph, id))
      : wire.asks === AT_PAGE
        ? "Asks " + AT_PAGE_NAME
        : wire.asks && "Approval by " + approverText(nameOf(graph, wire.asks), wire.self),
    wire.needsPasskey && "Passkey",
  ]
    .filter(Boolean)
    .join(" · ");
}
const NO_APPROVER = "This Member cannot approve requests. A guest and a connected app have no such duty.";
/**
 * Why nobody can approve what this share asks for, or null. Whoever approves needs the same access for themselves.
 * `complete`: the viewer sees the whole map.
 */
export function approverTrouble(
  graph: Graph,
  share: {
    readonly targetKind: string;
    readonly targetId: string;
    readonly level: Level;
    readonly ops: readonly string[] | null;
    readonly asks: string | null;
  },
  now: number,
  complete: boolean,
): string | null {
  const { ops, level } = share;
  const asks = share.asks as MemberId | null;
  if (asks === null) return null;
  if (approverProblem(graph.members.get(asks)) !== null) return NO_APPROVER;
  if (!complete || !graph.members.has(asks)) return null;
  const target =
    share.targetKind === "card" ? cardTarget(share.targetId as CardId) : roomTarget(share.targetId as RoomId);
  const needs = (ops ?? [null]).map((op) => ({ ...target, level, op }));
  const can = [...leavesOf(graph, asks)].some((leaf) =>
    ["allow", "passkey"].includes(gateOf(graph, leaf, needs, now).kind),
  );
  return can
    ? null
    : `${nameOf(graph, asks)} has less access here than this share gives, so they cannot approve it.`;
}
export const conditions = (graph: Graph, wire: Limits & Pick<Lookup["wires"][number], "endsAt">) =>
  [limits(graph, wire), lifetime(wire.endsAt)].filter(Boolean).join(" · ");
