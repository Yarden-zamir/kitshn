import {
  ACCESS_WINDOW_MS,
  asTarget,
  type Graph,
  buildWirePolicy,
  canonicalJson,
  checkK105,
  COMBINED_LIMIT,
  describeOperations,
  describeRequirements,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  isRestrictedVerifier,
  isGuest,
  isSelfReportedSet,
  newStarts,
  KERNEL_SETS,
  SIGNED_IN_LINE,
  signedInWireProblem,
  distinctName,
  normalizeWireRequirements,
  ordinaryConditions,
  supportsVerification,
  targetKey,
  wireLimit,
  type MemberId,
  type PolicyWire,
  type Target,
  type VerificationMethod,
  type WireRequirement,
  line,
  type AskLine,
} from "@kitshn/core";
import { toPolicyWire, type identitySnapshot } from "../db/identity-store.ts";
import { allow, Refused, wellFormed, type Sessions } from "../identity/session.ts";
import { askNames } from "../kernel/ask-names.ts";
import { classified, fingerprint } from "../kernel/asks.ts";
import { answerable, type Approval } from "../kernel/changes.ts";
import { ordinaryGraph } from "../kernel/graph.ts";
import { onTopRoom } from "../kernel/state.ts";
import type { Kernel } from "../requests/adapter.ts";
import { methods } from "../requests/evidence.ts";
import type { Source, Operation } from "../requests/planning.ts";
import { impactTargets, policyInput, policyMap, reviewGraphs, type PolicyMap } from "./map.ts";
import { uuid, type Proposal, type Pin } from "./proposal.ts";

type Snapshot = ReturnType<typeof identitySnapshot>;
export interface SharingHooks extends Pick<Kernel, "enabled" | "browser" | "stage"> {
  askKey: Uint8Array;
  extendedWrites(): boolean;
  /** Live enrollment and route capability, including identity generation and device revocations. */
  methods(leaf: MemberId): readonly VerificationMethod[];
  /** Check issuer, key, predicate, subject, maximum lifetime and revocation against installed adapters. */
  allowed(
    pin: Pin,
    check?: { row: Extract<WireRequirement, { kind: "signed-check" }>; wire: PolicyWire },
  ): boolean;
  /** false: no adapter can answer a signed check here, so clients offer none. */
  readonly signedChecks?: boolean;
  /** Further restrict the installed adapters to this operation and exact parameters. */
  providers: Source["providers"];
  /** Stage reconciler work, audit and revocation invalidations in this same transaction. */
  changed(before: Snapshot, after: Snapshot, viewer: MemberId): undefined;
}

export function current(s: Sessions, h: SharingHooks, snapshot: Snapshot) {
  const { trust } = snapshot;
  const input = policyInput(snapshot);
  const settings = {
    defaultAgeMs: trust.defaultAgeMs,
    methods: (id: MemberId) =>
      h
        .methods(id)
        .filter((m) =>
          m.id === methods.access
            ? m.assurance === "access-session" && m.boundsConfirmed && s.canPlanPasskey()
            : m.assurance === "verified-time" &&
              (m.id === methods.native || (m.id === methods.browser && !!h.browser)),
        ),
  };
  const source = {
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
  } satisfies Source;
  return {
    snapshot,
    source,
    checkK105: (now: number) => buildWirePolicy(input, settings).checkK105(now),
  };
}
type State = ReturnType<typeof current>;

export function viewer(state: State, member: MemberId, now: number) {
  const person = state.source.input.members.find((m) => m.id === member);
  wellFormed(person?.kind === "leaf" && person.verifier === "person");
  const owners = state.checkK105(now);
  return owners.ok && owners.owners.includes(member);
}

