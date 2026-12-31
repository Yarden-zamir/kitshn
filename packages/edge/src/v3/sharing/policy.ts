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
  cardHostnames,
  checkK105,
  COMBINED_LIMIT,
  describeOperations,
  describeRequirements,
  covers,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  isStandardVerifier,
  isView,
  isGuest,
  isSelfReportedSet,
  newStarts,
  KERNEL_SETS,
  LEVELS,
  SIGNED_IN_LINE,
  signedInWireProblem,
  distinctName,
  normalizeWireRequirements,
  ordinaryConditions,
  supportsVerification,
  targetKey,
  wireLimit,
  type MemberId,
  type OpInput,
  type PolicyWire,
  type Target,
  type VerificationMethod,
  type WireRequirement,
  line,
  machinePlace,
  type AskLine,
  type AskNames,
  utcTime,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire, type TrustSettings } from "../db/identity-store.ts";
import { allow, Refused, wellFormed, type Sessions } from "../identity/session.ts";
import { askNames, targetText } from "../kernel/ask-names.ts";
import { classified, fingerprint } from "../kernel/asks.ts";
import { answerable, type Approval } from "../kernel/changes.ts";
import { previewKeyLines } from "../plugins/stores.ts";
import { ordinaryGraph } from "../kernel/graph.ts";
import { onTopRoom } from "../kernel/state.ts";
import type { Kernel } from "../requests/adapter.ts";
import { connectionEnds, connectsApp } from "../kernel/client-grants.ts";
import { methods } from "../requests/evidence.ts";
import type { Source, Operation } from "../requests/planning.ts";
import { impactTargets, policyInput, reviewGraphs, type PolicyMap } from "./map.ts";
import { mapFor } from "./proved.ts";
import { uuid, type Proposal, type Pin } from "./proposal.ts";
import { sameTrust, trustAfter, trustLines } from "./trust.ts";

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
const list = (items: string[]) => items.sort().join(", ") || "nobody";
const PUBLIC = "anyone on the internet";
/** Who gets in by each way that checks a login outside the kernel. */
function routes(
  { projection: p, display }: ReviewGraphs,
  target: Target,
  now: number,
  name: (id: MemberId) => string,
): Readonly<Record<string, string>> {
  if (target.targetKind !== "card") return {};
  const id = target.targetId,
    access = p.access(id, now, "off"),
    daemon = p.daemon(id, now, "off"),
    doors = p.doors(id, now, "off");
  const who = (e: { leafId: MemberId; needsPasskey?: boolean }) =>
    name(e.leafId) + (e.needsPasskey ? " with a passkey" : "");
  const allow = (entries: typeof access.allow) => list(entries.map(who));
  const card = display.cards.get(id);
  // A page at Cloudflare has neither a machine nor a port.
  const onMachine = card !== undefined && machinePlace(card) !== null;
  const site = daemon.activeSite ? p.siteLogins(id, now, "off") : null;
  return {
    "open its address": access.bypass
      ? PUBLIC
      : access.anyLogin
        ? "anyone who signs in"
        : allow(access.allow),
    ...(onMachine
      ? {
          "reach it on its machine": list([
            ...(daemon.public ? [PUBLIC] : []),
            ...daemon.rows.map((r) => `${who(r)} (${r.level})`),
          ]),
          "open its port": doors.openToAll ? PUBLIC : list(doors.people.map((e) => name(e.leafId))),
        }
      : {}),
    ...(site
      ? {
          "sign in to its Site": site.plain?.anyLogin
            ? "anyone who signs in"
            : allow(site.plain?.allow ?? []),
          "sign in to its Site with a passkey": list((site.passkey?.allow ?? []).map((e) => name(e.leafId))),
        }
      : {}),
  };
}
/** Why a share opens no website, port or Site: those check a login, and never a requirement like this. */
const NO_ADDRESS = {
  approval: "a website cannot wait for approvals",
  page: "a website cannot ask on a page of kitshn",
  "signed-check": "a website cannot read a signed check",
  "access-excluded": "a website knows no other passkey than the one at Cloudflare",
  freshness: "a website cannot ask for a passkey more than once a day",
  "operation-scope": "it covers only some operations",
} satisfies Record<ReturnType<PolicyMap["projection"]["omitted"]["get"]> & string, string>;
type ReviewGraphs = Pick<PolicyMap, "display" | "projection">;
/** What changes for each person, in words. `bound`: the exact shares behind it, which the words leave out. */
function effects(
  before: ReviewGraphs,
  after: ReviewGraphs,
  targets: Target[],
  affected: Set<string>,
  now: number,
  names: Pick<AskNames, "card" | "room" | "member">,
) {
  const lines: AskLine[] = [];
  const bound: string[] = [];
  const name = (id: MemberId) => names.member(id).text;
  // One person gets the same on a Room and on all that is in it, so one line names them together.
  const reach = new Map<string, { kind: "open" | "change"; places: string[] }>();
  const ways: AskLine[] = [];
  for (const target of impactTargets(before.display, targets, null)) {
    const key = targetKey(target);
    const place = targetText(names, key);
    const prior = effectiveAudience(before.display, target, now).grants;
    const next = effectiveAudience(after.display, target, now).grants;
    const people = new Set(
      [...prior, ...next].filter((g) => affected.has(g.source.wireId)).map((g) => g.leafId),
    );
    for (const id of people) {
      const held = (grants: typeof prior) => grants.filter((g) => g.leafId === id);
      const best = (grants: typeof prior) =>
        LEVELS.findLast((level) => grants.some((g) => g.level === level)) ?? null;
      const paths = (grants: typeof prior) => held(grants).map((g) => [g.source.wireId, g.level]);
      bound.push(canonicalJson([key, id, paths(prior), paths(next)]));
      const [was, is] = [best(held(prior)), best(held(next))];
      const other = best(held(next).filter((g) => !affected.has(g.source.wireId)));
      const what =
        is === null
          ? ` loses ${was} on `
          : was === null
            ? ` gains ${is} on `
            : was !== is
              ? ` goes from ${was} to ${is} on `
              : other === is
                ? ` ${held(prior).some((g) => affected.has(g.source.wireId)) ? "keeps" : "also has"} ${is} through another share on `
                : ` keeps ${is}, under the conditions of this share, on `;
      const everyone = id === EVERYONE_MEMBER_ID;
      const text = (everyone ? "Anyone on the internet" : name(id)) + what;
      const row = reach.get(text) ?? { kind: everyone && was === null ? "open" : "change", places: [] };
      row.places.push(place);
      reach.set(text, row);
    }
    const a = routes(before, target, now, name),
      b = routes(after, target, now, name);
    for (const [way, value] of Object.entries(b))
      if (a[way] !== value)
        ways.push(line.change(`Who can ${way} · ${place} · ${a[way] ?? "nobody"} → ${value}`));
  }
  for (const [text, { kind, places }] of reach) lines.push(line[kind](text + places.join(", ") + "."));
  lines.push(...ways);
  for (const [id, reason] of after.projection.omitted)
    if (affected.has(id)) {
      const wire = after.display.wires.get(id)!;
      bound.push(id);
      const sites = impactTargets(after.display, [asTarget(wire)], null).flatMap((target) => {
        const card = target.targetKind === "card" ? after.display.cards.get(target.targetId) : undefined;
        return card ? cardHostnames(card) : [];
      });
      // Without a website there is nothing that somebody would miss.
      if (sites.length > 0)
        lines.push(
          line.change(
            `${name(wire.who)} cannot open ${sites.join(", ")} with this share: ${NO_ADDRESS[reason]}. Everything in kitshn works.`,
          ),
        );
    }
  return { lines, bound };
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
  reviewOwner: string,
  session: string | null,
) {
  const {
    snapshot,
    source: { input },
  } = before;
  allow(p.revision === snapshot.revision, { reason: "changed" });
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
  const seen = { members: new Map(map.visible.members.map((m) => [m.id, m])) };
  const name = (id: MemberId) => distinctName(seen, id);
  const names = askNames(s.sql, map.display, p.viewer, now, p.viewer);
  const on = (w: PolicyWire) => targetText(names, targetKey(w));
  const share = (w: PolicyWire, place = "", end = true) => describe(w, place, end, trust.defaultAgeMs, name);
  if (p.trust) {
    allow(mayChangeTrust(before, p.viewer, now), { reason: "needs-control" });
    const { revision: _, ...prior } = snapshot.trust;
    // A redacted Settings form edits only the default. Neither echo nor replace
    // hidden pins. The write must consume this prepared trust, never the form.
    if (map.admin)
      for (const pin of p.trust.providers)
        allow(h.allowed(pin) === true, { reason: "no-issuer", predicate: pin.predicate });
    else allow(p.trust.providers.length === 0, { reason: "hidden" });
    const providers = map.admin ? p.trust.providers : prior.providers;
    trust = { ...snapshot.trust, defaultAgeMs: p.trust.defaultAgeMs, providers };
    allow(!sameTrust(prior, trust), { reason: "nothing-changed" });
    lines.push(...trustLines(prior, trust));
    // Only the rows that name no window follow the default, as a plain passkey share does.
    if (ordinaryConditions({ asks: null, needsPasskey: true }, trust.defaultAgeMs) === null)
      say("It limits each share that follows it. " + COMBINED_LIMIT);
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
      if (!wire) say(`${name(old.who)} loses this share: ${share(old, " on " + on(old), false)}`);
    }
    if (wire) {
      checkNames(before, map, p.viewer, wire, now);
      add(wire);
      say(
        old && old.who === wire.who && targetKey(old) === targetKey(wire)
          ? `${name(wire.who)} on ${on(wire)} · ${share(old, "", old.endsAt !== wire.endsAt)} → ${share(wire, "", old.endsAt !== wire.endsAt)}`
          : `${name(wire.who)} gets ${share(wire, " on " + on(wire))}`,
      );
      if (!old && wire.targetKind === "room")
        say(`This also covers what somebody puts into ${on(wire)} later.`);
      const approvers = approversIn(wire);
      const isGroup = (id: MemberId) =>
        id !== KERNEL_SETS.signedIn.id &&
        input.members.some((member) => member.id === id && member.kind === "set");
      if (isGroup(wire.who)) say(`Later members of ${name(wire.who)} get this access too.`);
      for (const id of new Set(approvers.filter(isGroup)))
        say(`Later members of ${name(id)} can approve its requests too.`);
      const limit = wireLimit(wire, trust.defaultAgeMs);
      if (limit !== null) say(limit);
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
      if (runs.length > 0) say(`${whose} code starts no more on ${runs.join(", ")}.`);
      if (keys.length > 0) say(`${whose} builds get no more keys of ${keys.join(", ")}.`);
      if (runs.length > 0) say("What runs already goes on until somebody stops it.");
    }
  }
  // Bind hidden impact too. Only whole-map readers see unrelated access paths,
  // expanded members, external audiences and the owner list in review.
  const impact = effects(map, proposed, [...targets.values()], affected, now, names);
  if (wire && leaves.includes(EVERYONE_MEMBER_ID) && normalizeWireRequirements(wire).length === 0)
    lines.push(line.open("This Wire includes Everyone. Anyone on the internet receives this access."));
  if (wire?.who === KERNEL_SETS.signedIn.id) lines.push(SIGNED_IN_LINE);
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
      lines.push(line.change("Owners of this kitshn afterwards · " + owners.owners.map(name).join(", ")));
  } else if (old && (!wire || (atLeast(old.level, wire.level) && old.level !== wire.level)))
    say(`${name(old.who)} may still have more access in a way that you cannot see.`);
  const requirements = p.trust
    ? [onTopRoom("verification.set")]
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
/** What a share gives, without the limits that it does not have. `end`: also says when it ends, or that it never does. */
function describe(
  w: PolicyWire,
  place: string,
  end: boolean,
  defaultAgeMs: number,
  name: (id: MemberId) => string,
) {
  return [
    w.level + place,
    ...(w.ops === null ? [] : [describeOperations(w, defaultAgeMs)]),
    ...(end ? [w.endsAt === null ? "without an end" : "until " + utcTime(w.endsAt)] : []),
    ...(normalizeWireRequirements(w).length === 0 ? [] : [describeRequirements(w, defaultAgeMs, name)]),
  ].join(" · ");
}
