import {
  approverProblem,
  cardTarget,
  leavesOf,
  roomTarget,
  approverList,
  approverText,
  canonicalJson,
  distinctName,
  type BuiltinOutput,
  type Graph,
  type Level,
  type MemberId,
  type RoomId,
  type CardId,
  type Wire,
  type Target,
  type AskId,
  AT_PAGE,
  AT_PAGE_NAME,
} from "@kitshn/core/client";
import { cardFace } from "./face.ts";
import { gateOf, type DiffChip } from "./impact.ts";
import type { Call, RoomsSource } from "./source.ts";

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
export type Impact = Extract<Access, { kind: "direct" | "approval" | "caller-proof" }>;
export type ReadAccess = NonNullable<RoomsSource["access"]>;
export type WireCall = Extract<Call, { name: "wire.set" | "wire.delete" }>;
export interface Intent {
  call: WireCall;
  before: Wire | null;
  requestId: string;
}
export interface PendingShare extends Intent {
  askId: AskId;
  impactId: string;
}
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
    wire.ops?.join(", "),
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
  if (approverProblem(graph.members.get(asks)) !== null) return reasons["invalid-approver"];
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
const reasons: Record<Extract<Access, { kind: "blocked" }>["reason"], string> = {
  "above-caller": "This exceeds your access. Try a shorter lifetime, fewer operations or a lower level.",
  "missing-access": "You need control of the Wire’s source to make this change.",
  "invalid-wire": "Check the Member and the Wire conditions.",
  "invalid-approver": "This Member cannot approve requests. A guest and a connected app have no such duty.",
  "owner-lockout":
    "An owner must keep permanent control. Keep this Wire or grant another owner control first.",
  "no-approver": "No eligible approver can authorize this change.",
  "caller-proof": "Confirm with a passkey.",
  "invalid-expiry": "Choose an end time in the future.",
  paused: "Sharing is paused. You can still remove direct access.",
  stale: "This Wire changed. Check access again.",
};
export class InvalidShare extends Error {}
/** kitshn answered, so the same read again brings nothing else. A person reads this and decides. */
export class AccessAnswer extends Error {}

export async function reviewAccess(
  read: ReadAccess,
  viewer: string,
  target: Target,
  intent: Intent,
): Promise<Impact> {
  const { call, before } = intent;
  const data = await read({
    _passive: true,
    call: { op: call.name, input: call.input } as Extract<
      Parameters<ReadAccess>[0],
      { call: unknown }
    >["call"],
    ...(before && { expectedWire: before }),
  });
  if (data.caller !== viewer) throw Error("Sign-in changed. Reload the map.");
  if (data.kind === "blocked") {
    if (data.reason === "paused" || data.reason === "caller-proof") throw Error(reasons[data.reason]);
    throw new InvalidShare(reasons[data.reason]);
  }
  if (
    !("targets" in data) ||
    !data.impactId ||
    canonicalJson(data.previous) !== canonicalJson(before) ||
    canonicalJson(data.proposed) !== canonicalJson(call.name === "wire.set" ? call.input : null) ||
    !data.targets.some(
      (t) => t.target.targetKind === target.targetKind && t.target.targetId === target.targetId,
    )
  )
    throw Error("The Worker could not confirm this change. Check access again.");
  return data;
}

// Keep only this tab's exact, non-secret Wire request. Restored requests must pass a new passive review.
export function savedShares(key: string): PendingShare[] {
  try {
    const items: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    if (!Array.isArray(items)) return [];
    return items.filter(
      (item: PendingShare) =>
        item?.askId &&
        item.impactId &&
        item.requestId &&
        (item.call?.name === "wire.set" || item.call?.name === "wire.delete"),
    );
  } catch {
    return [];
  }
}
export function saveShares(key: string, items: PendingShare[]) {
  try {
    if (items.length) sessionStorage.setItem(key, JSON.stringify(items));
    else sessionStorage.removeItem(key);
  } catch {
    /* Keep the in-memory list available even when storage is disabled. */
  }
}

// Keep the authority's visible sources separate. A lost direct grant and an unchanged inherited one
// can have the same recipient, tier and operations. Recomputing from a partial map would lose the latter.
export function reviewDiff(graph: Graph, review: Impact): import("./impact.ts").TierDiff {
  const tiers: Record<Level, DiffChip[]> = { control: [], use: [], view: [] };
  const { current, resulting } = review.targets[0]!;
  type Grant = Lookup["grants"][number];
  const key = (g: Grant) => JSON.stringify([g.wireId, g.leafId]);
  const next = new Map(resulting.grants.map((g) => [key(g), g]));
  const add = (grant: Grant, tone: DiffChip["tone"]) => {
    const member = graph.members.get(grant.leafId);
    if (!member) return;
    const { who, level, ops, asks, needsPasskey, endsAt, on, wireId } = grant;
    const via = [
      grant.leafId !== who ? nameOf(graph, who) : null,
      grant.inherited ? titleOf(graph, on) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const wire = { ...on, id: wireId ?? "preview", who, level, ops, asks, needsPasskey, endsAt } as Wire;
    tiers[level].push({
      key: tone + key(grant),
      member: { ...member, name: nameOf(graph, member.id) },
      level,
      via: via || null,
      wire,
      was: null,
      top: false,
      count: 1,
      tone,
    });
  };
  for (const grant of current.grants) {
    const same = next.get(key(grant));
    if (same && canonicalJson(same) === canonicalJson(grant)) {
      add(grant, "same");
      next.delete(key(grant));
    } else add(grant, "lose");
  }
  for (const grant of next.values()) add(grant, "gain");
  return { total: 1, tiers };
}
