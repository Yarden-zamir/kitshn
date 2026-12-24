import { describe, expect, it } from "vitest";
import {
  machinePolicy,
  compileAccess,
  daemonGrants,
  doorProjection,
  lanDoorPort,
  placeGrantTable,
  workloadIngress,
} from "./compile.ts";
import { dropsWorkloadLan } from "./card.ts";
import { buildGraph } from "./build.ts";
import { isActive } from "./audience.ts";
import { capabilityConfigProblem, capabilitySpec } from "./capabilities.ts";
import { KITSHN_ROOM_ID, type Wire } from "./model.ts";
import { C, card, leaf, onCard, onRoom, room, wire, world, type WireOptions } from "./testkit.ts";

const graphOf = (wires: readonly Wire[]) => buildGraph(world(wires));

describe("compileAccess", () => {
  it("compiles only full-level, no-ask Wires of persons, tokens and machines", () => {
    const policy = compileAccess(
      graphOf([
        wire("full", onRoom("work"), "team"),
        wire("token", onCard("doc"), "ci", { level: "use" }),
        wire("scoped", onCard("doc"), "gh", { ops: ["files.read"] }),
        wire("asks", onCard("doc"), "ci", { asks: "alice" }),
        wire("repo", onCard("doc"), "gh"),
        wire("place", onCard("doc"), "box"),
      ]),
      C("doc"),
      0,
    );
    expect(policy.bypass).toBe(false);
    expect(policy.allow.map((entry) => `${entry.leafId}:${entry.verifier}`)).toEqual([
      "alice:person",
      "bob:person",
      "box:place",
      "ci:token",
    ]);
  });

  it('keeps a Wire with `ops: ["*"]` out of Access, grant tables and doors: it gives every op and no site', () => {
    const graph = buildGraph(
      world([wire("manage", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", ops: ["*"] })]),
    );
    expect(compileAccess(graph, C("doc"), 0).allow).toEqual([]);
    expect(daemonGrants(graph, C("app"), 0).rows).toEqual([]);
    expect(doorProjection(graph, C("doc"), 0)).toEqual({ cardId: "doc", openToAll: false, people: [] });
    // The same Wire with no op list reaches every card, Private included.
    const full = buildGraph(
      world([wire("own", onRoom(KITSHN_ROOM_ID), "alice", { level: "control" })], {
        cards: [card("secret", "private")],
      }),
    );
    for (const id of ["doc", "app", "secret", "box"])
      expect(compileAccess(full, C(id), 0).allow.map((entry) => entry.leafId)).toEqual(["alice"]);
  });

  it("leaves out an attested sub-identity of a machine, which the daemon alone checks (K-107)", () => {
    const graph = buildGraph(
      world([wire("sub", onCard("doc"), "web"), wire("box", onCard("doc"), "box", { ops: ["files.read"] })], {
        members: [leaf("web", "place", "box/compose:web")],
      }),
    );
    expect(compileAccess(graph, C("doc"), 0).allow).toEqual([]);
    expect(daemonGrants(graph, C("doc"), 0).rows.map((row) => row.leafId)).toEqual(["web"]);
  });

  it("keeps a passkey entry apart for the passkey Access app", () => {
    const policy = compileAccess(
      graphOf([wire("a", onCard("doc"), "alice"), wire("b", onCard("doc"), "alice", { needsPasskey: true })]),
      C("doc"),
      0,
    );
    expect(policy.allow.map((entry) => entry.needsPasskey)).toEqual([false, true]);
  });

  it("caps the session at the latest end, and a permanent Wire removes the cap", () => {
    const timed = [
      wire("a", onCard("doc"), "alice", { endsAt: 10 }),
      wire("b", onRoom("work"), "alice", { endsAt: 30 }),
    ];
    expect(compileAccess(graphOf(timed), C("doc"), 0).allow).toMatchObject([{ endsAt: 30 }]);
    expect(
      compileAccess(graphOf([...timed, wire("c", onCard("doc"), "alice")]), C("doc"), 0).allow,
    ).toMatchObject([{ endsAt: null }]);
    expect(compileAccess(graphOf(timed), C("doc"), 30).allow).toEqual([]);
  });

  it("compiles a full-level everyone Wire to a Bypass, and nothing else of everyone", () => {
    const graph = buildGraph(
      world([wire("e", onRoom("pub"), "everyone", { level: "use" })], {
        rooms: [room("pub")],
        cards: [card("p", "pub")],
      }),
    );
    expect(compileAccess(graph, C("p"), 0)).toEqual({ cardId: "p", bypass: true, allow: [] });
    const scoped = (options: WireOptions) =>
      compileAccess(buildGraph(world([wire("e", onCard("doc"), "everyone", options)])), C("doc"), 0).bypass;
    expect(scoped({ ops: ["a.x"] })).toBe(false);
    expect(scoped({ asks: "alice" })).toBe(false);
    expect(scoped({ needsPasskey: true })).toBe(false);
    expect(scoped({ endsAt: 1 })).toBe(true);
    expect(
      compileAccess(buildGraph(world([wire("e", onCard("doc"), "everyone", { endsAt: 1 })])), C("doc"), 1)
        .bypass,
    ).toBe(false);
  });

  it("drops the Bypass in lockdown and keeps the Wires, but not in a plain pause", () => {
    const graph = buildGraph(
      world([wire("a", onCard("p"), "alice"), wire("e", onRoom("pub"), "everyone")], {
        rooms: [room("pub")],
        cards: [card("p", "pub")],
      }),
    );
    expect(compileAccess(graph, C("p"), 0, "pause").bypass).toBe(true);
    const locked = compileAccess(graph, C("p"), 0, "lockdown");
    expect(locked.bypass).toBe(false);
    expect(locked.allow.map((entry) => entry.leafId)).toEqual(["alice"]);
  });
});

describe("daemon grant tables", () => {
  it("keeps the highest level per leaf and passkey need", () => {
    const grants = daemonGrants(
      graphOf([
        wire("a", onRoom("work"), "alice"),
        wire("b", onRoom("proj"), "alice", { level: "control" }),
        wire("c", onCard("app"), "alice", { level: "use", needsPasskey: true }),
        wire("d", onCard("app"), "ci", { level: "control", ops: ["exec.run"] }),
      ]),
      C("app"),
      0,
    );
    expect(grants.rows.map((row) => `${row.leafId}:${row.level}:${row.needsPasskey}`)).toEqual([
      "alice:control:false",
      "alice:use:true",
    ]);
  });

  it("closes a public card in lockdown, but not in a plain pause", () => {
    const graph = buildGraph(
      world([wire("e", onRoom("pub"), "everyone")], { rooms: [room("pub")], cards: [card("p", "pub")] }),
    );
    expect(daemonGrants(graph, C("p"), 0).public).toBe(true);
    expect(daemonGrants(graph, C("p"), 0, "pause").public).toBe(true);
    expect(daemonGrants(graph, C("p"), 0, "lockdown").public).toBe(false);
  });

  it("opens a LAN door only for a card that everyone views on a lan machine and that names a lanPort", () => {
    const lanWorld = (ingress: "tunnel" | "lan", lanPort: number | undefined, wires: readonly Wire[]) =>
      buildGraph({
        ...world(wires),
        cards: [
          card("box", "home", {
            capabilities: { place: { version: 1, config: { kind: "machine", ingress }, grantedBy: null } },
          }),
          card("web", "proj", {
            placeId: "box",
            capabilities: {
              workload: {
                version: 1,
                config: { driver: "compose", ...(lanPort === undefined ? {} : { lanPort }) },
                grantedBy: null,
              },
            },
          }),
        ],
      });
    const everyone = [wire("open", onCard("web"), "everyone")];
    expect(daemonGrants(lanWorld("lan", 8080, everyone), C("web"), 0).lanPort).toBe(8080);
    // Lockdown closes the door, as it drops every Bypass (K-1504); a plain pause keeps it.
    expect(daemonGrants(lanWorld("lan", 8080, everyone), C("web"), 0, "lockdown").lanPort).toBeUndefined();
    expect(daemonGrants(lanWorld("lan", 8080, everyone), C("web"), 0, "pause").lanPort).toBe(8080);
    // The kernel takes only a real port.
    const workload = capabilitySpec("workload");
    expect(capabilityConfigProblem(workload, { driver: "compose", lanPort: 8080 })).toBeNull();
    for (const lanPort of [0, 65_536, 80.5, "8080"])
      expect(capabilityConfigProblem(workload, { driver: "compose", lanPort })).not.toBeNull();
    // No everyone Wire: the card stays on loopback and the mesh.
    expect(daemonGrants(lanWorld("lan", 8080, []), C("web"), 0).lanPort).toBeUndefined();
    // A tunnel machine serves it through Cloudflare, and a card with no lanPort has no door.
    expect(daemonGrants(lanWorld("tunnel", 8080, everyone), C("web"), 0).lanPort).toBeUndefined();
    expect(daemonGrants(lanWorld("lan", undefined, everyone), C("web"), 0).lanPort).toBeUndefined();
  });

  it("keeps machine LAN as the ceiling and lets one workload of a shared tunnel machine be LAN", () => {
    const shared = (own: "lan" | undefined, placeId = "box", ingress: "tunnel" | "lan" = "tunnel") =>
      buildGraph({
        ...world([wire("open", onCard("web"), "everyone"), wire("open-n", onCard("neighbour"), "everyone")]),
        cards: [
          card("box", "home", {
            capabilities: { place: { version: 1, config: { kind: "machine", ingress }, grantedBy: null } },
          }),
          card("web", "proj", {
            placeId,
            capabilities: {
              workload: {
                version: 1,
                config: { driver: "compose", lanPort: 8080, ...(own === undefined ? {} : { ingress: own }) },
                grantedBy: null,
              },
            },
          }),
          card("neighbour", "proj", {
            placeId: "box",
            capabilities: {
              workload: { version: 1, config: { driver: "compose", lanPort: 9090 }, grantedBy: null },
            },
          }),
          {
            ...card("pr", "proj", {
              placeId: "box",
              capabilities: { workload: { version: 1, config: { driver: "compose" }, grantedBy: null } },
            }),
            links: [{ relation: "preview_of", toCardId: C("web"), config: { pr: 1 } }],
          },
        ],
      });
    const lan = shared("lan");
    const of = (graph: ReturnType<typeof shared>, id: string) =>
      workloadIngress(graph, graph.cards.get(C(id))!);
    expect([of(lan, "web"), of(lan, "neighbour"), of(lan, "pr"), of(lan, "box")]).toEqual([
      "lan",
      "tunnel",
      "lan",
      "tunnel",
    ]);
    // Only the LAN workload opens its door on the shared machine.
    expect(daemonGrants(lan, C("web"), 0).lanPort).toBe(8080);
    expect(daemonGrants(lan, C("neighbour"), 0).lanPort).toBeUndefined();
    expect(daemonGrants(lan, C("web"), 0, "lockdown").lanPort).toBeUndefined();
    expect(daemonGrants(shared(undefined), C("web"), 0).lanPort).toBeUndefined();
    // A LAN machine makes every card LAN, whatever the workload says.
    const ceiling = shared(undefined, "box", "lan");
    expect([of(ceiling, "web"), of(ceiling, "neighbour")]).toEqual(["lan", "lan"]);
    // On the edge a workload opens no LAN door.
    const onEdge = { ...lan.cards.get(C("web"))!, placeId: C("place-edge") };
    // Writes refuse that state; if it existed, the card would still get no Cloudflare object, and no door either.
    expect(workloadIngress(lan, onEdge)).toBe("lan");
    expect(lanDoorPort(lan, onEdge)).toBeNull();
    // The kernel takes ingress lan on machine drivers only, and a write may not drop it.
    const workload = capabilitySpec("workload");
    expect(capabilityConfigProblem(workload, { driver: "site", ingress: "lan" })).toBeNull();
    expect(capabilityConfigProblem(workload, { driver: "compose", ingress: "tunnel" })).not.toBeNull();
    expect(capabilityConfigProblem(workload, { driver: "cf-worker", ingress: "lan" })).not.toBeNull();
    expect(dropsWorkloadLan({ ingress: "lan" }, { driver: "compose" })).toBe(true);
    expect(dropsWorkloadLan({ ingress: "lan" }, null)).toBe(false);
    expect(dropsWorkloadLan({ driver: "compose" }, { ingress: "lan" })).toBe(false);
  });

  it("gives a site with data its Active Site: the config, the level of everyone, and the Pause", () => {
    const siteWorld = (capabilities: Record<string, unknown>) =>
      buildGraph({
        ...world([wire("open", onCard("board"), "everyone", { level: "use" })]),
        cards: [
          card("box", "home", {
            capabilities: { place: { version: 1, config: { kind: "machine" }, grantedBy: null } },
          }),
          card("board", "proj", {
            placeId: "box",
            capabilities: Object.fromEntries(
              Object.entries(capabilities).map(([key, config]) => [
                key,
                { version: 1, config, grantedBy: null },
              ]),
            ) as never,
          }),
        ],
      });
    const active = siteWorld({ workload: { driver: "site" }, data: { kv: true } });
    expect(daemonGrants(active, C("board"), 0).activeSite).toEqual({
      config: { kv: true },
      everyoneLevel: "use",
      paused: false,
      people: {},
    });
    expect(daemonGrants(active, C("board"), 0, "pause").activeSite).toMatchObject({ paused: true });
    // Lockdown drops everyone, as it drops every Bypass.
    expect(daemonGrants(active, C("board"), 0, "lockdown").activeSite).toMatchObject({
      everyoneLevel: null,
      paused: true,
    });
    // A static site opens no database.
    expect(
      daemonGrants(siteWorld({ workload: { driver: "site" } }), C("board"), 0).activeSite,
    ).toBeUndefined();
  });

  it("holds every card of the place, and the place card itself", () => {
    const table = placeGrantTable(graphOf([]), C("box"), 0);
    expect([...table.keys()].sort()).toEqual(["app", "box"]);
  });
});

describe("doors", () => {
  it("opens for persons with reach, not tokens", () => {
    expect(
      doorProjection(
        graphOf([wire("a", onCard("doc"), "team"), wire("b", onCard("doc"), "ci")]),
        C("doc"),
        0,
      ),
    ).toEqual({
      cardId: "doc",
      openToAll: false,
      people: [
        { leafId: "alice", externalId: "person:alice" },
        { leafId: "bob", externalId: "person:bob" },
      ],
    });
  });

  it("needs no door on a card that everyone views", () => {
    const graph = buildGraph(world([wire("e", onCard("p"), "everyone")], { cards: [card("p", "home")] }));
    expect(doorProjection(graph, C("p"), 0)).toEqual({ cardId: "p", openToAll: true });
  });
});

it("retains independent authority and only schedules effective level changes", () => {
  const graph = graphOf([
    wire("view", onRoom("work"), "alice"),
    wire("use", onRoom("proj"), "alice", { level: "use", endsAt: 20 }),
    wire("first", onCard("app"), "alice", { level: "control", endsAt: 5 }),
    wire("second", onRoom("work"), "alice", { level: "control", endsAt: 10 }),
    wire("public", onCard("app"), "everyone", { endsAt: 30 }),
  ]);
  expect(
    machinePolicy(graph, 1, 50, (at) => {
      const table = daemonGrants(graph, C("app"), at);
      return [table.rows[0]?.level, table.public];
    }),
  ).toEqual({
    current: ["control", true],
    expiresAt: 50,
    transitions: [
      { at: 10, value: ["use", true] },
      { at: 20, value: ["view", true] },
      { at: 30, value: ["view", false] },
    ],
  });
});

it("reprojects an entry machine when only a scoped Wire on another machine expires", () => {
  const scoped = wire("remote", onCard("away"), "alice", { ops: ["t3.mcp.read"], endsAt: 10 });
  const graph = buildGraph(
    world([scoped], {
      cards: [card("other", "home", { place: true }), card("away", "home", { placeId: "other" })],
    }),
  );
  const entry = C("box");
  expect([...placeGrantTable(graph, entry, 1).values()]).toEqual([
    ...placeGrantTable(graph, entry, 10).values(),
  ]);
  expect(compileAccess(graph, C("away"), 1).allow).toEqual([]);
  expect(daemonGrants(graph, C("away"), 1).rows).toEqual([]);
  expect(machinePolicy(graph, 1, 50, (at) => (isActive(scoped, at) ? [scoped.targetId] : []))).toEqual({
    current: ["away"],
    transitions: [{ at: 10, value: [] }],
    expiresAt: 50,
  });
});

it("ends a dense lease at its first unchecked permission change", () => {
  const graph = graphOf(
    Array.from({ length: 35 }, (_, i) => wire("w" + i, onCard("app"), "alice", { endsAt: i + 1 })),
  );
  expect(machinePolicy(graph, 0, 40, () => "view")).toEqual({
    current: "view",
    transitions: [],
    expiresAt: 33,
  });
});
