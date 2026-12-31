// Nobody gives more than they hold. `commit` compares the map before and after each change of History here, so no
// operation has to think of it: whatever a login gets by a share, a group, an account, another address, another Room or
// another machine, somebody behind the change holds it already. What never reaches `commit` is in a list of its own, with the reason
// (`gives.test.ts`).
import {
  asTarget,
  cardTarget,
  coversGrant,
  effectiveWires,
  EVENTS_RUN,
  EVERYONE_MEMBER_ID,
  type Graph,
  inheritanceChain,
  isActive,
  isApprover,
  KERNEL_SETS,
  leavesOf,
  loginAlone,
  machinePlace,
  type MemberId,
  isGuest,
  KITSHN_ROOM_ID,
  normalizeWireRequirements,
  opPatternCovers,
  preservesRequirements,
  receivesWire,
  type Requirement,
  roomTarget,
  type Target,
  targetKey,
  type Wire,
} from "@kitshn/core";
import { combinedRequirements, reviewGraph } from "./graph.ts";

/** Somebody behind a change: its caller, or a person who approved it. `passkey`: they proved one for it. */
export interface Giver {
  readonly memberId: MemberId;
  readonly passkey: boolean;
  /** The person at the page confirms this change, for a share that asks them first. */
  readonly said?: boolean;
}
/** Access that nobody behind the change holds. */
export interface Gift {
  readonly wire: Wire;
  readonly on: Target;
  readonly to: readonly MemberId[];
  /** What a giver has to hold for it. */
  readonly needs: Target & Pick<Wire, "level" | "ops">;
}

/** What somebody needs who may give this access. */
export const giftsNeed = (gifts: readonly Gift[]): readonly Requirement[] =>
  gifts.flatMap(({ needs }) => wireNeeds(needs));
export const wireNeeds = ({
  ops,
  level,
  ...wire
}: Target & Pick<Wire, "level" | "ops">): readonly Requirement[] =>
  (ops ?? [null]).map((op) => ({ ...asTarget(wire), level, op }));

export const ALL_OF_KITSHN: Requirement = { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: null };
/**
 * Whether one of them holds all of kitshn for good, by a share whose conditions they met. Easier conditions reach every
 * share that has them, also the later ones, so whoever makes them easier holds no less than that.
 */
export const holdsKitshn = (ordinary: Graph, givers: readonly Giver[], now: number): boolean => {
  const graph = reviewGraph(ordinary);
  const all = { ...ALL_OF_KITSHN, ops: null, endsAt: null };
  return givers.some(
    ({ memberId, passkey, said }) =>
      graph.members.has(memberId) &&
      coversGrant(graph, memberId, all, now, ({ source }) =>
        preservesRequirements(
          {
            requirements: rowsOf(graph, graph.wires.get(source.wireId)!).requirements.filter(
              ({ kind }) => !said || kind !== "page",
            ),
          },
          { requirements: [] },
          () => passkey,
        ),
      ),
  );
};

/** What gives access by a rule of its own, with the reason. Anything else goes through `moreThanHeld`. */
export const OWN_RULES = {
  "wire.set": "compares the share itself with what its caller or its approver holds (`capWire`)",
  "wire.share": "the same as wire.set",
  "ask.answer": "the approver holds what the approval gives (`evaluateAnswer`)",
  "client.grant":
    "the person who connects the app, or whoever approves it, holds each of its grants (`client-grants.ts`)",
  "oauth.connect": "the person holds what they give the app (`mayGive`)",
  "deploy.ensure_card": "whoever approves a new app holds what it gets (`first-deploy.ts`)",
  "deploy.preview_ensure": "a preview gives Everyone no more than its app, and a run only its own preview",
  "domains.add":
    "whoever adds a domain, or an owner who approves it, lets whoever asked use that new domain for a day",
  "app.builds": "whoever holds the machines and the keys approves them for the builds of an app",
  "member.attest": "an owner shares with a group of a machine, and the machine names who is in it",
  "member.repo": "an owner trusts the account of the repository, which comes here by its own login",
} as const;
export type OwnRule = keyof typeof OWN_RULES;
/** Who makes a change, and who stands behind what it gives. */
export interface ChangedBy {
  readonly memberId: MemberId;
  /** null: a trial, which is taken back again. */
  readonly gives: readonly Giver[] | OwnRule | null;
}

type Conditions = Pick<Wire, "id" | "asks" | "needsPasskey" | "self">;
const rowsOf = (graph: Graph, wire: Conditions) => ({
  requirements:
    combinedRequirements(graph, wire.id) ??
    normalizeWireRequirements({
      asks: wire.asks,
      needsPasskey: wire.needsPasskey,
      ...(wire.self === false && { self: false as const }),
    }),
});
const exists = (graph: Graph, on: Target) =>
  on.targetKind === "card" ? graph.cards.has(on.targetId) : graph.rooms.has(on.targetId);

