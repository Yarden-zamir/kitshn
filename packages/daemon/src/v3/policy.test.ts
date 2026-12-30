import { describe, expect, it, onTestFinished, vi } from "vitest";
import { LEASE_MS, type ClientGrant, type JobId } from "@kitshn/core/client";
import { MachinePolicy } from "./policy.ts";
import { ACCESS_TOKEN_HEADER, GrantTable, AccessTable } from "./grants.ts";
import { CardIssueStore } from "./daemon.ts";
import { ReachTable, linkTarget } from "./link.ts";
import { type Policy, type PolicyView, decodeDaemonMessage } from "./protocol.ts";
import { C, fakeRunner, owner, tempFolder, until } from "./testkit.ts";
import { once } from "node:events";
import { connect } from "node:net";
import { join } from "node:path";
import { writeJsonFile } from "./job-shim.ts";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { opening } from "./opening.ts";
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
function setup(sync = async () => {}, renewDoors = async () => {}) {
  const clock = { now: Date.now(), elapsed: 0 };
  const grants = new GrantTable(),
    access = new AccessTable(),
    reach = new ReachTable(() => true);
  const closed: (readonly JobId[] | null)[] = [];
  const policy = new MachinePolicy(
    { grants, access, reach, sync, renewDoors, log: () => {}, close: (ids) => closed.push(ids) },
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
  it("renews an identity projection only while nothing in it ends", async () => {
    const marked = { identityProjection: true as const, transitions: [] };
    const { policy, snapshot, initial, clock } = setup();
    expect(await policy.apply({ ...snapshot, ...marked }, initial)).toBe(true);
    clock.elapsed += 60000;
    expect(policy.extend(1, snapshot.expiresAt + 60000)).toBe(true);
    // Without another renewal it ends as before.
    clock.elapsed += LEASE_MS;
    expect(policy.fresh()).toBe(false);
    expect(policy.extend(1, snapshot.expiresAt + 2 * LEASE_MS)).toBe(false);
    // A share that ends within the lease, or a gateway, needs the whole policy.
    const ends = setup();
    expect(await ends.policy.apply({ ...ends.snapshot, identityProjection: true }, ends.initial)).toBe(true);
    ends.clock.elapsed += 30000;
    expect(ends.policy.extend(1, ends.snapshot.expiresAt + 30000)).toBe(false);
  });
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
  it("sends the worst problems of a card, and never more than kitshn takes", () => {
    const store = new CardIssueStore({ onCardIssue: () => {} });
    onTestFinished(() => store.stop());
    const issues = (severity: "critical" | "warning", count: number) =>
      Array.from({ length: count }, (_, at) => ({
        kind: "machine_marker",
        severity,
        slotId: `${severity}_${at}`,
        since: 1,
      }));
    store.report("kitshn", cardId, issues("warning", 5));
    const sent = store.report("kitshn-backups", cardId, issues("critical", 6));
    expect(sent.map(({ severity }) => severity)).toEqual([
      ...Array.from({ length: 6 }, () => "critical"),
      ...Array.from({ length: 2 }, () => "warning"),
    ]);
    expect(store.snapshot()[cardId]).toEqual(sent);
    expect(decodeDaemonMessage({ type: "card-issue", cardId, issues: sent })).toBeTruthy();
  });
  it("keeps the reports of Health when the lease ends, and drops those of cards that left once it is back", async () => {
    const place = C("machine");
    const issue = (kind: string) => [{ kind, severity: "warning" as const, since: 1 }];
    const store = new CardIssueStore({ onCardIssue: () => {} });
    onTestFinished(() => store.stop());
    const { policy, initial, snapshot, grants, clock } = setup(async () => store.pruneCards(grants, place));
    expect(await policy.apply(snapshot, initial)).toBe(true);
    store.report("kitshn", place, issue("machine_disk"));
    store.report("t3", cardId, issue("t3.offline"));
    clock.now += LEASE_MS;
    clock.elapsed += LEASE_MS;
    expect(policy.fresh()).toBe(false);
    // A reconnect sends this before the new policy comes.
    expect(Object.keys(store.snapshot())).toEqual([place, cardId]);
    const next = { ...snapshot, issuedAt: clock.now, expiresAt: clock.now + LEASE_MS, transitions: [] };
    expect(await policy.apply({ ...next, revision: 2 }, initial)).toBe(true);
    expect(Object.keys(store.snapshot())).toEqual([place, cardId]);
    expect(await policy.apply({ ...next, revision: 3 }, { ...initial, tables: [] })).toBe(true);
    expect(Object.keys(store.snapshot())).toEqual([place]);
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
  it("extends only applied live policies, without replacing tables, and expires on monotonic time", async () => {
    const sync = vi.fn(async () => {});
    const { policy, snapshot, initial, clock, grants, closed } = setup(sync);
    const replace = vi.spyOn(grants, "replace");
    expect(await policy.apply({ ...snapshot, transitions: [] }, initial)).toBe(true);
    clock.elapsed += 60000;
    const end = snapshot.expiresAt + 60000;
    expect(policy.extend(2, end)).toBe(false);
    expect(policy.extend(1, end + 5001)).toBe(false);
    expect(policy.extend(1, end)).toBe(true);
    expect(policy.extend(1, end)).toBe(false);
    expect(grants.validUntil).toBe(end);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
    clock.elapsed += LEASE_MS - 1;
    expect(policy.fresh()).toBe(true);
    clock.elapsed++;
    expect(policy.extend(1, end + 1)).toBe(false);
    expect(policy.appliedRevision()).toBeUndefined();
    expect(closed).toEqual([null]);
  });
  it("clips a skewed renewal and rejects its replay as the local clock catches up", async () => {
    const { policy, snapshot, initial, clock, grants } = setup();
    await policy.apply({ ...snapshot, transitions: [] }, initial);
    clock.elapsed += 60000;
    const end = snapshot.expiresAt + 60000;
    expect(policy.extend(1, end + 5000)).toBe(true);
    expect(grants.validUntil).toBe(end);
    clock.elapsed += 1000;
    expect(policy.extend(1, end + 5000)).toBe(false);
    clock.elapsed += LEASE_MS - 1000;
    expect(policy.fresh()).toBe(false);
  });

  it("requests a full policy after a failed door renewal without retiring a newer application", async () => {
    const old = Promise.withResolvers<void>();
    const renew = vi.fn().mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error("nft failed"));
    const { policy, snapshot, initial, clock } = setup(undefined, renew);
    await policy.apply({ ...snapshot, transitions: [] }, initial);
    clock.elapsed += 1000;
    expect(policy.extend(1, snapshot.expiresAt + 1000)).toBe(true);
    await policy.apply({ ...snapshot, revision: 2, transitions: [] }, initial);
    clock.elapsed += 1000;
    old.reject(new Error("obsolete"));
    await Promise.resolve();
    expect(policy.appliedRevision()).toBe(2);
    expect(policy.extend(2, snapshot.expiresAt + 1000)).toBe(true);
    await Promise.resolve();
    expect(policy.appliedRevision()).toBeUndefined();
  });

  it("keeps the two-minute bound when the elapsed clock pauses and wall time steps back", async () => {
    const { policy, snapshot, initial, clock } = setup();
    expect(await policy.apply({ ...snapshot, transitions: [] }, initial)).toBe(true);
    clock.now += 60000;
    expect(policy.extend(1, clock.now + LEASE_MS)).toBe(true);
    clock.now -= 60000;
    clock.elapsed += LEASE_MS;
    expect(policy.fresh()).toBe(false);
  });
  it("does not renew an incomplete application or cross a transition", async () => {
    const gate = Promise.withResolvers<void>();
    const { policy, snapshot, initial, clock } = setup(() => gate.promise);
    const applying = policy.apply(snapshot, initial);
    clock.elapsed++;
    expect(policy.extend(1, snapshot.expiresAt + 1)).toBe(false);
    gate.resolve();
    expect(await applying).toBe(true);
    expect(policy.extend(1, snapshot.expiresAt + 1)).toBe(false);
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
  it("rearms public and personal nft timeouts on a lease without extending the user's own door", async () => {
    const data = tempFolder();
    const { runner, calls } = fakeRunner();
    let renewed: Promise<void> | undefined;
    const { policy, snapshot, initial, clock, grants } = setup(
      undefined,
      () => (renewed = ports.syncDoors()),
    );
    const ports = portsPlugin({
      data,
      runner,
      grants,
      publicAddresses: async () => ({ v4: null, v6: null }),
      log: () => {},
    });
    const privateId = C("private");
    writeJsonFile(join(data, "ports.json"), [
      { cardId, port: 1234, protocol: "tcp" },
      { cardId: privateId, port: 4321, protocol: "udp" },
    ]);
    writeJsonFile(join(data, "doors.json"), [
      {
        cardId: privateId,
        ip: "198.51.100.1",
        externalId: owner.externalId,
        expiresAt: snapshot.expiresAt + LEASE_MS,
      },
      {
        cardId: privateId,
        ip: "2001:db8::1",
        externalId: owner.externalId,
        expiresAt: snapshot.expiresAt + 1000,
      },
    ]);
    await policy.apply(
      { ...snapshot, transitions: [] },
      {
        ...initial,
        tables: [...initial.tables, { ...initial.tables[0]!, cardId: privateId, public: false }],
      },
    );
    await ports.syncDoors();
    expect(calls.at(-1)!.options!.stdin).toContain("1234 timeout 120000ms");
    clock.elapsed += 60000;
    expect(policy.extend(1, snapshot.expiresAt + 60000)).toBe(true);
    await renewed;
    expect(calls).toHaveLength(2);
    const script = calls.at(-1)!.options!.stdin!;
    expect(script).toContain("1234 timeout 120000ms");
    expect(script).toContain("198.51.100.1 timeout 120000ms");
    expect(script).toContain("2001:db8::1 timeout 61000ms");
    policy.clear();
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
      fetch: ({ headers }) => new Response(`${headers.get("host")} ${headers.get("x-forwarded-host")}`),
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
    // Nobody gets in without a word from kitshn, and that refuses no visitor for good.
    expect((await request()).status).toBe(503);
    await policy.apply(snapshot, initial);
    expect(await (await request()).text()).toBe("localhost 127.0.0.1");
    clock.now = snapshot.expiresAt;
    expect((await request()).status).toBe(503);
    expect((await fetch(origin.url)).status).toBe(200);
  });

  it("lets a visitor wait for the policy and for the address of the app after a start", async () => {
    const { grants, access, policy, initial, snapshot } = setup();
    const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("app") });
    onTestFinished(() => void origin.stop(true));
    const service = { kind: "port" as const, port: origin.port! };
    const route = { plugin: "t3", kind: "tunnel" as const, cardId, hostname: "127.0.0.1", service };
    let routes: (typeof route)[] = [];
    const gate = await tunnelGate(grants, access, () => routes, 0, undefined, opening(5000));
    onTestFinished(() => gate.stop());
    let answer = 0;
    const waits = fetch(`http://127.0.0.1:${gate.port}`, { keepalive: false }).then(
      (response) => (answer = response.status),
    );
    await Bun.sleep(100);
    await policy.apply(snapshot, initial);
    // The plugin behind the card connects a moment after kitshn.
    await Bun.sleep(100);
    expect(answer).toBe(0);
    routes = [route];
    expect(await waits).toBe(200);
  });

  it("closes only the streams that lost their access when a card changes", async () => {
    const grants = new GrantTable();
    const access = new AccessTable();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] });
    const team = "team.example.com";
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("app")),
      websocket: { open: (ws) => void ws.send("ok"), message() {} },
    });
    onTestFinished(() => void origin.stop(true));
    const hostname = "127.0.0.1";
    const service = { kind: "port" as const, port: origin.port! };
    const route = { plugin: "test", kind: "tunnel" as const, cardId, hostname, service };
    const gate = await tunnelGate(
      grants,
      access,
      () => [route],
      0,
      () => keys,
    );
    onTestFinished(() => gate.stop());
    access.replace(team, [{ cardId, audiences: [{ aud: "app", passkey: false }] }]);
    const row = (verifier: "person" | "token" | "place", externalId: string) =>
      ({ ...owner, verifier, externalId, level: "view", needsPasskey: false }) as const;
    const rows = [row("person", "ann@x.io"), row("person", "bob@x.io"), row("place", "studio")];
    const table = { cardId, public: false, tunnelHosts: [hostname], rows };
    const studio = { clientId: "c-studio", placeId: C("studio") };
    grants.replace([table], "1", [studio]);
    const live = async (claims: object) => {
      const token = await new SignJWT({ ...claims })
        .setProtectedHeader({ alg: "RS256", kid: "k" })
        .setIssuer(`https://${team}`)
        .setAudience("app")
        .setExpirationTime("5m")
        .sign(privateKey);
      const ws = new WebSocket(`ws://127.0.0.1:${gate.port}`, {
        headers: { [ACCESS_TOKEN_HEADER]: token },
      } as never);
      onTestFinished(() => ws.close());
      const stream = { open: true };
      ws.onclose = () => (stream.open = false);
      await new Promise((resolve) => (ws.onmessage = resolve));
      return stream;
    };
    const streams = [
      await live({ email: "ann@x.io" }),
      await live({ email: "bob@x.io" }),
      await live({ common_name: "c-studio" }),
    ];
    const open = () => streams.map((stream) => stream.open);
    const [ann, bob, machine] = streams;
    /** Waits for the end of this one. The others get the same time to end by mistake. */
    const closes = async (stream: { open: boolean } | undefined) => {
      await until(() => stream?.open === false, "the end of the stream");
      await Bun.sleep(20);
      return open();
    };
    // Another port, another capability, and another machine with a new token.
    grants.replace([{ ...table, lanPort: 6789, capabilities: ["proxy"] }], "2", [
      studio,
      { clientId: "c-new", placeId: C("other") },
    ]);
    // Nothing ends here, so there is nothing to wait for.
    await Bun.sleep(60);
    expect(open()).toEqual([true, true, true]);
    grants.replace([{ ...table, rows: rows.slice(1) }], "3", [studio]);
    expect(await closes(ann)).toEqual([false, true, true]);
    // The token belongs to no machine any more.
    grants.replace([{ ...table, rows: rows.slice(1) }], "4", []);
    expect(await closes(machine)).toEqual([false, true, false]);
    // Whoever signed out everywhere has to prove it again.
    access.replace(team, [{ cardId, audiences: [{ aud: "app", passkey: false, signedOutAt: 1 }] }]);
    expect(await closes(bob)).toEqual([false, false, false]);
  });

  it("reaches a shared dev server on the IPv6 loopback address alone, and no app there", async () => {
    const { grants, access, policy, initial, snapshot } = setup();
    const serve = (hostname: string, port = 0) => {
      const server = Bun.serve({
        hostname,
        port,
        fetch: (req, self) => (self.upgrade(req) ? undefined : new Response(hostname)),
        websocket: { open: (ws) => void ws.send(hostname), message() {} },
      });
      onTestFinished(() => void server.stop(true));
      return server.port!;
    };
    const port = serve("::1");
    const app = {
      plugin: "test",
      kind: "tunnel" as const,
      cardId,
      hostname: "127.0.0.1",
      service: { kind: "port" as const, port },
    };
    let route: typeof app & { httpHostHeader?: "localhost" } = { ...app, httpHostHeader: "localhost" };
    const gate = await tunnelGate(grants, access, () => [route], 0);
    onTestFinished(() => gate.stop());
    await policy.apply(snapshot, initial);
    const page = async () => {
      const answer = await fetch(`http://127.0.0.1:${gate.port}`, { keepalive: false });
      return answer.ok ? answer.text() : answer.status;
    };
    const live = () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${gate.port}`);
        ws.onmessage = ({ data }) => (resolve(data), ws.close());
        ws.onerror = () => reject(new Error("upgrade failed"));
      });
    expect([await page(), await live()]).toEqual(["::1", "::1"]);
    // Another user of the machine could listen there, so an app is only ever on 127.0.0.1.
    route = app;
    expect(await page()).toBe(502);
    await expect(live()).rejects.toThrow("upgrade failed");
    route = { ...app, httpHostHeader: "localhost" };
    expect(await page()).toBe("::1");
    serve("127.0.0.1", port);
    expect([await page(), await live()]).toEqual(["127.0.0.1", "127.0.0.1"]);
  });
});

it("sends a Site that came over plain HTTP to HTTPS, and leaves an app on HTTP (#806)", async () => {
  const { grants, access, policy, initial, snapshot } = setup();
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("origin") });
  onTestFinished(() => void origin.stop(true));
  let plugin = "site";
  const service = { kind: "port" as const, port: origin.port! };
  const gate = await tunnelGate(
    grants,
    access,
    () => [{ plugin, kind: "tunnel", cardId, hostname: "127.0.0.1", service }],
    0,
  );
  onTestFinished(() => gate.stop());
  await policy.apply(snapshot, initial);
  const path = "/a%20b?x=1&y=%2F";
  const open = async (proto: string | null, method = "GET") => {
    const answer = await fetch(`http://127.0.0.1:${gate.port}${path}`, {
      method,
      redirect: "manual",
      keepalive: false,
      headers: proto === null ? {} : { "x-forwarded-proto": proto },
    });
    return [answer.status, answer.headers.get("location")];
  };
  for (const method of ["GET", "HEAD", "POST"])
    expect(await open("http", method)).toEqual([308, "https://127.0.0.1" + path]);
  for (const proto of ["https", null]) expect(await open(proto)).toEqual([200, null]);
  plugin = "compose";
  expect(await open("http")).toEqual([200, null]);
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

