// `map/hidden-machine`: kitshn opens the map for everybody and names no machine to who may not see it.
import {
  HIDDEN_PLACE_ID,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  buildGraph,
  callerLeaves,
  cardTarget,
  effectiveAudience,
  isMachineCard,
  type Card,
  type Graph,
  type GraphInput,
  type Member,
  type MemberId,
} from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { RANDOM_NOW, card, leaf, random, randomGraph, room, set } from "../../core/src/testkit.ts";
import { decodeState, graphOf } from "../../ui/src/lib/state.ts";
import { askNames } from "../src/v3/kernel/ask-names.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { readStateSummary } from "../src/v3/kernel/introspect.ts";
import { storePass } from "../src/v3/kernel/passes.ts";
import { readState } from "../src/v3/kernel/state.ts";
import {
  addMemberEdge,
  deleteWire,
  getAsk,
  putCard,
  putJob,
  putMember,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import { askPushes, writeDevices } from "../src/v3/kernel/parity.ts";
import { READ_MAP, holdsTopRoom } from "../src/v3/kernel/top-room.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import { inDb, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

/** A random map with what a real one has too: the edge in the Private room, a name on each machine, an agent on it. */
function randomMap(seed: number): Graph {
  const rng = random(seed + 1_000_000);
  const { rooms, cards, members, wires } = randomGraph(seed);
  const machines = cards.filter(isMachineCard);
  const shown = (each: Card): Card => {
    if (isMachineCard(each)) return { ...each, name: `Machine ${each.id}` };
    const placed = each.placeId === null && rng.chance(0.5) ? { ...each, placeId: PLACE_EDGE_ID } : each;
    const to = machines.length > 0 && rng.chance(0.3) ? rng.pick(machines) : null;
    return to === null ? placed : { ...placed, links: [{ relation: "uses", toCardId: to.id, config: {} }] };
  };
  const agents: Member[] = machines.map(({ id }) => ({
    ...leaf(`agent-${id}`, "place", `${id}/docker:shop`),
    name: `docker:shop on Machine ${id}`,
  }));
  const groups: Member[] = machines.map(({ id }) => ({
    ...set(`group-${id}`, `agent-${id}`),
    name: `${id}/docker:shops`,
  }));
  const input: GraphInput = {
    rooms: rooms.some(({ id }) => id === PRIVATE_ROOM_ID) ? rooms : [...rooms, room(PRIVATE_ROOM_ID)],
    cards: [...cards.map(shown), card(PLACE_EDGE_ID, PRIVATE_ROOM_ID, { place: true })],
    members: [...members, ...agents, ...groups],
    wires: wires.map((wire) =>
      agents.length > 0 && rng.chance(0.2) ? { ...wire, who: rng.pick([...agents, ...groups]).id } : wire,
    ),
  };
  return buildGraph(input);
}

/** Which machines a viewer sees, said once more and apart from the code under test. */
function unseen(graph: Graph, viewer: MemberId): readonly Card[] {
  if (holdsTopRoom(graph, viewer, READ_MAP, RANDOM_NOW)) return [];
  const leaves = callerLeaves(graph, viewer);
  return [...graph.cards.values()].filter(
    (each) =>
      isMachineCard(each) &&
      !effectiveAudience(graph, cardTarget(each.id), RANDOM_NOW).grants.some((grant) =>
        leaves.has(grant.leafId),
      ),
  );
}

describe("a random map with random access", () => {
  it("opens in the browser of everybody and names no machine that they may not see", async () => {
    const seen = { masked: 0, whole: 0, edge: 0 };
    await inDb(crypto.randomUUID(), (sql) => {
      const source = {
        sql,
        registry: () => createRegistry([]),
        deployment: () => null,
        machine: () => ({ online: false, plugins: [] }),
      } as unknown as Parameters<typeof readStateSummary>[0];
      for (let seed = 0; seed < 600; seed++) {
        const graph = randomMap(seed);
        for (const viewer of graph.members.values()) {
          if (viewer.kind !== "leaf") continue;
          const where = `seed ${seed}, ${viewer.id}`;
          const state = readState(sql, graph, viewer.id, RANDOM_NOW);
          const summary = readStateSummary(source, graph, viewer.id, RANDOM_NOW);
          // What the browser does with the answer of `/api/state`.
          const map = buildGraph(graphOf(decodeState(JSON.parse(JSON.stringify(state)))));

          const machines = unseen(graph, viewer.id);
          // Who the viewer is can hold the machine that they run on. That is no secret to them.
          const text = [viewer.externalId, viewer.name].reduce(
            (all, own) => all.replaceAll(JSON.stringify(own), '""'),
            JSON.stringify([state, summary]),
          );
          for (const { id, name } of machines) {
            expect(text, where).not.toMatch(new RegExp(`(?<![\\w-])${id}(?![\\w-])`));
            expect(text, where).not.toContain(name);
          }
          const hidden = new Set<string>(machines.map(({ id }) => id));
          for (const each of map.cards.values()) {
            const real = graph.cards.get(each.id)!.placeId;
            const expected = real !== null && hidden.has(real) ? HIDDEN_PLACE_ID : real;
            expect(each.placeId, where).toBe(expected);
            expect(summary.cards.find(({ id }) => id === each.id)?.placeId, where).toBe(expected);
            if (expected === HIDDEN_PLACE_ID) seen.masked += 1;
            if (expected === PLACE_EDGE_ID && !map.cards.has(PLACE_EDGE_ID)) seen.edge += 1;
          }
          if (state.admin) {
            seen.whole += 1;
            expect(state.cards, where).toEqual([...graph.cards.values()]);
            expect(state.members, where).toEqual([...graph.members.values()]);
          }
        }
      }
    });
    // The maps hold each case that the rule is about.
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(50);
  });
});

// ── Every other answer ──────────────────────────────────────────────────────

const MACHINE = "attic-box";
const NAME = "Attic server";
const people = Object.fromEntries(
  ["ana", "user", "keeper", "reader"].map((id) => [
    id,
    { verifier: "person", externalId: `${id}@example.com` },
  ]),
) as Record<"ana" | "user" | "keeper" | "reader", object>;
type Who = keyof typeof people;

/**
 * ana owns kitshn. The app `shop` runs on a machine that nobody else may see, `page` on the edge, and `idle` runs
 * nowhere. `user` may use `shop`, `keeper` controls all three, and `reader` views `page`.
 */
async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "work", parentRoomId: null, name: "Work" });
    for (const [id, kind, placeId, name] of [
      [MACHINE, "place", null, NAME],
      ["shop", "compose-app", MACHINE, "Shop"],
      ["idle", "compose-app", null, "Idle"],
      ["page", "site", PLACE_EDGE_ID, "Page"],
    ] as const)
      putCard(sql, legacyCard({ id, kind, placeId, roomId: "work", body: { name } }));
    for (const id of Object.keys(people))
      putMember(sql, {
        id,
        kind: "leaf",
        verifier: "person",
        externalId: `${id}@example.com`,
        body: { name: id },
      });
    putMember(sql, { id: "box", kind: "leaf", verifier: "place", externalId: MACHINE, body: { name: NAME } });
    putMember(sql, {
      id: "worker",
      kind: "leaf",
      verifier: "place",
      externalId: `${MACHINE}/docker:shop`,
      body: { name: `docker:shop on ${NAME}` },
    });
    putWire(sql, wire("w-owner", {}));
    for (const [id, who, targetId, level] of [
      ["w-user", "user", "shop", "use"],
      ["w-keeper", "keeper", "shop", "control"],
      ["w-keeper-idle", "keeper", "idle", "control"],
      ["w-keeper-page", "keeper", "page", "control"],
      ["w-reader", "reader", "page", "view"],
      ["w-worker", "worker", "shop", "view"],
      ["w-ask", "keeper", MACHINE, "control"],
    ] as const)
      putWire(sql, wire(id, { who, targetKind: "card", targetId, level }));
    for (const caller of ["worker", "keeper"])
      putJob(sql, {
        id: `job-${caller}`,
        placeId: MACHINE,
        cardId: "shop",
        kind: "deploy",
        caller,
        state: "failed",
        progress: null,
        summary: `The machine ${MACHINE} is offline.`,
        createdAt: Date.now(),
        endedAt: Date.now(),
      });
  });
  return object;
}
const hide = (object: string) => inDb(object, (sql) => deleteWire(sql, "w-ask"));