/** What a change of the map gives, and who holds that before it. Also of shares that only combined approvals check. */
function compare(ordinaryBefore: Graph, ordinaryAfter: Graph, back: boolean, now: number) {
  const [before, after] = [reviewGraph(ordinaryBefore), reviewGraph(ordinaryAfter)];
  const holds = (
    who: MemberId,
    { wire, needs }: Pick<Gift, "wire" | "needs">,
    proved: boolean,
    said = false,
  ) =>
    before.members.has(who) &&
    coversGrant(before, who, { ...needs, endsAt: wire.endsAt }, now, ({ source }) =>
      preservesRequirements(
        {
          requirements: rowsOf(before, before.wires.get(source.wireId)!).requirements.filter(
            ({ kind }) => !said || kind !== "page",
          ),
        },
        rowsOf(after, wire),
        () => proved,
      ),
    );
  /** Another address or kind of login is somebody else, under the same Member. */
  const same = (id: MemberId) => {
    const [was, is] = [before.members.get(id), after.members.get(id)];
    return (
      was?.kind === "leaf" &&
      is?.kind === "leaf" &&
      was.verifier === is.verifier &&
      was.externalId === is.externalId
    );
  };
  const changed = new Set([...after.members.keys()].filter((id) => !same(id)));
  // `Anyone who signs in` holds nobody, and still opens a Site to each login that has no Member (`signedInLevel`).
  const signedIn = KERNEL_SETS.signedIn.id;
  const reached = (graph: Graph, who: MemberId): ReadonlySet<MemberId> =>
    who === signedIn ? new Set([who]) : leavesOf(graph, who);
  const receivers = (wire: Wire) =>
    [...reached(after, wire.who)].filter((id) => {
      if (id === signedIn) return true;
      const leaf = after.members.get(id);
      return leaf?.kind === "leaf" && receivesWire(wire, leaf.verifier);
    });
  const gifts: Gift[] = [];
  const give = (wire: Wire, on: Target, to: readonly MemberId[]) => {
    if (to.length === 0 || !isActive(wire, now)) return;
    // Nobody held anything of what is new. What comes back was somebody's, so there the Room counts in which it lands.
    const at = exists(before, on)
      ? on
      : back
        ? inheritanceChain(after, on).find((each) => exists(before, each))
        : undefined;
    if (at === undefined) return;
    const needs = { ...at, level: wire.level, ops: wire.ops };
    const gets = to.filter(
      (id) => !holds(changed.has(id) || id === signedIn ? EVERYONE_MEMBER_ID : id, { wire, needs }, false),
    );
    if (gets.length > 0) gifts.push({ wire, on, to: gets, needs });
  };
  // A guest who comes back is somebody new here. As for a share with a typed address, that takes the whole map.
  if (back)
    for (const wire of after.wires.values())
      if (isGuest(after.members.get(wire.who)) && !before.members.has(wire.who))
        gifts.push({
          wire,
          on: asTarget(wire),
          to: [wire.who],
          needs: { ...roomTarget(KITSHN_ROOM_ID), level: "control", ops: ["change.undo"] },
        });
  const terms = (graph: Graph, wire: Wire) => JSON.stringify([wire, rowsOf(graph, wire)]);
  for (const wire of after.wires.values()) {
    const old = before.wires.get(wire.id);
    const had =
      old && terms(before, old) === terms(after, wire) ? reached(before, wire.who) : new Set<MemberId>();
    give(
      wire,
      asTarget(wire),
      receivers(wire).filter((id) => !had.has(id) || (changed.has(id) && id !== signedIn)),
    );
  }
  const moved: Target[] = [
    ...[...after.cards.values()].flatMap(({ id, roomId }) =>
      (before.cards.get(id)?.roomId ?? roomId) === roomId ? [] : [cardTarget(id)],
    ),
    ...[...after.rooms.values()].flatMap(({ id, parentRoomId }) =>
      (before.rooms.get(id) ?? { parentRoomId }).parentRoomId === parentRoomId ? [] : [roomTarget(id)],
    ),
  ];
  for (const on of moved) {
    // Its own shares went with it, and it had those of the Rooms above it before too.
    const had = new Set(inheritanceChain(before, on).map(targetKey));
    for (const wire of effectiveWires(after, on))
      if (!had.has(targetKey(wire))) give(wire, on, receivers(wire));
  }
  // Whoever may run a command on a machine reaches all that an app keeps there, whatever else their share lists.
  for (const card of after.cards.values()) {
    const place = machinePlace(card);
    const was = before.cards.get(card.id);
    if (place === null || place === card.id || (was ? machinePlace(was) === place : !back)) continue;
    for (const wire of effectiveWires(after, cardTarget(place)))
      if (commands(wire))
        give(wire.ops === null ? wire : { ...wire, ops: ["*"] }, cardTarget(card.id), receivers(wire));
  }
  return { gifts, holds };
}
/**
 * Each of these lets somebody choose what runs there as the user of kitshn. A build of an app is code too, and
 * `exec.forward` opens any port, also of a database that asks for no password.
 */
