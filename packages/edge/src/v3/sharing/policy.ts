import {
  asTarget,
  buildGraph,
  buildWirePolicy,
  canonicalJson,
  distinctAssignment,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  isRestrictedVerifier,
  isSelfReportedSet,
  normalizeWireRequirements,
  principalOf,
  supportsVerification,
  targetKey,
  type MemberId,
  type PolicyCall,
  type PolicyWire,
  type Target,
  type VerificationMethod,
  type WireRequirement,
} from "@kitshn/core";
import { toPolicyWire, type identitySnapshot } from "../db/identity-store.ts";
import { requireValid, type Sessions } from "../identity/session.ts";
import { fingerprint } from "../kernel/asks.ts";
import { visibleDescendants } from "../kernel/descendants.ts";
import { projectIdentity } from "../kernel/external-projection.ts";
import { cardTitle, toCard, toMember, toRoom } from "../kernel/graph.ts";
import { READ_MAP, onTopRoom } from "../kernel/state.ts";
import type { Kernel } from "../requests/adapter.ts";
import { methods } from "../requests/evidence.ts";
import type { Source, Operation } from "../requests/planning.ts";
import { uuid, type Proposal, type Pin } from "./proposal.ts";

type Snapshot = ReturnType<typeof identitySnapshot>;
export interface SharingHooks extends Pick<Kernel, "enabled" | "browser" | "stage"> {
  askKey: Uint8Array;
  extendedWrites(): boolean;
  /** Live enrollment and route capability, including identity generation and device revocations. */
  methods(leaf: MemberId): readonly VerificationMethod[];
  /** Only evidence usable for state.read on this exact login. */
  mapVerified(session: string): PolicyCall["verified"];
  /** Check issuer, key, predicate, subject, maximum lifetime and revocation against installed adapters. */
  allowed(
    pin: Pin,
    check?: { row: Extract<WireRequirement, { kind: "signed-check" }>; wire: PolicyWire },
  ): boolean;
  /** Further restrict the installed adapters to this operation and exact parameters. */
  providers: Source["providers"];
  /** Stage reconciler work, audit and revocation invalidations in this same transaction. */
  changed(before: Snapshot, after: Snapshot, viewer: MemberId): undefined;
}

export function current(s: Sessions, h: SharingHooks, snapshot: Snapshot) {
  const { cards, rooms, members, edges, wires, trust } = snapshot;
  const titles = new Map(cards.map((c) => [c.id, cardTitle(c)]));
  const input = {
    cards: cards.map(toCard),
    rooms: rooms.map(toRoom),
    members: members.map((m) => toMember(m, edges.get(m.id)?.map((e) => e.member_id) ?? [], titles)),
    wires: wires.map(toPolicyWire),
  };
  const settings = {
    defaultAgeMs: trust.defaultAgeMs,
    methods: (id: MemberId) =>
      h
        .methods(id)
        .filter((m) =>
          m.id === methods.access
            ? m.assurance === "access-session" && m.boundsConfirmed && s.auth.passkeyPolicyConfirmed()
            : m.assurance === "verified-time" &&
              (m.id === methods.native || (m.id === methods.browser && !!h.browser)),
        ),
  };
  const source: Source = {
    input,
    settings,
    providers: (row, locator) =>
      h
        .providers(row, locator)
        .filter(
          ({ leaf, revision, ...pin }) =>
            leaf !== EVERYONE_MEMBER_ID &&
            revision === trust.revision &&
            trust.providers.some((p) => canonicalJson(p) === canonicalJson(pin) && h.allowed(p) === true),
        ),
  };
  return { snapshot, source, policy: buildWirePolicy(input, settings) };
}
type State = ReturnType<typeof current>;

export function viewer(state: State, h: SharingHooks, member: MemberId, session: string, now: number) {
  const person = state.source.input.members.find((m) => m.id === member);
  requireValid(person?.kind === "leaf" && person.verifier === "person");
  const result = state.policy.evaluate(
    {
      caller: member,
      requirements: [onTopRoom(READ_MAP)],
      verified: h.mapVerified(session),
      answerVerified: () => false,
      signedCheck: () => "unavailable",
    },
    now,
  );
  requireValid(result.verdict === "run");
  const owners = state.policy.checkK105(now);
  return owners.ok && owners.owners.includes(member);
}

