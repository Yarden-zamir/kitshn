// Evaluate a single decoded Wire call on a fresh authority snapshot. No dispatch, approval lookup or writes.
import {
  type PlainWireSet,
  EVERYONE_MEMBER_ID,
  PRIVATE_ROOM_ID,
  UNSEEN_APPROVER,
  UNSEEN_RECIPIENT,
  GraphError,
  INITIAL_VERIFICATION_AGE_MS,
  asTarget,
  atLeast,
  buildGraph,
  canUsePasskey,
  canonicalJson,
  checkK105,
  compileAccess,
  daemonGrants,
  effectiveAudience,
  evaluateAnswer,
  holdsGrant,
  isActive,
  isSelfReportedSet,
  signedInWireProblem,
  kernelRequirements,
  leavesOf,
  receivesWire,
  targetKey,
  type Graph,
  type KernelCall,
  type PauseMode,
  type Target,
  type Wire,
  type WireId,
  askedMember,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { activeConfigOf, queryLevel, readScope, rulesOf, siteLogins } from "@kitshn/core/active-site";
import type { Ask } from "../db/store.ts";
import { fingerprint, decodeSpec, namesOn, plainWire, storedWire } from "./asks.ts";
import { shareLines } from "../sharing/share-text.ts";
import type { PolicyMap } from "../sharing/map.ts";
import { impactTargets } from "../sharing/review-graphs.ts";
import { pickApprover, type Caller } from "./op.ts";
import { guestApproverProblem } from "./suggest.ts";
import { shownGraph } from "./shown-members.ts";
import { READ_MAP, holdsTopRoom, visibleGraph } from "./state.ts";

export type WireCall =
  Extract<KernelCall, { op: "wire.delete" }> | { readonly op: "wire.set"; readonly input: PlainWireSet };
export interface WirePreviewContext extends Pick<
  Caller,
  "memberId" | "passkey" | "preview" | "plugin" | "siteButton"
> {
  pauseMode: PauseMode;
  now: number;
  /** From callerAsks. Ordinary Asks may lack an exact requestedWire. */
  pending?: readonly Pick<Ask, "caller" | "state" | "expiresAt" | "spec" | "id">[];
  expectedWire?: Wire;
}

function decision(
  graph: Graph,
  call: WireCall,
  { memberId: caller, passkey, pauseMode, now }: WirePreviewContext,
) {
  if (pauseMode !== "off" && call.op === "wire.set") return "paused";
  const requirements = kernelRequirements(graph, call);
  const verdict = evaluateRule(graph, { caller, passkey, requirements }, now);
  if (verdict.verdict === "refuse")
    return verdict.reason === "missing" && verdict.passkeyHelps ? "caller-proof" : "missing-access";
  const proposal =
    call.op === "wire.set" && !holdsGrant(graph, caller, passkey, call.input, now) ? call.input : undefined;
  if (proposal && (proposal.wireId !== null || verdict.verdict === "run"))
    return !passkey && holdsGrant(graph, caller, true, proposal, now) ? "caller-proof" : "above-caller";
  if (verdict.verdict === "run") return { kind: "direct" } as const;
  if (pauseMode !== "off") return "paused";
  const approverId = pickApprover(verdict.pending);
  if (approverId === null) return "no-approver";
  const candidates = leavesOf(graph, approverId);
  const eligible = candidates.has(EVERYONE_MEMBER_ID) ? graph.members.keys() : candidates;
  let approverNeedsPasskey = false;
  for (const approver of eligible) {
    const leaf = graph.members.get(approver);
    if (approver === EVERYONE_MEMBER_ID || leaf?.kind !== "leaf") continue;
    const canAnswer = (proved: boolean) =>
      evaluateAnswer(
        graph,
        {
          approver,
          passkey: proved,
          grant: null,
          ask: { caller, passkey, approverId, requirements, requestedWire: proposal },
        },
        now,
      ).verdict === "run";
    if (canAnswer(false))
      return { kind: "approval", approverId, oneUse: !!proposal, approverNeedsPasskey: false } as const;
    if (canUsePasskey(leaf.verifier) && canAnswer(true)) approverNeedsPasskey = true;
  }
  if (!approverNeedsPasskey) return "no-approver";
  return { kind: "approval", approverId, oneUse: !!proposal, approverNeedsPasskey } as const;
}

// Only the whole-map view can attest to Site policy. Never serialize allow entries, config or external IDs.
function sitePolicy(
  graph: Graph,
  target: Target,
  { now, pauseMode }: WirePreviewContext,
  projection?: PolicyMap["projection"],
) {
  if (target.targetKind !== "card") return null;
  const id = target.targetId;
  const config = activeConfigOf(graph.cards.get(id));
  const grants = projection ? projection.daemon(id, now, pauseMode) : daemonGrants(graph, id, now, pauseMode);
  if (!config || !grants.activeSite) return null;
  const access = projection
    ? projection.access(id, now, pauseMode)
    : compileAccess(graph, id, now, pauseMode);
  const login = projection ? projection.siteLogins(id, now, pauseMode) : siteLogins(graph, id, access, now);
  const anonymous = { level: grants.activeSite.everyoneLevel, principalId: null };
  return {
    public: access.bypass,
    ...(access.anyLogin || login.plain?.anyLogin ? { anyLogin: true as const } : {}),
    plainLogin: [...new Set(login.plain?.allow.map((entry) => entry.leafId))],
    passkeyLogin: [...new Set(login.passkey?.allow.map((entry) => entry.leafId))],
    queries: Object.entries(config.queries ?? {}).map(([name, query]) => {
      const level = queryLevel(query);
      return {
        name,
        level,
        publicRead: access.bypass && anonymous.level !== null && atLeast(anonymous.level, level),
      };
    }),
    collections: Object.entries(config.collections ?? {}).map(([name, collection]) => {
      const rules = rulesOf(collection);
      return { name, rules, publicRead: access.bypass && readScope(rules.read, anonymous) === "all" };
    }),
  };
}

/** Both sides of a preview and the current card use the original viewer's visibility. */
export function accessAudience(
  snapshot: Graph,
  target: Target,
  context: WirePreviewContext,
  full: boolean,
  wires: ReadonlySet<WireId>,
  change?: { id: WireId; oldId: WireId | null },
  map?: PolicyMap,
) {
  const { now, memberId } = context;
  return {
    grants: effectiveAudience(snapshot, target, now).grants.flatMap((grant) => {
      const { source, leafId, level, ops, asks, self, endsAt, needsPasskey } = grant;
      const proposed = change !== undefined && source.wireId === change.id;
      if (!proposed && !wires.has(source.wireId)) return [];
      // Visibility of a set and a leaf separately does not establish a visible membership path.
      if (!full && leafId !== source.who && leafId !== memberId) return [];
      return [
        {
          ...map?.conditions(source.wireId),
          leafId,
          level,
          ops,
          asks,
          ...(self === false && { self }),
          endsAt,
          needsPasskey,
          who: source.who,
          on: source.on,
          wireId: proposed ? change.oldId : source.wireId,
          inherited: targetKey(source.on) !== targetKey(target),
        },
      ];
    }),
    site: full ? sitePolicy(snapshot, target, context, map?.projection) : null,
  };
}

const blocked = <R extends string>(reason: R) => ({ kind: "blocked", reason }) as const;
const unavailable = { kind: "unavailable" } as const;

export function previewWire(graph: Graph, call: WireCall, context: WirePreviewContext) {
  const { memberId, now, expectedWire } = context;
  // A plugin, Site button or PR identity has additional non-graph restrictions.
  if (context.preview || context.plugin !== null || context.siteButton !== undefined) return unavailable;
  const caller = graph.members.get(memberId);
  if (caller?.kind !== "leaf" || memberId === EVERYONE_MEMBER_ID) return unavailable;
  const full = holdsTopRoom(graph, memberId, READ_MAP, now);
  const visible = full ? null : visibleGraph(graph, memberId, now);
  const members = new Set(visible?.members.map((m) => m.id) ?? graph.members.keys());
  const wires = new Set(visible?.wires.map((w) => w.id) ?? graph.wires.keys());
  const oldId = call.input.wireId;
  if (oldId !== null && !wires.has(oldId)) return full && expectedWire ? blocked("stale") : unavailable;
  const old = oldId === null ? undefined : graph.wires.get(oldId);
  const next = call.op === "wire.set" ? call.input : undefined;
  // One answer for a hidden Member and for one that does not exist. Only the operation itself tells them apart.
  const approves = next ? askedMember(next.asks) : null;
  const unseen = next ? [next.who, approves].filter((id) => id !== null && !members.has(id)) : [];
  if (next) {
    const targets =
      next.targetKind === "room"
        ? (visible?.rooms ?? graph.rooms.values())
        : (visible?.cards ?? graph.cards.values());
    if (![...targets].some((t) => t.id === next.targetId)) return unavailable;
    const known = { ...graph, members: new Map([...graph.members].filter(([id]) => !unseen.includes(id))) };
    if (
      (next.targetKind === "room" && next.targetId === PRIVATE_ROOM_ID) ||
      [next.who, approves].some((id) => id !== null && isSelfReportedSet(known.members.get(id))) ||
      signedInWireProblem(graph, next) !== null
    )
      return blocked("invalid-wire");
    if (guestApproverProblem(known, next.asks) !== null) return blocked("invalid-approver");
    if (!isActive(next, now) || (next.endsAt !== null && !Number.isFinite(new Date(next.endsAt).getTime())))
      return blocked("invalid-expiry");
  }
  if (expectedWire && (!old || canonicalJson(expectedWire) !== canonicalJson(old))) return blocked("stale");
  const gate = decision(graph, call, context);
  let route;
  if (gate === "caller-proof") {
    if (!canUsePasskey(caller.verifier)) return blocked("missing-access");
    const proved = decision(graph, call, { ...context, passkey: true });
    if (typeof proved === "string") return blocked(proved);
    route = { kind: "caller-proof", afterProof: proved } as const;
  } else if (typeof gate === "string") return blocked(gate);
  else route = gate;

  // A synthetic id never leaves this calculation, including when another Wire uses the preferred id.
  let id = oldId ?? ("preview" as WireId);
  while (oldId === null && graph.wires.has(id)) id = (id + "_") as WireId;
  const updated = [...graph.wires.values()].filter((w) => w.id !== oldId);
  if (next && !unseen.length) {
    const { wireId: _, ...fields } = next;
    updated.push({ ...fields, id });
  }
  let after: Graph;
  try {
    after = buildGraph({
      rooms: [...graph.rooms.values()],
      cards: [...graph.cards.values()],
      members: [...graph.members.values()],
      wires: updated,
    });
  } catch (error) {
    if (error instanceof GraphError) return blocked("invalid-wire");
    throw error;
  }
  if (!checkK105(after, now).ok) return blocked("owner-lockout");

  const audience = (snapshot: Graph, target: Target) =>
    accessAudience(snapshot, target, context, full, wires, snapshot === after ? { id, oldId } : undefined);
  const targets = kernelRequirements(graph, call).map(asTarget);
  const changes = impactTargets(graph, targets, visible).map((target) => ({
    target,
    current: audience(graph, target),
    resulting: audience(after, target),
  }));
  const shown = shownGraph(graph, memberId, now);
  const recipient = next && graph.members.get(next.who);
  // What is in a group, somebody who sees only a part does not read. A program never proves a passkey.
  const says =
    !unseen.length &&
    (!recipient || (recipient.kind === "leaf" ? receivesWire(next, recipient.verifier) : full));
  const effects = !says
    ? []
    : shareLines(old && storedWire(graph, old), next && plainWire(next), {
        graph: shown,
        names: namesOn(shown, shown),
        ageMs: INITIAL_VERIFICATION_AGE_MS,
        sees: ({ targetId }) => full || visible!.cards.some(({ id }) => id === targetId),
      }).flatMap(({ kind, text }) => (kind === "detail" ? [] : [text]));
  if (next && unseen.includes(next.who)) effects.push(UNSEEN_RECIPIENT);
  if (next && unseen.includes(approves)) effects.push(UNSEEN_APPROVER);
  const pendingProposals = next
    ? context.pending?.flatMap((row) => {
        if (row.caller !== memberId || row.state !== "pending" || row.expiresAt <= now) return [];
        const request = decodeSpec(row.spec).requestedWire;
        return request && canonicalJson(request) === canonicalJson(next) ? [row.id] : [];
      })
    : undefined;
  return {
    ...route,
    caller: memberId,
    partial: !full,
    previous: old ?? null,
    proposed: next ?? null,
    effects,
    pendingProposals: pendingProposals ?? null,
    targets: changes,
    // Exclude hidden membership and Ask state. Proof changes the route, not the impact.
    impactId: fingerprint("sharing-v1", { full, changes, next: next ?? null, old: old ?? null }),
  };
}
