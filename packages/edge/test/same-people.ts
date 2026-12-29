// Deploys under random shares, with combined approvals off and on. For each person: is their yes alone still enough, and
// does each part of the deploy come from somebody who holds it?
import { evaluateRule } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { addMemberEdge, putCard, putMember, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Fixture, fixture, settings } from "./two-approvals.ts";
import { manifestOf } from "./site.ts";

const PEOPLE = ["owner", "jo", "kim"] as const;
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
type World = {
  what: "site" | "compose" | "release" | "page";
  zone: boolean;
  bot: { on: string; asks: string | null }[];
  holds: { who: string; on: string }[];
  places: string[];
};
const PLACES = ["garden", "kitshn", "shed", "box", "attic", "zone-example_com"];
const world = (seed: number): World => {
  const r = random(seed);
  const pick = <T>(all: readonly T[]) => all[Math.floor(r() * all.length)]!;
  const what = pick(["site", "compose", "compose", "release", "page"] as const);
  return {
    what,
    zone: r() < 0.6,
    places: r() < 0.5 ? ["box"] : ["box", "attic"],
    bot: [
      // From 1001 on, the caller often has no share of the Room.
      {
        on: pick(seed > 1000 ? PLACES : ["garden", "garden", "kitshn"]),
        asks: pick(["owner", "jo", "kim", "team"]),
      },
      ...Array.from({ length: Math.floor(r() * 3) }, () => ({
        on: pick(PLACES),
        asks: pick(["owner", "jo", "kim", "team", null]),
      })),
    ],
    holds: Array.from({ length: 1 + Math.floor(r() * 4) }, () => ({
      who: pick(["jo", "kim"]),
      on: pick(PLACES),
    })),
  };
};
const isCard = (id: string) => ["box", "attic", "zone-example_com"].includes(id);
const build = (f: Fixture, w: World, on: boolean) => {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
  for (const who of ["owner", "kim"]) addMemberEdge(f.sql, "team", who);
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } });
  for (const id of w.places) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    putMember(f.sql, { kind: "leaf", id: "m-" + id, verifier: "place", externalId: id, body: { name: id } });
    addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
  const there = (id: string) => !["box", "attic"].includes(id) || w.places.includes(id);
  w.holds.forEach(
    ({ who, on: at }, i) =>
      there(at) && f.grant(at, who, { id: `h${i}`, ...(isCard(at) ? { targetKind: "card" } : {}) }),
  );
  w.bot.forEach(
    ({ on: at, asks }, i) =>
      there(at) && f.grant(at, "bot", { id: `b${i}`, asks, ...(isCard(at) ? { targetKind: "card" } : {}) }),
  );
  if (w.what === "page" && w.zone)
    putCard(
      f.sql,
      card("site", {
        roomId: "garden",
        capabilities: { workload: { driver: "site", hostnames: ["web.example.com"] } },
      }),
    );
  putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: on ? "on" : "off" }));
  f.flags.enabled = on;
  f.changed();
};
const hostnames = (w: World) => (w.zone || w.what === "compose" ? ["web.example.com"] : []);
const send = async (f: Fixture, w: World) =>
  w.what === "site" || w.what === "compose"
    ? f.op("bot", "deploy.ensure_card", {
        cardId: "web",
        key: "app",
        driver: w.what,
        hostnames: hostnames(w),
        suggest: { room: "Garden" },
      })
    : f.op("bot", "release.deploy", {
        cardId: "site",
        manifest: await manifestOf(
          { "index.html": "x" },
          w.what === "release"
            ? { key: "app", move: false, hostnames: hostnames(w) }
            : { hostnames: undefined },
        ),
      });
/** What the approver gives: the needs of the call that the caller lacks. */
const needsOf = (w: World, place: string | null) => [
  w.what === "release" || w.what === "page"
    ? {
        targetKind: "card" as const,
        targetId: "site" as never,
        level: "control" as const,
        op: "release.deploy",
      }
    : {
        targetKind: "room" as const,
        targetId: "garden" as never,
        level: "control" as const,
        op: "deploy.ensure_card",
      },
  // A page has its address already, so nobody gives it.
  ...(hostnames(w).length && w.what !== "page"
    ? [
        {
          targetKind: "card" as const,
          targetId: "zone-example_com" as never,
          level: "use" as const,
          op: "deploy.ensure_card",
        },
      ]
    : []),
  ...(place && place !== "place-edge"
    ? [
        {
          targetKind: "card" as const,
          targetId: place as never,
          level: "control" as const,
          op: "deploy.ensure_card",
        },
      ]
    : []),
];
const fresh = <T>(work: (f: Fixture) => Promise<T>) =>
  runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_o, state) => {
    const f = await fixture(state);
    try {
      return await work(f);
    } finally {
      await f.done();
    }
  }) as Promise<T>;
