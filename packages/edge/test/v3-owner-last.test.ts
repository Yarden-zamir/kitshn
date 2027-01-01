// Random shares, some that ask one person and some that ask several: an owner is asked only where those people cannot give
// it together, and that request ends once they can. The seeds are fixed.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { random } from "../../core/src/testkit.ts";
import { addMemberEdge, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { requestedGrant } from "../src/v3/kernel/asks.ts";
import { operationSource } from "../src/v3/kernel/operation-requests.ts";
import { index } from "../src/v3/requests/planning.ts";
import { approval, type Fixture, fixture, settings } from "./two-approvals.ts";

type Rng = ReturnType<typeof random>;
type Kind = "a share" | "a new app";
const MACHINES = ["attic", "zoo"];
const CONDITIONS = [
  [approval("jo")],
  [approval("kim")],
  [approval("team")],
  [{ ...approval("jo"), self: false }],
  [approval("jo"), approval("kim")],
  [approval("owner"), approval("jo")],
  [approval("team"), approval("jo")],
  [approval("ann"), approval("kim")],
  [approval("ann"), approval("jo")],
  [],
];
const KINDS = {
  "a share": { places: ["garden", "garden", "app"], ops: [null], held: [null, null, ["wire.*"]] },
  "a new app": {
    places: ["garden", "garden", "zone-example_com", ...MACHINES, "kitshn"],
    ops: [null, null, ["deploy.*"]],
    held: [null, null, ["deploy.*"]],
  },
};
const on = (targetId: string) => ({
  targetId,
  targetKind: ["garden", "shed", "kitshn"].includes(targetId) ? "room" : "card",
});

function base(f: Fixture) {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  for (const id of ["maxine", "ann"])
    putMember(f.sql, {
      id,
      kind: "leaf",
      verifier: "person",
      externalId: `${id}@example.com`,
      body: { name: id },
    });
  const top = { ...on("kitshn"), level: "control", ops: null, asks: null, needsPasskey: false, endsAt: null };
  putWire(f.sql, { ...top, id: "of-maxine", who: "maxine" } as never);
  putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
  for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } });
  for (const id of MACHINES) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    putMember(f.sql, { kind: "leaf", id: "m-" + id, verifier: "place", externalId: id, body: { name: id } });
    addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
}
/** Other shares of the caller, whom they ask. */
function dealShares(f: Fixture, r: Rng, kind: Kind) {
  const { places, ops } = KINDS[kind];
  f.sql.exec("DELETE FROM wires WHERE id LIKE 'b-%'");
  f.shareAll(
    Array.from({ length: r.int(1, 3) }, () => ({
      id: `b-${r.int(1, 1e9)}`,
      ...on(r.pick(places)),
      ops: r.pick<string[] | null>(ops),
      requirements: r.pick(CONDITIONS),
    })),
  );
  f.changed();
}
/** What the people whom they ask hold themselves. */
function dealHeld(f: Fixture, r: Rng, kind: Kind) {
  const { places, held } = KINDS[kind];
  f.sql.exec("DELETE FROM wires WHERE id LIKE 'h-%'");
  for (const who of ["jo", "kim", "ann"])
    for (let i = r.int(0, 2); i > 0; i--) {
      const { targetId, targetKind } = on(r.pick(places));
      f.grant(targetId, who, { id: `h-${who}-${i}`, targetKind, ops: r.pick<string[] | null>(held) });
    }
  f.changed();
}

function callOf(f: Fixture, r: Rng, kind: Kind) {
  const target = on(r.pick(["app", "garden"]));
  const level = r.pick(["control", "view"]);
  const who = r.pick([
    { memberId: "shop" },
    { create: { verifier: "person", externalId: "new@else.example" } },
  ]);
  const share = { ...target, level, ops: null, asks: null, needsPasskey: false, endsAt: null, who: [who] };
  const app = {
    cardId: "web",
    key: "app",
    driver: r.pick(["site", "compose"]),
    hostnames: r.chance(0.3) ? [] : ["web.example.com"],
    suggest: { room: "Garden" },
  };
  return () =>
    kind === "a share" ? f.op("bot", "wire.share", share) : f.op("bot", "deploy.ensure_card", app);
}

/** Who of the shares can say yes to this request together, now. */
function together(f: Fixture, id: string): readonly string[] {
  const { sessions } = (f.site() as unknown as { identityRuntime(): { sessions: never } }).identityRuntime();
  const { readers } = index(operationSource({ sessions } as never), "");
  const { projection } = f.sql
    .exec<{ projection: string }>("SELECT projection FROM request_operation_refs WHERE parent=?", id)
    .one();
  const { spec, place } = JSON.parse(projection).review;
  // A new app can go to any machine, so each of them counts.
  const machines: (string | null)[] = place && place !== "place-edge" ? MACHINES : [null];
  return machines.flatMap((machine) => {
    const needs = spec.requirements.map((need: { targetId: string }) =>
      machine && need.targetId === place ? { ...need, targetId: machine } : need,
    );
    return readers("bot" as never, needs, Date.now(), spec.gains, requestedGrant(spec) as never) ?? [];
  });
}

it.each(["a share", "a new app"] as const)(
  "an owner is asked last, and only as long as nobody else can: %s",
  { timeout: 60_000 },
  async (kind) => {
    const bad: string[] = [];
    const seen = { owner: 0, ended: 0, open: 0 };
    for (let map = 0; map < 60; map++)
      await runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
        const f = await fixture(state);
        const r = random(map);
        base(f);
        dealShares(f, r, kind);
        dealHeld(f, r, kind);
        const { askId } = await callOf(f, r, kind)();
        const labels = f.sql
          .exec(
            "SELECT json_extract(requirement,'$.label') AS label FROM request_rows WHERE parent=?",
            askId ?? "",
          )
          .toArray()
          .map(({ label }) => label);
        if (askId && labels.includes("an owner")) {
          seen.owner++;
          if (labels.length > 1) bad.push(`map ${map}: an owner beside others`);
          if (together(f, askId).length > 0) bad.push(`map ${map}: the others could give it`);
          if (r.chance(0.6)) dealShares(f, r, kind);
          else dealHeld(f, r, kind);
          const { data } = await f.op("bot", "ask.read", { askId });
          seen[data.state === "pending" ? "open" : "ended"]++;
          if (data.state === "pending" && together(f, askId).length > 0)
            bad.push(`map ${map}: it stays open, and the others can give it now`);
        }
        await f.done();
      });
    expect(bad).toEqual([]);
    expect(Math.min(seen.owner, seen.ended), JSON.stringify(seen)).toBeGreaterThan(5);
  },
);
