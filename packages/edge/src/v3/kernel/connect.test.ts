import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  buildGraph,
  placeGrantTable,
  type CardId,
  type Graph,
  type JobId,
  type MemberId,
  type PauseMode,
  type RoomId,
  type Wire,
} from "@kitshn/core";
import { describe, expect, it, vi } from "vitest";
import { SESSION_EXPOSURE_PLUGIN, type Exposure } from "../../../../daemon/src/v3/protocol.ts";
import {
  ConnectBridge,
  acceptExposures,
  fitAttachment,
  withMeshProxies,
  type ConnectConfig,
} from "./connect.ts";
import { parseExtraZones, zoneIdForHost } from "./hosts.ts";
import { card } from "../db/testkit.ts";
import * as store from "../db/store.ts";
import { toCard } from "./graph.ts";
import { wire } from "../reconcile/testkit.ts";

const id = (text: string) => text as CardId;
/** `acceptExposures` reads only the id, capabilities and place of each card. */
const graph = {
  cards: new Map([
    ["app", card("app", { placeId: "vps", capabilities: { workload: { driver: "compose" } } })],
    ["web", card("web", { placeId: "vps", capabilities: { workload: { driver: "compose" } } })],
    ["vps", card("vps", { capabilities: { place: {} } })],
    ["far", card("far", { capabilities: { place: {} } })],
  ]),
} as unknown as Graph;
const tunnel = (cardId: string, hostname: string): Exposure => ({
  kind: "tunnel",
  cardId: id(cardId),
  hostname,
  service: { kind: "port", port: 3000 },
});
const rules = {
  zone: "Example.com",
  reserved: new Set(["KIT.example.com"]),
  claimed: new Map([["taken.example.com", id("other")]]),
};

describe("acceptExposures", () => {
  it("drops a hostname that the zone rule refuses, with its reason", () => {
    const { accepted, dropped } = acceptExposures(
      graph,
      id("vps"),
      [tunnel("app", "app.example.com"), tunnel("web", "web.example.com")],
      {
        ...rules,
        zoneRefusal: (cardId) => (cardId === "web" ? "a new hostname needs use on the zone card" : null),
      },
    );
    expect(accepted.map((each) => each.hostname)).toEqual(["app.example.com"]);
    expect(dropped).toEqual([
      { cardId: "web", hostname: "web.example.com", reason: "a new hostname needs use on the zone card" },
    ]);
  });

  it("compares hostnames in lowercase and takes each hostname once, also on the same card", () => {
    const { accepted, dropped } = acceptExposures(
      graph,
      id("vps"),
      [
        tunnel("web", "Web.example.com"),
        tunnel("app", "app.example.com"),
        tunnel("app", "APP.example.com"),
        tunnel("app", "Taken.Example.com"),
        tunnel("app", "kit.example.com"),
      ],
      rules,
    );
    expect(accepted.map((each) => `${each.cardId} ${each.hostname}`)).toEqual([
      "app app.example.com",
      "web web.example.com",
    ]);
    expect(dropped).toEqual([
      { cardId: "app", hostname: "app.example.com", reason: "app.example.com is in the report twice" },
      {
        cardId: "app",
        hostname: "taken.example.com",
        reason: "taken.example.com belongs to the card other",
      },
      { cardId: "app", hostname: "kit.example.com", reason: "kit.example.com is a host of kitshn itself" },
    ]);
  });

  it("takes the Session host of the machine's own place card from its exec bucket only", () => {
    const sessions = acceptExposures(
      graph,
      id("vps"),
      [
        tunnel("vps", "kitshn-s-vps.example.com"),
        tunnel("far", "kitshn-s-far.example.com"),
        tunnel("vps", "kitshn-s-far.example.com"),
      ],
      // A card body that names the Session host does not hold it.
      { ...rules, claimed: new Map([["kitshn-s-vps.example.com", id("app")]]) },
      SESSION_EXPOSURE_PLUGIN,
    );
    expect(sessions.accepted.map((each) => `${each.cardId} ${each.hostname}`)).toEqual([
      "vps kitshn-s-vps.example.com",
    ]);
    expect(sessions.dropped.map((each) => each.reason)).toEqual([
      "the card far does not run on vps",
      "kitshn-s-far.example.com is a session host of a machine (kitshn-s-*)",
    ]);
    // No other plugin and no app card claims a name with the Session prefix.
    const other = acceptExposures(
      graph,
      id("vps"),
      [tunnel("vps", "kitshn-s-vps.example.com"), tunnel("app", "kitshn-s-app.example.com")],
      rules,
      "compose",
    );
    expect(other.accepted).toEqual([]);
    expect(other.dropped.map((each) => each.reason)).toEqual([
      "kitshn-s-vps.example.com is a session host of a machine (kitshn-s-*)",
      "kitshn-s-app.example.com is a session host of a machine (kitshn-s-*)",
    ]);
  });

  it("allows apex and subdomains of extra zones from KITSHN_ZONES while rejecting bare primary zone", () => {
    const { accepted, dropped } = acceptExposures(
      graph,
      id("vps"),
      [
        tunnel("app", "onion-climbers.com"),
        tunnel("web", "sub.onion-climbers.com"),
        tunnel("app", "example.com"),
        tunnel("app", "evil.org"),
      ],
      { ...rules, extraZones: ["onion-climbers.com"] },
    );
    expect(accepted.map((each) => `${each.cardId} ${each.hostname}`)).toEqual([
      "app onion-climbers.com",
      "web sub.onion-climbers.com",
    ]);
    expect(dropped.map((each) => each.reason)).toEqual([
      "example.com is not inside example.com",
      "evil.org is not inside example.com",
    ]);
  });
});

