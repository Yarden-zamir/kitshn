// Random shares, one that asks several people beside one that asks one, and the rule without combined approvals as the
// judge: whom does kitshn ask, and does an owner ever take the place of people who can give it?
import { describe, expect, it } from "vitest";
import { evaluateRule } from "@kitshn/core";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { addMemberEdge, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { operationSource } from "../src/v3/kernel/operation-requests.ts";
import { requestedGrant } from "../src/v3/kernel/asks.ts";
import { index } from "../src/v3/requests/planning.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Answer, type Fixture, approval, scenario } from "./two-approvals.ts";

const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return ((seed ^ (seed >>> 15)) >>> 0) / 2 ** 32;
};
const top = {
  targetKind: "room",
  targetId: "kitshn",
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
};
const no = (id: string) => ({ ...approval(id), self: false });
const CONDITIONS = [
  [approval("jo")],
  [approval("jo")],
  [approval("kim")],
  [approval("team")],
  [no("jo")],
  [approval("jo"), approval("kim")],
  [approval("owner"), approval("jo")],
  [approval("team"), approval("jo")],
  [approval("ann"), approval("kim")],
  [approval("ann"), approval("kim")],
  [approval("ann"), approval("jo")],
  [],
];
type World = { places: string[]; ops: (string[] | null)[]; held: (string[] | null)[] };
const kindOf = (id: string) => (["garden", "shed", "kitshn"].includes(id) ? "room" : "card");
const base = (f: Fixture) => {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  putMember(f.sql, {
    id: "maxine",
    kind: "leaf",
    verifier: "person",
    externalId: "maxine@example.com",
    body: { name: "Maxine" },
  } as never);
  putMember(f.sql, {
    id: "ann",
    kind: "leaf",
    verifier: "person",
    externalId: "ann@example.com",
    body: { name: "Ann" },
  } as never);
  putWire(f.sql, { ...top, id: "aa-first", who: "maxine" } as never);
  putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } } as never);
  for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  for (const id of ["attic", "zoo"]) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    putMember(f.sql, {
      kind: "leaf",
      id: "m-" + id,
      verifier: "place",
      externalId: id,
      body: { name: id },
    } as never);
    addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
};
const deal = (f: Fixture, r: () => number, w: World, which: "both" | "shares" | "held") => {
  const pick = <T>(all: readonly T[]) => all[Math.floor(r() * all.length)]!;
  const said: string[] = [];
  if (which !== "held") {
    f.sql.exec("DELETE FROM wires WHERE id LIKE 'b-%'");
    const n = 1 + Math.floor(r() * 3);
    f.shareAll(
      Array.from({ length: n }, (_, i) => {
        const targetId = pick(w.places);
        const [ops, requirements] = [pick(w.ops), pick(CONDITIONS)];
        said.push(
          `bot@${targetId}${ops?.join() ?? ""}:${requirements.map(({ memberId, self }) => memberId + (self ? "" : "!")).join("+") || "free"}`,
        );
        return {
          id: `b-${i}-${Math.floor(r() * 1e9)}`,
          targetKind: kindOf(targetId),
          targetId,
          ops,
          requirements,
        };
      }),
    );
  }
  if (which !== "shares") {
    f.sql.exec("DELETE FROM wires WHERE id LIKE 'h-%'");
    for (const who of ["jo", "kim", "ann"])
      for (let i = Math.floor(r() * 3); i > 0; i--) {
        const targetId = pick(w.places);
        const ops = pick(w.held);
        said.push(`${who}@${targetId}${ops?.join() ?? ""}`);
        f.grant(targetId, who, { id: `h-${who}-${i}`, targetKind: kindOf(targetId), ops });
      }
  }
  f.changed();
  return said.join(" ");
};
type Call = (n: number) => Promise<Answer>;
const today = async (f: Fixture, call: Call, n: number) => {
  f.flags.enabled = false;
  f.changed();
  const answer = await call(n);
  if (answer.askId) f.sql.exec("DELETE FROM asks WHERE id=?", answer.askId);
  f.flags.enabled = true;
  f.changed();
  return answer;
};
const readersOf = (f: Fixture) => {
  const { sessions } = (f.site() as unknown as { identityRuntime(): { sessions: never } }).identityRuntime();
  const { readers } = index(operationSource({ sessions } as never), "");
  return (needs: unknown, gains?: unknown, gives?: unknown) => [
    ...new Set(readers("bot" as never, needs as never, Date.now(), gains as never, gives as never) ?? []),
  ];
};
/**
 * Whether the caller, or one person whom they may ask, can say yes to the start of a service on any machine. Nobody lends
 * that, so without it no owner is asked either. The rule without combined approvals does not look at it.
 */
