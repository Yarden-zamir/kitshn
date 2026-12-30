// Property test: on random graphs, the rule, the Access compiler, the daemon grant tables and K-105 agree
// with each other and with a naive oracle that reads the raw Wires without the audience engine.
import { describe, expect, it } from "vitest";
import { compileAccess, daemonGrants } from "./compile.ts";
import { checkK105 } from "./k105.ts";
import { buildGraph } from "./build.ts";
import {
  AT_PAGE,
  EVERYONE_MEMBER_ID,
  LEVELS,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  atLeast,
  cardTarget,
  isRestrictedVerifier,
  roomTarget,
  type GraphInput,
  type Level,
  type MemberId,
  type Target,
  type Wire,
} from "./model.ts";
import { isPlaceCard } from "./card.ts";
import { evaluateRule, type Requirement } from "./rule.ts";
import { RANDOM_NOW, RANDOM_OPS, randomGraph } from "./testkit.ts";
import { evaluateViewRule } from "./view-rule.ts";

const SEEDS = 250;
const NEVER = Number.MAX_SAFE_INTEGER;

/** The oracle: the spec of section 2.2 written out against the raw input. */
function oracle(input: GraphInput) {
  const memberOf = (id: MemberId) => input.members.find((member) => member.id === id);
  const leaves = (id: MemberId): MemberId[] => {
    const member = memberOf(id);
    if (!member) throw new Error(`no member ${id}`);
    if (member.kind === "leaf") return [member.id];
    return (member.kind === "identity" ? member.leafIds : member.memberIds).flatMap(leaves);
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
  const personOf = (leaf: MemberId) =>
    input.members.find((member) => member.kind === "identity" && member.leafIds.includes(leaf))?.id ?? leaf;
  const isPerson = (leaf: MemberId) => verifierOf(leaf) === "person";
  /**
   * A Wire reaches a caller through its own leaf, or through `everyone` unless `ownOnly`. Only a person proves a
   * passkey, and `everyone` is no person. What everybody holds makes no view stronger.
   */
  const covering = (
    leaf: MemberId,
    need: Requirement,
    passkey: boolean,
    now: number,
    ownOnly: boolean,
    /** Whose passkey counts: a view has the one of its person. */
    prover = leaf,
  ) =>
    input.wires.filter(
      (w: Wire) =>
        chain(need).includes(`${w.targetKind}:${w.targetId}`) &&
        (w.endsAt === null || now < w.endsAt) &&
        ((leaves(w.who).includes(leaf) && (!w.needsPasskey || (passkey && isPerson(prover)))) ||
          (!ownOnly &&
            verifierOf(leaf) !== "view" &&
            leaves(w.who).includes(EVERYONE_MEMBER_ID) &&
            !w.needsPasskey)) &&
        atLeast(w.level, need.level) &&
        (need.op === null ? w.ops === null : w.ops === null || w.ops.some((p) => patternCovers(p, need.op))),
    );
  /** What the Wires alone give: Access and grant tables follow this. */
  const audienceVerdict = (
    leaf: MemberId,
    need: Requirement,
    passkey: boolean,
    now: number,
    ownOnly = false,
  ) => {
    if (isRestrictedVerifier(verifierOf(leaf))) return "refuse";
    const wires = covering(leaf, need, passkey, now, ownOnly);
    if (wires.some((w) => w.asks === null)) return "run";
    // Somebody else answers, or a login of the same person if the Wire lets them.
    return wires.some(
      (w) =>
        w.asks !== null &&
        w.asks !== AT_PAGE &&
        leaves(w.asks).some((id) =>
          personOf(id) === personOf(leaf)
            ? w.self !== false && isPerson(id)
            : !["proxy_token", "oauth", "view"].includes(verifierOf(id)!),
        ),
    )
      ? "ask"
      : "refuse";
  };
  type Asked = { readonly page: boolean; readonly member: boolean };
  /** `access/view`: what a call asks for with this person at the page, who said yes or did not yet. null: refused. */
  const pageVerdict = (
    leaf: MemberId,
    need: Requirement,
    passkey: boolean,
    now: number,
    person: MemberId,
    said: boolean,
  ): Asked | null => {
    if (isRestrictedVerifier(verifierOf(leaf))) return null;
    const isView = verifierOf(leaf) === "view";
    const wires = covering(leaf, need, passkey, now, false, isView ? person : leaf);
    if (wires.some((w) => w.asks === null)) return { page: false, member: false };
    if (wires.some((w) => w.asks === AT_PAGE) && isPerson(person)) {
      const theirs =
        leaf === person
          ? { page: true, member: false }
          : pageVerdict(person, need, passkey, now, person, said);
      if (theirs !== null) return { page: !said, member: theirs.member };
    }
    const asker = isView ? person : leaf;
    const answered = wires.some(
      (w) =>
        w.asks !== null &&
        w.asks !== AT_PAGE &&
        leaves(w.asks).some((id) =>
          personOf(id) === personOf(asker)
            ? w.self !== false && isPerson(id)
            : !["proxy_token", "oauth", "view"].includes(verifierOf(id)!),
        ),
    );
    return answered ? { page: false, member: true } : null;
  };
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
        return input.cards.some((card) => card.id === member.externalId && isPlaceCard(card));
      return member.verifier === "person" || member.verifier === "token";
    },
    /** The daemon grant tables also hold places (the direct path). */
    isDaemonReach: (leaf: MemberId) => ["person", "token", "place"].includes(verifierOf(leaf) ?? ""),
    audienceVerdict,
    pageVerdict,
    inPrivate,
  };
}