// A scope-only index for impact and recipient expansion. It never decides authority.
function audience(state: State) {
  const { input } = state.source;
  return buildGraph({
    ...input,
    wires: input.wires.map((w) => ({
      id: w.id,
      ...asTarget(w),
      level: w.level,
      ops: w.ops,
      who: w.who,
      endsAt: w.endsAt,
      asks: null,
      needsPasskey: normalizeWireRequirements(w).some((r) => r.kind === "verification"),
    })),
  });
}
function recipients(next: State, w: PolicyWire, h: SharingHooks) {
  const graph = audience(next);
  const eligible = (id: MemberId) => {
    const member = graph.members.get(id);
    requireValid(
      member &&
        !isSelfReportedSet(member) &&
        !(member.kind === "leaf" && isRestrictedVerifier(member.verifier)),
    );
    return [...graph.leavesOf.get(id)!];
  };
  const leaves = eligible(w.who);
  const approvals: MemberId[][] = [];
  const { settings } = next.source;
  for (const row of normalizeWireRequirements(w)) {
    switch (row.kind) {
      case "verification":
        requireValid(
          leaves.length &&
            leaves.every((id) => {
              const leaf = graph.members.get(id);
              return (
                leaf?.kind === "leaf" &&
                leaf.verifier === "person" &&
                settings.methods(id).some((m) => supportsVerification(row, m, settings.defaultAgeMs))
              );
            }),
        );
        break;
      case "approval":
        approvals.push(
          eligible(row.memberId)
            .filter((id) => id !== EVERYONE_MEMBER_ID)
            .map((id) => principalOf(graph, id).id),
        );
        break;
      case "signed-check":
        requireValid(
          row.issuers.every((id) =>
            next.snapshot.trust.providers.some(
              (p) =>
                p.id === id &&
                p.subject === row.subject &&
                p.predicate === row.predicate &&
                h.allowed(p, { row, wire: w }) === true,
            ),
          ),
        );
    }
  }
  requireValid(distinctAssignment(approvals));
  return leaves;
}
function routes(p: ReturnType<typeof projectIdentity>, target: Target, now: number) {
  if (target.targetKind !== "card") return {};
  const id = target.targetId,
    access = p.access(id, now, "off"),
    daemon = p.daemon(id, now, "off"),
    doors = p.doors(id, now, "off");
  const list = (entries: typeof access.allow) =>
    entries
      .map((e) => e.leafId + (e.needsPasskey ? " (MFA)" : ""))
      .sort()
      .join(", ") || "none";
  const site = daemon.activeSite ? p.siteLogins(id, now, "off") : null;
  return {
    Access: access.bypass ? "public" : list(access.allow),
    Machines:
      [
        ...(daemon.public ? ["public"] : []),
        ...daemon.rows.map((r) => r.leafId + " " + r.level + (r.needsPasskey ? " (MFA)" : "")),
      ]
        .sort()
        .join(", ") || "none",
    Doors: doors.openToAll
      ? "public"
      : doors.people
          .map((e) => e.leafId)
          .sort()
          .join(", ") || "none",
    ...(site
      ? { "Site login": list(site.plain?.allow ?? []), "Site MFA": list(site.passkey?.allow ?? []) }
      : {}),
  };
}
function effects(before: State, after: State, targets: Target[], affected: Set<string>, now: number) {
  const result: string[] = [];
  const graphs = [audience(before), audience(after)] as const;
  const projections = [projectIdentity(before.snapshot), projectIdentity(after.snapshot)] as const;
  const rooms = new Set(targets.filter((t) => t.targetKind === "room").map(targetKey));
  const all = new Map(
    [...targets, ...visibleDescendants(graphs[0], rooms, null)].map((t) => [targetKey(t), t]),
  );
  for (const [key, target] of all) {
    const [prior, next] = graphs.map((graph) => effectiveAudience(graph, target, now).grants);
    const people = new Set(
      [...prior!, ...next!].filter((g) => affected.has(g.source.wireId)).map((g) => g.leafId),
    );
    for (const id of people) {
      const paths = (grants: typeof prior) =>
        grants!
          .filter((g) => g.leafId === id)
          .map((g) => g.source.wireId + " (" + g.level + ")")
          .sort()
          .join(", ") || "none";
      result.push(
        key +
          " · " +
          (id === EVERYONE_MEMBER_ID ? "Public" : id) +
          " · access paths " +
          paths(prior) +
          " → " +
          paths(next),
      );
    }
    const a = routes(projections[0], target, now),
      b = routes(projections[1], target, now);
    for (const [name, value] of Object.entries(b))
      if (a[name as keyof typeof a] !== value)
        result.push(key + " · " + name + " · " + a[name as keyof typeof a] + " → " + value);
  }
  for (const [id, reason] of projections[1].omitted)
    if (affected.has(id)) result.push(id + " · external routes omit this grant (" + reason + ")");
  return result;
}

