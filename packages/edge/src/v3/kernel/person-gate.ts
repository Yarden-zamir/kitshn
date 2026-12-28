// Some calls are for a person to decide, whatever Wires the caller holds (`personPasskey` of an op).
import {
  canUsePasskey,
  checkK105,
  covers,
  effectiveAudience,
  effectiveWires,
  evaluateAnswer,
  evaluateRule,
  EVERYONE_MEMBER_ID,
  getLeaf,
  isStandardVerifier,
  isZoneCard,
  isActive,
  KITSHN_ROOM_ID,
  inheritanceChain,
  leavesOf,
  asTarget,
  targetKey,
  roomTarget,
  type AnswerRequest,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";

export const isPerson = (graph: Graph, id: string) => {
  const member = graph.members.get(id as MemberId);
  return member?.kind === "leaf" && member.verifier === "person";
};

/**
 * The Members that hold the requirement outright and have a person in them. A request names one of them, and only its
 * people can answer: so a Member with an owner comes first, and then the one with the most people.
 */
function peopleWhoHold(graph: Graph, requirement: Requirement, now: number): MemberId[] {
  const holders = new Set(
    effectiveAudience(graph, requirement, now)
      .grants.filter(
        (grant) => grant.asks === null && isPerson(graph, grant.leafId) && covers(grant, requirement, true),
      )
      .map((grant) => grant.source.who),
  );
  const top = checkK105(graph, now);
  const owners = new Set(top.ok ? top.owners : []);
  const rank = (id: MemberId) => {
    const people = [...leavesOf(graph, id)].filter((leaf) => getLeaf(graph, leaf).verifier === "person");
    return people.length + (people.some((leaf) => owners.has(leaf)) ? graph.members.size : 0);
  };
  return [...holders].sort((a, b) => rank(b) - rank(a) || (a < b ? -1 : 1));
}

/**
 * The same for a call where the person closest to its target decides: whoever fully holds that by a share of it, then of
 * its Room, and so on up to all of kitshn. Each login that can answer for them also runs what `also` names.
 */
function nearestWhoHold(graph: Graph, requirement: Requirement, also: readonly Requirement[], now: number) {
  const full = { ...requirement, op: null };
  const chain = inheritanceChain(graph, asTarget(requirement)).map(targetKey);
  const distance = (id: MemberId) =>
    Math.min(
      ...effectiveAudience(graph, full, now).grants.flatMap(({ source }) => {
        const wire = source.who === id ? graph.wires.get(source.wireId) : undefined;
        return wire ? [chain.indexOf(targetKey(asTarget(wire)))] : [];
      }),
    );
  const runs = (caller: MemberId) =>
    evaluateRule(graph, { caller, passkey: true, requirements: also }, now).verdict === "run";
  return peopleWhoHold(graph, full, now)
    .filter((id) => also.length === 0 || loginsOf(graph, id).every(runs))
    .sort((a, b) => distance(a) - distance(b));
}

/**
 * The Ask of an agent whose Wires cover the call, for a call that a person decides. `also`: what that person needs
 * besides, and then the closest one is asked.
 */
export const askPerson = (
  graph: Graph,
  requirements: readonly Requirement[],
  now: number,
  also?: readonly Requirement[],
): Extract<ReturnType<typeof evaluateRule>, { verdict: "ask" }> => ({
  verdict: "ask",
  pending: requirements.map((requirement) => ({
    requirement,
    approvers: also ? nearestWhoHold(graph, requirement, also, now) : peopleWhoHold(graph, requirement, now),
  })),
});

/**
 * The domains that this caller may not use, for a call that they may make otherwise. null: something else is missing too,
 * or one of their shares asks somebody for a part of it, and then that share says who decides.
 */
export function lacksDomains(
  graph: Graph,
  caller: MemberId,
  requirements: readonly Requirement[],
  now: number,
): readonly Requirement[] | null {
  const isDomain = (need: Requirement) => {
    const card = need.targetKind === "card" ? graph.cards.get(need.targetId) : undefined;
    return need.level === "use" && card !== undefined && isZoneCard(card);
  };
  const rule = (needs: readonly Requirement[]) =>
    evaluateRule(graph, { caller, passkey: false, requirements: needs }, now);
  const lacks = requirements.filter((need) => {
    if (!isDomain(need)) return false;
    const each = rule([need]);
    return each.verdict === "refuse" && each.reason === "missing" && !each.passkeyHelps;
  });
  const rest = requirements.filter((need) => !lacks.includes(need));
  return lacks.length > 0 && (rest.length === 0 || rule(rest).verdict === "run") ? lacks : null;
}

/** The Ask of a call that lacks only domains: the closest person who may use them and could make the whole call. */
export const askForDomains = (
  graph: Graph,
  requirements: readonly Requirement[],
  lacks: readonly Requirement[],
  now: number,
): ReturnType<typeof askPerson> => askPerson(graph, lacks, now, requirements);

/** The Ask of a call that gives more than its caller holds: one owner, who holds everything for good. */
export const askOwner = (
  graph: Graph,
  requirements: readonly Requirement[],
  now: number,
): ReturnType<typeof askPerson> => {
  const top = { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: null } as const;
  const owners = checkK105(graph, now);
  const approvers = peopleWhoHold(graph, top, now).filter(
    (id) => owners.ok && owners.owners.some((owner) => leavesOf(graph, id).has(owner)),
  );
  return { verdict: "ask", pending: requirements.map((requirement) => ({ requirement, approvers })) };
};

/** The leaves that may answer for a Member. Everyone stands for each login. */
export function loginsOf(graph: Graph, approverId: MemberId): MemberId[] {
  const leaves = leavesOf(graph, approverId);
  const asked = leaves.has(EVERYONE_MEMBER_ID) ? graph.members.keys() : leaves;
  return [...asked].filter((id) => {
    const member = graph.members.get(id);
    return member?.kind === "leaf" && id !== EVERYONE_MEMBER_ID && isStandardVerifier(member.verifier);
  });
}

/**
 * Whether one of these leaves can say yes to one of these calls at this moment, by the rule that judges the answer. A
 * leaf that may use a passkey counts as if it did, because the answer can still ask for it.
 */
export const canAnswer = (
  graph: Graph,
  leaves: Iterable<MemberId>,
  ask: Omit<AnswerRequest["ask"], "requirements">,
  calls: readonly (readonly Requirement[])[],
  now: number,
): boolean =>
  [...leaves].some((approver) => {
    const passkey = canUsePasskey(getLeaf(graph, approver).verifier);
    return calls.some(
      (requirements) =>
        evaluateAnswer(graph, { approver, passkey, ask: { ...ask, requirements }, grant: null }, now)
          .verdict === "run",
    );
  });

/** The Members with a `control` Wire on the top Room that asks nobody. A permanent one comes first. */
export const mapHolders = (graph: Graph, now: number): MemberId[] => [
  ...new Set(
    effectiveWires(graph, roomTarget(KITSHN_ROOM_ID))
      .filter((wire) => isActive(wire, now) && wire.level === "control" && wire.asks === null)
      .toSorted((a, b) => Number(a.endsAt !== null) - Number(b.endsAt !== null) || (a.id < b.id ? -1 : 1))
      .map((wire) => wire.who),
  ),
];
