import { describe, expect, it, onTestFinished } from "vitest";
import { LEASE_MS, type JobId } from "@kitshn/core/client";
import { MachinePolicy } from "./policy.ts";
import { GrantTable, AccessTable } from "./grants.ts";
import { ReachTable, linkTarget } from "./link.ts";
import type { Policy, PolicyView } from "./protocol.ts";
import { C, owner } from "./testkit.ts";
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