interface Seen {
  asked: string;
  alone: string[];
  part: string[];
  page: string[];
}
const look = async (w: World, on: boolean): Promise<Seen> => {
  const seen: Seen = { asked: "", alone: [], part: [], page: [] };
  for (const who of PEOPLE)
    await fresh(async (f) => {
      build(f, w, on);
      const asked = await send(f, w);
      seen.asked = asked.ok
        ? "runs"
        : asked.askId
          ? "asks"
          : "refused: " + (asked.error?.message ?? "").slice(0, 110);
      if (!asked.askId) return;
      const before = on ? ((await f.view(who, asked.askId))?.effects ?? []).join("\n") : "";
      let said = { ok: false };
      for (const more of [{}, ...w.places.map((placeId) => ({ placeId }))]) {
        said = await f.op(who, "ask.answer", {
          askId: asked.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
          ...more,
        });
        if (said.ok) break;
      }
      if (!said.ok) return;
      const made = await send(f, w);
      if (!made.ok) return;
      seen.alone.push(who);
      const place = (made.data.placeId as string | null) ?? null;
      const graph = loadGraph(f.sql);
      const lacks = needsOf(w, place).filter((need) => {
        const verdict = (caller: string) =>
          evaluateRule(graph, { caller: caller as never, passkey: false, requirements: [need] }, Date.now())
            .verdict;
        return verdict("bot") !== "run" && verdict(who) !== "run";
      });
      if (lacks.length > 0) seen.part.push(`${who} lacks ${lacks.map(({ targetId }) => targetId).join()}`);
      if (on && asked.identityRequest && place && place !== "place-edge" && !before.includes(place))
        seen.page.push(`made on ${place}, and the page of ${who} does not say so`);
    });
  // Everybody who is asked says yes: each part has to come from one of them.
  if (on)
    await fresh(async (f) => {
      build(f, w, on);
      const asked = await send(f, w);
      if (!asked.askId) return;
      const said: string[] = [];
      for (const who of PEOPLE)
        if (
          (
            await f.op(who, "ask.answer", {
              askId: asked.askId,
              answer: "approve",
              duration: "once",
              targetScope: "card",
              opScope: "op",
            })
          ).ok
        )
          said.push(who);
      const made = await send(f, w);
      if (!made.ok) {
        const twice = await send(f, w);
        if (twice.ok) return void (seen.asked += " and runs the second time");
        return void (seen.asked += " and never runs");
      }
      const graph = loadGraph(f.sql);
      const runs = (caller: string, need: object) =>
        evaluateRule(
          graph,
          { caller: caller as never, passkey: false, requirements: [need as never] },
          Date.now(),
        ).verdict === "run";
      for (const need of needsOf(w, (made.data.placeId as string | null) ?? null))
        if (!runs("bot", need) && !said.some((who) => runs(who, need)))
          seen.part.push(`nobody of ${said.join()} holds ${String(need.targetId)}`);
    });
  return seen;
};
export const sameForDeploys = (seeds: readonly number[], least = seeds.length / 4) =>
  it(`deploys under the random shares ${seeds.join()}`, { timeout: 120_000 }, async () => {
    const bad: string[] = [];
    let answered = 0;
    for (const seed of seeds) {
      vi.restoreAllMocks();
      const w = world(seed);
      const [off, on] = [await look(w, false), await look(w, true)];
      if (off.alone.length > 0) answered++;
      const lost = off.alone.filter((who) => !on.alone.includes(who));
      const problems = [
        ...(lost.length ? [`not enough any more: ${lost.join()}`] : []),
        // What was so before is no change.
        ...(off.part.length > 0 ? [] : on.part),
        ...on.page,
        // Nobody who was refused may ask now.
        ...(off.asked.startsWith("refused") && !on.asked.startsWith("refused") ? ["may ask now"] : []),
      ];
      if (problems.length) bad.push(`#${seed} ${JSON.stringify({ w, off, on })}: ${problems.join("; ")}`);
    }
    expect(bad).toEqual([]);
    // Else it would compare nothing.
    expect(answered).toBeGreaterThanOrEqual(least);
  });