describe("parseExtraZones and zoneIdForHost", () => {
  it("parses valid KITSHN_ZONES JSON, skips primary zone, and falls back to empty on invalid input", () => {
    expect(
      parseExtraZones(
        "Example.com",
        '{"example.com":"z-dup","onion-climbers.com":"z-oc","kitshn.com":"z-k"}',
      ),
    ).toEqual([
      { name: "onion-climbers.com", id: "z-oc" },
      { name: "kitshn.com", id: "z-k" },
    ]);
    expect(parseExtraZones("example.com", "not-json")).toEqual([]);
    expect(parseExtraZones("example.com", '["onion-climbers.com"]')).toEqual([]);
    expect(parseExtraZones("example.com", '{"onion-climbers.com":""}')).toEqual([]);
  });

  it("matches longest extra zone first and falls back to primary zone id", () => {
    const extra = [
      { name: "onion-climbers.com", id: "z-oc" },
      { name: "eu.onion-climbers.com", id: "z-oc-eu" },
    ];
    expect(zoneIdForHost("onion-climbers.com", "z-main", extra)).toBe("z-oc");
    expect(zoneIdForHost("sub.eu.onion-climbers.com", "z-main", extra)).toBe("z-oc-eu");
    expect(zoneIdForHost("app.example.com", "z-main", extra)).toBe("z-main");
  });
});

