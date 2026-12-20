import { capabilityCard } from "./capability-card.ts";
import {
  KITSHN_ROOM_ID,
  buildGraph,
  cardTarget,
  roomTarget,
  type CardId,
  type Level,
  type Target,
  type GraphInput,
  type MemberId,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import type { AppEnvCheck } from "@kitshn/edge/store-env";
import { describe, expect, it } from "vitest";
import { DEMO_VIEWER } from "../ask/demo.ts";
import { canCheckEnv } from "../viewers/stores.ts";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { demoRecipeNeeds } from "./demo-env.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import {
  LENS_STORAGE_KEY,
  PORT_GAP,
  baseLens,
  cardEnd,
  cubicAt,
  decodeLens,
  edgeAnchors,
  envChecksKey,
  escapeLens,
  layoutEdges,
  linkState,
  liveLens,
  peerLinks,
  roomEnd,
  readLens,
  resolveLens,
  storeLinks,
  type BaseLens,
  type LensEdge,
  type LensInput,
} from "./lenses.ts";
import { layoutRooms, packRoomSlots, searchReach } from "./model.ts";

describe("store links (K-808)", () => {
  it("links each app to its wired stores and, by name, to its convention stores", () => {
    const links = storeLinks(buildGraph(demoGraph(Date.now())));
    expect(links).toEqual([
      { storeId: "notes-secrets", appId: "notes", byName: false },
      { storeId: "shared-smtp", appId: "notes", byName: false },
      { storeId: "flags", appId: "notes", byName: false },
      { storeId: "flags", appId: "notes-api", byName: false },
      { storeId: "notes-api-values", appId: "notes-api", byName: true },
    ]);
  });

  it("counts the keys of a link and marks a failing or ambiguous store", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const notes = await source.stores.check({ cardId: "notes" as CardId });
    expect(linkState(notes, "notes-secrets")).toEqual({ keys: 3, bad: true, amb: true });
    expect(linkState(notes, "flags")).toEqual({ keys: 2, bad: false, amb: false });
    expect(linkState(undefined, "flags").keys).toBeNull();
  });

  it("only allows passive stores.check when the viewer's rule runs without an Ask or passkey", () => {
    const now = Date.now();
    const base = demoGraph(now);
    const graph = buildGraph({
      ...base,
      members: [
        ...base.members,
        {
          kind: "leaf",
          id: "bob" as MemberId,
          name: "bob",
          verifier: "person",
          externalId: "bob@example.com",
        },
        {
          kind: "leaf",
          id: "carol" as MemberId,
          name: "carol",
          verifier: "person",
          externalId: "carol@example.com",
        },
      ],
      wires: [
        // Drop public `everyone` Wires so bob and carol only reach `notes` through their gated Wires.
        ...base.wires.filter((wire) => wire.who !== "everyone"),
        {
          id: "w-you-notes" as WireId,
          targetKind: "card",
          targetId: "notes" as CardId,
          who: DEMO_VIEWER,
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
        {
          id: "w-bob-ask" as WireId,
          targetKind: "card",
          targetId: "notes" as CardId,
          who: "bob" as MemberId,
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: DEMO_VIEWER,
          endsAt: null,
        },
        {
          id: "w-carol-pk" as WireId,
          targetKind: "card",
          targetId: "notes" as CardId,
          who: "carol" as MemberId,
          level: "view",
          ops: null,
          needsPasskey: true,
          asks: null,
          endsAt: null,
        },
      ],
    });
    expect(canCheckEnv(graph, DEMO_VIEWER, "notes" as CardId, now)).toBe(true);
    expect(canCheckEnv(graph, "bob" as MemberId, "notes" as CardId, now)).toBe(false);
    expect(canCheckEnv(graph, "carol" as MemberId, "notes" as CardId, now)).toBe(false);
    expect(canCheckEnv(graph, DEMO_VIEWER, "missing" as CardId, now)).toBe(false);
  });
});

const NOW = Date.UTC(2026, 11, 7, 12);
const C = (id: string) => id as CardId;
const E = (id: string) => cardEnd(C(id));
const demo = () => buildGraph(demoGraph(NOW));

