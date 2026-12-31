// The review of a share or of the settings says whom the call then asks. Both are tried on many maps that a fixed seed
// makes, so that no rule of the one can part from the other.
import { KITSHN_ROOM_ID, parseWireRequirements, type WireRequirement } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { addMemberEdge, putMember, putWire, type Wire } from "../src/v3/db/store.ts";
import { accessToken } from "./access.ts";
import { verification } from "./identity-login.ts";
import { approval, type Fixture, scenario } from "./two-approvals.ts";

const HOUR = 3_600_000;
/** Mulberry32: the same maps in each run. */
function chooser(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return <T>(all: readonly T[]): T => all[Math.floor(next() * all.length)]!;
}
const CONDITIONS = [
  [],
  [approval("jo")],
  [approval("owner")],
  [approval("bot")],
  [approval("team")],
  [approval("jo"), approval("owner")],
  [approval("jo"), approval("bot")],
  [verification as unknown as WireRequirement],
  [approval("jo"), verification as unknown as WireRequirement],
].map((rows) => parseWireRequirements(rows));
const plain = {
  targetKind: "room",
  level: "control",
  asks: null,
  needsPasskey: false,
  endsAt: null,
} as const;

/** Another map: what kim holds and under which conditions, and what the others hold. */
function newMap(f: Fixture, pick: ReturnType<typeof chooser>) {
  f.sql.exec("DELETE FROM request_parents");
  f.sql.exec("DELETE FROM command_receipts");
  f.sql.exec("DELETE FROM wires WHERE id<>'admin'");
  putWire(f.sql, { ...plain, id: "sees", targetId: KITSHN_ROOM_ID, who: "kim", ops: ["state.read"] } as Wire);
  const ops = [null, null, ["wire.*"], ["wire.set"], ["verification.set"]] as const;
  const places = ["garden", KITSHN_ROOM_ID];
  for (const who of ["jo", "bot"])
    if (pick([true, true, false]))
      putWire(f.sql, {
        ...plain,
        id: who + "-holds",
        targetId: pick(places),
        who,
        ops: pick(ops),
        needsPasskey: who === "jo" && pick([true, false, false]),
        endsAt: pick([null, null, Date.now() + HOUR]),
      } as Wire);
  const shares = Array.from({ length: pick([1, 1, 2, 3]) }, (_, at) => ({
    id: `kim-${at}`,
    targetId: pick(places),
    who: "kim",
    ops: pick(ops),
    endsAt: pick([null, null, null, Date.now() + HOUR]),
    requirements: pick(CONDITIONS),
  }));
  f.shareAll(shares as never);
  f.changed();
  return shares;
}
const REFUSED = ["refused"];
/** Whom the review names, and whom the same call then asks. [] : nobody, so it runs. */
async function compare(f: Fixture, op: string, edit: object, input: object) {
  f.newLogin("kim");
  const { viewer, revision } = await f.identity<Record<string, string>>("kim", "sharing/snapshot", {});
  const proposal = { viewer, revision, requestId: crypto.randomUUID(), ...edit };
  const read = await f.identity<{ effects?: string[]; reviewKey: string }>("kim", "sharing/review", proposal);
  const review = read.effects?.flatMap((each) => (each.startsWith("Required ") ? [each.slice(9)] : []));
  const reviewedWire = { viewerId: "kim", review: { proposal, reviewKey: read.reviewKey } };
  const rowsOf = async ({ ok, askId }: { ok: boolean; askId?: string }) =>
    askId
      ? (await f.view("kim", askId))!.rows.map(({ kind, label }) => `${kind} · ${label}`)
      : ok
        ? []
        : REFUSED;
  const answer = await f.own("kim", op, review ? { input, reviewedWire } : input);
  let call = await rowsOf(answer);
  // A passkey comes first. This is the same call after that, from the page of kitshn, whose login can ask somebody too.
  const passkey = "verification · Passkey login at Cloudflare · 10 minutes";
  if (answer.error?.message.endsWith("Do it in the map.") || String(call) === passkey) {
    const page = await f.browser("kim");
    const sent = await page("/op/passkey/" + op, {
      method: "POST",
      body: JSON.stringify(input),
      headers: {
        "content-type": "application/json",
        "cf-access-jwt-assertion": await accessToken("step", { email: "kim@example.com" }),
      },
    });
    const next = await rowsOf(await sent.json<{ ok: boolean; askId?: string }>());
    // One passkey answers both, so it is named once.
    call = next === REFUSED ? REFUSED : [...new Set([passkey, ...next])];
  }
  return { review: (review ?? REFUSED).sort(), call: call.sort(), why: answer.error?.message };
}
const ready = (f: Fixture) => {
  putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } });
  for (const who of ["jo", "owner"]) addMemberEdge(f.sql, "team", who);
};
/** Small lots, so that a slow computer has time for each. */
const [LOTS, MAPS] = [4, 30];
const newShare = (pick: ReturnType<typeof chooser>) => ({
  who: pick(["shop", "bot"]),
  targetKind: "card",
  targetId: "app",
  level: pick(["view", "use", "control"]),
  ops: null,
  endsAt: pick([null, null, Date.now() + HOUR / 2]),
  // The repository and the agent that get it cannot verify.
  requirements: pick(CONDITIONS.filter((rows) => !rows.some(({ kind }) => kind === "verification"))),
});
for (const [name, seed, run] of [
  [
    "a new share",
    1,
    (f: Fixture, pick: ReturnType<typeof chooser>) => {
      const share = newShare(pick);
      const wires = [{ ...share, id: crypto.randomUUID() }];
      return { share, result: compare(f, "wire.set", { wires }, { ...share, wireId: null }) };
    },
  ],
  [
    "a share that is there",
    3,
    (f: Fixture, pick: ReturnType<typeof chooser>) => {
      const [was, share, id] = [newShare(pick), newShare(pick), "there"];
      f.shareAll([{ ...was, id }]);
      f.changed();
      const result = pick([true, false, false])
        ? compare(f, "wire.delete", { wires: [{ id, delete: true }] }, { wireId: id })
        : compare(f, "wire.set", { wires: [{ ...share, id }] }, { ...share, wireId: id });
      return { share: { was, share }, result };
    },
  ],
  [
    "a change of the settings",
    2,
    (f: Fixture, pick: ReturnType<typeof chooser>) => {
      const { default_age_ms: age } = f.sql
        .exec<{ default_age_ms: number }>("SELECT default_age_ms FROM trust_settings")
        .one();
      const defaultAgeMs = pick([age + 60_000, age + 60_000, Math.max(600_000, age - 60_000) + 1]);
      return {
        share: { defaultAgeMs },
        result: compare(f, "verification.set", { trust: { defaultAgeMs, providers: [] } }, { defaultAgeMs }),
      };
    },
  ],
] as const)
  describe(`the review of ${name} says whom the call asks`, () => {
    const seen = new Set<string>();
    for (let lot = 0; lot < LOTS; lot++)
      scenario(`on ${MAPS} maps, lot ${lot + 1}`, async (f) => {
        ready(f);
        const pick = chooser(seed * 1000 + lot);
        const apart: string[] = [];
        for (let at = 0; at < MAPS; at++) {
          const shares = newMap(f, pick);
          const { share, result } = run(f, pick);
          const { review, call, why } = await result;
          seen.add(call === REFUSED ? "refused" : call.length === 0 ? "alone" : "asks");
          if (String(review) === String(call)) continue;
          const others = f.sql.exec("SELECT * FROM wires WHERE id LIKE '%-holds'").toArray();
          apart.push(JSON.stringify({ at, review, call, why, shares, others, share }));
        }
        expect(apart, apart.join("\n")).toEqual([]);
      });
    // Else this would prove little.
    it("on maps that lead to each kind of answer", () =>
      expect([...seen].sort()).toEqual(["alone", "asks", "refused"]));
  });
