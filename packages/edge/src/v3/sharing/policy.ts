import { lostRights } from "../kernel/app-rights.ts";
import {
  ACCESS_WINDOW_MS,
  ageLabel,
  approversIn,
  atLeast,
  asTarget,
  type Graph,
  buildWirePolicy,
  canonicalJson,
  cardTarget,
  checkK105,
  COMBINED_LIMIT,
  describeOperations,
  describeRequirements,
  EVERYONE_MEMBER_ID,
  isStandardVerifier,
  isView,
  isGuest,
  isSelfReportedSet,
  newStarts,
  KERNEL_SETS,
  SIGNED_IN_LINE,
  signedInWireProblem,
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
  utcTime,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { allow, Refused, wellFormed, type Sessions } from "../identity/session.ts";
import { askNames } from "../kernel/ask-names.ts";
import { classified, fingerprint } from "../kernel/asks.ts";
import { answerable, type Approval } from "../kernel/changes.ts";
import { previewKeyLines } from "../plugins/stores.ts";
import { ordinaryGraph } from "../kernel/graph.ts";
import { onTopRoom } from "../kernel/state.ts";
import type { Kernel } from "../requests/adapter.ts";
import { connectionEnds, connectsApp } from "../kernel/client-grants.ts";
import { methods } from "../requests/methods.ts";
import type { Source, Operation } from "../requests/planning.ts";
import { crowd, targetText, things, told } from "../kernel/crowd.ts";
import { givesOf, impactOf, needsText, placeText } from "./impact.ts";
import { policyInput, type PolicyMap } from "./map.ts";
import { reviewGraphs } from "./review-graphs.ts";
import { mapFor } from "./proved.ts";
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
        !(member.kind === "leaf" && reason === "cannot-approve" && !isStandardVerifier(member.verifier)),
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
  const view = isView(graph.members.get(w.who));
  // `evaluateViewRule` reads the ordinary graph, which leaves out what it cannot check.
  allow(!view || ordinaryConditions(w, settings.defaultAgeMs) !== null, { reason: "view-takes-less" });
  for (const row of conditions) {
    switch (row.kind) {
      case "verification":
        // Whoever uses the view verifies, and nobody knows yet who that is.
        if (view) break;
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
      case "page":
        // The ordinary graph checks one approver, so a Wire that asks a Member too would give nothing.
        allow(!conditions.some((each) => each.kind === "approval" || each.kind === "signed-check"), {
          reason: "page-and-member",
        });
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
/**
 * Whom and what a share names, for whoever gives it. Something hidden answers like something that is not there. `asked`:
 * people approved exactly this, and whom it names was checked before they were asked. The passkey that showed somebody can
 * be over since.
 */
function checkNames(
  before: State,
  map: PolicyMap,
  member: MemberId,
  wire: PolicyWire,
  now: number,
  asked = false,
) {
  const { input } = before.source;
  // An agent can hold the whole map, and owns nothing.
  const owners = before.checkK105(now);
  const owner = owners.ok && owners.owners.includes(member);
  allow(wire.endsAt === null || wire.endsAt > now, { reason: "end-passed" });
  if (!map.admin) {
    // A gated owner may address a known leaf by exact ID without a passive directory.
    const visibleLeaf = (id: MemberId) =>
      map.visible.members.some((m) => m.id === id && m.kind === "leaf") ||
      (owner && input.members.some((m) => m.id === id && m.kind === "leaf" && m.verifier === "person"));
    allow(asked || visibleLeaf(wire.who), { reason: "recipient-not-visible" });
    for (const row of normalizeWireRequirements(wire)) {
      if (row.kind === "approval")
        allow(asked || visibleLeaf(row.memberId), { reason: "approver-not-visible" });
      if (row.kind === "signed-check") allow(owner, { reason: "owners-only" });
    }
  }
  const known = new Set(input.members.map((member) => member.id));
  const approvers = approversIn(wire);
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
}

/** All of a share but its conditions. */
const scopeOf = ({ id, who, targetKind, targetId, level, ops, endsAt }: PolicyWire) =>
  canonicalJson([id, who, targetKind, targetId, level, ops, endsAt]);

/** What a new trust version ends for people. A yes that somebody gave already still counts. */
function whatEnds(s: Sessions): readonly string[] {
  const { sql } = s;
  // This change can be a request itself.
  const waits = sql
    .exec(
      "SELECT 1 FROM request_parents WHERE closed IS NULL AND expires_at>? AND json_extract(frozen,'$.op')<>'identity.trust' LIMIT 1",
      s.now(),
    )
    .toArray();
  const devices = sql
    .exec<{ member: string; authority: string }>(
      "SELECT DISTINCT member,authority FROM verification_keys WHERE revoked=0",
    )
    .toArray()
    .some(({ member, authority }) => s.keyAuthority(member) === authority);
  return [
    "Whoever uses kitshn in a terminal or in Kitshn Desktop signs in there again. An open page in a browser goes on by itself.",
    ...(waits.length > 0
      ? [
          "Requests that wait for an answer end if a share with a passkey counts for them. Whoever asked has to send them again.",
        ]
      : []),
    ...(devices ? ["Trusted devices stop to count. Whoever has one adds it again."] : []),
  ];
}

/** What stays true after each change of a share: somebody owns kitshn, also by the ordinary rules. */
function checkOwners(after: State, now: number) {
  const owners = after.checkK105(now);
  allow(owners.ok, { reason: "last-owner" });
  // Pause, recovery and turning identity off run on the ordinary rules, which skip combined requirements.
  const left = ordinaryGraph(after.snapshot, after.snapshot.trust.defaultAgeMs);
  allow(checkK105(left, now).ok, { reason: "last-plain-owner" });
  return { owners, left };
}

/**
 * What `wire.set` checks of a share with conditions of its own, like the review of the map: whom it names, and whether
 * these people can meet them. The rule for the call itself says who may give it.
 */
export function checkConditions(
  s: Sessions,
  h: SharingHooks,
  member: MemberId,
  sent: PolicyWire,
  now: number,
  { session, asked }: { readonly session: string | null; readonly asked: boolean },
) {
  const before = current(s, h, identitySnapshot(s.sql));
  const wire = toPolicyWire(sent);
  const { snapshot } = before;
  const { map } = mapFor(s, session, member, asTarget(wire), snapshot, now, before.source.input);
  checkNames(before, map, member, wire, now, asked);
  const wires = [...snapshot.wires.filter(({ id }) => id !== wire.id), sent];
  const after = current(s, h, { ...snapshot, wires });
  recipients(after, reviewGraphs(after.source.input, snapshot.trust.defaultAgeMs).display, wire, h);
  checkOwners(after, now);
}

export function prepare(
  s: Sessions,
  h: SharingHooks,
  before: State,
  p: Proposal,
  now: number,
  reviewOwner: string,
  session: string,
) {
  const {
    snapshot,
    source: { input },
  } = before;
  allow(p.revision === snapshot.revision, { reason: "changed" });
  const owner = viewer(before, p.viewer, now);
  const change = p.wires?.[0];
  const old = input.wires.find((w) => w.id === change?.id);
  const wire = change && !("delete" in change) ? toPolicyWire(change) : null;
  // Whom their passkey showed them here, they can share with here.
  const about = wire ?? old;
  const { map } = mapFor(s, session, p.viewer, about ? asTarget(about) : null, snapshot, now, input);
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
  const names = askNames(s.sql, map.display, p.viewer, now, p.viewer);
  const name = (id: MemberId) =>
    id === EVERYONE_MEMBER_ID ? "Anyone on the internet" : names.member(id).text;
  const on = (w: PolicyWire) => placeText(names, asTarget(w));
  const needs = (w: PolicyWire) => needsText(w, trust.defaultAgeMs, name);
  const share = (w: PolicyWire, place = "", end = true) => describe(w, place, end, trust.defaultAgeMs);
  /** The conditions with all that a program needs, for Details. */
  const terms = (w: PolicyWire) => describeRequirements(w, trust.defaultAgeMs, name);
  const exactly = (w: PolicyWire) => line.detail(`${name(w.who)}: ${terms(w)}`);
  const exact = (w: PolicyWire) => canonicalJson(normalizeWireRequirements(w));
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
    if (prior.defaultAgeMs !== trust.defaultAgeMs)
      say(
        trust.defaultAgeMs === 0
          ? `Each share that does not name its own time asks for a passkey every time. Until now a passkey counted for ${ageLabel(prior.defaultAgeMs)}.`
          : `A passkey counts for ${ageLabel(trust.defaultAgeMs)} instead of ${prior.defaultAgeMs === 0 ? "one time" : ageLabel(prior.defaultAgeMs)}, for each share that does not name its own time.`,
      );
    say(...whatEnds(s));
    for (const pin of [...prior.providers, ...providers]) {
      const was = prior.providers.includes(pin);
      if (!(was ? providers : prior.providers).some((other) => canonicalJson(other) === canonicalJson(pin)))
        say(
          [
            (was ? "Remove " : "Trust ") + pin.id,
            pin.issuer,
            pin.predicate,
            pin.subject,
            "at most " + ageLabel(pin.maxLifetimeMs) + " old",
            pin.algorithm,
            canonicalJson(pin.publicKey),
          ].join(" · "),
        );
    }
    // Only the rows that name no window follow the default, as a plain passkey share does.
    if (ordinaryConditions({ asks: null, needsPasskey: true }, trust.defaultAgeMs) === null)
      lines.push(
        line.change(
          "That is shorter than a passkey login at Cloudflare can prove, so each share that follows it opens less.",
        ),
        line.detail(COMBINED_LIMIT),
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
      if (!wire) say(`${name(old.who)} loses this share: ${share(old, " on " + on(old), false)}.`);
    }
    if (wire) {
      checkNames(before, map, p.viewer, wire, now);
      add(wire);
      const same = old && old.who === wire.who && targetKey(old) === targetKey(wire);
      const [had, has] = [same ? needs(old) : null, needs(wire)];
      const moves = !same || scopeOf(old) !== scopeOf(wire);
      if (!same)
        lines.push(
          (wire.who === EVERYONE_MEMBER_ID ? line.open : line.change)(
            `${name(wire.who)} gets ${share(wire, " on " + on(wire))}.`,
          ),
        );
      else if (moves) {
        const end = old.endsAt !== wire.endsAt;
        say(`${name(wire.who)} on ${on(wire)}: ${share(old, "", end)} → ${share(wire, "", end)}.`);
      }
      if (had !== has) {
        const what = moves ? "it" : `${wire.level} on ${on(wire)}`;
        say(
          same
            ? `From now on ${name(wire.who)} needs ${has ?? "nothing besides this share"} for ${what}. Before: ${had ?? "nothing"}.`
            : `${name(wire.who)} needs ${has} for it.`,
        );
        if (has !== null) lines.push(exactly(wire));
      } else if (same && exact(old) !== exact(wire))
        // The short words are the same, and the terms are not: another issuer, or a time of its own.
        say(
          `What ${name(wire.who)} needs for ${wire.level} on ${on(wire)} changes. Before: ${terms(old)}. From now on: ${terms(wire)}.`,
        );
      if (!old && wire.targetKind === "room") say("This also covers what somebody puts there later.");
      const approvers = approversIn(wire);
      const isGroup = (id: MemberId) =>
        id !== KERNEL_SETS.signedIn.id &&
        input.members.some((member) => member.id === id && member.kind === "set");
      if (!same && isGroup(wire.who)) say(`Later members of ${name(wire.who)} get this access too.`);
      const asked = old ? approversIn(old) : [];
      for (const id of new Set(approvers.filter((each) => isGroup(each) && !asked.includes(each))))
        say(`Later members of ${name(id)} can approve its requests too.`);
      const limit = wireLimit(wire, trust.defaultAgeMs);
      if (limit !== null)
        lines.push(
          line.change("With these requirements, kitshn refuses a few things without asking anyone."),
          line.detail(limit),
        );
    }
    // Another level or time ends it too, because nobody agreed to that for the app.
    if (old && connectsApp(s.sql, map.display, old.id)) lines.push(connectionEnds(name(old.who)));
  }
  const remaining = snapshot.wires.filter((w) => w.id !== change?.id);
  const after = current(s, h, {
    ...snapshot,
    wires: change && !("delete" in change) ? [...remaining, change] : remaining,
    trust,
  });
  const proposed = reviewGraphs(after.source.input, trust.defaultAgeMs);
  const leaves = wire ? recipients(after, proposed.display, wire, h) : [];
  const { owners, left } = checkOwners(after, now);
  const was = ordinaryGraph(snapshot, snapshot.trust.defaultAgeMs);
  lines.push(
    ...previewKeyLines(
      s.sql,
      [was, left],
      {
        card: (id) => (map.visible.cards.some((each) => each.id === id) ? names.card(id) : null),
        member: (id) => names.member(id),
      },
      now,
    ),
  );
  if (old) {
    // What a yes to an app gave it on other cards counts only while they control it, by this share or another one.
    const lost = lostRights(was, left, input.wires, now);
    for (const [app, rights] of Map.groupBy(lost, (each) => each.app)) {
      const whose =
        old.targetKind === "card" && old.targetId === app
          ? "Its"
          : `For ${targetText(names, targetKey(cardTarget(app)))}: its`;
      const of = (right: "runs" | "keys") =>
        rights.flatMap((each) => (each.right === right ? [on(each.wire)] : []));
      const [runs, keys] = [of("runs"), of("keys")];
      for (const [places, does] of [
        [runs, "code starts no more on"],
        [keys, "builds get no more keys of"],
      ] as const) {
        if (places.length === 0) continue;
        const what = crowd(new Set(places), things("place"));
        lines.push(...told(`${whose} ${does} ${what.text}.`, [what]));
      }
      if (runs.length > 0) say("What runs already goes on until somebody stops it.");
    }
  }
  // Bind hidden impact too. Only whole-map readers see unrelated access paths,
  // expanded members, external audiences and the owner list in review.
  const impact = impactOf(map, proposed, [...targets.values()], affected, now, names, {
    edited: wire?.id ?? null,
    said:
      old && !wire
        ? { who: old.who, was: givesOf(old), is: null }
        : wire && !old
          ? { who: wire.who, was: null, is: givesOf(wire) }
          : null,
  });
  if (
    wire &&
    wire.who !== EVERYONE_MEMBER_ID &&
    leaves.includes(EVERYONE_MEMBER_ID) &&
    normalizeWireRequirements(wire).length === 0 &&
    // For an owner the lines below say it with the place.
    !(map.admin && impact.lines.some(({ kind }) => kind === "public"))
  )
    lines.push(line.open("This Wire includes Everyone. Anyone on the internet receives this access."));
  if (wire?.who === KERNEL_SETS.signedIn.id) lines.push(SIGNED_IN_LINE);
  // Only the person who sends this reads it: whoever needs an approver cannot give access without any requirement.
  if (wire && normalizeWireRequirements(wire).length === 0 && wire.ops === null) {
    const names = askNames(s.sql, map.authority, p.viewer, now, p.viewer);
    const { targetKind, targetId, level, who } = wire;
    lines.push(...newStarts({ grant: { targetKind, targetId, level, who: [who] } }, names));
  }
  const had = before.checkK105(now);
  const same = had.ok && canonicalJson([...had.owners].sort()) === canonicalJson([...owners.owners].sort());
  if (map.admin) {
    lines.push(...impact.lines);
    if (!same)
      lines.push(line.change(`Owners of this kitshn afterwards: ${owners.owners.map(name).join(", ")}.`));
  } else if (old && (!wire || (atLeast(old.level, wire.level) && old.level !== wire.level)))
    say(`${name(old.who)} may still have more access in a way that you cannot see.`);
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
      impact.lines.map((each) => each.text),
      impact.bound,
      owners.owners,
      leaves.map((id) => [id, after.source.settings.methods(id)]),
    ]),
  };
  return { operation, after };
}
/** What a share gives, without the limits that it does not have, and without what it needs. `end`: also says when it ends, or that it never does. */
function describe(w: PolicyWire, place: string, end: boolean, defaultAgeMs: number) {
  return [
    w.level + place,
    ...(w.ops === null ? [] : [describeOperations(w, defaultAgeMs)]),
    ...(end ? [w.endsAt === null ? "without an end" : "until " + utcTime(w.endsAt)] : []),
  ].join(", ");
}