function recipients(next: State, graph: Graph, w: PolicyWire, h: SharingHooks) {
  const eligible = (id: MemberId, reason: "cannot-hold" | "cannot-approve") => {
    const member = graph.members.get(id);
    allow(
      member &&
        !isSelfReportedSet(member) &&
        !(member.kind === "leaf" && isRestrictedVerifier(member.verifier)),
      { reason, who: id },
    );
    return [...graph.leavesOf.get(id)!];
  };
  const { requirements: _, ...scope } = w;
  const conditions = normalizeWireRequirements(w);
  const problem = signedInWireProblem(graph, { ...scope, asks: null, needsPasskey: conditions.length > 0 });
  allow(problem === null, { reason: "not-for-sign-in", problem: problem! });
  const leaves = eligible(w.who, "cannot-hold");
  const approvals: Approval[] = [];
  const { settings } = next.source;
  for (const row of conditions) {
    switch (row.kind) {
      case "verification":
        allow(leaves.length, { reason: "not-a-person", who: w.who });
        for (const who of leaves) {
          const leaf = graph.members.get(who);
          allow(leaf?.kind === "leaf" && leaf.verifier === "person", { reason: "not-a-person", who });
          allow(
            settings.methods(who).some((m) => supportsVerification(row, m, settings.defaultAgeMs)),
            {
              reason: "cannot-verify",
              who,
              devices: [
                ...(row.methods.includes(methods.native) ? (["trusted device"] as const) : []),
                ...(row.methods.includes(methods.browser) && h.browser ? (["browser passkey"] as const) : []),
              ],
              passkey: settings.methods(who).some((m) => m.id === methods.access)
                ? {
                    allow: !row.methods.includes(methods.access),
                    longer: (row.maxAgeMs ?? settings.defaultAgeMs) < ACCESS_WINDOW_MS,
                  }
                : null,
            },
          );
        }
        break;
      case "approval":
        eligible(row.memberId, "cannot-approve");
        allow(row.memberId !== KERNEL_SETS.signedIn.id && !isGuest(graph.members.get(row.memberId)), {
          reason: "cannot-approve",
          who: row.memberId,
        });
        approvals.push(row);
        break;
      case "signed-check":
        allow(
          row.issuers.every((id) =>
            next.snapshot.trust.providers.some(
              (p) =>
                p.id === id &&
                p.subject === row.subject &&
                p.predicate === row.predicate &&
                h.allowed(p, { row, wire: w }) === true,
            ),
          ),
          { reason: "no-issuer", predicate: row.predicate },
        );
    }
  }
  if (!answerable(graph, leaves, approvals)) {
    // The choice alone can stand in the way, and then the advice is another one.
    const anyway = answerable(
      graph,
      leaves,
      approvals.map((row) => ({ ...row, self: true })),
    );
    const theirs = approvals.filter(({ self }) => !anyway || !self);
    throw new Refused({
      reason: anyway ? "only-they-can-approve" : "nobody-can-approve",
      approvers: theirs.map(({ memberId }) => memberId),
    });
  }
  return leaves;
}
const list = (items: string[]) => items.sort().join(", ") || "none";
function routes(p: PolicyMap["projection"], target: Target, now: number) {
  if (target.targetKind !== "card") return {};
  const id = target.targetId,
    access = p.access(id, now, "off"),
    daemon = p.daemon(id, now, "off"),
    doors = p.doors(id, now, "off");
  const allow = (entries: typeof access.allow) =>
    list(entries.map((e) => e.leafId + (e.needsPasskey ? " (MFA)" : "")));
  const site = daemon.activeSite ? p.siteLogins(id, now, "off") : null;
  return {
    Access: access.bypass ? "public" : access.anyLogin ? "anyone who signs in" : allow(access.allow),
    Machines: list([
      ...(daemon.public ? ["public"] : []),
      ...daemon.rows.map((r) => r.leafId + " " + r.level + (r.needsPasskey ? " (MFA)" : "")),
    ]),
    Doors: doors.openToAll ? "public" : list(doors.people.map((e) => e.leafId)),
    ...(site
      ? {
          "Site login": site.plain?.anyLogin ? "anyone who signs in" : allow(site.plain?.allow ?? []),
          "Site MFA": allow(site.passkey?.allow ?? []),
        }
      : {}),
  };
}
type ReviewGraphs = Pick<PolicyMap, "display" | "projection">;
function effects(
  before: ReviewGraphs,
  after: ReviewGraphs,
  targets: Target[],
  affected: Set<string>,
  now: number,
) {
  const result: AskLine[] = [];
  for (const target of impactTargets(before.display, targets, null)) {
    const key = targetKey(target);
    const prior = effectiveAudience(before.display, target, now).grants;
    const next = effectiveAudience(after.display, target, now).grants;
    const people = new Set(
      [...prior, ...next].filter((g) => affected.has(g.source.wireId)).map((g) => g.leafId),
    );
    for (const id of people) {
      const paths = (grants: typeof prior) =>
        list(grants.filter((g) => g.leafId === id).map((g) => g.source.wireId + " (" + g.level + ")"));
      const person = id === EVERYONE_MEMBER_ID ? "Public" : id;
      const opens =
        id === EVERYONE_MEMBER_ID && next.some((g) => g.leafId === id) && !prior.some((g) => g.leafId === id);
      result.push(
        line[opens ? "open" : "change"](`${key} · ${person} · access paths ${paths(prior)} → ${paths(next)}`),
      );
    }
    const a = routes(before.projection, target, now),
      b = routes(after.projection, target, now);
    for (const [name, value] of Object.entries(b))
      if (a[name as keyof typeof a] !== value)
        result.push(line.change(key + " · " + name + " · " + a[name as keyof typeof a] + " → " + value));
  }
  for (const [id, reason] of after.projection.omitted)
    if (affected.has(id))
      result.push(line.change(id + " · external routes omit this grant (" + reason + ")"));
  return result;
}