const request = async (object: string, who: Who, path: string, body?: unknown) => {
  const response = await worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...people[who] }),
      },
    }),
    testEnv,
  );
  return { status: response.status, text: await response.text() };
};
const device = (id: string) => ({
  id,
  endpoint: `https://push.example.com/${id}`,
  keys: { p256dh: "p", auth: "a" },
  label: null,
  createdAt: 1,
});
const names = (text: string) => [MACHINE, NAME].filter((each) => text.includes(each));

describe("a machine that a person may not see", () => {
  it.each([
    ["/api/state"],
    ["/api/jobs"],
    ["/api/history"],
    ["/op/state.read", {}],
    ["/op/diagnostics.read", { cardId: "shop" }],
    ["/op/jobs.list", { cardId: "shop" }],
    ["/op/jobs.get", { cardId: "shop", jobId: "job-worker" }],
  ])("has no id and no name in %s", async (path, body?: object) => {
    const object = await seed();
    await hide(object);
    const seen = await request(object, "keeper", path, body);
    expect(seen.status).toBe(200);
    expect(seen.text).toContain(HIDDEN_PLACE_ID);
    expect(names(seen.text)).toEqual([]);
    // The owner still reads which one it is.
    const whole = await request(object, "ana", path, body);
    expect(whole.text).toContain(MACHINE);
    expect(whole.text).not.toContain(HIDDEN_PLACE_ID);
  });

  it("says where each app runs: on such a machine, on the edge, or nowhere", async () => {
    const object = await seed();
    await hide(object);
    const placeOf = async (who: Who) => {
      const { cards } = JSON.parse((await request(object, who, "/api/state")).text) as GraphInput;
      return Object.fromEntries(cards.map((each) => [each.id, each.placeId]));
    };
    expect(await placeOf("user")).toEqual({ shop: HIDDEN_PLACE_ID });
    expect(await placeOf("keeper")).toEqual({ shop: HIDDEN_PLACE_ID, page: PLACE_EDGE_ID, idle: null });
    expect(await placeOf("reader")).toEqual({ page: PLACE_EDGE_ID });
    // Calls name an Action or an agent by its machine. Neither says which one.
    const history = (await request(object, "keeper", "/api/history")).text;
    expect(history).toContain("docker:shop on a machine that you can't see");
    expect(history).toContain("A machine that you can't see is offline.");
    const bell = (await request(object, "keeper", "/api/notifications")).text;
    expect(bell).toContain("deploy failed: A machine that you can't see is offline.");
    expect(names(bell)).toEqual([]);
  });

  it("has no id in an error of a call that runs there, unless the caller sent the id", async () => {
    const object = await seed();
    await hide(object);
    const lan = { key: "shop", driver: "compose", hostnames: [], cardId: "shop", ingress: "lan" };
    const failed = await request(object, "keeper", "/op/deploy.ensure_card", lan);
    expect(failed.text).toContain("and a machine that you can't see has not finished joining");
    expect(names(failed.text)).toEqual([]);
    const sent = await request(object, "keeper", "/op/card.set_place", { cardId: "shop", placeId: MACHINE });
    expect(sent.text).toContain(MACHINE);
  });

  it("has no id in a request that somebody made about it and may no longer read", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-ask", { who: "keeper", targetKind: "card", targetId: MACHINE, asks: "ana" })),
    );
    const asked = JSON.parse(
      (await request(object, "keeper", "/op/card.set_data", { cardId: MACHINE, notes: "x" })).text,
    ) as { askId: string };
    expect(names((await request(object, "keeper", `/api/asks/${asked.askId}`)).text)).toContain(MACHINE);
    await hide(object);
    for (const [path, body] of [
      [`/api/asks/${asked.askId}`],
      ["/op/ask.read", { askId: asked.askId }],
      ["/api/history"],
      ["/op/state.read", {}],
    ] as const) {
      const { status, text } = await request(object, "keeper", path, body);
      expect(status, path).toBe(200);
      expect(text, path).toContain(asked.askId);
      expect(names(text), path).toEqual([]);
    }
    expect(names((await request(object, "ana", `/api/asks/${asked.askId}`)).text)).toContain(MACHINE);
  });

  it("lets a client send back the place that it read, for an app that stays there", async () => {
    const object = await seed();
    await hide(object);
    const ensure = async (existingPlace: string) =>
      JSON.parse(
        (
          await request(object, "keeper", "/op/deploy.ensure_card", {
            key: "shop",
            driver: "compose",
            hostnames: [],
            cardId: "shop",
            existingPlace,
          })
        ).text,
      ) as object;
    expect(await ensure(HIDDEN_PLACE_ID)).toMatchObject({ ok: true, data: { placeId: HIDDEN_PLACE_ID } });
    expect(await ensure(PLACE_EDGE_ID)).toMatchObject({ ok: false });
  });

  it("marks the grant of a Session there, so that a client does not show its address", async () => {
    const object = await seed();
    await hide(object);
    const grantOf = (caller: Who) =>
      inDb(
        object,
        (sql) =>
          storePass(
            sql,
            { hash: `hash-${caller}`, passId: "pass", spec: {}, specHash: "spec" } as never,
            {
              jobId: "job-keeper" as never,
              placeId: MACHINE as never,
              op: "exec.run",
              keyThumbprint: "key",
              machineClient: undefined,
              context: { caller, requirements: [], passkey: false, stores: [], preview: false },
            },
            { direct: "wss://direct.example.com", relay: "wss://relay.example.com" },
            Date.now(),
          ).grant,
      );
    expect(await grantOf("keeper")).toMatchObject({ placeId: MACHINE, unseen: true });
    expect(await grantOf("ana")).not.toHaveProperty("unseen");
  });

  it("has no name in a request that several people can answer and one of them may not see", async () => {
    const object = await seed();
    await hide(object);
    await inDb(object, (sql) => {
      putCard(
        sql,
        legacyCard({ id: "den", kind: "place", placeId: null, roomId: "work", body: { name: "Den" } }),
      );
      putMember(sql, { id: "team", kind: "set", body: { name: "Team" } });
      for (const member of ["ana", "keeper"]) addMemberEdge(sql, "team", member);
      putWire(sql, wire("w-keeper-den", { who: "keeper", targetKind: "card", targetId: "den" }));
      for (const targetId of ["idle", "shop", "den", MACHINE])
        putWire(sql, wire(`ask-${targetId}`, { who: "user", targetKind: "card", targetId, asks: "team" }));
    });
    const somebody = "a machine that not everybody who can answer may see";
    for (const [name, input] of [
      // The app leaves the machine.
      ["card.set_place", { cardId: "shop", placeId: "den" }],
      // The call names the machine.
      ["card.set_data", { cardId: MACHINE, notes: "x" }],
    ] as const) {
      const asked = await request(object, "user", `/op/${name}`, input);
      const { askId } = JSON.parse(asked.text) as { askId: string };
      expect(askId, asked.text).toBeTypeOf("string");
      const pushes = await inDb(object, (sql) => {
        for (const who of ["ana", "keeper"]) writeDevices(sql, who, [device(who)]);
        return askPushes(sql, loadGraph(sql), getAsk(sql, askId)!, Date.now());
      });
      const theirs = pushes.filter(({ targets }) => targets.some(({ viewer }) => viewer === "keeper"));
      expect(theirs).toHaveLength(1);
      expect(names(JSON.stringify(theirs[0]!.message)), name).toEqual([]);
      const page = await request(object, "keeper", `/api/asks/${askId}`);
      expect(page.status).toBe(200);
      expect(names(page.text), name).toEqual([]);
      const { text } = await request(object, "ana", `/api/asks/${askId}`);
      if (name === "card.set_place") expect(text).toContain(`${somebody} → `);
    }
    // The lines of any other call take their names from here.
    const named = await inDb(
      object,
      (sql) =>
        askNames(sql, loadGraph(sql), "team" as MemberId, Date.now(), "user" as MemberId).card(MACHINE).text,
    );
    expect(named).toBe(somebody);
  });
});
