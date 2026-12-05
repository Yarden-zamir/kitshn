// Property test: on random graphs, the rule, the Access compiler, the daemon grant tables, the doors and K-105 agree
// with each other and with a naive oracle that reads the raw Wires without the audience engine. The rule alone adds
// the admin path into Private.
import { describe, expect, it } from "vitest";
import { effectiveAudience } from "./audience.ts";
import { compileAccess, daemonGrants, doorProjection } from "./compile.ts";
import { checkK105 } from "./k105.ts";
import {
  LEVELS,
  PLACE_KIND,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  atLeast,
  buildGraph,
  cardTarget,
  roomTarget,
  type GraphInput,
  type Level,
  type MemberId,
  type Target,
  type Wire,
} from "./model.ts";
import { evaluateRule, type Requirement } from "./rule.ts";
import { RANDOM_NOW, RANDOM_OPS, randomGraph } from "./testkit.ts";

const SEEDS = 250;
const NEVER = Number.MAX_SAFE_INTEGER;

/** The oracle: the spec of section 2.2 written out against the raw input. */
function oracle(input: GraphInput) {
  const memberOf = (id: MemberId) => input.members.find((member) => member.id === id);
  const leaves = (id: MemberId): MemberId[] => {
    const member = memberOf(id);
    if (!member) throw new Error(`no member ${id}`);
    return member.kind === "leaf" ? [member.id] : member.memberIds.flatMap(leaves);
  };
  const chain = (target: Target): string[] => {
    const roomChain = (roomId: string): string[] => {
      const parent = input.rooms.find((room) => room.id === roomId)?.parentRoomId ?? null;
      const top =
        roomId !== KITSHN_ROOM_ID && input.rooms.some((room) => room.id === KITSHN_ROOM_ID)
          ? [`room:${KITSHN_ROOM_ID}`]
          : [];
      return [`room:${roomId}`, ...(parent === null ? [] : [`room:${parent}`]), ...top];
    };
    if (target.targetKind === "room") return roomChain(target.targetId);
    const card = input.cards.find((c) => c.id === target.targetId);
    if (!card) throw new Error("no card");
    return [`card:${card.id}`, ...roomChain(card.roomId)];
  };
  /** Section 2.1: an `ops` entry is an op name, `<namespace>.*` or `*`. */
  const patternCovers = (pattern: string, op: string | null) =>
    pattern === "*" || pattern === op || pattern === `${op?.split(".")[0]}.*`;
  const verifierOf = (leaf: MemberId) => {
    const member = memberOf(leaf);
    return member?.kind === "leaf" ? member.verifier : null;
  };
  const isPerson = (leaf: MemberId) => verifierOf(leaf) === "person";
  const covering = (leaf: MemberId, need: Requirement, passkey: boolean, now: number) =>
    input.wires.filter(
      (w: Wire) =>
        chain(need).includes(`${w.targetKind}:${w.targetId}`) &&
        (w.endsAt === null || now < w.endsAt) &&
        leaves(w.who).includes(leaf) &&
        atLeast(w.level, need.level) &&
        (need.op === null
          ? w.ops === null
          : w.ops === null || w.ops.some((p) => patternCovers(p, need.op))) &&
        (!w.needsPasskey || (passkey && isPerson(leaf))),
    );
  /** What the Wires alone give: Access, grant tables and doors follow this. */
  const audienceVerdict = (leaf: MemberId, need: Requirement, passkey: boolean, now: number) => {
    const wires = covering(leaf, need, passkey, now);
    if (wires.some((w) => w.asks === null)) return "run";
    const askable = wires.some(
      (w) => w.asks !== null && leaves(w.asks).some((approver) => approver !== leaf),
    );
    return askable ? "ask" : "refuse";
  };
  const admin = input.cards.find((card) => card.kind === "admin");
  if (!admin) throw new Error("random graphs always have an admin card");
  const inPrivate = (target: Target) =>
    target.targetKind === "room"
      ? target.targetId === PRIVATE_ROOM_ID
      : input.cards.find((c) => c.id === target.targetId)?.roomId === PRIVATE_ROOM_ID;
  return {
    isPerson,
    /** Access holds persons, tokens and machines: place leaves that name a place card (K-107). */
    isReach: (leaf: MemberId) => {
      const member = memberOf(leaf);
      if (member?.kind !== "leaf") return false;
      if (member.verifier === "place")
        return input.cards.some((card) => card.id === member.externalId && card.kind === PLACE_KIND);
      return member.verifier === "person" || member.verifier === "token";
    },
    /** The daemon grant tables also hold places (Path A). */
    isDaemonReach: (leaf: MemberId) => ["person", "token", "place"].includes(verifierOf(leaf) ?? ""),
    audienceVerdict,
    /** The rule: the audience, plus full `control` on admin covering every op requirement. */
    verdict(leaf: MemberId, need: Requirement, passkey: boolean, now: number) {
      const plain = audienceVerdict(leaf, need, passkey, now);
      const full: Requirement = { ...cardTarget(admin.id), level: "control", op: null };
      const ownsAdmin = covering(leaf, full, passkey, now).some((w) => w.asks === null);
      return plain !== "run" && ownsAdmin ? "run" : plain;
    },
    inPrivate,
  };
}

