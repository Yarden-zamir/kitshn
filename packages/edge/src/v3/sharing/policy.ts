import { lostRights } from "../kernel/app-rights.ts";
import {
  ACCESS_WINDOW_MS,
  approversIn,
  atLeast,
  asTarget,
  type Graph,
  buildWirePolicy,
  canonicalJson,
  cardTarget,
  checkK105,
  covers,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  isStandardVerifier,
  isView,
  isGuest,
  isSelfReportedSet,
  newStarts,
  KERNEL_SETS,
  signedInWireProblem,
  normalizeWireRequirements,
  ordinaryConditions,
  supportsVerification,
  targetKey,
  type MemberId,
  type OpInput,
  type PolicyWire,
  type Target,
  type VerificationMethod,
  type WireRequirement,
  line,
  type AskLine,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire, type TrustSettings } from "../db/identity-store.ts";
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
import type { Source } from "../requests/planning.ts";
import { places as listed, targetText, told } from "../kernel/crowd.ts";
import { impactOf } from "./impact.ts";
import { policyInput, type PolicyMap } from "./map.ts";
import { reviewGraphs } from "./review-graphs.ts";
import { mapFor } from "./proved.ts";
import { placeText, shareLines } from "./share-text.ts";
import { uuid, type Proposal, type Pin } from "./proposal.ts";
import { sameTrust, trustAfter, trustLines, whatEnds } from "./trust.ts";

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

/** Whether a share lets this person change the settings for verification, also one that asks somebody for it. */
export function mayChangeTrust({ source, snapshot }: State, member: MemberId, now: number) {
  const need = onTopRoom("verification.set");
  return effectiveAudience(
    reviewGraphs(source.input, snapshot.trust.defaultAgeMs).display,
    need,
    now,
  ).grants.some((grant) => grant.leafId === member && covers(grant, need, true));
}