const mayStart = (f: Fixture) =>
  ["attic", "zoo"].some((targetId) => {
    const need = { targetKind: "card", targetId, level: "control", op: "exec.run" };
    const rule = { caller: "bot", passkey: false, requirements: [need] };
    return evaluateRule(loadGraph(f.sql), rule as never, Date.now()).verdict !== "refuse";
  });
/** Whom kitshn asks without the shares that ask one person: then it never asks an owner. */
const onlySeveral = (f: Fixture, call: Call) => {
  f.sql.exec(
    `DELETE FROM wires WHERE id LIKE 'b-%' AND (asks IS NOT NULL OR requirements_id IN
      (SELECT wire_id FROM wire_requirements WHERE json_array_length(conditions)=1))`,
  );
  f.changed();
  return call(0);
};
const specOf = (f: Fixture, id: string) =>
  JSON.parse(
    f.sql.exec<{ p: string }>("SELECT projection p FROM request_operation_refs WHERE parent=?", id).one().p,
  ).review;
const togetherNow = (f: Fixture, id: string, kind: string) => {
  const { spec, place } = specOf(f, id);
  const readers = readersOf(f);
  if (kind === "share") return readers(spec.requirements, spec.gains, requestedGrant(spec));
  const places = place && place !== "place-edge" ? ["attic", "zoo"] : [null];
  return places.flatMap((p) =>
    readers(
      spec.requirements.map((need: { targetId: string }) =>
        p && need.targetId === place ? { ...need, targetId: p } : need,
      ),
    ),
  );
};
async function round(
  f: Fixture,
  seed: number,
  kind: "share" | "app",
  w: World,
  calls: (r: () => number) => Call,
) {
  const r = rng(seed * 7919 + 13);
  base(f);
  let said = deal(f, r, w, "both");
  if (kind === "share" && seed % 2) {
    // jo may share and holds nothing else, and two others hold all of it: chance hardly ever deals that.
    f.sql.exec("DELETE FROM wires WHERE id LIKE 'h-%'");
    f.grant("garden", "jo", { id: "h-jo", ops: ["wire.*"] });
    for (const who of ["ann", "kim"]) f.grant("garden", who, { id: "h-" + who });
    f.changed();
    said = said.replace(/ (jo|kim|ann)@.*/, "") + " jo:wire.* ann,kim:all";
  }
  const call = calls(r);
  const old = await today(f, call, 0);
  const now = await call(0);
  const out: string[] = [];
  const tell = (what: string, more: unknown = "") =>
    out.push(`#${seed} ${what} | ${said} | ${JSON.stringify(more)}`);
  if (now.askId === undefined) {
    if (
      !said.includes("+") &&
      old.askId === undefined &&
      !now.ok &&
      JSON.stringify(now.error) !== JSON.stringify(old.error)
    )
      tell("OTHER WORDS", [old.error, now.error]);
    if (
      old.askId !== undefined &&
      !now.ok &&
      (!now.error?.message.startsWith("Refused: needs control on card:") || mayStart(f))
    )
      tell("NOBODY NOW, SOMEBODY TODAY", now.error);
    if (old.ok !== now.ok) tell("OTHER RESULT", [old, now]);
    if (kind === "app" && !now.ok) {
      const several = await onlySeveral(f, call);
      if (several.askId) tell("REFUSED WHERE THEY CAN TOGETHER", several);
    }
    return { out, owner: false };
  }
  if (!now.identityRequest) {
    tell("OLD REQUEST");
    return { out, owner: false };
  }
  const seen = await f.view("bot", now.askId).catch(() => null);
  void seen;
  const labels = JSON.parse(
    f.sql
      .exec<{ l: string }>(
        "SELECT json_group_array(json_extract(requirement,'$.label')) l FROM request_rows WHERE parent=?",
        now.askId,
      )
      .one().l,
  ) as string[];
  const isOwner = labels.includes("an owner");
  if (isOwner) {
    if (old.askId === undefined) tell("OWNER ASKED WHERE TODAY REFUSES", old.error);
    if (labels.length !== 1) tell("OWNER AND OTHERS", labels);
    const together = togetherNow(f, now.askId, kind);
    if (together.length > 0) tell("OWNER WHERE THEY CAN TOGETHER", together);
    if (kind === "app" && seed % 2) {
      // Without the shares that ask one person, kitshn never asks an owner. Whoever it asks then came first here too. In
      // 4 of 2000 sets it is not so, and none is here: one person can give the Room, and only a second share names somebody
      // with them who could lend the rest (`giveTogether`).
      await f.op("bot", "ask.cancel", { askId: now.askId });
      const several = await onlySeveral(f, call);
      // Then only the domain may be missing, and somebody who may use it is asked for the address (`lacksDomains`).
      if (several.askId && !specOf(f, several.askId).spec.lacks)
        tell("OWNER WHERE THEY CAN LEND TOGETHER", several);
      return { out, owner: isOwner };
    }
    // It changes while the request is open.
    const change = deal(f, r, w, r() < 0.6 ? "shares" : "held");
    const state = (await f.op("bot", "ask.read", { askId: now.askId })).data?.state;
    if (state === "pending") {
      const could = togetherNow(f, now.askId, kind);
      const after = await today(f, call, 0);
      if (after.askId === undefined) tell("STAYS OPEN WHERE TODAY REFUSES", [change, after.error]);
      else if (could.length > 0) tell("STAYS OPEN WHERE THEY CAN TOGETHER", [change, could]);
    }
  }
  return { out, owner: isOwner };
}
const N = 150;
const owners: Record<string, number> = { share: 0, app: 0 };
describe.each(["share", "app"] as const)("random shares: %s", (kind) => {
  // The last ones are rare: several people can give a part of it together, and nobody all of it.
  for (const part of [
    ...Array.from({ length: N }, (_, at) => at),
    ...(kind === "app" ? [340, 370, 716, 1166] : [342]),
  ])
    scenario(`${kind} ${part}`, async (f) => {
      const w: World =
        kind === "share"
          ? { places: ["garden", "garden", "app"], ops: [null], held: [null, null, ["wire.*"]] }
          : {
              places: ["garden", "garden", "zone-example_com", "attic", "zoo", "kitshn"],
              ops: [null, null, ["deploy.*"]],
              held: [null, null, ["deploy.*"]],
            };
      const { out, owner } = await round(f, part, kind, w, (r) => {
        const [a, b, c] = [r(), r(), r()];
        return kind === "share"
          ? () =>
              f.op("bot", "wire.share", {
                targetKind: a < 0.45 ? "card" : "room",
                targetId: a < 0.35 ? "app" : a < 0.45 ? "nowhere" : a < 0.9 ? "garden" : "norooms",
                level: b < 0.5 ? "control" : "view",
                ops: null,
                asks: null,
                needsPasskey: false,
                endsAt: null,
                who: [
                  c < 0.7
                    ? { memberId: "shop" }
                    : { create: { verifier: "person", externalId: "new@else.example" } },
                ],
              })
          : () =>
              f.op("bot", "deploy.ensure_card", {
                cardId: "web",
                key: "app",
                driver: a < 0.4 ? "site" : a < 0.85 ? "compose" : "service",
                hostnames: a >= 0.85 || b < 0.3 ? [] : ["web.example.com"],
                suggest: { room: c < 0.85 ? "Garden" : "No such Room" },
              });
      });
      owners[kind]! += Number(owner);
      expect(out).toEqual([]);
    });
  it("asked an owner often enough to say something", () => expect(owners[kind]).toBeGreaterThan(N / 10));
});