describe("ConnectBridge requests", () => {
  const sql = { exec: () => ({ toArray: () => [] }) };
  it("waits for durability and acknowledges a replay without repeating completion or replacing the release", async () => {
    let job: store.Job = {
      id: "deploy-1",
      placeId: "vps",
      cardId: "app",
      caller: "owner",
      state: "running",
      kind: "deploy",
      createdAt: 1,
      progress: null,
      summary: null,
    };
    const read = vi.spyOn(store, "getJob").mockImplementation(() => job);
    const write = vi.spyOn(store, "putJob").mockImplementation((_, next) => {
      job = next;
    });
    try {
      const durable = Promise.withResolvers<void>();
      const ctx = { storage: { sql, sync: () => durable.promise } } as unknown as DurableObjectState;
      const publish = vi.fn(),
        complete = vi.fn(),
        send = vi.fn();
      const bridge = new ConnectBridge(
        ctx,
        { hosts: [], release: "dev" },
        publish,
        undefined,
        undefined,
        undefined,
        complete,
      );
      const socket = {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({ placeId: "vps", phase: "v3", protocol: "4.8.0" }),
        send,
      } as unknown as WebSocket;
      const report = (releaseTag: string) =>
        bridge.message(
          socket,
          JSON.stringify({
            type: "job-report",
            jobId: job.id,
            event: {
              kind: "exit",
              signal: null,
              code: 0,
              deploy: {
                releaseTag,
                previousReleaseTag: null,
                commit: null,
                imageDigest: null,
                strategy: "recreate",
                slot: null,
                retainedReleases: [],
              },
            },
          }),
          () => graph,
        );
      const first = report("first");
      expect(job.state).toBe("succeeded");
      expect(send).not.toHaveBeenCalled();
      durable.resolve();
      await first;
      await report("duplicate");
      expect(job.progress).toMatchObject({ deploy: { releaseTag: "first" } });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(send.mock.calls.map(([text]) => JSON.parse(text))).toEqual([
        { type: "job-ack", jobId: job.id },
        { type: "job-ack", jobId: job.id },
      ]);
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });

  it.each([
    { kind: "deploy", summary: "compose.deploy_bundle", code: 0, state: "lost" },
    { kind: "deploy", summary: "compose.deploy_bundle", code: 1, state: "failed" },
    { kind: "deploy", summary: "site.deploy_bundle", code: 0, state: "succeeded" },
    // The summary of a command is the name of its program.
    { kind: "exec.run", summary: "compose.deploy_bundle", code: 0, state: "succeeded" },
  ])("calls the $kind Job $summary with exit $code and no release $state", async (row) => {
    const { kind, summary, code, state } = row;
    let job = {
      id: "job",
      placeId: "vps",
      state: "running",
      kind,
      progress: null,
      summary,
    } as unknown as store.Job;
    const read = vi.spyOn(store, "getJob").mockImplementation(() => job);
    const write = vi.spyOn(store, "putJob").mockImplementation((_, next) => void (job = next));
    try {
      const ctx = { storage: { sql, sync: async () => {} } } as unknown as DurableObjectState;
      const bridge = new ConnectBridge(ctx, { hosts: [], release: "dev" }, vi.fn());
      const socket = {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({ placeId: "vps", phase: "v3", protocol: "4.12.0" }),
        send: vi.fn(),
      } as unknown as WebSocket;
      const event = { kind: "exit", code, signal: null };
      await bridge.message(socket, JSON.stringify({ type: "job-report", jobId: "job", event }), () => graph);
      expect(job.state).toBe(state);
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });

  it("ignores a replaced socket's late close and keeps the successor's independent evidence", () => {
    const placeId = id("vps");
    const socket = (generation: string, readyState: number) =>
      ({
        readyState,
        deserializeAttachment: () => ({ placeId, phase: "v3", generation, lastSeen: 123 }),
      }) as unknown as WebSocket;
    const old = socket("old", WebSocket.CLOSED),
      current = socket("new", WebSocket.OPEN);
    const ctx = {
      getWebSockets: () => [old, current],
      getWebSocketAutoResponseTimestamp: () => new Date(),
    } as unknown as DurableObjectState;
    const publish = vi.fn();
    const bridge = new ConnectBridge(ctx, { hosts: [], release: "test" }, publish);
    bridge.closed(old);
    expect(bridge.connection(placeId)).toEqual({
      agent: "connected",
      generation: "new",
      lastSeen: 123,
      tunnel: null,
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it("remembers when a machine left and what version it ran, also after hibernation", () => {
    const placeId = id("vps");
    const socket = {
      readyState: WebSocket.CLOSED,
      deserializeAttachment: () => ({ placeId, phase: "v3", version: "4.5.0", lastSeen: 123 }),
    } as unknown as WebSocket;
    const ctx = { storage: { sql }, getWebSockets: () => [] } as unknown as DurableObjectState;
    const meta = new Map<string, string>();
    const read = vi.spyOn(store, "getMeta").mockImplementation((_, key) => meta.get(key) ?? null);
    const write = vi.spyOn(store, "putMeta").mockImplementation((_, key, value) => void meta.set(key, value));
    const card = vi.spyOn(store, "getCard").mockReturnValue({} as store.Card);
    const bridge = () => new ConnectBridge(ctx, { hosts: [], release: "test" }, () => {});
    expect(bridge().report(placeId)).toMatchObject({ version: null, connection: { lastSeen: null } });
    bridge().closed(socket);
    expect(bridge().report(placeId)).toMatchObject({
      protocol: "offline",
      version: "4.5.0",
      connection: { agent: "disconnected", lastSeen: 123 },
    });
    expect(bridge().connection(placeId).lastSeen).toBe(123);
    // A deleted machine still closes its socket. Nothing of it stays.
    meta.clear();
    card.mockReturnValue(null);
    bridge().closed(socket);
    expect(meta.size).toBe(0);
    card.mockRestore();
    read.mockRestore();
    write.mockRestore();
  });

  it("leaves no timer and no waiting call behind when the send to the daemon throws", async () => {
    vi.useFakeTimers();
    try {
      const socket = {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({ placeId: "vps", phase: "v3" }),
        send: () => {
          throw new Error("Can't call WebSocket send() after close().");
        },
      };
      const ctx = {
        storage: { sql },
        getWebSockets: () => [socket],
        getWebSocketAutoResponseTimestamp: () => new Date(),
      } as unknown as DurableObjectState;
      const bridge = new ConnectBridge(ctx, { hosts: [] } as unknown as ConnectConfig, () => {});
      await expect(bridge.stopJob(id("vps"), "job-1" as JobId)).rejects.toThrow("not connected");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("fitAttachment", () => {
  it("keeps drop accepts that fit the socket attachment, and drops them all when they do not", () => {
    const accept = { label: "Open", urlPatterns: ["u".repeat(128)], op: "t3.open" };
    const plugin = (name: string, count: number) => ({
      plugin: name,
      version: "1",
      external: true,
      ops: [{ name: `${name}.open`, mode: "call" as const, level: "use" as const }],
      accepts: Array.from({ length: count }, () => accept),
    });
    const small = [plugin("t3", 2)];
    expect(fitAttachment(small)).toBe(small);
    const many = Array.from({ length: 30 }, (_, index) => plugin(`p${index}`, 5));
    const fitted = fitAttachment(many);
    expect(fitted.every((each) => each.accepts === undefined)).toBe(true);
    expect(fitted.map((each) => each.plugin)).toEqual(many.map((each) => each.plugin));

    // Structured-clone stores non-Latin1 strings at 2 bytes per UTF-16 code unit, so a ~9 KB JSON payload with
    // non-Latin1 text still exceeds the 12 KiB budget and must have its accepts stripped.
    const wideAccept = {
      label: `—${"a".repeat(58)}`,
      description: `—${"b".repeat(158)}`,
      extensions: Array.from({ length: 10 }, (_, i) => `.—${"x".repeat(20)}${i}`),
      filenames: Array.from({ length: 10 }, (_, i) => `—${"f".repeat(61)}${i}`),
      urlPatterns: Array.from({ length: 5 }, (_, i) => `https://—${"u".repeat(117)}${i}`),
      op: "t3.open",
    };
    const wide = [
      {
        plugin: "t3",
        version: "1",
        external: true,
        ops: [{ name: "t3.open", mode: "call" as const, level: "use" as const }],
        accepts: Array.from({ length: 5 }, () => wideAccept),
      },
    ];
    expect(new TextEncoder().encode(JSON.stringify(wide)).length).toBeLessThan(12 * 1024);
    expect(fitAttachment(wide)[0]?.accepts).toBeUndefined();
  });
});

describe("withMeshProxies", () => {
  const T = 1_000_000;
  const proxy = (id: string) =>
    card(id, { roomId: "dev", capabilities: { proxy: { baseUrl: "https://api.example.org" } } });
  /**
   * The machine vps holds `use` on the proxy llm and on the vault. The Compose card app links llm, other (a proxy that
   * vps cannot call), the vault and a card that is gone; the site card links llm too.
   */
  function meshGraph(options: { wires?: readonly Wire[]; links?: readonly string[] } = {}): Graph {
    const links = (options.links ?? ["llm", "other", "vault", "gone"]).map((toCardId) => ({
      relation: "uses" as const,
      toCardId,
      config: { grantedBy: "m-vps" },
    }));
    return buildGraph({
      rooms: [
        { id: KITSHN_ROOM_ID, parentRoomId: null, name: "kitshn" },
        { id: "dev" as RoomId, parentRoomId: null, name: "dev" },
      ],
      cards: [
        card("vps", { roomId: "dev", capabilities: { place: {} } }),
        card("app", {
          roomId: "dev",
          placeId: "vps",
          links,
          capabilities: { workload: { driver: "compose" } },
        }),
        card("web", {
          roomId: "dev",
          placeId: "vps",
          links,
          capabilities: { workload: { driver: "site", file: "index.html" } },
        }),
        proxy("llm"),
        proxy("other"),
        card("vault", { roomId: "dev" }),
      ].map(toCard),
      members: [
        { kind: "leaf", id: "m-vps" as MemberId, name: "vps", verifier: "place", externalId: "vps" },
        {
          kind: "leaf",
          id: EVERYONE_MEMBER_ID,
          name: "Everyone",
          verifier: "everyone",
          externalId: "everyone",
        },
      ],
      wires: options.wires ?? [
        wire("w-llm", { card: "llm" }, "m-vps", { level: "use", ops: ["proxy.call"] }),
        wire("w-vault", { card: "vault" }, "m-vps", { level: "control" }),
      ],
    });
  }
  const meshOf = (graph: Graph, pauseMode: PauseMode = "off", adminHost: string | null = "kit.example.com") =>
    Object.fromEntries(
      withMeshProxies(
        graph,
        id("vps"),
        [...placeGrantTable(graph, id("vps"), T).values()],
        T,
        adminHost,
        pauseMode,
      ).map((table) => [table.cardId, table.meshProxies]),
    );

  it("gives each Compose card the proxies that it links and that whoever linked them calls, and nothing to other cards", () => {
    expect(meshOf(meshGraph())).toEqual({
      app: [{ cardId: "llm", slug: "llm", address: "kit.example.com/proxy/llm" }],
      web: undefined,
      vps: undefined,
    });
  });

  it("drops a proxy when its uses link or the Wire of the machine goes", () => {
    expect(meshOf(meshGraph({ links: ["other"] }))["app"]).toEqual([]);
    expect(meshOf(meshGraph({ wires: [] }))["app"]).toEqual([]);
    // A Wire that needs a passkey or an approval cannot serve a call of a container.
    const passkey = wire("w-llm", { card: "llm" }, "m-vps", { level: "use", needsPasskey: true });
    expect(meshOf(meshGraph({ wires: [passkey] }))["app"]).toEqual([]);
  });

  it("gives an empty list during a Pause or a Lockdown, and with no admin host", () => {
    expect(meshOf(meshGraph(), "pause")["app"]).toEqual([]);
    expect(meshOf(meshGraph(), "lockdown")["app"]).toEqual([]);
    expect(meshOf(meshGraph(), "off", null)["app"]).toEqual([]);
  });
});