function recipients(
  next: State,
  graph: Graph,
  w: PolicyWire,
  h: SharingHooks,
  /** Whether whoever gives this sees who is in a group. Else the group counts by its name alone. */
  sees: boolean,
) {
  const closed = (id: MemberId) => !sees && graph.members.get(id)?.kind !== "leaf";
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
        if (view || closed(w.who)) break;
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
        if (!closed(row.memberId)) approvals.push(row);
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
  const getting = closed(w.who) ? [] : leaves;
  if (!answerable(graph, getting, approvals)) {
    // The choice alone can stand in the way, and then the advice is another one.
    const anyway = answerable(
      graph,
      getting,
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
/** What a share gives, whichever way its conditions are written. Its end is not in it. */
export const termsOf = (each: PolicyWire) =>
  canonicalJson([
    each.who,
    targetKey(each),
    each.level,
    each.ops && [...each.ops].sort(),
    normalizeWireRequirements(each),
  ]);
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
    const visible = (id: MemberId) =>
      map.visible.members.some((m) => m.id === id) ||
      (owner && input.members.some((m) => m.id === id && m.kind === "leaf" && m.verifier === "person"));
    allow(asked || visible(wire.who), { reason: "recipient-not-visible" });
    for (const row of normalizeWireRequirements(wire)) {
      if (row.kind === "approval") allow(asked || visible(row.memberId), { reason: "approver-not-visible" });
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
  // Two that differ only in their end are one share, so another end belongs to the one that is there. Only one that the
  // person sees counts, because this names no exact end. And only for somebody who may give it alone: nobody else can edit
  // it, so they ask for another one.
  const twin = map.sources.some(
    (each) => (each.endsAt === null || each.endsAt > now) && termsOf(each) === termsOf(wire),
  );
  const edits = () => buildWirePolicy(input, before.source.settings).holds(member, wire, now, () => true);
  allow(!twin || input.wires.some(({ id }) => id === wire.id) || !edits(), { reason: "already-shared" });
  const same = input.wires.find(({ id: __, ...other }) => canonicalJson(scope) === canonicalJson(other));
  // A share that the person cannot see stays unnamed.
  allow(!same, { reason: map.sources.some(({ id }) => id === same?.id) ? "already-shared" : "hidden" });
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
  recipients(
    after,
    reviewGraphs(after.source.input, snapshot.trust.defaultAgeMs).display,
    wire,
    h,
    map.admin,
  );
  checkOwners(after, now);
}

/** What `verification.set` writes, or why nobody can change it like this. The rule for the call says who may. */
export function checkTrust(
  s: Sessions,
  h: SharingHooks,
  change: OpInput<"verification.set">,
  now: number,
): TrustSettings {
  const { snapshot } = current(s, h, identitySnapshot(s.sql));
  const trust = trustAfter(snapshot.trust, change);
  for (const pin of change.trust ?? [])
    allow(h.allowed(pin as unknown as Pin) === true, { reason: "no-issuer", predicate: pin.predicate });
  allow(!sameTrust(snapshot.trust, trust), { reason: "nothing-changed" });
  checkOwners(current(s, h, { ...snapshot, trust: { ...snapshot.trust, ...trust } }), now);
  // A possible method alone does not show that an owner can still get in.
  if (s.auth.passkeyPolicyPossible)
    allow(s.auth.passkeyPolicyConfirmed() === s.canPlanPasskey(), { reason: "passkey-unconfirmed" });
  return trust;
}

export function prepare(
  s: Sessions,
  h: SharingHooks,
  before: State,
  p: Proposal,
  now: number,
  session: string | null,
) {
  const {
    snapshot,
    source: { input },
  } = before;
  const change = p.wires?.[0];
  const old = input.wires.find((w) => w.id === change?.id);
  const wire = change && !("delete" in change) ? toPolicyWire(change) : null;
  // Whom their passkey showed them here, they can share with here.
  const about = wire ?? old;
  const { map } = mapFor(s, session, p.viewer, about ? asTarget(about) : null, snapshot, now, input);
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
  if (p.trust) {
    const { revision: _, ...prior } = snapshot.trust;
    // A redacted Settings form edits only the default. Neither echo nor replace
    // hidden pins. The write must consume this prepared trust, never the form.
    const sees = map.admin && viewer(before, p.viewer, now);
    if (sees)
      for (const pin of p.trust.providers)
        allow(h.allowed(pin) === true, { reason: "no-issuer", predicate: pin.predicate });
    else allow(p.trust.providers.length === 0, { reason: "hidden" });
    const providers = sees ? p.trust.providers : prior.providers;
    trust = { ...snapshot.trust, defaultAgeMs: p.trust.defaultAgeMs, providers };
    allow(!sameTrust(prior, trust), { reason: "nothing-changed" });
    lines.push(
      ...trustLines(
        prior,
        trust,
        whatEnds(s.sql, s.now(), (member, authority) => s.keyAuthority(member) === authority),
      ),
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
    }
    if (wire) {
      checkNames(before, map, p.viewer, wire, now);
      add(wire);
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
  const leaves = wire ? recipients(after, proposed.display, wire, h, map.admin) : [];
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
        const what = listed(places);
        lines.push(...told(`${whose} ${does} ${what.text}.`, [what]));
      }
      if (runs.length > 0) say("What runs already goes on until somebody stops it.");
    }
  }
  // Bind hidden impact too. Only whole-map readers see unrelated access paths,
  // expanded members, external audiences and the owner list in review.
  const impact = impactOf(map, proposed, [...targets.values()], affected, now, names, {
    share: { old, next: wire ?? undefined },
  });
  lines.unshift(
    ...shareLines(old, wire ?? undefined, {
      graph: map.display,
      names,
      ageMs: trust.defaultAgeMs,
      sees: ({ targetId }) => map.visible.cards.some(({ id }) => id === targetId),
      ...(map.admin && { impact: impact.lines }),
    }),
  );
  // Their map shows a group without its people, so no line can count or name them.
  const group = wire && input.members.find(({ id }) => id === wire.who)?.kind === "set";
  if (!map.admin && group && wire.who !== KERNEL_SETS.signedIn.id && old?.who !== wire.who)
    say(`You do not see who is in ${name(wire.who)}. All of them get it.`);
  // Only the person who sends this reads it, by what they may see themselves. An approver reads the page of the request.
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
  return {
    ...classified(lines, { undo: "call", access: "none" }),
    /** What this rests on, also where no line says it. */
    bound: fingerprint(p.viewer, [
      snapshot.trust.revision,
      s.auth.trustVersion(),
      lines.map((each) => each.text),
      impact.lines.map((each) => each.text),
      impact.bound,
      owners.owners,
      leaves.map((id) => [id, after.source.settings.methods(id)]),
    ]),
    after,
  };
}