export function prepare(
  s: Sessions,
  h: SharingHooks,
  before: State,
  p: Proposal,
  session: string,
  now: number,
  reviewOwner = session,
) {
  const snapshot = before.snapshot;
  requireValid(p.revision === snapshot.revision);
  const owner = viewer(before, h, p.viewer, session, now);
  const change = p.wires?.[0];
  const old = before.source.input.wires.find((w) => w.id === change?.id);
  const wire = change && !("delete" in change) ? toPolicyWire(change) : null;
  const op = wire ? "wire.set" : change ? "wire.delete" : "identity.trust";
  const targets = new Map<string, Target>();
  const affected = new Set<string>();
  const labels: string[] = [];
  const add = (w: PolicyWire) => {
    targets.set(targetKey(w), asTarget(w));
    affected.add(w.id);
  };
  if (p.trust) {
    requireValid(owner && p.trust.providers.every((pin) => h.allowed(pin) === true));
    const { revision: _, ...prior } = snapshot.trust;
    requireValid(canonicalJson(prior) !== canonicalJson(p.trust));
    labels.push(
      "Verification default " + prior.defaultAgeMs + " → " + p.trust.defaultAgeMs + " ms",
      "Replace trust and invalidate evidence and outstanding reviews bound to the old trust version.",
    );
    for (const pin of [...prior.providers, ...p.trust.providers]) {
      const was = prior.providers.includes(pin);
      if (
        !(was ? p.trust.providers : prior.providers).some(
          (other) => canonicalJson(other) === canonicalJson(pin),
        )
      )
        labels.push(
          (was ? "Remove " : "Trust ") +
            pin.id +
            " · " +
            pin.issuer +
            " · " +
            pin.predicate +
            " · " +
            pin.subject,
        );
    }
    for (const w of before.source.input.wires)
      if (
        normalizeWireRequirements(w).some(
          (r) => r.kind === "signed-check" || (r.kind === "verification" && r.maxAgeMs === null),
        )
      )
        add(w);
  } else {
    requireValid(change && (old || (wire && uuid(wire.id))));
    if (old) {
      add(old);
      const holder = before.source.input.members.find((m) => m.id === old.who);
      requireValid(!(holder?.kind === "leaf" && isRestrictedVerifier(holder.verifier)));
      labels.push("Remove " + describe(old));
    }
    if (wire) {
      requireValid(wire.endsAt === null || wire.endsAt > now);
      const { id: _, ...scope } = wire;
      requireValid(
        !before.source.input.wires.some(
          ({ id: __, ...other }) => canonicalJson(scope) === canonicalJson(other),
        ),
      );
      add(wire);
      labels.push("Grant " + describe(wire));
    }
  }
  const remaining = snapshot.wires.filter((w) => w.id !== change?.id);
  const after = current(s, h, {
    ...snapshot,
    wires: change && !("delete" in change) ? [...remaining, change] : remaining,
    trust: { ...snapshot.trust, ...p.trust },
  });
  const leaves = wire ? recipients(after, wire, h) : [];
  const owners = after.policy.checkK105(now);
  requireValid(owners.ok);
  labels.push(
    ...effects(before, after, [...targets.values()], affected, now),
    "Viable owners · " + owners.owners.join(", "),
  );
  const requirements = p.trust
    ? [{ ...onTopRoom(op), op: null }]
    : [...targets.values()].map((t) => ({ ...t, level: "control" as const, op }));
  const target = p.trust ? "Installation trust" : requirements.map(targetKey).join(", ");
  const operation: Operation = {
    spec: {
      op,
      text: op + " · " + target,
      effects: labels,
      requirements,
      pending: [],
      usedAt: null,
      answer: null,
      intent: null,
      requestedDuration: "once",
      oneUse: true,
    },
    target,
    completion: "retry",
    floors: p.trust
      ? [{ kind: "verification", methods: [methods.native, methods.browser], maxAgeMs: 0 }]
      : [],
    ...(wire ? { requestedWire: wire } : {}),
    revision: fingerprint(reviewOwner, [
      snapshot.trust.revision,
      s.auth.trustVersion(),
      labels,
      leaves.map((id) => [id, after.source.settings.methods(id)]),
    ]),
  };
  return { operation, after };
}
function describe(w: PolicyWire) {
  return (
    w.level +
    " on " +
    targetKey(w) +
    " for " +
    w.who +
    " · " +
    (w.ops?.join(", ") ?? "all operations") +
    " · " +
    (w.endsAt === null ? "permanent" : "until " + new Date(w.endsAt).toISOString()) +
    " · " +
    (normalizeWireRequirements(w)
      .map((row: WireRequirement) => canonicalJson(row))
      .join(" + ") || "no extra requirements")
  );
}