describe("property: every consumer of the audience agrees", () => {
  it(`holds on ${SEEDS} random graphs`, () => {
    const seen = { run: 0, ask: 0, refuse: 0, k105ok: 0, k105fail: 0, bypass: 0, access: 0, privateRun: 0 };
    // Plain comparisons in the loops: thousands of `expect` calls make the test slow.
    const failures: string[] = [];
    const same = (got: unknown, want: unknown, where: string) => {
      if (JSON.stringify(got) !== JSON.stringify(want))
        failures.push(`${where}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const input = randomGraph(seed);
      const graph = buildGraph(input);
      const truth = oracle(input);
      const leafIds = input.members.flatMap((m) => (m.kind === "leaf" ? [m.id] : []));
      const targets: Target[] = [
        ...input.rooms.map((room) => roomTarget(room.id)),
        ...input.cards.map((card) => cardTarget(card.id)),
      ];
      const at = `seed ${seed}`;

      for (const now of [RANDOM_NOW, RANDOM_NOW + 300]) {
        // 1. The rule agrees with the oracle on every leaf, target, level, op and passkey state.
        for (const target of targets)
          for (const leaf of leafIds)
            for (const level of LEVELS)
              for (const op of [null, ...RANDOM_OPS])
                for (const passkey of [false, true]) {
                  const need: Requirement = { ...target, level, op };
                  const got = evaluateRule(
                    graph,
                    { caller: leaf, passkey, requirements: [need] },
                    now,
                  ).verdict;
                  same(
                    got,
                    truth.verdict(leaf, need, passkey, now),
                    `${at} ${JSON.stringify({ need, leaf, passkey, now })}`,
                  );
                  seen[got]++;
                  if (
                    truth.inPrivate(target) &&
                    got === "run" &&
                    truth.audienceVerdict(leaf, need, passkey, now) !== "run"
                  )
                    seen.privateRun++;
                }

        for (const card of input.cards) {
          // The admin path into Private is the rule's alone, so the projections follow the Wires (check 1 ties both).
          const runs = (leaf: MemberId, level: Level, passkey: boolean) =>
            truth.audienceVerdict(leaf, { ...cardTarget(card.id), level, op: null }, passkey, now) === "run";
          const access = compileAccess(graph, card.id, now);
          const daemon = daemonGrants(graph, card.id, now);
          const doors = doorProjection(graph, card.id, now);
          const publicView = effectiveAudience(graph, cardTarget(card.id), now).publicView;
          seen.bypass += Number(access.bypass);
          seen.access += access.allow.length;

          // 2. Public view is one fact in every projection.
          same(
            [access.bypass, daemon.public, doors.openToAll],
            [publicView, publicView, publicView],
            `${at} public`,
          );

          for (const leaf of leafIds) {
            // 3. Access holds a leaf exactly when the rule runs the full level for it.
            const plain = access.allow.some((e) => e.leafId === leaf && !e.needsPasskey);
            const any = access.allow.some((e) => e.leafId === leaf);
            same(plain, truth.isReach(leaf) && runs(leaf, "view", false), `${at} access ${leaf}`);
            same(any, truth.isReach(leaf) && runs(leaf, "view", true), `${at} access+passkey ${leaf}`);

            // 4. The daemon level is the highest level that the rule runs without and with a passkey.
            const rowLevel = (passkey: boolean) =>
              daemon.rows
                .filter((r) => r.leafId === leaf && (passkey || !r.needsPasskey))
                .map((r) => r.level)
                .reduce<Level | null>((best, l) => (best === null || atLeast(l, best) ? l : best), null);
            for (const passkey of [false, true]) {
              const ruleLevel = LEVELS.toReversed().find((level) => runs(leaf, level, passkey)) ?? null;
              same(
                rowLevel(passkey),
                truth.isDaemonReach(leaf) ? ruleLevel : null,
                `${at} daemon ${leaf} ${passkey}`,
              );
            }

            // 5. Doors open for exactly the persons in Access, unless the card is public.
            if (!doors.openToAll)
              same(
                doors.people.some((p) => p.leafId === leaf),
                truth.isPerson(leaf) && any,
                `${at} door ${leaf}`,
              );
          }
        }

        // 6. K-105 passes exactly when a person still runs `control` on admin after every timed Wire ended.
        const k105 = checkK105(graph, now);
        const admin = input.cards.find((card) => card.kind === "admin");
        if (!admin) throw new Error("random graphs always have an admin card");
        const owners = leafIds.filter(
          (leaf) =>
            truth.isPerson(leaf) &&
            evaluateRule(
              graph,
              {
                caller: leaf,
                passkey: true,
                requirements: [{ ...cardTarget(admin.id), level: "control", op: null }],
              },
              NEVER,
            ).verdict === "run",
        );
        same(
          k105,
          owners.length > 0
            ? { ok: true, owners: owners.toSorted() }
            : { ok: false, reason: "no-permanent-owner" },
          `${at} k105`,
        );
        seen[k105.ok ? "k105ok" : "k105fail"]++;
      }
    }
    expect(failures.slice(0, 10)).toEqual([]);
    // The generator must reach every outcome, or the property proves little.
    for (const [outcome, count] of Object.entries(seen)) expect(count, outcome).toBeGreaterThan(0);
  });
});