const COMMANDS = ["exec.run", "exec.ssh", "exec.ssh_key", "exec.forward", EVENTS_RUN, "app.run"];
const commands = ({ level, ops }: Wire) =>
  level === "control" &&
  (ops === null ||
    ops.some((op) => op.startsWith("app.run.") || COMMANDS.some((each) => opPatternCovers(op, each))));

/** What this change gives that none of `givers` holds. `back`: an Undo, which brings back what was there once. */
export function moreThanHeld(
  before: Graph,
  after: Graph,
  givers: readonly Giver[],
  back: boolean,
  now: number,
): readonly Gift[] {
  const { gifts, holds } = compare(before, after, back, now);
  return gifts.filter(
    (gift) => !givers.some(({ memberId, passkey, said }) => holds(memberId, gift, passkey, said)),
  );
}

/** What has to be true of the people who approve a change that gives more than its caller holds. */
export interface Approvers {
  /** What the caller gives and does not hold. */
  readonly gifts: readonly Gift[];
  /** The logins that hold too little of it. Another login of the same person can hold it (`loginAlone`). */
  readonly tooLittle: readonly MemberId[];
  /**
   * Whether these Members together always hold it, whoever of them says yes. One person has to hold each part, as
   * `commit` checks it in the end.
   */
  readonly enough: (asked: readonly MemberId[], needs: readonly Requirement[]) => boolean;
  /** Whose yes counts only with a passkey, because their own access to a part of it needs one. Empty where it is enough without. */
  readonly provers: (asked: readonly MemberId[], needs: readonly Requirement[]) => readonly MemberId[];
}
/** null: its caller holds all that it gives. */
export function approversOfGifts(
  before: Graph,
  after: Graph,
  caller: Giver,
  back: boolean,
  now: number,
): Approvers | null {
  const { gifts, holds } = compare(before, after, back, now);
  const open = gifts.filter((gift) => !holds(caller.memberId, gift, caller.passkey));
  return open.length === 0
    ? null
    : approversWho(before, caller, open, (id, proved) => open.map((gift) => holds(id, gift, proved)), now);
}
/** The same for easier conditions (`holdsKitshn`). */
export function approversOfKitshn(graph: Graph, caller: Giver, now: number): Approvers | null {
  const holds = (memberId: MemberId, passkey: boolean) => holdsKitshn(graph, [{ memberId, passkey }], now);
  if (holdsKitshn(graph, [caller], now)) return null;
  return approversWho(graph, caller, [], (id, proved) => [holds(id, proved)], now);
}
/** `held`: for each part that the caller does not hold, whether this login holds it. */
function approversWho(
  before: Graph,
  caller: Giver,
  open: readonly Gift[],
  held: (id: MemberId, proved: boolean) => readonly boolean[],
  now: number,
): Approvers {
  const all = (id: MemberId, proved: boolean) => held(id, proved).every(Boolean);
  const logins = [...before.members.values()].flatMap(({ kind, id }) => (kind === "leaf" ? [id] : []));
  /** Whoever holds nothing of what the call needs cannot say yes to any of it. */
  const answers = (id: MemberId, needs: readonly Requirement[]) =>
    needs.some(({ level, op, ...on }) =>
      coversGrant(before, id, { ...on, level, ops: op === null ? null : [op], endsAt: now }, now, () => true),
    );
  const groupsOf = (asked: readonly MemberId[], needs: readonly Requirement[]) =>
    [...new Set(asked)].map((id) =>
      [...leavesOf(before, id)].filter(
        (leaf) => isApprover(before, leaf, id, caller.memberId, true) && answers(leaf, needs),
      ),
    );
  const enough = (groups: readonly (readonly MemberId[])[], proved: boolean) => {
    const each = groups.map((group) => group.map((id) => held(id, proved)));
    return held(caller.memberId, proved).every((_, part) =>
      each.some((group) => group.length > 0 && group.every((parts) => parts[part])),
    );
  };
  return {
    gifts: open,
    tooLittle: logins.filter((id) => !all(id, true)).map(loginAlone),
    enough: (asked, needs) => enough(groupsOf(asked, needs), true),
    provers: (asked, needs) => {
      const groups = groupsOf(asked, needs);
      if (enough(groups, false)) return [];
      return [...new Set(groups.flat())].filter((id) => {
        const without = held(id, false);
        return held(id, true).some((holds, part) => holds && !without[part]);
      });
    },
  };
}
