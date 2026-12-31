// Who is asked, for random shares, against a second and much simpler reading of the same rules. The seed is fixed, so each
// run tests the same shares.
import { expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { addMemberEdge, putMember } from "../src/v3/db/store.ts";
import { type Answer, approval, type Fixture, fixture, HOUR, settings } from "./two-approvals.ts";

const PEOPLE = ["ann", "jo", "kim", "lee", "owner"];
const TEAM = ["jo", "kim", "lee"];
/** The agent bot and the login kim are one person. */
const ONE = ["bot", "kim"];
/** From a place to the ones above it. */
const ABOVE: Readonly<Record<string, readonly string[]>> = {
  app: ["app", "garden", "kitshn"],
  garden: ["garden", "kitshn"],
};
interface Share {
  readonly id: string;
  readonly who: string;
  readonly targetId: string;
  readonly level: string;
  readonly ops: readonly string[] | null;
  /** Each of these has to say yes. None: the share asks nobody. */
  readonly asks: readonly string[];
  readonly endsAt: number | null;
  /** Whether the person behind the call may approve it, from a login of theirs. */
  readonly self: boolean;
}
const covers = (ops: Share["ops"], op: string) =>
  ops === null ||
  ops.some((each) => each === op || (each.endsWith(".*") && op.startsWith(each.slice(0, -1))));

/** The shares of somebody that cover this operation at a place, the nearest place first. */
const near = (shares: readonly Share[], who: string, op: string, on: string) =>
  ABOVE[on]!.map((place) =>
    shares.filter(
      (share) =>
        share.who === who && share.targetId === place && share.level === "control" && covers(share.ops, op),
    ),
  );
const free = (share: Share) => share.asks.length === 0;
/** What a call changes, and the access that it gives to somebody. */
interface Call {
  readonly op: string;
  readonly on: string;
  readonly gives?: undefined | Pick<Share, "level" | "ops" | "endsAt">;
}
const LEVELS = ["view", "use", "control"];
/** Nobody gives what they do not have: not more, not for longer, and not without a question that their own share asks. */
const has = (shares: readonly Share[], who: string, { on, gives }: Call) =>
  gives === undefined ||
  shares.some(
    (share) =>
      share.who === who &&
      ABOVE[on]!.includes(share.targetId) &&
      free(share) &&
      LEVELS.indexOf(share.level) >= LEVELS.indexOf(gives.level) &&
      (share.ops === null || (gives.ops?.every((op) => covers(share.ops, op)) ?? false)) &&
      (share.endsAt === null || (gives.endsAt !== null && gives.endsAt <= share.endsAt)),
  );
/**
 * The rules in short, as each answer that they allow. Whoever approves holds the same without asking anybody. For
 * something of their own, the share has to allow it. A share that asks two people needs two. Of the shares that somebody
 * can answer, the one that asks the fewest decides, and of those the nearest. Where nobody that a share names can give it,
 * an owner can.
 */
function expected(shares: readonly Share[], who: string, call: Call): readonly string[] {
  const { op, on } = call;
  const mine = near(shares, who, op, on);
  if (mine.flat().length === 0) return ["no"];
  const may = (person: string) =>
    near(shares, person, op, on).some((all) => all.some(free)) && has(shares, person, call);
  if (may(who)) return ["runs"];
  // Whoever may do it alone and gives too much is refused, also where another share of theirs could ask somebody.
  if (mine.flat().some(free)) return ["no"];
  const able = (self: boolean) => (person: string) =>
    (self || !(ONE.includes(person) && ONE.includes(who))) && may(person);
  for (const many of [1, 2])
    for (const here of mine) {
      const answers = here
        .filter(({ asks }) => asks.length === many)
        .map(({ asks, self }) => asks.map((each) => (each === "team" ? TEAM : [each]).filter(able(self))))
        // Nobody answers for two. Whoever would leave nobody for the other one is not offered either.
        .map((rows) =>
          rows.map((people, at) =>
            people.filter((each) => rows.every((other, n) => n === at || other.some((x) => x !== each))),
          ),
        )
        .filter((rows) => rows.every((people) => people.length > 0));
      if (answers.length > 0) return answers.map(asksText);
    }
  // Only for giving access, and never past a share that asks two people.
  if (call.gives === undefined || !mine.flat().some(({ asks }) => asks.length < 2)) return ["no"];
  return shares
    .filter(
      (share) =>
        share.targetId === "kitshn" &&
        share.level === "control" &&
        share.ops === null &&
        free(share) &&
        share.endsAt === null,
    )
    .map((share) => asksText([[share.who]]));
}
const asksText = (rows: readonly (readonly string[])[]) =>
  "asks " +
  rows
    .map((people) => people.join())
    .toSorted()
    .join(" and ");

const rng = (seed: number) => () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
/** The calls to choose from, each with the operation, its input and the place that it changes. */
type Choice = readonly [op: string, input: object, on: string, gives?: Call["gives"]];
const START = Date.now();
const CALLS: Readonly<Record<string, (r: () => number, n: number) => readonly Choice[]>> = {
  "a change of the map": (_, n) => [
    ["card.set_data", { cardId: "app", name: "n" + n }, "app"],
    ["room.rename", { roomId: "garden", name: "g" + n }, "garden"],
  ],
  "a share": (r) => {
    const pick = <T>(of: readonly T[]) => of[Math.floor(r() * of.length)]!;
    const gives = {
      level: pick(LEVELS),
      ops: pick([null, null, ["card.set_data"]]),
      endsAt: pick([null, START + HOUR / 2]),
    };
    const terms = { ...gives, asks: null, needsPasskey: false };
    return ["app", "garden"].flatMap((targetId): Choice[] => {
      const on = { ...terms, targetKind: targetId === "app" ? "card" : "room", targetId };
      return [
        ["wire.share", { ...on, who: [{ memberId: "shop" }] }, targetId, gives],
        ["wire.set", { ...on, wireId: null, who: "shop" }, targetId, gives],
      ];
    });
  },
};
for (const [what, calls] of Object.entries(CALLS))
  for (const block of [1, 2, 3, 4])
    it(`${what}: the nearest share that somebody can answer decides, set ${block}`, { timeout: 60_000 }, () =>
      runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_o, state) => {
        const f: Fixture = await fixture(state);
        f.unshare();
        for (const id of ["lee", "ann"])
          putMember(f.sql, {
            id,
            kind: "leaf",
            verifier: "person",
            externalId: id + "@example.com",
            body: {},
          } as never);
        putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } });
        for (const id of TEAM) addMemberEdge(f.sql, "team", id);
        putMember(f.sql, { kind: "identity", id: "one", body: { name: "One" } });
        for (const id of ONE) addMemberEdge(f.sql, "one", id);
        const r = rng(1000 + block);
        const pick = <T>(of: readonly T[]) => of[Math.floor(r() * of.length)]!;
        const wrong: string[] = [];
        const seen: Record<string, number> = {};
        for (let n = 0; n < 60; n++) {
          f.sql.exec("DELETE FROM wires WHERE id<>'admin'");
          f.sql.exec("DELETE FROM request_parents");
          const who = pick(["bot", "kim"]);
          const shares: Share[] = [];
          const put = (share: Share) => shares.push(share);
          const plain = {
            level: "control",
            ops: null,
            asks: [],

            endsAt: null,
            self: true,
          };
          shares.push({ ...plain, id: "admin", who: "owner", targetId: "kitshn" });
          for (const id of ["jo", "lee", "ann", "kim"])
            put({
              ...plain,
              id: "h-" + id,
              who: id,
              targetId: pick(["kitshn", "kitshn", "garden", "app"]),
              level: r() < 0.8 ? "control" : "use",
              ops: r() < 0.8 ? null : pick([["card.*"], ["room.*"], ["wire.*"]]),
            });
          for (let i = 0; i < 1 + Math.floor(r() * 3); i++)
            put({
              id: Math.floor(r() * 1e9).toString(36),
              who,
              targetId: pick(["app", "garden", "kitshn"]),
              level: r() < 0.85 ? "control" : "use",
              ops: r() < 0.8 ? null : pick([["card.*"], ["room.*"], ["card.set_data"], ["wire.*"]]),
              asks: pick([
                [],
                ["jo"],
                ["lee"],
                ["ann"],
                ["owner"],
                ["team"],
                ["team"],
                ["jo", "ann"],
                ["team", "jo"],
                ["team", "owner"],
              ]),
              self: r() < 0.5,
              endsAt: r() < 0.9 ? null : Date.now() + HOUR,
            });
          f.shareAll(
            shares.slice(1).map(({ asks, self, ...share }) => ({
              ...share,
              targetKind: share.targetId === "app" ? "card" : "room",
              requirements: asks.map((id) => ({ ...approval(id), self })),
            })) as never,
          );
          f.changed();
          const [op, input, on, gives] = pick(calls(r, n));
          // Only a login of kitshn can ask an owner for more than it holds.
          f.newLogin("kim");
          const answer: Answer = await (who === "kim" ? f.own(who, op, input) : f.op(who, op, input));
          const rows = new Map<string, string[]>();
          if (answer.askId)
            for (const by of PEOPLE)
              for (const row of (await f.view(by, answer.askId))?.rows ?? []) {
                const able = rows.get(row.id) ?? [];
                rows.set(row.id, row.actions.includes("approve") ? [...able, by] : able);
              }
          const got = answer.ok ? "runs" : answer.askId ? asksText([...rows.values()]) : "no";
          const want = expected(shares, who, { op, on, gives });
          const kind = got.split(" ")[0]!;
          seen[kind] = (seen[kind] ?? 0) + 1;
          if (!want.includes(got))
            wrong.push(JSON.stringify({ n, who, op, got, want, shares, says: answer.error?.message }));
        }
        expect(wrong).toEqual([]);
        // Else it would test only one of them.
        for (const each of ["runs", "asks", "no"]) expect(seen[each], each).toBeGreaterThan(0);
        await f.done();
      }),
    );
