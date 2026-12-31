import {
  distinctName,
  type Refusal,
  refusalNames,
  refusalText,
  buildGraph,
  callerLeaves,
  inheritanceChain,
  isActive,
  isOwner,
  leavesOf,
  opPatternCovers,
  targetKey,
  type Target,
  type Graph,
  INITIAL_VERIFICATION_AGE_MS,
  externalProjection,
  firstAsked,
  normalizeWireRequirements,
  unseenApprover,
  type MemberId,
  type PolicyWire,
  type Wire,
  type WireRequirement,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { visibleDescendants } from "../kernel/descendants.ts";
import { graphEntities, opensReads } from "../kernel/graph.ts";
import { shownMembers } from "../kernel/shown-members.ts";
import { holdsTopRoom, READ_MAP, visibleGraph } from "../kernel/state.ts";

type Snapshot = ReturnType<typeof identitySnapshot>;
export function policyInput(snapshot: Snapshot) {
  return { ...graphEntities(snapshot), wires: snapshot.wires.map(toPolicyWire) };
}

export function impactTargets(
  graph: Graph,
  targets: Target[],
  visible: Parameters<typeof visibleDescendants>[2],
) {
  const all = new Map(targets.map((t) => [targetKey(t), t]));
  const rooms = new Set(targets.filter((t) => t.targetKind === "room").map(targetKey));
  if (rooms.size)
    for (const child of visibleDescendants(graph, rooms, visible)) all.set(targetKey(child), child);
  return [...all.values()];
}

export function reviewGraphs(input: ReturnType<typeof policyInput>, defaultAgeMs: number) {
  const { wires: sources, ...entities } = input;
  const projection = externalProjection(input, defaultAgeMs);
  const details = new Map<
    Wire["id"],
    { requirements: ReturnType<typeof normalizeWireRequirements>; defaultAgeMs: number }
  >();
  const wires = sources.map((wire): Wire => {
    if (!("requirements" in wire)) return wire;
    const rows = normalizeWireRequirements(wire);
    details.set(wire.id, { requirements: rows, defaultAgeMs });
    const { requirements: _, ...scope } = wire;
    return {
      ...scope,
      asks: firstAsked(rows),
      needsPasskey: rows.some((r) => r.kind === "verification"),
    };
  });
  return { projection, display: buildGraph({ ...entities, wires }), wires, details };
}

// Passive reads carry no action proof. Conditional Wires describe reach but cannot
// confer whole-map access, control of a target, key visibility or route diagnostics. The one exception is the Wire of
// `opensReads`, as without combined approvals (`access/reads-without-proof`): each call still asks for its passkey.
/** `proved`: the shares that this login proved itself for, for a look at the one Room or card that they are about. */
export function policyMap(
  snapshot: Snapshot,
  member: MemberId,
  now: number,
  input = policyInput(snapshot),
  proved: ReadonlySet<Wire["id"]> = new Set(),
) {
  const { wires: sources, ...entities } = input;
  const { projection, display, wires, details } = reviewGraphs(input, snapshot.trust.defaultAgeMs);
  const opens = new Set(
    sources
      .filter(
        (wire) =>
          projection.unconditional(wire.id) ||
          proved.has(wire.id) ||
          opensReads(wire, normalizeWireRequirements(wire)),
      )
      .map(({ id }) => id),
  );
  const authority = buildGraph({ ...entities, wires: wires.filter(({ id }) => opens.has(id)) });
  const admin = holdsTopRoom(authority, member, READ_MAP, now);
  const approversOf = (id: Wire["id"]) =>
    (details.get(id)?.requirements ?? []).flatMap((row) => (row.kind === "approval" ? [row.memberId] : []));
  const seen = admin ? { ...entities, wires } : visibleGraph(display, member, now, authority, approversOf);
  const visible = { ...seen, members: shownMembers(authority, seen.members, member, now, display) };
  const ids = new Set(visible.wires.map((w) => w.id));
  // Offer review only. The request evaluates every condition and delegation.
  const leaves = [...callerLeaves(display, member)];
  const reviewTargets = { "wire.set": new Set<string>(), "wire.delete": new Set<string>() };
  for (const w of visible.wires) {
    if (w.level !== "control" || !isActive(w, now) || !leaves.some((id) => leavesOf(display, w.who).has(id)))
      continue;
    for (const [op, targets] of Object.entries(reviewTargets))
      if (w.ops === null || w.ops.some((pattern) => opPatternCovers(pattern, op))) targets.add(targetKey(w));
  }
  const canReview = (target: Target, op: keyof typeof reviewTargets) =>
    inheritanceChain(display, target).some((on) => reviewTargets[op].has(targetKey(on)));
  // member.set still uses the legacy graph reader. Do not offer enrollment
  // when any extended Wire or a changed inherited window would block it.
  const canEnroll =
    snapshot.trust.defaultAgeMs === INITIAL_VERIFICATION_AGE_MS &&
    !sources.some((wire) => "requirements" in wire) &&
    holdsTopRoom(authority, member, "member.set", now);
  // An owner may name everybody by their ID, also one whose share needs approvals.
  const names = new Set(visible.members.map(({ id }) => id));
  const hides = !admin && !isOwner(display, member, now);
  /** Nobody can save such rows: the review refuses an approver whom the person does not see. */
  const redacted = (rows: readonly WireRequirement[]) =>
    rows.map((row, n) =>
      hides && row.kind === "approval" && !names.has(row.memberId)
        ? { ...row, memberId: unseenApprover(n) }
        : row,
    );
  const conditions = (id: Wire["id"]) => {
    const all = ids.has(id) ? details.get(id) : undefined;
    return all ? { ...all, requirements: redacted(all.requirements) } : {};
  };
  return {
    canReview,
    canEdit: Object.values(reviewTargets).some((targets) => targets.size > 0),
    canEnroll,
    authority,
    conditions,
    projection,
    display,
    admin,
    visible,
    sources: sources
      .filter((w) => ids.has(w.id))
      .map((w) =>
        "requirements" in w
          ? ({ ...w, requirements: redacted(normalizeWireRequirements(w)) } as PolicyWire)
          : w,
      ),
  };
}
export type PolicyMap = ReturnType<typeof policyMap>;

/** Why something is refused, with the names of those whom this Member sees. */
export function explainTo(sql: SqlStorage, reader: MemberId, refusal: Refusal, now: number) {
  // Most reasons name nobody, and then nobody pays for the map.
  if (refusalNames(refusal).length === 0) return refusalText(refusal, () => null);
  const { visible } = policyMap(identitySnapshot(sql), reader, now);
  const seen = { members: new Map(visible.members.map((member) => [member.id, member])) };
  return refusalText(refusal, (id) => (seen.members.has(id) ? distinctName(seen, id) : null));
}