async function demoChecks(): Promise<ReadonlyMap<CardId, AppEnvCheck>> {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  return new Map([
    [C("notes"), await source.stores.check({ cardId: C("notes") })],
    [C("notes-api"), await source.stores.check({ cardId: C("notes-api") })],
  ]);
}

function input(lens: BaseLens, patch: Partial<LensInput> = {}, graph = demo()): LensInput {
  return {
    graph,
    now: NOW,
    lens,
    overlays: { pendingMoves: true, envAlerts: true },
    override: null,
    recipeNeeds: demoRecipeNeeds(demoGraph(NOW)),
    cardHealth: {},
    checks: new Map(),
    activity: new Map(),
    ...patch,
  };
}
const edgeKeys = (edges: readonly LensEdge[]) => edges.map((edge) => edge.key).sort();

describe("canvas lenses", () => {
  it("keeps the env check key across updates that no stores.check answer reads", () => {
    const input = demoGraph(NOW);
    const key = envChecksKey(buildGraph(input), "a\0b");
    // A rebuilt graph of the same input, as each live update makes, keeps the key.
    expect(envChecksKey(buildGraph(demoGraph(NOW)), "a\0b")).toBe(key);
    // A card that is neither an app nor a vault (a machine) changing its notes keeps the key.
    const machine = input.cards.find((card) => card.capabilities.place !== undefined)!;
    const notes = {
      ...input,
      cards: input.cards.map((card) => (card === machine ? { ...card, notes: "busy" } : card)),
    };
    expect(envChecksKey(buildGraph(notes), "a\0b")).toBe(key);
    // Another set of checked cards, a changed app card or a changed Wire each changes it.
    expect(envChecksKey(buildGraph(input), "a")).not.toBe(key);
    const app = input.cards.find((card) => card.capabilities.workload !== undefined)!;
    const moved = {
      ...input,
      cards: input.cards.map((card) =>
        card === app
          ? { ...card, capabilities: { ...card.capabilities, values_meta: { config: {} } } }
          : card,
      ),
    };
    expect(envChecksKey(buildGraph(moved as GraphInput), "a\0b")).not.toBe(key);
    const wires = { ...input, wires: input.wires.slice(1) };
    expect(envChecksKey(buildGraph(wires), "a\0b")).not.toBe(key);
  });
  it("draws the store, needs and peer links of the demo, and lights only the linked cards", () => {
    const resolved = resolveLens(input(baseLens("links")), null);
    const kinds = new Set(resolved.edges.map((edge) => edge.kind));
    expect(kinds).toEqual(new Set(["store", "needs", "peer"]));
    expect(resolved.edges.find((edge) => edge.kind === "needs")).toMatchObject({
      from: "card:notes-api",
      to: "card:notes",
      arrow: true,
      label: "needs",
    });
    // The place leaf of studio holds use on photos, which runs on pi; pi uses the studio apps of Home lab.
    expect(peerLinks(demo(), NOW)).toEqual(
      expect.arrayContaining([
        {
          placeId: "studio",
          target: { targetKind: "card", targetId: "photos" },
          level: "use",
          cards: ["photos"],
        },
        {
          placeId: "pi",
          target: { targetKind: "room", targetId: "home-lab" },
          level: "use",
          cards: expect.arrayContaining(["riffle", "jellyfin"]),
        },
      ]),
    );
    expect(resolved.tiles.get(C("photos"))?.tone).toBe("hit");
    expect(resolved.tiles.get(C("trek-site"))?.tone).toBe("dim-soft");
    // No focus: no pill shows.
    expect(resolved.edges.every((edge) => edge.state === "rest")).toBe(true);
  });

  describe("peer links", () => {
    // A third machine `vps`, with a place leaf that holds Wires on the top Room, a Room, and one card.
    const withVps = (
      wires: readonly { id: string; target: Target; level: Level }[],
      roomId = "machines" as RoomId,
    ) => {
      const base = demoGraph(NOW);
      return buildGraph({
        ...base,
        cards: [
          ...base.cards,
          capabilityCard({ id: "vps", roomId, capabilities: { place: { kind: "machine" } } }),
        ],
        members: [
          ...base.members,
          { kind: "leaf", id: "vps-agent" as MemberId, name: "vps", verifier: "place", externalId: "vps" },
        ],
        wires: [
          ...base.wires,
          ...wires.map(({ id, target, level }) => ({
            ...target,
            id: id as WireId,
            who: "vps-agent" as MemberId,
            level,
            ops: null,
            needsPasskey: false,
            asks: null,
            endsAt: null,
          })),
        ],
      });
    };
    const fromVps = (graph: ReturnType<typeof demo>) =>
      peerLinks(graph, NOW).filter((link) => link.placeId === "vps");

    it("draws no peer link for a machine Wire on the top Room, though it reaches every card", () => {
      const graph = withVps([{ id: "w-top-vps", target: roomTarget(KITSHN_ROOM_ID), level: "control" }]);
      expect(fromVps(graph)).toEqual([]);
      const edges = resolveLens(input(baseLens("links"), {}, graph), null).edges;
      expect(edges.filter((edge) => edge.from === E("vps"))).toEqual([]);
    });

    it("draws one edge to the Room of a Room Wire, not one to each card in it", () => {
      const graph = withVps([{ id: "w-home-vps", target: roomTarget("home-lab" as RoomId), level: "use" }]);
      const [link, ...rest] = fromVps(graph);
      expect(rest).toEqual([]);
      // riffle and the Media Folder's jellyfin (on studio) and photos (on pi): one Room Wire reaches all three.
      expect(link).toMatchObject({ target: roomTarget("home-lab" as RoomId), level: "use" });
      expect([...link!.cards].sort()).toEqual(["jellyfin", "photos", "riffle"]);
      const resolved = resolveLens(input(baseLens("links"), {}, graph), null);
      const edges = resolved.edges.filter((edge) => edge.from === E("vps"));
      expect(edges).toEqual([
        expect.objectContaining({ to: "room:home-lab", label: "peer · use · 3 cards", arrow: true }),
      ]);
      expect(resolved.tiles.get(C("riffle"))?.tone).toBe("hit");
      // A card in the Room focuses the Room edge, and lights the machine.
      const focused = resolveLens(input(baseLens("links"), {}, graph), E("riffle"));
      expect(focused.edges.find((edge) => edge.key === "peer vps>room:home-lab")?.state).toBe("focus");
      expect(focused.tiles.get(C("vps"))?.tone).toBe("hit");
      expect(focused.tiles.get(C("trek-site"))?.tone).toBe("dim");
    });

    it("draws a card edge to each reached card when the machine sits in the Room of its Wire, not one to that Room", () => {
      const graph = withVps(
        [{ id: "w-home-vps", target: roomTarget("home-lab" as RoomId), level: "use" }],
        "home-lab" as RoomId,
      );
      const edges = resolveLens(input(baseLens("links"), {}, graph), null).edges.filter(
        (edge) => edge.from === E("vps"),
      );
      expect(edges.some((edge) => edge.to === roomEnd("home-lab" as RoomId))).toBe(false);
      expect(edges.map((edge) => edge.to).sort()).toEqual([E("jellyfin"), E("photos"), E("riffle")]);
      expect(edges.every((edge) => edge.label === "peer · use" && edge.arrow)).toBe(true);
      // Each card edge lights only the machine and its card.
      expect(edges.find((edge) => edge.to === E("riffle"))?.cards).toEqual([C("vps"), C("riffle")]);
    });

    it("focuses both the Folder Wire and the card Wires of a closed Folder's cards when the Folder is hovered", () => {
      const graph = withVps([
        { id: "w-media-vps", target: roomTarget("media" as RoomId), level: "view" },
        { id: "w-photos-vps", target: cardTarget(C("photos")), level: "use" },
        { id: "w-mc-vps", target: cardTarget(C("minecraft")), level: "view" },
      ]);
      const folder = resolveLens(input(baseLens("links"), {}, graph), roomEnd("media" as RoomId));
      const states = new Map(folder.edges.map((edge) => [edge.key, edge.state]));
      expect(states.get("peer vps>room:media")).toBe("focus");
      expect(states.get("peer vps>card:photos")).toBe("focus");
      expect(states.get("peer vps>card:minecraft")).toBe("dim");
    });

    it("draws an edge to the card of a card Wire, and focuses only the edges of the hovered Room", () => {
      const graph = withVps([
        { id: "w-mc-vps", target: cardTarget(C("minecraft")), level: "view" },
        { id: "w-home-vps", target: roomTarget("home-lab" as RoomId), level: "use" },
      ]);
      const edges = resolveLens(input(baseLens("links"), {}, graph), null).edges;
      expect(edgeKeys(edges.filter((edge) => edge.from === E("vps")))).toEqual([
        "peer vps>card:minecraft",
        "peer vps>room:home-lab",
      ]);
      expect(edges.find((edge) => edge.key === "peer vps>card:minecraft")).toMatchObject({
        to: "card:minecraft",
        label: "peer · view",
      });
      const room = resolveLens(input(baseLens("links"), {}, graph), roomEnd("home-lab" as RoomId));
      const states = new Map(room.edges.map((edge) => [edge.key, edge.state]));
      expect(states.get("peer vps>room:home-lab")).toBe("focus");
      expect(states.get("peer vps>card:minecraft")).toBe("dim");
    });
  });

  it("keeps a link kind out when its filter is off", () => {
    const lens: BaseLens = { id: "links", kinds: { store: false, needs: true, peer: false } };
    expect(resolveLens(input(lens), null).edges.map((edge) => edge.kind)).toEqual(["needs"]);
  });

  it("focuses a card in Links: it and its neighbours light, other cards and edges dim", async () => {
    const resolved = resolveLens(input(baseLens("links"), { checks: await demoChecks() }), E("notes-api"));
    const focused = resolved.edges.filter((edge) => edge.state === "focus");
    expect(edgeKeys(focused)).toEqual([
      "needs notes-api>notes",
      "store flags>notes-api",
      "store notes-api-values>notes-api",
    ]);
    expect(
      resolved.edges.filter((edge) => edge.state !== "focus").every((edge) => edge.state === "dim"),
    ).toBe(true);
    expect(focused.find((edge) => edge.kind === "store" && edge.from === "card:flags")?.label).toMatch(
      /keys?$/,
    );
    expect(resolved.tiles.get(C("notes"))?.tone).toBe("hit");
    expect(resolved.tiles.get(C("photos"))?.tone).toBe("dim");
  });

  it("shows only the store links of the focused store or app in Clean, with their key counts", async () => {
    const checks = await demoChecks();
    expect(resolveLens(input(baseLens("clean"), { checks }), null).edges).toEqual([]);
    const flags = resolveLens(input(baseLens("clean"), { checks }), E("flags"));
    expect(edgeKeys(flags.edges)).toEqual(["store flags>notes", "store flags>notes-api"]);
    expect(flags.edges.find((edge) => edge.to === "card:notes")).toMatchObject({
      label: "2 keys",
      state: "focus",
    });
    const secrets = resolveLens(input(baseLens("clean"), { checks }), E("notes"));
    expect(secrets.edges.find((edge) => edge.from === "card:notes-secrets")?.tone).toBe("bad");
    // Clean dims nothing.
    expect([...flags.tiles.values()].every((tile) => tile.tone === null)).toBe(true);
  });

  it("lets the search win over the lens", () => {
    const graph = demo();
    const resolved = resolveLens(
      input(baseLens("links"), { override: searchReach(graph, "trek") }, graph),
      null,
    );
    expect(resolved.highlight?.label).toBe("trek");
    expect(resolved.tiles.get(C("trek-site"))?.tone).toBe("hit");
    expect(resolved.tiles.get(C("notes"))?.tone).toBe("dim");
  });

  it("drops the gate pips of the Access lens while a search takes over its highlight", () => {
    const graph = demo();
    const sam: BaseLens = { id: "access", memberId: "sam" as MemberId };
    expect(resolveLens(input(sam, {}, graph), null).tiles.get(C("minecraft"))?.pips).toEqual(["timed"]);
    const searched = resolveLens(input(sam, { override: searchReach(graph, "minecraft") }, graph), null);
    expect(searched.highlight?.label).toBe("minecraft");
    expect(searched.tiles.get(C("minecraft"))).toMatchObject({ tone: "hit", pips: [] });
    expect([...searched.tiles.values()].every((tile) => tile.pips.length === 0)).toBe(true);
  });

  it("shows where a Member reaches in Access, with its tier and the gates of its Wires", () => {
    const resolved = resolveLens(input({ id: "access", memberId: "sam" as MemberId }), null);
    expect(resolved.highlight?.label).toBe("sam");
    // sam controls minecraft until a set time, and the family Wire on games also ends.
    expect(resolved.tiles.get(C("minecraft"))).toMatchObject({
      tone: "hit",
      tier: "control",
      pips: ["timed"],
    });
    // Everyone views the Web apps room, so sam reaches notes too.
    expect(resolved.tiles.get(C("notes"))).toMatchObject({ tone: "hit", tier: "view" });
    expect(resolved.tiles.get(C("studio"))?.tone).toBe("dim");
  });

  it("marks public cards in the Access overview, coral when everyone gets more than view", () => {
    const resolved = resolveLens(input(baseLens("access")), null);
    expect(resolved.highlight).toBeNull();
    expect(resolved.tiles.get(C("trek-site"))?.public).toBe("public");
    expect(resolved.tiles.get(C("riffle"))?.public).toBeNull();
    // The passkey Wire of the top Room is on every card, so the overview leaves it out.
    expect(resolved.tiles.get(C("trek-site"))?.pips).toEqual([]);
    expect(resolved.tiles.get(C("studio"))?.pips).toContain("passkey");
    const base = demoGraph(NOW);
    const danger = buildGraph({
      ...base,
      wires: base.wires.map((wire) => (wire.id === "w-trek-everyone" ? { ...wire, level: "use" } : wire)),
    });
    expect(resolveLens(input(baseLens("access"), {}, danger), null).tiles.get(C("trek-site"))?.public).toBe(
      "danger",
    );
  });

  it("gives no green public pill to an everyone view Wire that is op-scoped or waits on an ask", () => {
    const base = demoGraph(NOW);
    expect(resolveLens(input(baseLens("access")), null).announce).toBe("Access lens: 4 public cards");
    for (const gate of [{ ops: ["site.view"] }, { asks: "you" as MemberId }]) {
      const gated = buildGraph({
        ...base,
        wires: base.wires.map((wire) => (wire.id === "w-trek-everyone" ? { ...wire, ...gate } : wire)),
      });
      const resolved = resolveLens(input(baseLens("access"), {}, gated), null);
      expect(resolved.tiles.get(C("trek-site"))?.public).toBeNull();
      expect(resolved.announce).toBe("Access lens: 3 public cards");
    }
  });

  it("filters Placement to one machine, tethers its cards, and lights only the problems", () => {
    const studio = resolveLens(
      input({ id: "placement", placeFilter: C("studio"), problemsOnly: false }),
      null,
    );
    expect(studio.tiles.get(C("riffle"))).toMatchObject({ tone: "hit", host: { label: "@studio" } });
    expect(studio.tiles.get(C("docs"))).toMatchObject({ tone: "dim", host: { label: "edge", slot: -1 } });
    expect(edgeKeys(studio.edges.filter((edge) => edge.kind === "tether"))).toEqual([
      "tether studio>jellyfin",
      "tether studio>minecraft",
      "tether studio>notes",
      "tether studio>pr-88",
      "tether studio>riffle",
      "tether studio>vite",
    ]);
    // All machines: a machine's tethers show only while it has the focus.
    const all = resolveLens(input(baseLens("placement")), E("pi"));
    expect(edgeKeys(all.edges)).toEqual(["tether pi>photos"]);
    const problems = resolveLens(input({ id: "placement", placeFilter: "all", problemsOnly: true }), null);
    expect(problems.tiles.get(C("photos"))).toMatchObject({ tone: "hit", outline: "problem" });
    expect(problems.tiles.get(C("pr-415"))).toMatchObject({ tone: "hit", outline: "warn" });
    expect(problems.tiles.get(C("jellyfin"))?.tone).toBe("dim");
    // The Placement legend names the outlines, so they show without the problems-only filter too.
    expect(all.tiles.get(C("photos"))?.outline).toBe("problem");
    expect(all.tiles.get(C("pr-415"))?.outline).toBe("warn");
    expect(studio.tiles.get(C("jellyfin"))?.outline).toBeNull();
  });

  it.each(["pi", null])(
    "shows placement problems without a running host for a last place of %s",
    (lastDeploy) => {
      const lens = input(
        { id: "placement", placeFilter: C("studio"), problemsOnly: true },
        { placements: { jellyfin: { deployed: true, busy: false, lastDeploy } } },
      );
      const result = resolveLens(lens, null);
      expect(result.tiles.get(C("jellyfin"))).toMatchObject({ tone: "hit", outline: "warn", host: null });
      expect(edgeKeys(result.edges)).not.toContain("tether studio>jellyfin");
    },
  );
  it("outlines Placement problems from card health and config drift", () => {
    const problemsOnly: BaseLens = { id: "placement", placeFilter: "all", problemsOnly: true };
    // riffle has a config that is out of date in the demo (deployments.ts), so it needs a look even when healthy.
    const healthy = resolveLens(input(problemsOnly), null);
    expect(healthy.tiles.get(C("riffle"))).toMatchObject({ tone: "hit", outline: "warn" });
    expect(healthy.tiles.get(C("pr-88"))?.tone).toBe("dim");
    const sick = resolveLens(
      input(problemsOnly, {
        cardHealth: {
          "pr-88": { state: "oom-killed", since: NOW, service: "web", restarts: 2, exitCode: 137 },
          jellyfin: { state: "unhealthy", since: NOW, service: null, restarts: 0, exitCode: null },
        },
      }),
      null,
    );
    expect(sick.tiles.get(C("pr-88"))).toMatchObject({ tone: "hit", outline: "problem" });
    expect(sick.tiles.get(C("jellyfin"))).toMatchObject({ tone: "hit", outline: "warn" });
  });

  it("gives no Placement outline to a card that reports no status: a store, a repo or a zone", () => {
    const base = demoGraph(NOW);
    // A card id that names an Object.prototype key reads no health from the plain `cardHealth` record.
    const graph = buildGraph({
      ...base,
      cards: [
        ...base.cards,
        capabilityCard({ id: "constructor", roomId: "stores", capabilities: { values_meta: {} } }),
      ],
    });
    const problems = resolveLens(
      input({ id: "placement", placeFilter: "all", problemsOnly: true }, {}, graph),
      null,
    );
    for (const id of ["flags", "notes-secrets", "riffle-gh", "zone-example_com", "constructor"])
      expect(problems.tiles.get(C(id)), id).toMatchObject({ tone: "dim", outline: null });
    // An app with no status still needs a look.
    expect(problems.tiles.get(C("pr-415"))).toMatchObject({ tone: "hit", outline: "warn" });
  });

  it("blooms a Private store that an app reads, and tags apps whose env blocks a deploy only with Env alerts on", async () => {
    const base = demoGraph(NOW);
    const graph = buildGraph({
      ...base,
      cards: base.cards.map((card) =>
        card.id === "flags" ? { ...card, roomId: "private" as RoomId } : card,
      ),
    } satisfies GraphInput);
    const checks = await demoChecks();
    const on = resolveLens(input(CLEAN_LENS, { checks }, graph), null);
    expect([...on.bloomedStores]).toEqual(["flags"]);
    expect(on.envTags.get(C("notes"))).toBeGreaterThan(0);
    const off = resolveLens(
      input(CLEAN_LENS, { checks, overlays: { pendingMoves: true, envAlerts: false } }, graph),
      null,
    );
    expect(off.envTags.size).toBe(0);
  });

  it("ends an edge at a closed Folder's tile, at the card cell of an open one, and skips an edge inside one Folder", () => {
    const graph = demo();
    const boxes = layoutRooms(graph, EMPTY_LAYOUT);
    const closed = edgeAnchors(boxes, null);
    expect(closed.get(E("photos"))?.key).toBe("folder:media");
    expect(closed.get(E("jellyfin"))?.key).toBe("folder:media");
    // A closed Folder ends at its tile too, and a top-level Room at its outer frame.
    expect(closed.get(roomEnd("media" as RoomId))?.key).toBe("folder:media");
    const home = boxes.find((box) => box.room.id === "home-lab")!;
    expect(closed.get(roomEnd("home-lab" as RoomId))?.box).toEqual({
      x: home.x,
      y: home.y,
      width: home.width,
      height: home.height,
    });
    const media = graph.rooms.get("media" as RoomId)!;
    const pack = packRoomSlots(graph, media, EMPTY_LAYOUT.slots, 3);
    const open = edgeAnchors(boxes, {
      roomId: media.id,
      place: { x: 900, y: 700, cols: 3, rows: 2 },
      items: pack.items,
    });
    expect(open.get(E("photos"))?.key).toBe("card:photos");
    expect(open.get(E("photos"))!.box.x).toBeGreaterThanOrEqual(900);
    expect(open.get(roomEnd("media" as RoomId))).toMatchObject({
      key: "room:media",
      box: { x: 900, y: 700 },
    });
    const inside: LensEdge = {
      key: "x",
      kind: "tether",
      from: E("photos"),
      to: E("jellyfin"),
      cards: [C("photos"), C("jellyfin")],
      tone: null,
      label: null,
      arrow: false,
      state: "rest",
    };
    expect(layoutEdges([inside], closed)).toEqual([]);
    expect(layoutEdges([inside], open)).toHaveLength(1);
  });

  it("fans the edges between the same two tiles along their facing sides, the same order at both ends", () => {
    const box = (x: number) => ({ x, y: 0, width: 100, height: 100 });
    const anchors = new Map([
      [E("a"), { key: "card:a", box: box(0) }],
      [E("b"), { key: "card:b", box: box(400) }],
    ]);
    const edge = (key: string, from: string, to: string): LensEdge => ({
      key,
      kind: "needs",
      from: E(from),
      to: E(to),
      cards: [C(from), C(to)],
      tone: null,
      label: null,
      arrow: false,
      state: "rest",
    });
    const [one, two] = layoutEdges([edge("1", "a", "b"), edge("2", "b", "a")], anchors);
    // a's right side and b's left side, PORT_GAP apart, with edge 1 above edge 2 at both ends: the cables never cross.
    expect(one!.start).toEqual({ x: 101, y: 50 - PORT_GAP / 2 });
    expect(two!.start).toEqual({ x: 399, y: 50 + PORT_GAP / 2 });
    expect(Math.abs(one!.mid.y - two!.mid.y)).toBeCloseTo(PORT_GAP);
    expect(one!.mid.x).toBeCloseTo(250);
  });

  it("ends a Room arrow on the Room's outer frame with a dart, and sets its pill on the curve at t = 0.5", () => {
    const anchors = new Map([
      [E("pi"), { key: "card:pi", box: { x: 0, y: 300, width: 112, height: 88 } }],
      [roomEnd("home" as RoomId), { key: "room:home", box: { x: 400, y: 0, width: 500, height: 200 } }],
    ]);
    const edge: LensEdge = {
      key: "peer",
      kind: "peer",
      from: E("pi"),
      to: roomEnd("home" as RoomId),
      cards: [C("pi")],
      tone: null,
      label: "peer · use",
      arrow: true,
      state: "focus",
    };
    const [drawn] = layoutEdges([edge], anchors);
    // The dart's tip stops 3px left of the Room's left border, as low on it as its corner inset allows: a Room's port
    // leans toward the other end.
    expect(drawn!.head).toMatch(/^M 397\.0 186\.0 L /);
    // pi's port leans from the middle of its side toward the Room.
    expect(drawn!.start).toEqual({ x: 113, y: 326 });
    const n = drawn!.path.match(/-?\d+(\.\d+)?/g)!.map(Number);
    const point = (i: number) => ({ x: n[i * 2]!, y: n[i * 2 + 1]! });
    const mid = cubicAt(point(0), point(1), point(2), point(3), 0.5);
    expect(drawn!.mid.x).toBeCloseTo(mid.x, 0);
    expect(drawn!.mid.y).toBeCloseTo(mid.y, 0);
    // A box inside the Room draws no edge to it.
    anchors.set(E("pi"), { key: "card:pi", box: { x: 420, y: 40, width: 112, height: 88 } });
    expect(layoutEdges([edge], anchors)).toEqual([]);
  });

  it("arches an arrow over neighbours too close for a dart between them", () => {
    const anchors = new Map([
      [E("a"), { key: "card:a", box: { x: 0, y: 100, width: 112, height: 88 } }],
      [E("b"), { key: "card:b", box: { x: 122, y: 100, width: 112, height: 88 } }],
    ]);
    const edge: LensEdge = {
      key: "needs",
      kind: "needs",
      from: E("a"),
      to: E("b"),
      cards: [C("a"), C("b")],
      tone: null,
      label: "needs",
      arrow: true,
      state: "rest",
    };
    const [drawn] = layoutEdges([edge], anchors);
    // Out of a's top, into b's top from above, with the pill on the arch above both tiles.
    expect(drawn!.start).toEqual({ x: 81.2, y: 99 });
    expect(drawn!.head).toMatch(/^M 152\.8 97\.0 L /);
    expect(drawn!.mid.y).toBeLessThan(80);
    expect(drawn!.mid.x).toBeGreaterThan(112);
    expect(drawn!.mid.x).toBeLessThan(122);
    // Two parallel same-side arches between the same close neighbours nest instead of crossing.
    const second: LensEdge = { ...edge, key: "peer", kind: "peer", label: "peer · use" };
    const [firstArch, secondArch] = layoutEdges([edge, second], anchors);
    const tipX = (head: string | null) => Number(head?.match(/^M (-?\d+(?:\.\d+)?)/)?.[1]);
    expect(firstArch!.start.x).toBeLessThan(secondArch!.start.x);
    expect(tipX(firstArch!.head)).toBeGreaterThan(tipX(secondArch!.head));
    // A short curve lifts its pill clear above the dart tip so the arrowhead stays readable.
    expect(firstArch!.label.y).toBeLessThanOrEqual(firstArch!.mid.y - 24);
  });

  it("reads the lens of the tab back safely, and drops ids that left the graph", () => {
    expect(decodeLens(null)).toEqual(baseLens("clean"));
    expect(decodeLens("{bad")).toEqual(baseLens("clean"));
    expect(decodeLens(JSON.stringify({ id: "x-ray" }))).toEqual(baseLens("clean"));
    expect(decodeLens(JSON.stringify({ id: "links", kinds: { peer: false, store: "yes" } }))).toEqual({
      id: "links",
      kinds: { store: true, needs: true, peer: false },
    });
    const graph = demo();
    expect(liveLens({ id: "access", memberId: "gone" as MemberId }, graph)).toEqual(baseLens("access"));
    expect(liveLens({ id: "placement", placeFilter: C("riffle"), problemsOnly: true }, graph)).toEqual({
      id: "placement",
      placeFilter: "all",
      problemsOnly: true,
    });
    sessionStorage.setItem(LENS_STORAGE_KEY, JSON.stringify({ id: "access", memberId: "dana" }));
    expect(readLens()).toEqual({ id: "access", memberId: "dana" });
    sessionStorage.removeItem(LENS_STORAGE_KEY);
  });

  it("clears a lens filter on the first Escape and returns to Clean on the next", () => {
    const filtered: BaseLens = { id: "placement", placeFilter: "edge", problemsOnly: false };
    expect(escapeLens(filtered)).toEqual(baseLens("placement"));
    expect(escapeLens(baseLens("placement"))).toEqual(baseLens("clean"));
  });
});

const CLEAN_LENS = baseLens("clean");
