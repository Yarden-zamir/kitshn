// Deploys under random shares: each part of one, such as its Room, its address or its machine, comes from somebody who holds
// it. The caller lacks it, so it comes from one of those who said yes. The seeds are fixed.
import { evaluateRule, type MemberId, type Requirement } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { random } from "../../core/src/testkit.ts";
import { addMemberEdge, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { manifestOf } from "./site.ts";
import { type Fixture, fixture, settings } from "./two-approvals.ts";

const PEOPLE = ["owner", "jo", "kim"] as const;
const PLACES = ["garden", "kitshn", "shed", "box", "attic", "zone-example_com"];
const isCard = (id: string) => ["box", "attic", "zone-example_com"].includes(id);
const ONCE = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };

type World = ReturnType<typeof world>;
function world(seed: number) {
  const r = random(seed);
  const what = r.pick(["site", "compose", "compose", "release", "page"] as const);
  return {
    what,
    hostnames: r.chance(0.6) || what === "compose" ? ["web.example.com"] : [],
    machines: r.chance(0.5) ? ["box"] : ["box", "attic"],
    bot: [
      { on: r.pick(["garden", "garden", "kitshn"]), asks: r.pick(["owner", "jo", "kim", "team"]) },
      ...Array.from({ length: r.int(0, 2) }, () => ({
        on: r.pick(PLACES),
        asks: r.pick(["owner", "jo", "kim", "team", null]),
      })),
    ],
    holds: Array.from({ length: r.int(1, 4) }, () => ({ who: r.pick(["jo", "kim"]), on: r.pick(PLACES) })),
  };
}

function build(f: Fixture, w: World) {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
  for (const who of ["owner", "kim"]) addMemberEdge(f.sql, "team", who);
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } });
  for (const id of w.machines) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    putMember(f.sql, { kind: "leaf", id: "m-" + id, verifier: "place", externalId: id, body: { name: id } });
    addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
  const give = (id: string, on: string, who: string, more: object = {}) => {
    if (on === "attic" && !w.machines.includes(on)) return;
    f.grant(on, who, { id, ...(isCard(on) ? { targetKind: "card" } : {}), ...more });
  };
  w.holds.forEach(({ who, on }, i) => give(`h${i}`, on, who));
  w.bot.forEach(({ on, asks }, i) => give(`b${i}`, on, "bot", { asks }));
  if (w.what === "page" && w.hostnames.length > 0)
    putCard(
      f.sql,
      card("site", {
        roomId: "garden",
        capabilities: { workload: { driver: "site", hostnames: w.hostnames } },
      }),
    );
  f.changed();
}

const isNew = ({ what }: World) => what === "site" || what === "compose";
async function send(f: Fixture, w: World) {
  if (isNew(w))
    return f.op("bot", "deploy.ensure_card", {
      cardId: "web",
      key: "app",
      driver: w.what,
      hostnames: w.hostnames,
      suggest: { room: "Garden" },
    });
  const recipe =
    w.what === "release" ? { key: "app", move: false, hostnames: w.hostnames } : { hostnames: undefined };
  return f.op("bot", "release.deploy", {
    cardId: "site",
    manifest: await manifestOf({ "index.html": "x" }, recipe),
  });
}

/** What the deploy needs, each at the place that has to give it. */
function needsOf(w: World, placeId: string | null): Requirement[] {
  const op = isNew(w) ? "deploy.ensure_card" : "release.deploy";
  const on = (targetKind: "room" | "card", targetId: string, level: "control" | "use" = "control") =>
    ({ targetKind, targetId, level, op }) as Requirement;
  return [
    isNew(w) ? on("room", "garden") : on("card", "site"),
    // A page has its address already, so nobody gives it.
    ...(w.hostnames.length > 0 && w.what !== "page" ? [on("card", "zone-example_com", "use")] : []),
    ...(placeId && placeId !== "place-edge" ? [on("card", placeId)] : []),
  ];
}

/** Everybody who may says yes. Answers the parts that nobody of them holds, or null where nobody was asked. */
const missing = (w: World, people: readonly string[]) =>
  runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    const f = await fixture(state);
    try {
      build(f, w);
      const { askId } = await send(f, w);
      if (!askId) return null;
      const said: string[] = [];
      for (const who of people) if ((await f.op(who, "ask.answer", { askId, ...ONCE })).ok) said.push(who);
      const made = await send(f, w);
      if (!made.ok) return people.length > 1 ? ["it never runs"] : null;
      const graph = loadGraph(f.sql);
      const holds = (who: string, need: Requirement) =>
        evaluateRule(graph, { caller: who as MemberId, passkey: false, requirements: [need] }, Date.now())
          .verdict === "run";
      return needsOf(w, (made.data.placeId as string | null) ?? null)
        .filter((need) => !["bot", ...said].some((who) => holds(who, need)))
        .map((need) => `nobody of ${said.join()} holds ${need.targetId}`);
    } finally {
      await f.done();
    }
  });

it.each([
  [1, 12],
  [13, 24],
])("each part comes from somebody who holds it, maps %i to %i", { timeout: 60_000 }, async (from, to) => {
  const bad: string[] = [];
  let answered = 0;
  for (let seed = from; seed <= to; seed++) {
    const w = world(seed);
    // Each of them alone, and then all together.
    for (const people of [...PEOPLE.map((who) => [who]), PEOPLE]) {
      const lacks = await missing(w, people);
      if (lacks !== null) answered++;
      if (lacks?.length)
        bad.push(`map ${seed}, yes of ${people.join()}: ${lacks.join()} ${JSON.stringify(w)}`);
    }
  }
  expect(bad).toEqual([]);
  expect(answered).toBeGreaterThan(10);
});