it("keeps a second response open after the first request on the connection finished", async () => {
  const grants = new GrantTable();
  const first = { cardId: C("one"), public: true, tunnelHosts: ["one.example.com"], rows: [] };
  const second = { cardId: C("two"), public: true, tunnelHosts: ["two.example.com"], rows: [] };
  grants.replace([first, second], "1");
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/first") return new Response("complete");
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("ongoing"));
          },
        }),
      );
    },
  });
  onTestFinished(() => void origin.stop(true));
  const routes = [first, second].map(({ cardId, tunnelHosts }) => ({
    kind: "tunnel" as const,
    cardId,
    hostname: tunnelHosts[0]!,
    plugin: "app",
    service: { kind: "port" as const, port: origin.port! },
  }));
  const gate = await tunnelGate(grants, new AccessTable(), () => routes, 0);
  onTestFinished(() => gate.stop());
  const client = connect(gate.port, "127.0.0.1");
  onTestFinished(() => void client.destroy());
  let data = "";
  client.on("data", (bytes) => {
    data += bytes.toString();
  });
  await once(client, "connect");
  client.write("GET /first HTTP/1.1\r\nHost: one.example.com\r\nConnection: keep-alive\r\n\r\n");
  await until(() => data.includes("complete"));
  client.write("GET /second HTTP/1.1\r\nHost: two.example.com\r\nConnection: keep-alive\r\n\r\n");
  await until(() => data.includes("ongoing"));
  grants.replace([second], "2");
  await Bun.sleep(100);
  expect(client.destroyed).toBe(false);
});
describe("a port for one address, on approvals", () => {
  it("closes an approved port at its end without kitshn, also a door that a share opened for longer", async () => {
    const clock = { now: Date.now(), elapsed: 0 };
    const [grants, access, reach] = [new GrantTable(), new AccessTable(), new ReachTable(() => true)];
    const fake = fakeRunner();
    const ports = portsPlugin({
      data: tempFolder(),
      runner: fake.runner,
      grants,
      publicAddresses: async () => ({ v4: null, v6: null }),
      log: () => {},
    });
    const script = () => fake.calls.at(-1)?.options?.stdin ?? "";
    const left = () => Number(/198\.51\.100\.4 timeout (\d+)ms/.exec(script())?.[1] ?? 0);
    const policy = new MachinePolicy(
      { grants, access, reach, sync: () => ports.syncDoors(), log: () => {}, close: () => {} },
      () => clock.now,
      () => clock.elapsed,
    );
    onTestFinished(() => policy.clear());
    const ip = "198.51.100.4";
    const until = clock.now + 50_000;
    const see = (share: boolean, entry: boolean): PolicyView => ({
      tables: [
        {
          cardId,
          public: false,
          rows: share ? [{ ...owner, verifier: "person", level: "use", needsPasskey: false }] : [],
          clientGrants: {
            paused: false,
            grants: entry
              ? [
                  {
                    memberId: "kim",
                    entryPlaceId: "box",
                    connectionId: "request",
                    cardId,
                    placeId: "box",
                    level: "use",
                    op: `ports.open_door:tcp/25565:${ip}`,
                    endsAt: until,
                    source: "wire",
                    externalId: owner.externalId,
                  },
                ]
              : [],
          },
        } as never,
      ],
      places: [],
      peers: [],
      revoked: [],
    });
    const send = (revision: number, share: boolean, entry = true) =>
      policy.apply(
        {
          identityProjection: true,
          revision,
          issuedAt: clock.now,
          expiresAt: clock.now + LEASE_MS,
          cards: [],
          teamDomain: null,
          peers: [],
          revoked: [],
          transitions: entry && until > clock.now ? [{ at: until, value: see(share, false) }] : [],
        } as Policy,
        see(share, entry),
      );
    const run = (op: string, input: unknown) =>
      (ports.ops[op] as { run(context: unknown): Promise<unknown> }).run({ cardId, caller: owner, input });
    expect(await send(1, true)).toBe(true);
    await run("ports.set", {
      hostname: "a.example.com",
      port: 25565,
      protocol: "tcp",
      srv: null,
      backup: null,
    });
    expect(await run("ports.open_door", { ip })).toMatchObject({ seconds: 43_200 });
    // The share ends. The approval keeps the door, and never past its own end.
    expect(await send(2, false)).toBe(true);
    expect(left()).toBeGreaterThan(0);
    expect(left()).toBeLessThanOrEqual(50_000);
    clock.now += 50_000;
    clock.elapsed += 50_000;
    policy.fresh();
    await ports.syncDoors();
    expect(left()).toBe(0);
  });

  it("a machine that was away longer than its lease keeps the port closed until the next call", async () => {
    const { host, grants, script, ip, table } = away();
    const now = Date.now();
    grants.replace(table(now + 3_000_000), "a", [], now + LEASE_MS);
    await host("ports.set", {
      hostname: "a.example.com",
      port: 25565,
      protocol: "tcp",
      srv: null,
      backup: null,
    });
    await host("ports.open_door", { ip });
    expect(script()).toContain(ip);
    grants.replace([], "", [], 0);
    await syncAway();
    expect(script()).not.toContain(ip);
    grants.replace(table(now + 3_000_000), "b", [], now + LEASE_MS);
    await syncAway();
    expect(script()).not.toContain(ip);
    await host("ports.open_door", { ip });
    expect(script()).toContain(ip);
  });
  let syncAway = async () => {};
  function away() {
    const grants = new GrantTable();
    const fake = fakeRunner();
    const ip = "198.51.100.4";
    const plugin = portsPlugin({
      data: tempFolder(),
      runner: fake.runner,
      grants,
      publicAddresses: async () => ({ v4: null, v6: null }),
      log: () => {},
    });
    syncAway = plugin.syncDoors;
    const table = (endsAt: number) => [
      {
        cardId,
        public: false,
        rows: [],
        clientGrants: {
          paused: false,
          grants: [
            {
              memberId: "kim",
              entryPlaceId: "box",
              connectionId: "request",
              cardId,
              placeId: "box",
              level: "use" as const,
              op: `ports.open_door:tcp/25565:${ip}`,
              endsAt,
              source: "wire" as const,
              externalId: owner.externalId,
            },
          ],
        },
      },
    ];
    const host = (op: string, input: unknown) =>
      (plugin.ops[op] as { run(context: unknown): Promise<unknown> }).run({ cardId, caller: owner, input });
    return { host, grants, script: () => fake.calls.at(-1)?.options?.stdin ?? "", ip, table };
  }
});