describe("property: every consumer of the audience agrees", () => {
  // 250 graphs take about 5 s on a busy CI runner, near the default timeout of 5 s.
  it(`holds on ${SEEDS} random graphs`, { timeout: 20_000 }, () => {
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
                    truth.audienceVerdict(leaf, need, passkey, now),
                    `${at} ${JSON.stringify({ need, leaf, passkey, now })}`,
                  );
                  seen[got]++;
                  // Private holds no Wires of its own, so a run there comes from the top Room or from the card.
                  if (truth.inPrivate(target) && got === "run") seen.privateRun++;
                }

        for (const card of input.cards) {
          const runs = (leaf: MemberId, level: Level, passkey: boolean, ownOnly = false) =>
            truth.audienceVerdict(
              leaf,
              { ...cardTarget(card.id), level, op: null },
              passkey,
              now,
              ownOnly,
            ) === "run";
          const access = compileAccess(graph, card.id, now);
          const daemon = daemonGrants(graph, card.id, now);
          const publicView = runs(EVERYONE_MEMBER_ID, "view", false);
          seen.bypass += Number(access.bypass);
          seen.access += access.allow.length;

          // 2. Everyone viewing is one fact in every projection: a full-level `everyone` Wire.
          same([access.bypass, daemon.public], [publicView, publicView], `${at} public`);

          for (const leaf of leafIds) {
            // 3. Access holds a leaf exactly when its own Wires run the full level, and lets it in (an entry or
            // the Bypass) exactly when the rule does.
            const plain = access.allow.some((e) => e.leafId === leaf && !e.needsPasskey);
            const any = access.allow.some((e) => e.leafId === leaf);
            same(plain, truth.isReach(leaf) && runs(leaf, "view", false, true), `${at} access ${leaf}`);
            same(any, truth.isReach(leaf) && runs(leaf, "view", true, true), `${at} access+passkey ${leaf}`);
            if (truth.isReach(leaf)) {
              same(access.bypass || plain, runs(leaf, "view", false), `${at} reach ${leaf}`);
              same(access.bypass || any, runs(leaf, "view", true), `${at} reach+passkey ${leaf}`);
            }

            // 4. The daemon level is the highest level that the leaf's own Wires run without and with a passkey;
            // `public` adds `view` for anyone.
            const rowLevel = (passkey: boolean) =>
              daemon.rows
                .filter((r) => r.leafId === leaf && (passkey || !r.needsPasskey))
                .map((r) => r.level)
                .reduce<Level | null>((best, l) => (best === null || atLeast(l, best) ? l : best), null);
            for (const passkey of [false, true]) {
              const ruleLevel = LEVELS.toReversed().find((level) => runs(leaf, level, passkey, true)) ?? null;
              same(
                rowLevel(passkey),
                truth.isDaemonReach(leaf) ? ruleLevel : null,
                `${at} daemon ${leaf} ${passkey}`,
              );
            }
          }
        }

        // 5. K-105 passes exactly when a person's own Wires still run `control` on the top Room after every timed
        // Wire ended. A Wire of `everyone` keeps nobody in: it is no person's.
        const k105 = checkK105(graph, now);
        const owners = leafIds.filter(
          (leaf) =>
            truth.isPerson(leaf) &&
            truth.audienceVerdict(
              leaf,
              { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: null },
              true,
              NEVER,
              true,
            ) === "run",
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

/** Few graphs hold a view, a yes at the page and a named approver at once. */
const VIEW_SEEDS = 2_000;
describe("property: a call through a view is the smaller of two", () => {
  it(`holds on ${VIEW_SEEDS} random graphs`, { timeout: 20_000 }, () => {
    const seen = { run: 0, atPage: 0, member: 0, both: 0, person: 0, view: 0, neither: 0 };
    const failures: string[] = [];
    for (let seed = 1; seed <= VIEW_SEEDS; seed++) {
      const input = randomGraph(seed);
      const graph = buildGraph(input);
      const truth = oracle(input);
      const leaves = input.members.flatMap((member) => (member.kind === "leaf" ? [member] : []));
      const targets: Target[] = [
        ...input.rooms.map((room) => roomTarget(room.id)),
        ...input.cards.map((card) => cardTarget(card.id)),
      ];
      const people = leaves.filter(({ verifier }) => verifier === "person" || verifier === "token");
      for (const { id: view } of leaves.filter(({ verifier }) => verifier === "view"))
        for (const { id: caller } of people)
          for (const target of targets)
            for (const level of LEVELS)
              for (const passkey of [false, true])
                for (const said of [false, true]) {
                  const need: Requirement = { ...target, level, op: RANDOM_OPS[0] };
                  const page = { id: "tab", change: "one", yes: said ? { id: "tab", change: "one" } : null };
                  const got = evaluateViewRule(
                    graph,
                    { caller, passkey, requirements: [need], view, page },
                    RANDOM_NOW,
                  );
                  const theirs = truth.pageVerdict(caller, need, passkey, RANDOM_NOW, caller, said);
                  const its = truth.pageVerdict(view, need, passkey, RANDOM_NOW, caller, said);
                  const asks = { page: theirs?.page || its?.page, member: theirs?.member || its?.member };
                  const want =
                    theirs === null || its === null
                      ? "refuse"
                      : asks.page || asks.member
                        ? `ask ${asks.page} ${asks.member}`
                        : "run";
                  const is =
                    got.verdict === "ask"
                      ? `ask ${got.atPage !== undefined} ${got.pending.length > 0}`
                      : got.verdict;
                  if (is !== want)
                    failures.push(`seed ${seed} ${caller} ${view} ${level}: ${is}, want ${want}`);
                  if (got.verdict === "refuse") seen[got.lacks === "both" ? "neither" : got.lacks]++;
                  else if (got.verdict === "run") seen.run++;
                  else seen[asks.page && asks.member ? "both" : asks.page ? "atPage" : "member"]++;
                }
    }
    expect(failures).toEqual([]);
    // The seeds reach each outcome, or the property would say nothing about it.
    for (const [outcome, count] of Object.entries(seen)) expect(count, outcome).toBeGreaterThan(0);
  });
});
