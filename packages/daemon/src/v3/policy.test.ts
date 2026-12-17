import { describe, expect, it, onTestFinished, vi } from "vitest";
import { LEASE_MS, type ClientGrant, type JobId } from "@kitshn/core/client";
import { MachinePolicy } from "./policy.ts";
import { GrantTable, AccessTable } from "./grants.ts";
import { ReachTable, linkTarget } from "./link.ts";
import type { Policy, PolicyView } from "./protocol.ts";
import { C, fakeRunner, owner, tempFolder } from "./testkit.ts";
import { join } from "node:path";
import { writeJsonFile } from "./job-shim.ts";
import { portsPlugin } from "./plugins/ports.ts";
import { tunnelGate } from "./tunnel-gate.ts";
const cardId = C("app");
const job = "attached" as JobId;
const visitor = { verifier: "person" as const, externalId: owner.externalId, passkey: false };
function view(level: "control" | "view"): PolicyView {
  const open = level === "control";
  return {
    tables: [
      {
        cardId,
        public: open,
        tunnelHosts: ["127.0.0.1"],
        ...(open ? { lanPort: 6789 } : {}),
        rows: [{ ...owner, verifier: "person", level, needsPasskey: false }],
      },
    ],
    places: [],
    peers: open ? [{ cardId, machineId: "elsewhere", address: "app.example.com", level }] : [],
    revoked: open ? [] : [job],
  };
}
function setup(sync = async () => {}) {
  const clock = { now: Date.now(), elapsed: 0 };
  const grants = new GrantTable(),
    access = new AccessTable(),
    reach = new ReachTable();
  const closed: (readonly JobId[] | null)[] = [];
  const policy = new MachinePolicy(
    { grants, access, reach, sync, log: () => {}, close: (ids) => closed.push(ids) },
    () => clock.now,
    () => clock.elapsed,
  );
  const initial = view("control");
  const snapshot: Policy = {
    revision: 1,
    issuedAt: clock.now,
    expiresAt: clock.now + LEASE_MS,
    cards: [{ cardId, audiences: [{ aud: "app", passkey: false }] }],
    teamDomain: "team.example.com",
    peers: initial.peers,
    revoked: [],
    transitions: [{ at: clock.now + 60000, value: view("view") }],
  };
  onTestFinished(() => policy.clear());
  return { grants, access, reach, policy, initial, snapshot, closed, clock };
}
describe("machine policy", () => {
  it("checks future identity views before admission and closes a superseded lease on failure", async () => {
    const { policy, initial, snapshot, grants, clock } = setup();
    const marked = { ...snapshot, identityProjection: true as const };
    expect(await policy.apply(marked, initial)).toBe(true);
    expect(grants.check(cardId, visitor, "control").allowed).toBe(true);
    const invalid = { ...initial, tables: initial.tables.map((table) => ({ ...table, public: false })) };
    expect(
      await policy.apply(
        { ...marked, revision: 2, transitions: [{ at: clock.now + 100, value: invalid }] },
        initial,
      ),
    ).toBe(false);
    expect(grants.check(cardId, visitor, "view").allowed).toBe(false);
    expect(await policy.apply(marked, initial)).toBe(false);
    expect(await policy.apply({ ...marked, revision: 3 }, initial)).toBe(true);
    clock.elapsed = LEASE_MS;
    expect(grants.check(cardId, visitor, "view").allowed).toBe(false);
  });
  it("rejects bare MFA and leases outliving their observed Access evidence", async () => {
    const { policy, initial, snapshot } = setup();
    const before = Math.floor(snapshot.issuedAt / 1000);
    const bounded = { aud: "active", passkey: false, passkeyAfter: before - 100, passkeyBefore: before };
    const marked = { ...snapshot, identityProjection: true as const, expiresAt: before * 1000 + LEASE_MS };
    expect(await policy.apply({ ...marked, cards: [{ cardId, audiences: [bounded] }] }, initial)).toBe(true);
    expect(
      await policy.apply(
        {
          ...marked,
          revision: 2,
          cards: [{ cardId, audiences: [{ ...bounded, passkeyBefore: before - 1 }] }],
        },
        initial,
      ),
    ).toBe(false);
    expect(
      await policy.apply(
        { ...marked, revision: 3, cards: [{ cardId, audiences: [{ aud: "active", passkey: true }] }] },
        initial,
      ),
    ).toBe(false);
  });
  it("follows the loopback mesh mode of the lease and of its transitions, and names none without a lease (K-701)", async () => {
    const { policy, initial, snapshot, clock } = setup();
    expect(policy.mesh()).toBeNull();
    // A Worker before protocol 4.5 names no mode.
    expect(await policy.apply(snapshot, initial)).toBe(true);
    expect(policy.mesh()).toBeNull();
    const transitions = [{ at: clock.now + 60000, value: { ...view("control"), mesh: "loopback" as const } }];
    expect(await policy.apply({ ...snapshot, revision: 2, mesh: "off", transitions }, initial)).toBe(true);
    expect(policy.mesh()).toBe("off");
    clock.now += 60000;
    expect(policy.mesh()).toBe("loopback");
    policy.clear();
    expect(policy.mesh()).toBeNull();
  });

  it("notifies idle plugins at client and Wire boundaries without a Worker connection", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { policy, grants, initial, snapshot, clock } = setup();
    const remote = {
      memberId: "client",
      entryPlaceId: "home",
      connectionId: "connection",
      cardId: "remote",
      placeId: "away",
      level: "control" as const,
      op: "t3.mcp.full",
      endsAt: null,
    };
    const timed = { ...remote, cardId, placeId: "home", endsAt: clock.now + 10_000 };
    const leased = (rows: readonly ClientGrant[]): PolicyView => ({
      ...initial,
      tables: [
        {
          ...initial.tables[0]!,
          capabilities: ["external:t3"],
          clientGrants: { paused: false, grants: rows },
        },
      ],
    });
    const transitions = [{ at: clock.now + 20_000, value: leased([]) }];
    expect(await policy.apply({ ...snapshot, transitions }, leased([remote, timed]))).toBe(true);
    const updates: unknown[] = [];
    grants.onPluginChange((ids) => updates.push([ids, grants.clientGrants("t3", cardId)]));
    clock.elapsed += 10_000;
    vi.advanceTimersByTime(10_000);
    expect(updates).toEqual([[[cardId], { paused: false, grants: [remote] }]]);
    clock.elapsed = 19_999.5;
    expect(grants.clientGrants("t3", cardId)).toEqual({ paused: false, grants: [remote] });
    clock.elapsed = 20_000;
    vi.advanceTimersByTime(10_000);
    expect(updates.at(1)).toEqual([[cardId], { paused: false, grants: [] }]);
    clock.elapsed = LEASE_MS;
    vi.advanceTimersByTime(LEASE_MS - 20_000);
    expect(updates.at(2)).toEqual([[cardId], null]);
    expect(updates).toHaveLength(3);
  });

  it("applies the strongest surviving grant on wake, then closes every protected path at the deadline", async () => {
    const { grants, access, reach, policy, initial, snapshot, closed, clock } = setup();
    const link = () => linkTarget(reach, new URL("https://host/mac/session?pass=x"), "https", "example.com");
    expect(link()).toMatchObject({ status: 403 });
    expect(await policy.apply(snapshot, initial)).toBe(true);
    expect(link()).toHaveProperty("target");
    expect(grants.check(cardId, visitor, "control").allowed).toBe(true);
    expect(reach.list()).toHaveLength(1);
    expect(grants.get(cardId)?.lanPort).toBe(6789);
    clock.now += 60000;
    expect(grants.check(cardId, visitor, "control").allowed).toBe(false);
    expect(grants.check(cardId, visitor, "view").allowed).toBe(true);
    expect(grants.get(cardId)?.lanPort).toBeUndefined();
    expect(reach.list()).toEqual([]);
    expect(closed).toEqual([[job]]);
    expect(policy.allowsSession(job)).toBe(false);
    clock.now = snapshot.expiresAt;
    expect(grants.check(cardId, visitor, "view").allowed).toBe(false);
    expect(link()).toMatchObject({ status: 403 });
    expect(access.audiences(cardId)).toEqual([]);
    expect(closed).toEqual([[job], null]);
    expect(await policy.apply(snapshot, initial)).toBe(false);
  });
  it("never acknowledges an obsolete application or renews from a duplicate", async () => {
    const gate = Promise.withResolvers<void>();
    let count = 0;
    const { policy, initial, snapshot, grants } = setup(async () => {
      if (++count === 1) await gate.promise;
    });
    const obsolete = policy.apply(snapshot, initial);
    expect(await policy.apply({ ...snapshot, revision: 2 }, view("view"))).toBe(true);
    gate.resolve();
    expect(await obsolete).toBe(false);
    expect(await policy.apply({ ...snapshot, revision: 2 }, initial)).toBe(false);
    expect(await policy.apply(snapshot, initial)).toBe(false);
    expect(grants.check(cardId, visitor, "control").allowed).toBe(false);
    expect(await policy.apply({ ...snapshot, revision: 3, expiresAt: snapshot.expiresAt + 1 }, initial)).toBe(
      false,
    );
    expect(grants.size).toBe(0);
  });
  it("does not extend a lease when the wall clock moves backwards", async () => {
    const { policy, initial, snapshot, clock } = setup();
    await policy.apply(snapshot, initial);
    clock.now -= LEASE_MS;
    clock.elapsed += LEASE_MS;
    expect(policy.fresh()).toBe(false);
  });
  it("limits public and personal nft rules to the next policy change even if the daemon exits", async () => {
    const { policy, initial, snapshot, clock, grants } = setup();
    const privateId = C("private");
    const both = {
      ...initial,
      tables: [...initial.tables, { ...initial.tables[0]!, cardId: privateId, public: false }],
    };
    const transition = snapshot.transitions[0]!.at;
    await policy.apply({ ...snapshot, transitions: [{ at: transition, value: both }] }, both);
    const data = tempFolder();
    const { runner, calls } = fakeRunner();
    const ports = portsPlugin({
      data,
      runner,
      grants,
      publicAddresses: async () => ({ v4: null, v6: null }),
      log: () => {},
    });
    writeJsonFile(join(data, "ports.json"), [
      { cardId, port: 1234, protocol: "tcp" },
      { cardId: privateId, port: 4321, protocol: "udp" },
    ]);
    writeJsonFile(join(data, "doors.json"), [
      {
        cardId: privateId,
        ip: "198.51.100.1",
        externalId: owner.externalId,
        expiresAt: snapshot.expiresAt + 1,
      },
      { cardId: privateId, ip: "2001:db8::1", externalId: owner.externalId, expiresAt: transition - 1000 },
    ]);
    const script = async () => {
      await ports.syncDoors();
      return calls.at(-1)!.options!.stdin!;
    };
    clock.now -= 3600_000;
    clock.elapsed = transition - snapshot.issuedAt - 20000;
    const before = await script();
    expect(before).toContain("1234 timeout 20000ms");
    expect(before).toContain("198.51.100.1 timeout 20000ms");
    expect(before).toContain("2001:db8::1 timeout 19000ms");
    clock.elapsed = snapshot.expiresAt - snapshot.issuedAt - 20000 + 0.1;
    const after = await script();
    expect(after).toContain("1234 timeout 19999ms");
    expect(after).toContain("198.51.100.1 timeout 19999ms");
    expect(after).not.toContain("2001:db8::1");
    clock.now = snapshot.expiresAt;
    const expired = await script();
    expect(expired).not.toContain(" timeout ");
    expect(expired).toContain("tcp dport 1234 drop");
    expect(expired).toContain("udp dport 4321 drop");
  });
  it("rejects a pre-restart revision and closes on an ambiguous projection", async () => {
    const { grants, access, reach, initial, snapshot } = setup();
    let revision = 1;
    const policy = new MachinePolicy({
      grants,
      access,
      reach,
      cursor: {
        read: () => revision,
        write: (value) => {
          revision = value;
        },
      },
      log: () => {},
      close: () => {},
      sync: async () => {},
    });
    onTestFinished(() => policy.clear());
    expect(await policy.apply(snapshot, initial)).toBe(false);
    expect(policy.fresh()).toBe(false);
    expect(await policy.apply({ ...snapshot, revision: 2 }, initial)).toBe(true);
    expect(revision).toBe(2);
    expect(
      await policy.apply(
        { ...snapshot, revision: 3 },
        { ...initial, tables: [...initial.tables, ...initial.tables] },
      ),
    ).toBe(false);
    expect(grants.size).toBe(0);
    expect(reach.list()).toEqual([]);
    expect(access.audiences(cardId)).toEqual([]);
  });
  it("closes public tunnel traffic without stopping the local origin", async () => {
    const { grants, access, policy, initial, snapshot, clock } = setup();
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => new Response(req.headers.get("host")),
    });
    onTestFinished(() => void origin.stop(true));
    const gate = await tunnelGate(
      grants,
      access,
      () => [
        {
          plugin: "test",
          kind: "tunnel",
          cardId,
          hostname: "127.0.0.1",
          service: { kind: "port", port: origin.port! },
          httpHostHeader: "localhost",
        },
      ],
      0,
    );
    onTestFinished(() => gate.stop());
    const request = () => fetch("http://127.0.0.1:" + gate.port, { keepalive: false });
    expect((await request()).status).toBe(403);
    await policy.apply(snapshot, initial);
    expect(await (await request()).text()).toBe("localhost");
    clock.now = snapshot.expiresAt;
    expect((await request()).status).toBe(403);
    expect((await fetch(origin.url)).status).toBe(200);
  });
});

it("ends an upgraded tunnel stream at the local deadline", async () => {
  const { grants, access, policy, initial, snapshot, clock } = setup();
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("upgrade", { status: 400 })),
    websocket: {
      open(ws) {
        ws.send("ok");
      },
      message() {},
    },
  });
  onTestFinished(() => void origin.stop(true));
  const gate = await tunnelGate(
    grants,
    access,
    () => [
      {
        plugin: "test",
        kind: "tunnel",
        cardId,
        hostname: "canonical.example",
        service: { kind: "port", port: origin.port! },
      },
    ],
    0,
  );
  onTestFinished(() => gate.stop());
  await policy.apply(snapshot, initial);
  const ws = new WebSocket("ws://127.0.0.1:" + gate.port);
  onTestFinished(() => ws.close());
  const closed = new Promise<void>((resolve) => (ws.onclose = () => resolve()));
  const answer = await new Promise<unknown>((resolve, reject) => {
    ws.onmessage = (event) => resolve(event.data);
    ws.onerror = () => reject(new Error("upgrade failed"));
  });
  expect(answer).toBe("ok");
  clock.now = snapshot.expiresAt;
  expect(policy.fresh()).toBe(false);
  await closed;
});