export function prepare(
  s: Sessions,
  h: SharingHooks,
  before: State,
  p: Proposal,
  now: number,
  reviewOwner: string,
) {
  const {
    snapshot,
    source: { input },
  } = before;
  allow(p.revision === snapshot.revision, { reason: "changed" });
  const owner = viewer(before, p.viewer, now);
  const map = policyMap(snapshot, p.viewer, now, input);
  const change = p.wires?.[0];
  const old = input.wires.find((w) => w.id === change?.id);
  const wire = change && !("delete" in change) ? toPolicyWire(change) : null;
  const op = wire ? "wire.set" : change ? "wire.delete" : "identity.trust";
  const targets = new Map<string, Target>();
  const affected = new Set<string>();
  const lines: AskLine[] = [];
  const say = (...texts: string[]) => lines.push(...texts.map(line.change));
  const add = (w: PolicyWire) => {
    targets.set(targetKey(w), asTarget(w));
    affected.add(w.id);
  };
  let trust = snapshot.trust;
  // A member that the viewer cannot see keeps its id.
  const seen = { members: new Map(map.visible.members.map((m) => [m.id, m])) };
  const name = (id: MemberId) => distinctName(seen, id);
  if (p.trust) {
    allow(owner, { reason: "owners-only" });
    const { revision: _, ...prior } = snapshot.trust;
    // A redacted Settings form edits only the default. Neither echo nor replace
    // hidden pins. The write must consume this prepared trust, never the form.
    if (map.admin)
      for (const pin of p.trust.providers)
        allow(h.allowed(pin) === true, { reason: "no-issuer", predicate: pin.predicate });
    else allow(p.trust.providers.length === 0, { reason: "hidden" });
    const providers = map.admin ? p.trust.providers : prior.providers;
    trust = { ...snapshot.trust, defaultAgeMs: p.trust.defaultAgeMs, providers };
    allow(
      prior.defaultAgeMs !== trust.defaultAgeMs ||
        canonicalJson(prior.providers) !== canonicalJson(providers),
      { reason: "nothing-changed" },
    );
    say(
      "Verification default " + prior.defaultAgeMs + " → " + p.trust.defaultAgeMs + " ms",
      map.admin
        ? "Replace trust and invalidate evidence and outstanding reviews bound to the old trust version."
        : "Keep trusted providers unchanged. Invalidate evidence and outstanding reviews bound to the old trust version.",
    );
    for (const pin of [...prior.providers, ...providers]) {
      const was = prior.providers.includes(pin);
      if (!(was ? providers : prior.providers).some((other) => canonicalJson(other) === canonicalJson(pin)))
        say([(was ? "Remove " : "Trust ") + pin.id, pin.issuer, pin.predicate, pin.subject].join(" · "));
    }
    // Only the rows that name no window follow the default, as a plain passkey share does.
    if (ordinaryConditions({ asks: null, needsPasskey: true }, trust.defaultAgeMs) === null)
      say(
        "This default is too short for a passkey login. It limits each share that follows it. " +
          COMBINED_LIMIT,
      );
    for (const w of input.wires)
      if (
        normalizeWireRequirements(w).some(
          (r) => r.kind === "signed-check" || (r.kind === "verification" && r.maxAgeMs === null),
        )
      )
        add(w);
  } else {
    allow(change && (old || (wire && uuid(wire.id))), { reason: "share-gone" });
    if (old) {
      // The same answer as for a share that does not exist, so it confirms nothing.
      allow(
        map.sources.some((source) => source.id === old.id),
        { reason: "share-gone" },
      );
      add(old);
      const holder = input.members.find((m) => m.id === old.who);
      if (holder?.kind === "leaf" && isRestrictedVerifier(holder.verifier)) {
        allow(!wire, { reason: "removal-only", who: old.who });
        if (!snapshot.wires.some((w) => w.who === old.who && w.id !== old.id))
          lines.push(line.final("Revoke the remaining " + holder.verifier + " credential for " + old.who));
      }
      say("Remove " + describe(old, trust.defaultAgeMs, name));
    }
    if (wire) {
      allow(wire.endsAt === null || wire.endsAt > now, { reason: "end-passed" });
      if (!map.admin) {
        // A gated owner may address a known leaf by exact ID without a passive directory.
        const visibleLeaf = (id: MemberId) =>
          map.visible.members.some((m) => m.id === id && m.kind === "leaf") ||
          (owner && input.members.some((m) => m.id === id && m.kind === "leaf" && m.verifier === "person"));
        allow(visibleLeaf(wire.who), { reason: "recipient-not-visible" });
        for (const row of normalizeWireRequirements(wire)) {
          if (row.kind === "approval") allow(visibleLeaf(row.memberId), { reason: "approver-not-visible" });
          if (row.kind === "signed-check") allow(owner, { reason: "owners-only" });
        }
      }
      const known = new Set(input.members.map((member) => member.id));
      const approvers = normalizeWireRequirements(wire).flatMap((row) =>
        row.kind === "approval" ? [row.memberId] : [],
      );
      allow(
        [wire.who, ...approvers].every((id) => known.has(id)),
        { reason: "member-gone" },
      );
      // The same answer for a hidden target, so it confirms nothing. An owner may name any target.
      const entities = owner ? input : map.visible;
      const targets = wire.targetKind === "card" ? entities.cards : entities.rooms;
      allow(
        targets.some(({ id }) => id === wire.targetId),
        { reason: "target-gone" },
      );
      const { id: _, ...scope } = wire;
      const same = input.wires.find(({ id: __, ...other }) => canonicalJson(scope) === canonicalJson(other));
      // A share that the person cannot see stays unnamed.
      allow(!same, { reason: map.sources.some(({ id }) => id === same?.id) ? "already-shared" : "hidden" });
      add(wire);
      say("Grant " + describe(wire, trust.defaultAgeMs, name));
      const limit = wireLimit(wire, trust.defaultAgeMs);
      if (limit !== null) say(limit);
    }
  }
  const remaining = snapshot.wires.filter((w) => w.id !== change?.id);
  const after = current(s, h, {
    ...snapshot,
    wires: change && !("delete" in change) ? [...remaining, change] : remaining,
    trust,
  });
  const proposed = reviewGraphs(after.source.input, trust.defaultAgeMs);
  const leaves = wire ? recipients(after, proposed.display, wire, h) : [];
  const owners = after.checkK105(now);
  allow(owners.ok, { reason: "last-owner" });
  // Pause, recovery and turning identity off run on the ordinary rules, which skip combined requirements.
  allow(checkK105(ordinaryGraph(after.snapshot, trust.defaultAgeMs), now).ok, { reason: "last-plain-owner" });
  // Bind hidden impact too. Only whole-map readers see unrelated access paths,
  // expanded members, external audiences and the owner list in review.
  const impact = effects(map, proposed, [...targets.values()], affected, now);
  if (wire && leaves.includes(EVERYONE_MEMBER_ID) && normalizeWireRequirements(wire).length === 0)
    lines.push(line.open("This Wire includes Everyone. Anyone on the internet receives this access."));
  if (wire?.who === KERNEL_SETS.signedIn.id) lines.push(SIGNED_IN_LINE);
  // Only the person who sends this reads it: whoever needs an approver cannot give access without any requirement.
  if (wire && normalizeWireRequirements(wire).length === 0 && wire.ops === null) {
    const names = askNames(s.sql, map.authority, p.viewer, now, p.viewer);
    const { targetKind, targetId, level, who } = wire;
    lines.push(...newStarts({ grant: { targetKind, targetId, level, who: [who] } }, names));
  }
  if (map.admin) lines.push(...impact, line.change("Viable owners · " + owners.owners.join(", ")));
  else say("Some access paths and external routes are hidden. Other grants may still apply.");
  const requirements = p.trust
    ? [{ ...onTopRoom(op), op: null }]
    : [...targets.values()].map((t) => ({ ...t, level: "control" as const, op }));
  const target = p.trust ? "Installation trust" : requirements.map(targetKey).join(", ");
  const operation: Operation = {
    spec: {
      op,
      text: op + " · " + target,
      // Settings holds no Undo for these. Another change sets them back.
      ...classified(lines, {
        undo: "call",
        access: !wire ? "none" : wire.endsAt === null ? "forever" : { until: wire.endsAt },
      }),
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
    ...(wire ? { requestedWire: wire } : {}),
    revision: fingerprint(reviewOwner, [
      snapshot.trust.revision,
      s.auth.trustVersion(),
      lines.map((each) => each.text),
      impact.map((each) => each.text),
      owners.owners,
      leaves.map((id) => [id, after.source.settings.methods(id)]),
    ]),
  };
  return { operation, after };
}
function describe(w: PolicyWire, defaultAgeMs: number, name: (id: MemberId) => string) {
  return [
    `${w.level} on ${targetKey(w)} for ${name(w.who)}`,
    describeOperations(w, defaultAgeMs),
    w.endsAt === null ? "permanent" : "until " + new Date(w.endsAt).toISOString(),
    describeRequirements(w, defaultAgeMs, name),
  ].join(" · ");
}
