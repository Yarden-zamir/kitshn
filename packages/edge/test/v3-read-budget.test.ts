import { HISTORY_KEPT } from "@kitshn/core/history";
import { copiedRows } from "./copy.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import {
  type CardId,
  type MemberId,
  CLIENT_HEADER,
  CLIENT_VERSION,
  REQUEST_HEADER,
  EVERYONE_MEMBER_ID,
  KEEPALIVE_MS,
  KITSHN_ROOM_ID,
  LEASE_MS,
  PLACE_EDGE_ID,
  POLICY_REFRESH_MS,
} from "@kitshn/core";
import { USAGE_QUOTAS, type UsageTotals } from "@kitshn/core/usage";
import { MACHINE_OFFLINE_GRACE_MS, noteMachineOffline } from "../src/v3/kernel/parity.ts";
import { DROP_UPLOAD_STALE_MS } from "../src/v3/kernel/drops.ts";
import { IDLE_USAGE_MS, USAGE_META_KEY, USAGE_TICK_MS, decodeUsage } from "../src/v3/kernel/usage.ts";
import { connectText, fingerprintOf, newMachineKey, signText } from "@kitshn/core/machine";
import { trackSql } from "../src/v3/db/cost.ts";
import { KV_FATES } from "../src/v3/db/moves.ts";
import { migrateV3, RUNNING_SERVICE, PLACEMENT_JOBS } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge, DAEMON_TAG, placeTag } from "../src/v3/kernel/connect.ts";
import { saveRecipe } from "../src/v3/kernel/recipes.ts";
import { Writer } from "../src/v3/kernel/changes.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { commit } from "../src/v3/kernel/op.ts";
import { Copies } from "../src/v3/kernel/copies.ts";
import { MOVE_KEY } from "../src/v3/kernel/identity-move.ts";
import { MachinePolicy } from "../../daemon/src/v3/policy.ts";
import { AccessTable } from "../../daemon/src/v3/grants.ts";
import { type Policy, V3_PROTOCOL, decodeWorkerMessage } from "../../daemon/src/v3/protocol.ts";
import { projectionImpact } from "../src/v3/kernel/projections.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import { keptRequests } from "../src/v3/kernel/standing.ts";
import { publishSeed } from "./kernel.ts";
import { builtinOperations, OPERATION_SOURCES, OperationUsage } from "../src/v3/kernel/operation-usage.ts";
import { TestKitshnV3, type TestEnv } from "./v3-kernel-worker.ts";

const DAY = 86_400_000;
const machines = 5;
/** `connect.ts` of the daemon, which does not load here. */
const ASK_BEFORE_MS = KEEPALIVE_MS + 20_000;
const namespace = (env as unknown as TestEnv).KITSHN_V3;
const wire = (id: string, overrides: Partial<store.Wire> = {}): store.Wire => ({
  id,
  who: "owner",
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
  ...overrides,
});
const owner = { verifier: "person", externalId: "owner@example.com", passkey: false, preview: false };
const config = { allowInPreviews: false };
function seed(sql: SqlStorage, n: number) {
  // Its first alarm wrote this down once, long ago (kernel/identity-move.ts).
  store.putMeta(sql, MOVE_KEY, JSON.stringify({ due: Date.now() + 60 * DAY }));
  for (let i = 1; i < 21; i++) store.putRoom(sql, { id: "room" + i, name: "Room " + i, parentRoomId: null });
  store.putRoom(sql, { id: "team", name: "Team", parentRoomId: null });
  store.putMember(sql, {
    id: "owner",
    kind: "leaf",
    verifier: "person",
    externalId: owner.externalId,
    body: {},
  });
  store.putWire(sql, wire("owner"));
  store.putMember(sql, { id: "device", kind: "leaf", verifier: "token", externalId: "device", body: {} });
  for (let i = 0; i < machines; i++) {
    store.putCard(
      sql,
      card("m" + i, {
        roomId: "team",
        capabilities: { place: { kind: "machine", machine: { clientId: "c" + i } } },
      }),
    );
    store.putPluginKv(sql, "daemon-exposures", "m" + i + "/compose", new TextEncoder().encode("[]").buffer);
  }
  for (let i = 0; i < 119; i++) {
    const id = "app" + i;
    store.putCard(
      sql,
      card(id, {
        roomId: "team",
        placeId: "m" + (i % machines),
        capabilities: { workload: { driver: "compose" } },
      }),
    );
    store.putMember(sql, { id, kind: "leaf", verifier: "person", externalId: id + "@example.com", body: {} });
    store.putWire(sql, wire(id, { who: id, targetKind: "card", targetId: id, level: "view" }));
    sql.exec(
      "INSERT INTO cf_objects(kind,key,applied) VALUES('access_app',?,?)",
      id + ":" + id + ".example.com",
      JSON.stringify({ aud: "aud-" + id }),
    );
  }
  store.putCard(sql, card("vault", { roomId: "team", capabilities: { values_meta: config } }));
  for (let i = 0; i < 12; i++) {
    const id = "site" + i;
    store.putCard(
      sql,
      card(id, {
        roomId: "team",
        placeId: PLACE_EDGE_ID,
        capabilities: {
          workload: {
            driver: "site",
            hostname: id + ".example.com",
            ...(i === 0 ? { file: "report.txt" } : {}),
          },
        },
      }),
    );
    store.putWire(
      sql,
      wire(id, { who: EVERYONE_MEMBER_ID, level: "view", targetKind: "card", targetId: id }),
    );
    if (i === 0) continue;
    for (let j = 0; j < 12; j++) {
      const revision = id + "-" + j;
      sql.exec(
        "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES (?,?,'owner',?,'{}','confirmed',?,'{}')",
        revision,
        id,
        revision,
        Number(j === 11),
      );
      if (j === 11) sql.exec("INSERT INTO site_heads VALUES(?,?)", id, revision);
    }
  }
  const seq = "WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?) ";
  const first = Date.now() - 60 * DAY;
  sql.exec(
    seq +
      "INSERT INTO jobs(id,place_id,card_id,kind,caller,state,created_at) SELECT 'job'||i,'m'||(i%5),'app'||(i%100),'exec.run','owner','succeeded',?+i*300000 FROM seq",
    n,
    first,
  );
  sql.exec(
    seq +
      "INSERT INTO changes(at,member,summary,patch) SELECT ?+i*300000,'owner','card.set_capability app workload',CASE WHEN i%6=0 THEN ? ELSE '[]' END FROM seq",
    n,
    first,
    JSON.stringify([
      {
        table: "card_capabilities",
        id: "vault/values_meta",
        cardId: "vault",
        capability: "values_meta",
        before: null,
        after: { config, version: 1, grantedBy: null },
      },
    ]),
  );
  sql.exec(
    "INSERT INTO jobs(id,place_id,card_id,kind,caller,state,created_at) VALUES('live','m0','app0','session','owner','running',0)",
  );
}

// Recreate all JS state, including the graph cache. Only SQLite and the serialized socket survive.
class Installation extends TestKitshnV3 {
  protected override createConnect() {
    return {
      hosts: ["kit.example.com"],
      zone: "example.com",
      release: "test",
      teamDomain: "example.com",
      extraZones: [],
      reservedHosts: [],
    };
  }
}
function socketFixture(placeId = "m0") {
  let attachment = {
    phase: "v3",
    placeId,
    protocol: V3_PROTOCOL,
    plugins: [],
    challenge: "",
    version: null,
    updateSent: false,
    revision: undefined as number | undefined,
  };
  const sent: { type: string; revision?: number; expiresAt?: number }[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => structuredClone(attachment),
    serializeAttachment: (next: typeof attachment) => {
      expect(JSON.stringify(next).length * 2).toBeLessThan(16384);
      attachment = structuredClone(next);
    },
    send: (data: string) => sent.push(JSON.parse(data)),
  } as unknown as WebSocket;
  return { socket, sent, revision: () => attachment.revision };
}

it.each([
  [-4000, false],
  [4000, false],
  [-4000, true],
  [4000, true],
])(
  "renews unchanged Access evidence across hibernation with a daemon clock offset of %i ms, combined approvals: %s",
  async (skew, identity) => {
    await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, state) => {
      const sql = state.storage.sql;
      if (identity) {
        migrateV3(state.storage, "activate-identity");
        beginProjectionDrain(sql, 0, true);
      }
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const domain = "local.example.com";
      store.putMember(sql, {
        id: "owner",
        kind: "leaf",
        verifier: "person",
        externalId: owner.externalId,
        body: {},
      });
      store.putCard(sql, card("m0", { capabilities: { place: { kind: "machine" } } }));
      store.putCard(
        sql,
        card("local", { placeId: "m0", capabilities: { workload: { driver: "local-port" } } }),
      );
      store.putWire(
        sql,
        wire("passkey", { targetKind: "card", targetId: "local", needsPasskey: true, level: "use" }),
      );
      store.putCfObject(sql, {
        kind: "access_app",
        key: "local:" + domain,
        desired: { domain, policyKeys: ["local:people-passkey"] },
        applied: { id: "host", aud: "aud", revoke: false, body: { domain, policies: [{ id: "policy" }] } },
        error: null,
        retryAt: null,
      });
      const updated_at = new Date(now - 5000).toISOString();
      const host = {
        type: "self_hosted",
        id: "host",
        name: "kitshn " + domain,
        domain,
        aud: "aud",
        updated_at,
        session_duration: "24h",
        policies: [
          {
            id: "policy",
            name: "kitshn local people-passkey",
            updated_at,
            decision: "allow",
            mfa_config: {
              mfa_disabled: false,
              allowed_authenticators: ["security_key"],
              session_duration: "24h",
            },
          },
        ],
      };
      const guest = {
        type: "self_hosted",
        id: "guest",
        name: "guest",
        domain: domain + "/guest",
        aud: "guest-aud",
        policies: [{ decision: "allow" }],
      };
      let apps: unknown[] = [host, guest];
      const { socket, sent, revision } = socketFixture();
      const tasks: Promise<unknown>[] = [];
      const meter = trackSql(sql);
      const ctx = {
        storage: { sql: meter.sql },
        getWebSockets: () => [socket],
        waitUntil: (work: Promise<unknown>) => tasks.push(work),
      } as unknown as DurableObjectState;
      const wake = () =>
        new ConnectBridge(
          ctx,
          {
            hosts: ["kit.example.com"],
            release: "test",
            teamDomain: "example.com",
            listAccessApps: async () => apps,
          },
          () => {},
        );
      let worker = wake();
      const send = async (data: object) => {
        sent.length = 0;
        await worker.message(socket, JSON.stringify(data), () => loadGraph(meter.sql));
        while (tasks.length) await Promise.all(tasks.splice(0));
        return sent.map((item) => decodeWorkerMessage(item));
      };
      const refresh = () => send({ type: "policy-refresh", revision: revision() });
      const grants = {
        validUntil: 0,
        authority: () => false,
        policyTime: () => now,
        replace: vi.fn(() => []),
      };
      const targets = {
        grants,
        reach: { authority: () => false, replace: vi.fn() },
        access: { replace: vi.fn() },
        close: vi.fn(),
        sync: async () => {},
        log: vi.fn(),
      };
      const start = now;
      const policy = new MachinePolicy(
        targets,
        () => now + skew,
        // Include a brief suspension. A lagging wall clock would otherwise be
        // masked by the monotonic clock anchored to the first Worker snapshot.
        () => Math.max(0, now - start - 4000),
      );
      try {
        const [first] = await refresh();
        if (first?.type !== "grants" || !first.policy || !first.places)
          throw new Error("Missing initial policy");
        expect(first.policy.cards[0]?.audiences[0]?.passkeyBefore).toBeDefined();
        expect(first.policy.cards[0]?.paths).toHaveLength(1);
        expect(
          await policy.apply(first.policy, {
            tables: first.tables,
            places: first.places,
            peers: first.policy.peers,
            revoked: first.policy.revoked,
          }),
        ).toBe(true);
        await send({ type: "policy-applied", revision: policy.appliedRevision(), supportsLeaseExtend: true });
        const epoch = store.getMeta(sql, "policy_epoch");
        const writes = meter.cost().rowsWritten;
        for (const cold of [false, true, false]) {
          const reads = meter.cost().rowsRead;
          if (cold) worker = wake();
          apps = [guest, host];
          now += POLICY_REFRESH_MS;
          const messages = await refresh();
          expect(messages).toEqual([
            { type: "policy-lease", revision: first.policy.revision, expiresAt: now + LEASE_MS },
          ]);
          const lease = messages[0]!;
          if (lease.type !== "policy-lease") throw new Error("Missing renewal");
          expect(policy.extend(lease.revision, lease.expiresAt)).toBe(true);
          expect(grants.validUntil).toBe(Math.min(now, now + skew) + LEASE_MS);
          expect(meter.cost().rowsRead - reads).toBeLessThanOrEqual(cold ? 6 : 4);
          expect(store.getMeta(sql, "policy_epoch")).toBe(epoch);
          expect(meter.cost().rowsWritten).toBe(writes);
        }
        expect(grants.replace).toHaveBeenCalledTimes(1);
        // Losing either proof must publish the weaker policy immediately.
        apps = skew < 0 ? [host] : [{ ...host, policies: [] }, guest];
        now += POLICY_REFRESH_MS;
        const [weaker] = await refresh();
        if (weaker?.type !== "grants" || !weaker.policy) throw new Error("Expected a full revocation");
        const card = weaker.policy.cards[0]!;
        if (skew < 0) expect(card.paths).toBeUndefined();
        else expect(card.audiences[0]?.passkeyBefore).toBeUndefined();
        expect(store.getMeta(sql, "policy_epoch")).not.toBe(epoch);
        now += LEASE_MS;
        expect(policy.fresh()).toBe(false);
        // A reconnect outlives the previous positive observation. The immediate
        // snapshot is conservative, then this socket receives fresh evidence even
        // though the durable digest is unchanged.
        const currentEpoch = store.getMeta(sql, "policy_epoch");
        sent.length = 0;
        await worker.pushGrants(loadGraph(meter.sql), now);
        while (tasks.length) await Promise.all(tasks.splice(0));
        const grantsAfterIdle = sent
          .map((item) => decodeWorkerMessage(item))
          .filter((item) => item.type === "grants");
        expect(grantsAfterIdle).toHaveLength(2);
        const confirmed = grantsAfterIdle[1]?.policy?.cards[0];
        if (skew < 0) expect(confirmed?.audiences[0]?.passkeyBefore).toBeDefined();
        else expect(confirmed?.paths).toHaveLength(1);
        expect(store.getMeta(sql, "policy_epoch")).toBe(currentEpoch);
      } finally {
        policy.clear();
        clock.mockRestore();
      }
    });
  },
);

it("tops up clipped Access evidence on mid-cycle pushes without lapsing or looping on short Wires", async () => {
  for (const scenario of [
    { change: "graph" as const, pushAfter: 45_000, skew: 4_000 },
    { change: "graph" as const, pushAfter: 25_000, skew: 4_000 },
    { change: "same-graph" as const, pushAfter: 45_000, skew: 1_500 },
  ]) {
    await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, state) => {
      const sql = state.storage.sql;
      const base = Math.floor(Date.now() / 1000) * 1000;
      const tick0 = base + ((((10 - 30 - scenario.skew) % 1000) + 1000) % 1000);
      let now = tick0 + scenario.skew;
      const wall = () => now - scenario.skew;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const domain = "local.example.com";
      store.putMember(sql, {
        id: "owner",
        kind: "leaf",
        verifier: "person",
        externalId: owner.externalId,
        body: {},
      });
      store.putCard(sql, card("m0", { capabilities: { place: { kind: "machine" } } }));
      store.putCard(
        sql,
        card("local", { placeId: "m0", capabilities: { workload: { driver: "local-port" } } }),
      );
      store.putWire(
        sql,
        wire("passkey", { targetKind: "card", targetId: "local", needsPasskey: true, level: "use" }),
      );
      store.putCfObject(sql, {
        kind: "access_app",
        key: "local:" + domain,
        desired: { domain, policyKeys: ["local:people-passkey"] },
        applied: { id: "host", aud: "aud", revoke: false, body: { domain, policies: [{ id: "policy" }] } },
        error: null,
        retryAt: null,
      });
      const updated_at = new Date(now - 5000).toISOString();
      const apps = [
        {
          type: "self_hosted",
          id: "host",
          name: "kitshn " + domain,
          domain,
          aud: "aud",
          updated_at,
          policies: [
            {
              id: "policy",
              name: "kitshn local people-passkey",
              updated_at,
              decision: "allow",
              mfa_config: { mfa_disabled: false, allowed_authenticators: ["security_key"] },
            },
          ],
        },
      ];
      let reads = 0;
      const { socket, sent } = socketFixture("m0");
      const tasks: Promise<unknown>[] = [];
      const ctx = {
        storage: { sql },
        getWebSockets: () => [socket],
        waitUntil: (work: Promise<unknown>) => tasks.push(work),
      } as unknown as DurableObjectState;
      const worker = new ConnectBridge(
        ctx,
        {
          hosts: ["kit.example.com"],
          release: "test",
          teamDomain: "example.com",
          listAccessApps: async () => {
            reads++;
            return apps;
          },
        },
        () => {},
      );
      const drain = async () => {
        while (tasks.length) await Promise.all(tasks.splice(0));
      };
      let lapsed = 0;
      let finished = false;
      const started = now;
      const policy = new MachinePolicy(
        {
          grants: { validUntil: 0, authority: () => false, policyTime: () => now, replace: () => [] },
          reach: { authority: () => false, replace: () => {} },
          access: { replace: () => {} },
          close: (ids, expired) => {
            if (ids === null && expired && !finished) lapsed++;
          },
          sync: async () => {},
          log: () => {},
        },
        wall,
        () => now - started,
      );
      let refreshAt = wall() + POLICY_REFRESH_MS;
      let leaseSentAt: number | null = null;
      let pushed = false;
      const toWorker = async (message: object) => {
        now += 30;
        await worker.message(socket, JSON.stringify(message), () => loadGraph(sql));
        await drain();
      };
      const deliver = async () => {
        if (!sent.length) return;
        now += 30;
        for (const raw of sent.splice(0)) {
          const message = decodeWorkerMessage(raw);
          policy.fresh();
          if (message.type === "policy-lease") {
            if (policy.extend(message.revision, message.expiresAt))
              refreshAt = Math.min(wall() + POLICY_REFRESH_MS, message.expiresAt - ASK_BEFORE_MS);
          } else if (message.type === "grants" && message.policy && message.places) {
            refreshAt = Math.min(wall() + POLICY_REFRESH_MS, message.policy.expiresAt - ASK_BEFORE_MS);
            const applied = await policy.apply(message.policy, {
              tables: message.tables,
              places: message.places,
              peers: message.policy.peers,
              revoked: message.policy.revoked,
            });
            if (applied) {
              const back = now;
              await toWorker({
                type: "policy-applied",
                revision: message.policy.revision,
                supportsLeaseExtend: true,
              });
              now = back;
            }
          }
        }
      };
      try {
        await toWorker({ type: "policy-refresh" });
        await deliver();
        for (let k = 1; k <= 12; k++) {
          const at = tick0 + k * KEEPALIVE_MS;
          const pushAt = leaseSentAt === null ? null : leaseSentAt + scenario.pushAfter;
          if (!pushed && pushAt !== null && pushAt < at) {
            pushed = true;
            now = pushAt + scenario.skew;
            if (scenario.change === "graph") store.putCard(sql, card("unrelated"));
            await worker.pushGrants(loadGraph(sql), now);
            await drain();
            await deliver();
            await drain();
            await deliver();
          }
          now = at + scenario.skew;
          if (wall() >= refreshAt) {
            refreshAt = wall() + POLICY_REFRESH_MS;
            const revision = policy.appliedRevision();
            if (leaseSentAt === null) leaseSentAt = at;
            await toWorker({ type: "policy-refresh", ...(revision === undefined ? {} : { revision }) });
            await deliver();
            await drain();
            await deliver();
          } else {
            policy.fresh();
          }
        }
        expect(lapsed).toBe(0);
        // A short Wire expiry alongside fresh Access evidence must not trigger a top-up loop.
        const readsBeforeShortWire = reads;
        store.putWire(
          sql,
          wire("short", { targetKind: "card", targetId: "local", level: "use", endsAt: now + 45_000 }),
        );
        await worker.pushGrants(loadGraph(sql), now);
        await drain();
        expect(reads - readsBeforeShortWire).toBeLessThanOrEqual(1);
      } finally {
        finished = true;
        policy.clear();
        clock.mockRestore();
      }
    });
  }
});

it("renews multiple evidence machines with leases and shares one read for concurrent renewals", async () => {
  await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, state) => {
    const sql = state.storage.sql;
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    store.putMember(sql, {
      id: "owner",
      kind: "leaf",
      verifier: "person",
      externalId: owner.externalId,
      body: {},
    });
    const updated_at = new Date(now - 5000).toISOString();
    const apps: unknown[] = [];
    for (const place of ["m0", "m1"]) {
      const domain = `${place}.example.com`;
      const appId = `local-${place}`;
      store.putCard(sql, card(place, { capabilities: { place: { kind: "machine" } } }));
      store.putCard(
        sql,
        card(appId, { placeId: place, capabilities: { workload: { driver: "local-port" } } }),
      );
      store.putWire(
        sql,
        wire(`passkey-${place}`, { targetKind: "card", targetId: appId, needsPasskey: true, level: "use" }),
      );
      store.putCfObject(sql, {
        kind: "access_app",
        key: `${appId}:${domain}`,
        desired: { domain, policyKeys: [`${appId}:people-passkey`] },
        applied: {
          id: `host-${place}`,
          aud: `aud-${place}`,
          revoke: false,
          body: { domain, policies: [{ id: `pol-${place}` }] },
        },
        error: null,
        retryAt: null,
      });
      apps.push({
        type: "self_hosted",
        id: `host-${place}`,
        name: "kitshn " + domain,
        domain,
        aud: `aud-${place}`,
        updated_at,
        policies: [
          {
            id: `pol-${place}`,
            name: `kitshn ${appId} people-passkey`,
            updated_at,
            decision: "allow",
            mfa_config: { mfa_disabled: false, allowed_authenticators: ["security_key"] },
          },
        ],
      });
    }
    const m0 = socketFixture("m0");
    const m1 = socketFixture("m1");
    const tasks: Promise<unknown>[] = [];
    let reads = 0;
    const ctx = {
      storage: { sql },
      getWebSockets: (tag?: string) =>
        tag === placeTag("m0") ? [m0.socket] : tag === placeTag("m1") ? [m1.socket] : [m0.socket, m1.socket],
      waitUntil: (work: Promise<unknown>) => tasks.push(work),
    } as unknown as DurableObjectState;
    const worker = new ConnectBridge(
      ctx,
      {
        hosts: ["kit.example.com"],
        release: "test",
        teamDomain: "example.com",
        listAccessApps: async () => {
          reads++;
          return apps;
        },
      },
      () => {},
    );
    const send = async (conn: typeof m0, data: object) => {
      conn.sent.length = 0;
      await worker.message(conn.socket, JSON.stringify(data), () => loadGraph(sql));
      while (tasks.length) await Promise.all(tasks.splice(0));
      return conn.sent.map((item) => decodeWorkerMessage(item));
    };
    try {
      for (const conn of [m0, m1]) {
        const [first] = await send(conn, { type: "policy-refresh" });
        if (first?.type !== "grants" || !first.policy) throw new Error("Missing initial grants");
        await send(conn, {
          type: "policy-applied",
          revision: first.policy.revision,
          supportsLeaseExtend: true,
        });
      }
      // Staggered by 20s: both machines must get policy-lease on every cycle.
      for (let cycle = 0; cycle < 3; cycle++) {
        now += 70_000;
        const [r0] = await send(m0, { type: "policy-refresh", revision: m0.revision() });
        expect(r0?.type).toBe("policy-lease");
        now += 20_000;
        const [r1] = await send(m1, { type: "policy-refresh", revision: m1.revision() });
        expect(r1?.type).toBe("policy-lease");
      }
      // Within 5s of each other: second machine shares the fresh observation without a second provider read.
      now += 70_000;
      const readsBefore = reads;
      const [c0] = await send(m0, { type: "policy-refresh", revision: m0.revision() });
      now += 1_000;
      const [c1] = await send(m1, { type: "policy-refresh", revision: m1.revision() });
      expect(c0?.type).toBe("policy-lease");
      expect(c1?.type).toBe("policy-lease");
      expect(reads - readsBefore).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });
});

it("recovers Access evidence when a graph change supersedes a cold provider read", async () => {
  await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, state) => {
    const sql = state.storage.sql;
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const domain = "local.example.com";
    store.putMember(sql, {
      id: "owner",
      kind: "leaf",
      verifier: "person",
      externalId: owner.externalId,
      body: {},
    });
    store.putCard(sql, card("m0", { capabilities: { place: { kind: "machine" } } }));
    store.putCard(
      sql,
      card("local", { placeId: "m0", capabilities: { workload: { driver: "local-port" } } }),
    );
    store.putWire(
      sql,
      wire("passkey", { targetKind: "card", targetId: "local", needsPasskey: true, level: "use" }),
    );
    store.putCfObject(sql, {
      kind: "access_app",
      key: "local:" + domain,
      desired: { domain, policyKeys: ["local:people-passkey"] },
      applied: { id: "host", aud: "aud", revoke: false, body: { domain, policies: [{ id: "policy" }] } },
      error: null,
      retryAt: null,
    });
    const updated_at = new Date(now - 5000).toISOString();
    const apps = [
      {
        type: "self_hosted",
        id: "host",
        name: "kitshn " + domain,
        domain,
        aud: "aud",
        updated_at,
        session_duration: "24h",
        policies: [
          {
            id: "policy",
            name: "kitshn local people-passkey",
            updated_at,
            decision: "allow",
            mfa_config: {
              mfa_disabled: false,
              allowed_authenticators: ["security_key"],
              session_duration: "24h",
            },
          },
        ],
      },
    ];
    let firstRead = Promise.withResolvers<unknown[]>();
    let calls = 0;
    const { socket, sent } = socketFixture("m0");
    const tasks: Promise<unknown>[] = [];
    const ctx = {
      storage: { sql },
      getWebSockets: () => [socket],
      waitUntil: (work: Promise<unknown>) => tasks.push(work),
    } as unknown as DurableObjectState;
    const worker = new ConnectBridge(
      ctx,
      {
        hosts: ["kit.example.com"],
        release: "test",
        teamDomain: "example.com",
        listAccessApps: async () => {
          calls++;
          return calls === 1 ? firstRead.promise : apps;
        },
      },
      () => {},
    );
    try {
      // Cold push starts the first provider read; a graph change arrives before it settles.
      await worker.pushGrants(loadGraph(sql), now);
      store.putCard(sql, card("other"));
      await worker.pushGrants(loadGraph(sql), now + 100);
      firstRead.resolve(apps);
      while (tasks.length) await Promise.all(tasks.splice(0));
      const grants = sent.map((item) => decodeWorkerMessage(item)).filter((item) => item.type === "grants");
      expect(grants.at(-1)?.policy?.cards[0]?.audiences[0]?.passkeyBefore).toBeDefined();
    } finally {
      clock.mockRestore();
    }
  });
});

/** A machine with one card that needs a passkey. `start` is a cold start of the kernel, and `push` returns its policies. */
async function passkeyMachine(
  run: (made: {
    sql: SqlStorage;
    apps: { updated_at: string }[];
    start: (redeem?: () => void, kind?: "run" | "attach") => ConnectBridge;
    push: (kernel: ConnectBridge) => Promise<Policy[]>;
    pass: (ms: number) => void;
    now: () => number;
    reads: () => number;
    /** How the next listings of Cloudflare come. */
    answers: (how: () => Promise<unknown>) => void;
    messages: () => ReturnType<typeof decodeWorkerMessage>[];
    socket: WebSocket;
    settle: () => Promise<void>;
  }) => Promise<void>,
) {
  await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, state) => {
    const sql = state.storage.sql;
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const domain = "local.example.com";
    const body = {};
    store.putMember(sql, {
      id: "owner",
      kind: "leaf",
      verifier: "person",
      externalId: owner.externalId,
      body,
    });
    store.putCard(sql, card("m0", { capabilities: { place: { kind: "machine" } } }));
    store.putCard(
      sql,
      card("local", { placeId: "m0", capabilities: { workload: { driver: "local-port" } } }),
    );
    store.putWire(
      sql,
      wire("passkey", { targetKind: "card", targetId: "local", needsPasskey: true, level: "use" }),
    );
    store.putCfObject(sql, {
      kind: "access_app",
      key: "local:" + domain,
      desired: { domain, policyKeys: ["local:people-passkey"] },
      applied: { id: "host", aud: "aud", revoke: false, body: { domain, policies: [{ id: "policy" }] } },
      error: null,
      retryAt: null,
    });
    const updated_at = new Date(now - 5000).toISOString();
    // With combined approvals, only a passkey login whose length Cloudflare says counts on a machine.
    const session_duration = "24h";
    const mfa_config = { mfa_disabled: false, allowed_authenticators: ["security_key"], session_duration };
    const policy = {
      id: "policy",
      name: "kitshn local people-passkey",
      updated_at,
      decision: "allow",
      mfa_config,
    };
    const host = {
      type: "self_hosted",
      id: "host",
      name: "kitshn " + domain,
      domain,
      aud: "aud",
      updated_at,
      session_duration,
    };
    const apps = [{ ...host, policies: [policy] }];
    let reads = 0;
    const { socket, sent } = socketFixture("m0");
    const tasks: Promise<unknown>[] = [];
    const ctx = {
      storage: { sql },
      getWebSockets: () => [socket],
      waitUntil: (work: Promise<unknown>) => tasks.push(work),
    } as unknown as DurableObjectState;
    const settle = async () => {
      while (tasks.length) await Promise.all(tasks.splice(0));
    };
    let answer: () => Promise<unknown> = async () => {};
    const listAccessApps = async () => {
      reads++;
      await answer();
      return structuredClone(apps);
    };
    const settings = {
      hosts: ["kit.example.com"],
      release: "test",
      teamDomain: "example.com",
      listAccessApps,
    };
    try {
      await run({
        sql,
        apps,
        start: (redeem = () => {}, kind = "run") =>
          new ConnectBridge(ctx, settings, () => {}, undefined, undefined, {
            redeem: async () => (redeem(), { ok: true, job: { jobId: "new", spec: { kind } } as never }),
            sshCaPublicKey: async () => null,
          }),
        push: async (kernel) => {
          sent.length = 0;
          await kernel.pushGrants(loadGraph(sql), now);
          await settle();
          return sent
            .map((item) => decodeWorkerMessage(item))
            .flatMap((m) => (m.type === "grants" && m.policy) || []);
        },
        pass: (ms) => void (now += ms),
        now: () => now,
        reads: () => reads,
        answers: (how) => void (answer = how),
        messages: () => sent.map((item) => decodeWorkerMessage(item)),
        socket,
        settle,
      });
    } finally {
      clock.mockRestore();
    }
  });
}
const proofOf = (policy: Policy | undefined) => policy?.cards[0]?.audiences[0]?.passkeyAfter;

it("sends one policy with the proof of passkeys after a cold start, so no open request ends", () =>
  passkeyMachine(async ({ start, push, pass, reads }) => {
    const logins = new AccessTable();
    // An installation that never looked has nothing to wait for.
    expect((await push(start())).map((policy) => proofOf(policy) !== undefined)).toEqual([false, true]);
    for (const policy of await push(start())) logins.replace(policy.teamDomain, policy.cards);
    const changed = vi.fn();
    logins.onChange(changed);
    pass(10 * 60_000);
    const before = reads();
    const policies = await push(start());
    for (const policy of policies) logins.replace(policy.teamDomain, policy.cards);
    expect(policies.map((policy) => proofOf(policy) !== undefined)).toEqual([true]);
    expect(policies[0]!.expiresAt - policies[0]!.issuedAt).toBeGreaterThan(LEASE_MS - 1001);
    expect(changed).not.toHaveBeenCalled();
    expect(reads()).toBe(before + 1);
  }));

it("waits two seconds for the listing, then sends the policy without the proof, and the proof when it comes", () =>
  passkeyMachine(async ({ start, push, answers, messages }) => {
    await push(start());
    const listing = Promise.withResolvers<void>();
    answers(() => listing.promise);
    const began = performance.now();
    const done = push(start());
    await vi.waitFor(() => expect(messages()).toHaveLength(1), { timeout: 3000 });
    expect(performance.now() - began).toBeGreaterThan(1900);
    listing.resolve();
    expect((await done).map((policy) => proofOf(policy) !== undefined)).toEqual([false, true]);
    // No answer at all: as before.
    answers(() => Promise.reject(new Error("no answer")));
    expect((await push(start())).map(proofOf)[0]).toBeUndefined();
  }));

it("sends what is true after the wait, and nothing on a connection that ended in it", () =>
  passkeyMachine(async ({ sql, start, push, answers, messages, socket }) => {
    await push(start());
    let listing = Promise.withResolvers<void>();
    answers(() => listing.promise);
    let done = push(start());
    await scheduler.wait(50);
    expect(messages()).toEqual([]);
    store.deleteWire(sql, "passkey");
    listing.resolve();
    await done;
    const sent = messages().flatMap((m) =>
      m.type === "grants" ? [m.tables.find((t) => t.cardId === "local")?.rows] : [],
    );
    expect(sent.length).toBeGreaterThan(0);
    for (const rows of sent) expect(rows).toEqual([]);

    listing = Promise.withResolvers<void>();
    done = push(start());
    await scheduler.wait(50);
    vi.spyOn(socket, "readyState", "get").mockReturnValue(WebSocket.CLOSED);
    listing.resolve();
    await done;
    expect(messages()).toEqual([]);
  }));

it("sends one policy with the proof to a machine that connects again, and to one whose renewal wakes the kernel", () =>
  passkeyMachine(async ({ sql, start, push, pass, messages, socket, settle }) => {
    await push(start());
    const key = await newMachineKey();
    const machine = {
      clientId: "m0.access",
      key: { kind: "public" as const, publicKey: key.x, fingerprint: await fingerprintOf(key.x) },
    };
    store.putCard(sql, card("m0", { capabilities: { place: { kind: "machine", machine } } }));
    const proofs = async (kernel: ConnectBridge, message: object) => {
      const before = messages().length;
      await kernel.message(socket, JSON.stringify(message), () => loadGraph(sql));
      await settle();
      return messages()
        .slice(before)
        .flatMap((m) => (m.type === "grants" ? [proofOf(m.policy) !== undefined] : []));
    };
    // After a release: a new kernel, and a new connection.
    pass(10 * 60_000);
    const challenge = "c".repeat(43);
    socket.serializeAttachment({
      ...(socket.deserializeAttachment() as object),
      phase: "challenged",
      challenge,
    });
    const signature = await signText(key, connectText("kit.example.com", "m0", challenge));
    expect(await proofs(start(), { type: "answer", signature, protocol: V3_PROTOCOL })).toEqual([true]);
    // The kernel slept, and the connection stayed.
    pass(60_000);
    expect(await proofs(start(), { type: "policy-refresh" })).toEqual([true]);
  }));

/** A listing of 100 ms, one of a second, and none. */
const LISTINGS = [100, 1000, Infinity];

it.each(LISTINGS)(
  "starts a Session at once on a machine that has its policy, with a listing of %s ms",
  (ms) =>
    redeemed(ms, true, ({ sent, waited, allowed }) => {
      if (ms > 100) expect(waited).toBeLessThan(500);
      // The machine starts it with the policy that it has. The new one ends it in time when the connection breaks.
      expect(allowed).toBe(true);
      expect(sent[0]).toEqual(["session-redeemed", false]);
      expect(sent[1]).toEqual(["grants", ms !== Infinity]);
    }),
);

it.each(LISTINGS)("waits 300 ms at most for a machine without a policy, with a listing of %s ms", (ms) =>
  redeemed(ms, false, ({ sent, waited }) => {
    expect(waited).toBeGreaterThan(Math.min(ms, 300) - 10);
    if (ms > 100) expect(waited).toBeLessThan(900);
    // It would refuse a Session before its first policy.
    expect(sent.slice(0, 2)).toEqual([
      ["grants", ms === 100],
      ["session-redeemed", false],
    ]);
  }),
);

it.each([
  ["a change waits, such as the end of a lockdown", { changed: true }],
  ["somebody joins a Job, which the policy of the machine can name as ended", { kind: "attach" as const }],
  ["the lease of the machine ended", { later: LEASE_MS }],
])("sends the policy before the answer when %s", (_, how) =>
  redeemed(Infinity, true, ({ sent }) => expect(sent[0]?.[0]).toBe("grants"), how),
);

/** A redeem that wakes the kernel: what the machine got and whether with the proof, and how long the answer took. */
function redeemed(
  ms: number,
  known: boolean,
  check: (seen: { sent: [type: string, proof: boolean][]; waited: number; allowed: boolean }) => void,
  { changed = false, kind = "run" as "run" | "attach", later = 0 } = {},
) {
  return passkeyMachine(async ({ sql, start, push, answers, socket, settle, messages, pass: wait }) => {
    const policy = new MachinePolicy({
      grants: { validUntil: 0, authority: () => false, policyTime: Date.now, replace: () => [] },
      reach: { authority: () => false, replace: () => {} },
      access: { replace: () => {} },
      close: () => {},
      sync: async () => {},
      log: () => {},
    });
    const kernel = start();
    await push(kernel);
    const last = messages().findLast((m) => m.type === "grants")!;
    if (last.type !== "grants") throw new Error("no policy");
    if (known) {
      await policy.apply(last.policy, { ...last, peers: [], revoked: last.policy.revoked });
      const applied = { type: "policy-applied", revision: last.policy.revision, supportsLeaseExtend: true };
      await kernel.message(socket, JSON.stringify(applied), () => loadGraph(sql));
    }
    const listing = Promise.withResolvers<void>();
    answers(() => (ms === Infinity ? listing.promise : scheduler.wait(ms)));
    wait(later);
    const send = vi.spyOn(socket, "send");
    const began = performance.now();
    let waited = 0;
    send.mockImplementation((text) => {
      if ((text as string).includes("session-redeemed")) waited = performance.now() - began;
    });
    const cold = start(undefined, kind);
    const waits = changed ? cold.pushGrants(loadGraph(sql), Date.now()) : undefined;
    const pass = { type: "session-redeem", requestId: "r", passId: "p", nonce: "n" };
    const proof = { signature: "s", jwk: {} };
    await cold.message(socket, JSON.stringify({ ...pass, proof }), () => loadGraph(sql));
    const sent = send.mock.calls.map(([text]): [string, boolean] => {
      const said = JSON.parse(text as string) as { type: string; policy?: Policy };
      return [said.type, proofOf(said.policy) !== undefined];
    });
    const allowed = policy.allowsSession("new" as never);
    policy.clear();
    listing.resolve();
    await waits;
    await settle();
    check({ sent, waited, allowed });
  });
}

it("lets no lockdown wait", () =>
  passkeyMachine(async ({ sql, start, push, answers, messages }) => {
    await push(start());
    const listing = Promise.withResolvers<void>();
    answers(() => listing.promise);
    store.putMeta(sql, "pause_mode", "lockdown");
    const done = push(start());
    await Promise.resolve();
    expect(messages().find((m) => m.type === "grants")?.policy?.revoked).toBeNull();
    listing.resolve();
    await done;
  }));

it("lets a lockdown overtake a policy that waits", () =>
  passkeyMachine(async ({ sql, start, push, answers, messages }) => {
    await push(start());
    const listing = Promise.withResolvers<void>();
    answers(() => listing.promise);
    const kernel = start();
    const waits = push(kernel);
    await scheduler.wait(50);
    expect(messages()).toEqual([]);
    store.putMeta(sql, "pause_mode", "lockdown");
    void kernel.pushGrants(loadGraph(sql), Date.now());
    await Promise.resolve();
    expect(messages().find((m) => m.type === "grants")?.policy?.revoked).toBeNull();
    listing.resolve();
    await waits;
  }));

it.each(["signout", "removed", "changed", "share", "pause", "lockdown"])(
  "decides the same in a cold kernel as in a warm one after: %s",
  (action) =>
    passkeyMachine(async ({ start, push, sql, pass, now, messages }) => {
      const warm = start();
      await push(warm);
      pass(20_000);
      if (action === "signout") store.putMeta(sql, "signed_out_at", String(now()));
      if (action === "removed") store.deleteCfObject(sql, "access_app", "local:local.example.com");
      if (action === "changed")
        sql.exec("UPDATE cf_objects SET applied=json_set(applied,'$.id','different')");
      if (action === "share") store.deleteWire(sql, "passkey");
      if (action === "pause" || action === "lockdown") store.putMeta(sql, "pause_mode", action);
      const decided = async (kernel: ConnectBridge) => {
        const policy = (await push(kernel)).at(-1)!;
        const grants = messages().findLast((m) => m.type === "grants");
        const audience = policy.cards[0]?.audiences[0];
        return {
          after: audience?.passkeyAfter,
          out: audience?.signedOutAt,
          rows: grants?.tables.find((table) => table.cardId === "local")?.rows,
          revoked: policy.revoked,
        };
      };
      const known = await decided(warm);
      expect(await decided(start())).toEqual(known);
      if (action === "signout") expect(known.after).toBe(Math.floor(now() / 1000));
      if (["removed", "changed", "share"].includes(action)) expect(known.after).toBeUndefined();
    }),
);

class AlarmInstallation extends Installation {
  backup = false;
  constructor(...given: ConstructorParameters<typeof Installation>) {
    super(...given);
    this.offlineZones = true;
  }
  protected override backupKey() {
    return this.backup ? "test-key" : null;
  }
  protected override dropBucket() {
    return { delete: async () => {} };
  }
  reserve(now: number) {
    this.dropQueue(this.ctx.storage.sql).reserve(
      {
        id: "drop",
        placeId: "m0" as CardId,
        filename: "file",
        size: 1,
        sha256: "a".repeat(64),
        sender: "owner",
        createdAt: now,
        expiresAt: now + DAY,
      },
      now,
    );
  }
}

type WakeOptions = { backup?: boolean; analytics?: boolean; reconcile?: boolean };
function alarmTest(
  run: (fixture: {
    wake: (settings?: WakeOptions) => Promise<AlarmInstallation>;
    state: DurableObjectState;
    sql: SqlStorage;
    armed: () => number | null;
    set: ReturnType<typeof vi.fn<(at: number) => Promise<void>>>;
    drain: () => Promise<void>;
    advance: (ms: number) => void;
  }) => Promise<void>,
) {
  return runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, state) => {
    const sql = state.storage.sql;
    store.putRoom(sql, { id: "team", name: "Team", parentRoomId: null });
    store.putMember(sql, {
      id: "owner",
      kind: "leaf",
      verifier: "person",
      externalId: owner.externalId,
      body: {},
    });
    store.putWire(sql, wire("owner"));
    store.putCard(
      sql,
      card("m0", {
        roomId: "team",
        capabilities: { place: { kind: "machine", machine: { clientId: "c0" } } },
      }),
    );
    store.putCard(
      sql,
      card("app", { roomId: "team", placeId: "m0", capabilities: { workload: { driver: "compose" } } }),
    );
    await publishSeed(state);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let armed: number | null = null;
    const set = vi.fn(async (at: number) => {
      armed = at;
    });
    const get = vi.spyOn(state.storage, "getAlarm").mockImplementation(async () => armed);
    const schedule = vi.spyOn(state.storage, "setAlarm").mockImplementation((at) => set(Number(at)));
    const tasks: Promise<unknown>[] = [];
    const drain = async () => {
      while (tasks.length) await Promise.all(tasks.splice(0));
    };
    const startup = vi.spyOn(state, "blockConcurrencyWhile").mockImplementation((fn) => {
      const task = fn();
      tasks.push(task);
      return task;
    });
    const wait = vi.spyOn(state, "waitUntil").mockImplementation((task) => {
      tasks.push(task);
    });
    const wake = async ({ backup = false, analytics = false, reconcile = false }: WakeOptions = {}) => {
      const app = new AlarmInstallation(state, env);
      app.offlineZones = !reconcile;
      app.backup = backup;
      if (analytics) {
        app.analytics = { accountId: "test", token: "test", zoneIds: [], script: "kitshn" };
        app.analyticsFetch = async () =>
          Response.json({
            data: { viewer: { accounts: [{ workers: [], objects: [], periodic: [], r2: [] }] } },
          });
      }
      await drain();
      return app;
    };
    try {
      await run({
        wake,
        state,
        sql,
        armed: () => armed,
        set,
        drain,
        advance: (ms) => {
          now += ms;
          armed = null;
        },
      });
    } finally {
      for (const spy of [wait, startup, schedule, get, clock]) spy.mockRestore();
    }
  });
}

it("replans when backup availability changes with the same bindings and release", () =>
  alarmTest(async ({ wake, sql }) => {
    const backups = () =>
      sql.exec("SELECT 1 FROM action_schedules WHERE action_name='backup'").toArray().length;
    await wake();
    expect(backups()).toBe(0);
    await wake({ backup: true });
    expect(backups()).toBe(1);
    await wake();
    expect(backups()).toBe(0);
  }));

it("keeps alarm settings local to the object", () =>
  alarmTest(async ({ wake, sql }) => {
    await wake();
    expect(store.getMeta(sql, "alarm_settings")).not.toBeNull();
    expect(copiedRows(sql).meta.some((row) => row.key === "alarm_settings")).toBe(false);
  }));

it("restores the earliest token and object retries after a deploy loses the alarm", () =>
  alarmTest(async ({ wake, sql, armed, advance }) => {
    const restart = () => wake({ reconcile: true });
    await restart();
    const token = Date.now() + 12 * 60_000;
    const object = Date.now() + 5 * 60_000;
    store.putMeta(
      sql,
      store.TOKEN_WAITS_KEY,
      JSON.stringify({
        "session-relay-token": { attempts: 5, retryAt: token + 60_000 },
        "site-hook-token:app": { attempts: 5, retryAt: token },
      }),
    );
    advance(0);
    await restart();
    expect.soft(armed()).toBe(token);
    sql.exec("INSERT INTO cf_objects(kind,key,retry_at) VALUES('dns','retry.example.com',?)", object);
    advance(0);
    await restart();
    expect(armed()).toBe(object);
  }));

it("wakes for the restart of an approved run, also after a deploy loses the alarm", () =>
  alarmTest(async ({ wake, sql, armed, advance }) => {
    await wake();
    const due = Date.now() + 5 * 60_000;
    sql.exec(
      "INSERT INTO run_restarts(request,run,restart) VALUES('approved','{}',?)",
      JSON.stringify({ until: due + 60_000, due }),
    );
    advance(0);
    await wake();
    expect(armed()).toBe(due);
  }));

it("repairs a failed offline notification alarm on the next wake", () =>
  alarmTest(async ({ wake, armed, set, drain }) => {
    const app = await wake();
    set.mockRejectedValueOnce(new Error("failed alarm"));
    app.machineWentOffline("m0" as CardId, Date.now());
    await drain();
    expect(armed()).toBeGreaterThan(Date.now() + MACHINE_OFFLINE_GRACE_MS);
    await wake();
    expect(armed()).toBe(Date.now() + MACHINE_OFFLINE_GRACE_MS);
  }));

it("keeps an interrupted sweep due when another request arms a later alarm", () =>
  alarmTest(async ({ wake, sql, armed, advance, drain }) => {
    const app = await wake();
    let before: number | null = null;
    let after: number | null = null;
    vi.spyOn(app, "pushOfflineMachines").mockImplementationOnce(async () => {
      // While the alarm is awaiting I/O another request takes a drop slot.
      app.reserve(Date.now());
      await drain();
      before = armed();
      // The sweep then commits an earlier deadline and stops before the final scheduling pass.
      noteMachineOffline(sql, "m0" as CardId, Date.now());
      await wake();
      after = armed();
    });
    advance(0);
    await app.alarm();
    expect(before).toBe(Date.now() + DROP_UPLOAD_STALE_MS);
    expect(after).toBeLessThanOrEqual(Date.now() + MACHINE_OFFLINE_GRACE_MS);
  }));

it("arms stale upload cleanup as soon as a drop reserves a slot", () =>
  alarmTest(async ({ wake, armed, drain }) => {
    const app = await wake();
    app.reserve(Date.now());
    await drain();
    expect(armed()).toBe(Date.now() + DROP_UPLOAD_STALE_MS);
  }));

it("schedules the active tick during the first mutation of a cold object", () =>
  alarmTest(async ({ wake, armed }) => {
    const app = await wake({ analytics: true });
    const result = await app.fetch(
      new Request("https://kit.example.com/op/room.create", {
        method: "POST",
        headers: { [CALLER_HEADER]: JSON.stringify(owner) },
        body: JSON.stringify({ name: "New", parentRoomId: "team" }),
      }),
    );
    expect(result.status).toBe(200);
    expect(armed()).toBe(Date.now() + USAGE_TICK_MS);
  }));

it("keeps the hourly tick while only machines renew their policy", () =>
  alarmTest(async ({ wake, armed, advance, state }) => {
    const { socket, sent, revision } = socketFixture();
    vi.spyOn(state, "getTags").mockReturnValue([DAEMON_TAG, placeTag("m0")]);
    vi.spyOn(state, "getWebSockets").mockImplementation((tag) =>
      tag === DAEMON_TAG || tag === placeTag("m0") ? [socket] : [],
    );
    const message = (app: AlarmInstallation, data: object) =>
      app.webSocketMessage(socket, JSON.stringify({ revision: revision(), ...data }));
    const due = Date.now() + IDLE_USAGE_MS;
    const app = await wake({ analytics: true });
    await message(app, { type: "policy-refresh" });
    await message(app, { type: "policy-applied", supportsLeaseExtend: true });
    advance(POLICY_REFRESH_MS);
    const cold = await wake({ analytics: true });
    await message(cold, { type: "policy-refresh" });
    expect(sent.at(-1)?.type).toBe("policy-lease");
    await cold.alarm();
    expect(armed()).toBe(due);
  }));

it("serves a deadline that passed together with a usage tick", () =>
  alarmTest(async ({ wake, advance, sql }) => {
    const app = await wake({ analytics: true });
    await app.alarm();
    sql.exec(
      "INSERT INTO public_pages(host,card,id,until_ms,state,due) VALUES('old.example.com','app','page',0,'draining',?)",
      Date.now() + 5000,
    );
    advance(IDLE_USAGE_MS);
    await app.alarm();
    expect(sql.exec("SELECT state FROM public_pages").one()).toEqual({ state: "closed" });
  }));

it("comes at once for what came due after its run began", () =>
  alarmTest(async ({ wake, advance, sql, armed }) => {
    const app = await wake();
    await app.alarm();
    sql.exec(
      "INSERT INTO public_pages(host,card,id,until_ms,state,due) VALUES('old.example.com','app','page',0,'draining',?)",
      Date.now() + 3,
    );
    // The run began 3 ms too early for the page, and goes on after it came due.
    vi.spyOn(app, "pushOfflineMachines").mockImplementationOnce(async () => advance(2000));
    await app.alarm();
    expect(sql.exec("SELECT state FROM public_pages").one()).toEqual({ state: "draining" });
    expect(armed()).toBe(Date.now());
    advance(0);
    await app.alarm();
    expect(sql.exec("SELECT state FROM public_pages").one()).toEqual({ state: "closed" });
    expect(armed()).toBeGreaterThanOrEqual(Date.now() + 60_000);
  }));

it("sets no alarm at once for pages that the object itself writes now", () =>
  alarmTest(async ({ wake, sql, armed, advance }) => {
    const app = await wake();
    store.putMeta(sql, "pages_dirty", "1");
    advance(0);
    await (app as unknown as { scheduleAlarm(due: null): Promise<void> }).scheduleAlarm(null);
    expect(armed()).toBe(Date.now() + 60_000);
  }));

/** Work that is due, and a step of the alarm that always fails for it. */
const failing: Record<
  string,
  readonly [step: string, add: (app: AlarmInstallation, sql: SqlStorage) => void]
> = {
  "with a fixed time": [
    "pushOfflineMachines",
    (_, sql) => noteMachineOffline(sql, "m0" as CardId, Date.now() - MACHINE_OFFLINE_GRACE_MS - 1),
  ],
  "that is always due now": [
    "sweepDrops",
    (app, sql) => {
      app.reserve(Date.now());
      sql.exec("UPDATE offline_drops SET place_id='app'");
    },
  ],
};
it.each(Object.entries(failing))("tries work %s once a minute when it always fails", (_, [step, add]) =>
  alarmTest(async ({ wake, advance, sql, armed, drain, set }) => {
    const app = await wake();
    await app.alarm();
    const fails = async () => {
      advance(1500);
      throw new Error("always fails");
    };
    const tries = vi
      .spyOn(app as unknown as Record<string, () => Promise<void>>, step)
      .mockImplementation(fails);
    add(app, sql);
    await drain();
    const inner = app as unknown as { scheduleAlarm(due: null): Promise<void> };
    await inner.scheduleAlarm(null);
    const end = Date.now() + 10 * 60_000;
    while (tries.mock.calls.length < 50 && armed() !== null && armed()! < end) {
      advance(Math.max(0, armed()! - Date.now()));
      await app.alarm();
      // A request in between does not bring the next try forward.
      const [next, writes] = [armed(), set.mock.calls.length];
      await inner.scheduleAlarm(null);
      expect([armed(), set.mock.calls.length]).toEqual([next, writes]);
    }
    expect(tries.mock.calls.length).toBeGreaterThanOrEqual(9);
    expect(tries.mock.calls.length).toBeLessThanOrEqual(11);

    // Nobody knows the last run after a restart. An alarm that is set stays, and a lost one comes once at once.
    const writes = set.mock.calls.length;
    await wake();
    expect(set.mock.calls.length).toBe(writes);
    advance(0);
    const cold = await wake();
    vi.spyOn(cold as unknown as Record<string, () => Promise<void>>, step).mockImplementation(fails);
    expect(armed()).toBeLessThanOrEqual(Date.now() + 60_000);
    await cold.alarm();
    expect(armed()).toBeGreaterThanOrEqual(Date.now() + 60_000);
  }),
);

it("ends a Wire that expired just before a usage tick, also while a later run is owed", () =>
  alarmTest(async ({ wake, advance, sql }) => {
    const app = await wake({ analytics: true });
    await app.alarm();
    const endsAt = Date.now() + IDLE_USAGE_MS - 10;
    store.putWire(sql, wire("timed", { level: "view", targetKind: "card", targetId: "app", endsAt }));
    const inner = app as unknown as { syncPages(): Promise<void>; scheduleAlarm(due: number): Promise<void> };
    await inner.syncPages();
    await inner.scheduleAlarm(Date.now() + IDLE_USAGE_MS + 30_000);
    advance(IDLE_USAGE_MS);
    await app.alarm();
    expect(store.nextWireExpiry(sql)).toBeNull();
  }));

it("polls analytics when an active tick wakes a hibernated object", () =>
  alarmTest(async ({ wake, advance, sql }) => {
    const app = await wake({ analytics: true });
    await app.usageTickNow(Date.now(), true);
    advance(USAGE_TICK_MS);
    const cold = await wake({ analytics: true });
    const poll = vi.spyOn(cold, "analyticsFetch");
    await cold.alarm();
    expect(poll).toHaveBeenCalled();
    expect(decodeUsage(store.getMeta(sql, USAGE_META_KEY))?.flushedAt).toBe(Date.now());
  }));

async function measure(state: DurableObjectState, n: number) {
  const original = state.storage;
  const db = original.sql;
  original.transactionSync(() => seed(db, n));
  // As on an established installation, the twelve published hosts already have their daily answers.
  await publishSeed({ id: state.id, storage: original });
  expect(db.exec("SELECT state, count(*) AS n FROM public_pages GROUP BY state").toArray()).toEqual([
    { state: "live", n: 12 },
  ]);
  const connection = socketFixture();
  const { socket, sent, revision } = connection;
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const costs: Record<string, { rowsRead: number; rowsWritten: number }> = {};
  let armed: number | null = null;
  const alarms = vi.fn(async () => armed);
  const scheduled = vi.fn(async (at: number) => {
    armed = at;
  });
  // A wake adds background work after its first await, so one look at the list would miss the page writer.
  const started: Promise<unknown>[] = [];
  const settle = async () => {
    while (started.length) await Promise.all(started.splice(0));
  };
  function start() {
    // A forwarding handle models a new SqlStorage after hibernation, including its WeakMap identity.
    const measured = trackSql(
      new Proxy(db, {
        get: (target, key) => (key === "exec" ? target.exec.bind(target) : Reflect.get(target, key, target)),
      }),
    );
    const storage = {
      sql: measured.sql,
      transactionSync: original.transactionSync.bind(original),
      getAlarm: alarms,
      setAlarm: scheduled,
    };
    const overrides = {
      storage,
      setWebSocketAutoResponse: () => {},
      getTags: () => [DAEMON_TAG, placeTag("m0")],
      getWebSockets: (tag: string) => ([DAEMON_TAG, placeTag("m0")].includes(tag) ? [socket] : []),
      // It pings all the time.
      getWebSocketAutoResponseTimestamp: () => new Date(now),
      blockConcurrencyWhile: (run: () => Promise<unknown>) => started.push(run()),
      waitUntil: (task: Promise<unknown>) => started.push(task),
    };
    for (const [key, value] of Object.entries(overrides))
      Object.defineProperty(state, key, { configurable: true, value });
    const app = new Installation(state, env);
    let read = 0,
      written = 0;
    const mark = (key: string) => {
      const { rowsRead, rowsWritten } = measured.cost();
      costs[key] = { rowsRead: rowsRead - read, rowsWritten: rowsWritten - written };
      read = rowsRead;
      written = rowsWritten;
    };
    const message = async (data: object) => {
      sent.length = 0;
      await app.webSocketMessage(socket, JSON.stringify(data));
      return sent[0]?.type;
    };
    const ack = (support = true) =>
      message({
        type: "policy-applied",
        revision: revision(),
        ...(support ? { supportsLeaseExtend: true } : {}),
      });
    const refresh = (data: object = {}) => {
      now += POLICY_REFRESH_MS;
      return message({ type: "policy-refresh", revision: revision(), ...data });
    };
    return { app, mark, ack, refresh, message, cost: measured.cost };
  }
  try {
    // Charge first use once for every built-in and source. The weighted calls below are repeats.
    const firstUses = trackSql(db);
    const operations = new OperationUsage();
    for (const name of builtinOperations)
      for (const source of OPERATION_SOURCES) operations.record(firstUses.sql, name, source, now);
    costs.firstUses = firstUses.cost();
    expect(costs.firstUses.rowsWritten).toBeLessThanOrEqual(
      builtinOperations.size * OPERATION_SOURCES.length + 1,
    );
    const warm = start();
    await settle();
    warm.mark("wake");
    expect(scheduled).toHaveBeenCalledOnce();
    expect(armed).not.toBeNull();
    expect(await warm.refresh()).toBe("grants");
    await warm.ack();
    warm.mark("fullPolicy");
    expect(await warm.refresh()).toBe("policy-lease");
    expect(sent).toEqual([{ type: "policy-lease", revision: revision(), expiresAt: now + LEASE_MS }]);
    warm.mark("warmLease");
    scheduled.mockClear();
    const cold = start();
    await settle();
    expect(scheduled).not.toHaveBeenCalled();
    cold.mark("coldWake");
    expect(await cold.refresh()).toBe("policy-lease");
    cold.mark("coldLease");
    const content = () =>
      cold.app.content({ kind: "host", hostname: "site0.example.com", pathname: "/" }, null);
    expect((await content()).kind).toBe("objects");
    cold.mark("coldContent");
    expect((await content()).kind).toBe("objects");
    cold.mark("content");
    expect(cold.app.publicHost("site0.example.com").kind).toBe("public-file");
    cold.mark("publicFile");
    expect(cold.app.publicHost("site1.example.com").kind).toBe("public-site");
    cold.mark("publicSite");
    expect(cold.app.contentAudiences("site1.example.com")).toEqual({ login: [], passkey: [] });
    cold.app.signedOutAt();
    cold.mark("separateAuth");
    cold.app.contentAuth("site1.example.com");
    cold.mark("contentAuth");
    expect(cold.app.contentAudiences("APP1.example.com")).toEqual({ login: ["aud-app1"], passkey: [] });
    cold.mark("matchingAuth");
    cold.app.contentAuth(null);
    cold.mark("libraryAuth");
    const bridge = (cold.app as unknown as { bridge(): ConnectBridge }).bridge();
    const graph = loadGraph(state.storage.sql);
    cold.mark("reloadGraph");
    sent.length = 0;
    await bridge.pushGrants(graph, now, true);
    cold.mark("reconcilePolicy");
    expect(sent).toEqual([]);
    cold.mark("reconcileAck");
    // Login checks still force a full policy. The cold path reads the Access apps once and
    // the next rebuild reuses just the database rows, never the verdict.
    expect(await cold.refresh({ checkAccess: true })).toBe("grants");
    await cold.ack();
    cold.mark("coldFull");
    expect(await cold.refresh({ checkAccess: true })).toBe("grants");
    await cold.ack();
    cold.mark("warmFull");
    expect(costs.coldFull!.rowsRead).toBeLessThan(170);
    expect(costs.warmFull!.rowsRead).toBeLessThan(50);
    db.exec("UPDATE cf_objects SET error='retry' WHERE key='app1:app1.example.com'");
    expect(await cold.refresh()).toBe("grants");
    await cold.ack();
    cold.mark("changedFull");
    expect(costs.changedFull!.rowsRead).toBeGreaterThanOrEqual(119);
    const request = async (path: string, input?: unknown, id?: string) => {
      const response = await cold.app.fetch(
        new Request("https://kit.example.com/" + path, {
          headers: {
            ...(id ? { [REQUEST_HEADER]: id } : {}),
            [CLIENT_HEADER]: `cli/${CLIENT_VERSION}`,
            [CALLER_HEADER]: JSON.stringify(
              path === "device/machines" ? { ...owner, verifier: "token", externalId: "device" } : owner,
            ),
            "content-type": "application/json",
          },
          ...(input ? { method: "POST", body: JSON.stringify(input) } : {}),
        }),
      );
      const body = await response.json();
      expect(response.status, JSON.stringify(body).slice(0, 300)).toBe(200);
      return body;
    };
    expect(await request("api/state")).toHaveProperty("recipeCards");
    cold.mark("map");
    // All fifty apps validate the same row for production and previews. Measure the complete DO request.
    const cardIds = Array.from({ length: 50 }, (_, i) => "app" + i);
    saveRecipe(original, "42", "example/apps", {
      at: now,
      source: { commit: "batch", sha256: "a".repeat(64) },
      inputs: {
        zone: "example.com",
        zones: ["example.com"],
        repo: { owner: "example", name: "apps", slug: "apps" },
      },
      apps: Object.fromEntries(
        cardIds.map((id) => [
          id,
          { previews: true, env: { LIMIT: { kind: "value", type: "int", from: "vault" } } },
        ]),
      ),
      cards: Object.fromEntries(cardIds.map((id) => [id, id])),
    });
    store.putValue(db, { cardId: "vault", key: "LIMIT", value: "12", encrypted: false });
    const before = cold.cost();
    const checks = await request("api/stores/checks", { cardIds });
    expect(checks).toHaveLength(50);
    expect(checks).toEqual(
      cardIds.map((cardId) =>
        expect.objectContaining({
          cardId,
          keys: [expect.objectContaining({ status: "valid", previewStatus: "preview-off" })],
        }),
      ),
    );
    cold.mark("checks");
    expect(cold.cost().statements - before.statements).toBeLessThan(20);
    expect(costs.checks!.rowsRead).toBeLessThan(160);
    expect(costs.checks!.rowsWritten).toBe(0);

    const oldInput = {
      cardId: "app0",
      env: { LIMIT: { kind: "value", type: "int", from: "vault" } },
    };
    const first = await request("op/stores.check", oldInput);
    cold.mark("oldCheck");
    expect(await request("op/stores.check", oldInput)).toEqual(first);
    cold.mark("repeatCheck");
    // A login can have ended since, so a repeat looks again. Only an old map sends it so often.
    expect(costs.repeatCheck!.rowsRead).toBeLessThan(38);
    // One of them says whether several people can open this read for an hour (`card.look`).
    expect(costs.oldCheck!.rowsRead).toBeLessThan(38);
    const plain = { cardId: "app0" };
    expect(await request("op/stores.check", plain)).toEqual(first);
    cold.mark("plainCheck");
    expect(await request("op/stores.check", plain, "new-request")).toEqual(first);
    cold.mark("repeatPlainCheck");
    expect(costs.repeatPlainCheck!.rowsRead).toBeLessThan(38);
    expect(await request("api/history")).toHaveProperty("items");
    cold.mark("history");
    alarms.mockClear();
    expect(await request("op/state.read", {})).toMatchObject({ ok: true });
    expect(alarms).not.toHaveBeenCalled();
    cold.mark("stateRead");
    store.createAsk(
      db,
      {
        id: "pending-1",
        caller: "owner",
        approver: "owner",
        target: "app0",
        shape: "card",
        argsHash: "sample",
        expiresAt: now + DAY,
        spec: {
          op: "diagnostics.read",
          text: "Inspect app",
          requirements: [{ targetKind: "card", targetId: "app0", level: "control", op: "diagnostics.read" }],
          pending: [],
          usedAt: null,
          intent: null,
          requestedDuration: "once",
          answer: null,
        },
      },
      now,
    );
    for (const [name, path, input] of [
      ["pending", "api/asks/pending"],
      ["mine", "api/asks/mine"],
      ["ask", "api/asks/pending-1"],
      ["askRead", "op/ask.read", { askId: "pending-1" }],
      ["devices", "device/machines"],
      ["access", "op/state.access", { cardId: "app0", _passive: true }],
      ["inspect", "op/release.inspect", { cardId: "site1" }],
      ["inspectMissing", "op/release.inspect", { cardId: "site1", requestId: "absent" }],
    ] as const) {
      await request(path, input);
      cold.mark(name);
    }
    const publish = vi.spyOn(cold.app, "publish");
    const close = vi.spyOn(cold.app as unknown as { disconnectActiveSites(): void }, "disconnectActiveSites");
    const push = vi.spyOn(cold.app as unknown as { pushGrants(): void }, "pushGrants");
    const op = (allowInPreviews: boolean, id?: string) =>
      request(
        "op/card.set_capability",
        { cardId: "vault", capability: "values_meta", config: { allowInPreviews } },
        id,
      );
    for (let i = 0; i < 100; i++)
      expect(await op(false, "unchanged" + i)).toMatchObject({ ok: true, data: { changeId: "0" } });
    cold.mark("noop100");
    expect(db.exec("SELECT count(*) AS n FROM changes").one().n).toBe(n);
    expect(publish.mock.calls.flatMap(([events]) => events)).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(alarms).not.toHaveBeenCalled();
    expect(await op(true)).toMatchObject({ ok: true });
    await settle();
    expect(push).toHaveBeenCalledTimes(1);
    cold.mark("write");
    expect(await op(false, "unchanged1")).toMatchObject({ ok: true, data: { changeId: "0" } });
    expect(store.getCapability(db, "vault", "values_meta")?.config).toEqual({ allowInPreviews: true });
    await cold.ack();
    expect(await cold.refresh()).toBe("policy-lease");
    for (const mutate of [
      () => store.putWire(db, wire("other")),
      () => store.putPluginKv(db, "daemon-exposures", "m0/compose", new TextEncoder().encode("[]").buffer),
      () => db.exec("UPDATE jobs SET progress='{\"sessions\":[]}' WHERE id='live'"),
      () => db.exec("UPDATE cf_objects SET error='offline' WHERE key='app0:app0.example.com'"),
      () => db.exec("INSERT INTO gateway_routes VALUES('m0','app1','m1','[]',0)"),
      () => db.exec("DELETE FROM gateway_routes"),
      () => db.exec("INSERT INTO client_connections VALUES('client','app1','owner',0,'pending','{}')"),
      () => store.putMeta(db, "site-hook-client:app0", "hook"),
      () => store.putMeta(db, "machine-path-audiences", "[]"),
      () => store.putMeta(db, "signed_out_at", "1"),
      () => store.putMeta(db, "pause_mode", "pause"),
    ]) {
      mutate();
      expect(await cold.refresh()).toBe("grants");
      await cold.ack();
      expect(await cold.refresh()).toBe("policy-lease");
    }
    // A lost acknowledgement leaves pending capabilities and revoked sessions on disk.
    db.exec(
      "UPDATE jobs SET progress=? WHERE id='live'",
      JSON.stringify({ sessions: [{ caller: "gone", passkey: false, requirements: [] }] }),
    );
    db.exec("INSERT INTO capability_sync(card_id,capability,desired_version) VALUES('app0','workload',1)");
    expect(await cold.refresh()).toBe("grants");
    // Direct fixture edits above include sign-out. Publish its cutoff before simulating
    // a wake with only the machine and Wire deadlines outstanding.
    await publishSeed({ id: state.id, storage: original });
    const restarted = start();
    await settle();
    await restarted.ack();
    expect(await restarted.refresh()).toBe("grants");
    await restarted.ack();
    expect(
      db.exec("SELECT applied_version FROM capability_sync WHERE card_id='app0'").one().applied_version,
    ).toBe(1);
    expect(store.getJob(db, "live")?.progress).toEqual({ sessions: [] });
    expect(await restarted.refresh()).toBe("grants");
    await restarted.ack();
    expect(await restarted.refresh()).toBe("policy-lease");
    expect(await restarted.refresh({ checkAccess: true })).toBe("grants");
    await restarted.ack(false);
    expect(await restarted.refresh()).toBe("grants");
    await restarted.ack(false);
    expect(await restarted.refresh({ revision: undefined })).toBe("grants");
    await restarted.ack();
    expect(await restarted.refresh({ revision: 1 })).toBe("grants");
    await restarted.ack();
    // A changed policy must be delivered, even after a wake or a lost acknowledgement.
    store.putWire(db, wire("changed"));
    sent.length = 0;
    const resumed = (restarted.app as unknown as { bridge(): ConnectBridge }).bridge();
    await resumed.pushGrants(loadGraph(db), now, true);
    expect(sent[0]?.type).toBe("grants");
    sent.length = 0;
    await resumed.pushGrants(loadGraph(db), now, true);
    expect(sent[0]?.type).toBe("grants");
    await restarted.ack();
    const endsAt = now + POLICY_REFRESH_MS + LEASE_MS + 1;
    store.putWire(db, wire("timed", { endsAt }));
    expect(await restarted.refresh()).toBe("grants");
    await restarted.ack();
    expect(await restarted.refresh()).toBe("grants");

    armed = endsAt + DAY;
    start();
    await settle();
    expect(armed).toBe(endsAt);
    armed = null;
    start();
    await settle();
    expect(armed).toBe(endsAt);
    // An idle tick consumes an alarm at its promised time, with no revocation due.
    // Removing the timed Wire leaves that alarm intact, as in production.
    store.deleteWire(db, "timed");
    loadGraph(db); // Rebuild the snapshot once for the changed graph.
    const sweep = trackSql(db);
    const batch = state.storage.transactionSync(() => store.pruneHistory(sweep.sql, now + DAY));
    expect(batch).toEqual({ jobs: 250, changes: Math.min(250, n + 1 - HISTORY_KEPT.changes) });
    const { rowsRead, rowsWritten } = sweep.cost();
    costs.retention = { rowsRead, rowsWritten };
    // budget/socket-quiet: a frame from a daemon after hibernation pays for the wake, so the daemon sends none
    // that the Worker would drop. The frames that remain read almost nothing beyond the wake.
    for (const [key, data] of [
      ["coldSessionHealth", { type: "session-health", sample: { observedAt: now, state: "ready" } }],
      ["coldLinkAudit", { type: "link-audit", cardId: "c0", name: "web", status: 200 }],
    ] as const) {
      const probe = start();
      await settle();
      probe.mark("probeWake");
      await probe.message(data);
      probe.mark(key);
    }
    // budget/graph-snapshot and budget/schema-probe: a wake reads the map from one stored value and checks tables
    // without scanning sqlite_master.
    const graphWake = start();
    await settle();
    graphWake.mark("probeWake");
    expect(
      (await graphWake.app.content({ kind: "host", hostname: "site0.example.com", pathname: "/" }, null))
        .kind,
    ).toBe("objects");
    graphWake.mark("snapshotContent");
    store.putMeta(db, "pause_mode", "off");
    store.putMeta(db, "signed_out_at", "0");
    graphWake.app.offlineZones = true;
    now = endsAt;
    armed = null;
    await graphWake.app.alarm();
    await settle();
    graphWake.mark("alarmFirst");
    now += 60_000;
    await graphWake.app.alarm();
    await settle();
    graphWake.mark("alarm");
    const release = (await request("op/release.deploy", {
      cardId: "site1",
      requestId: "daily",
      manifest: {
        key: "app",
        move: true,
        hostnames: ["site1.example.com"],
        files: [
          {
            path: "index.html",
            contentType: "text/html",
            sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
          },
        ],
      },
    })) as { data: { revision: string } };
    graphWake.mark("deploy");
    const upload = await graphWake.app.fetch(
      new Request("https://kit.example.com/op/release.upload", {
        method: "POST",
        headers: {
          [CALLER_HEADER]: JSON.stringify(owner),
          "x-kitshn-input": JSON.stringify({
            cardId: "site1",
            revision: release.data.revision,
            path: "index.html",
          }),
          "content-length": "5",
          "content-type": "application/octet-stream",
        },
        body: "hello",
      }),
    );
    expect(upload.status, await upload.text()).toBe(200);
    graphWake.mark("upload");
    // Same person but a changed value. The old caller cannot reuse a check across sign-out or expiry.
    const check = (caller = owner, input: unknown = oldInput, headers: Record<string, string> = {}) =>
      graphWake.app.fetch(
        new Request("https://kit.example.com/op/stores.check", {
          method: "POST",
          headers: { [CALLER_HEADER]: JSON.stringify(caller), ...headers },
          body: JSON.stringify(input),
        }),
      );
    expect(await (await check()).json()).toMatchObject({ ok: true, data: { keys: [{ status: "valid" }] } });
    expect((await check({ ...owner, externalId: "app1@example.com" })).status).not.toBe(200);
    expect((await check(owner, oldInput, { "x-kitshn-no-ask": "invalid" })).status).toBe(400);
    store.putValue(db, { cardId: "vault", key: "LIMIT", value: "invalid", encrypted: false });
    expect(await (await check()).json()).toMatchObject({ ok: true, data: { keys: [{ status: "invalid" }] } });
    store.putMeta(db, "signed_out_at", "1");
    expect((await check()).status).toBe(401);
    store.putMeta(db, "signed_out_at", "0");
    store.deleteWire(db, "other");
    store.deleteWire(db, "changed");
    store.putWire(db, wire("owner", { endsAt: now + 1 }));
    expect((await check()).status).toBe(200);
    expect((await check()).status).toBe(200);
    graphWake.mark("beforeExpiry");
    expect((await check()).status).toBe(200);
    graphWake.mark("repeatBeforeExpiry");
    expect(costs.repeatBeforeExpiry).toMatchObject({ rowsWritten: 0 });
    expect(costs.repeatBeforeExpiry!.rowsRead).toBeLessThan(42);
    now++;
    expect((await check()).status).not.toBe(200);
    // An expired Wire may already be waiting for a retry. Only repair an alarm beyond it.
    armed = now + 30_000;
    start();
    await settle();
    expect(armed).toBe(now + 30_000);
    armed = now + DAY;
    start();
    await settle();
    expect(armed).toBeLessThanOrEqual(now);
    // The check of an update: the start of a version, the look at the map that an owner takes, and each further try.
    store.putWire(db, wire("owner"));
    const mapped = start();
    await settle();
    mapped.mark("startOnly");
    await mapped.app.fetch(
      new Request("https://kit.example.com/api/state", {
        headers: { [CALLER_HEADER]: JSON.stringify(owner) },
      }),
    );
    mapped.mark("mapAfterStart");
    const updated = start();
    await settle();
    updated.mark("start");
    expect(await updated.app.updateCheck()).toMatchObject({ connected: 1, reached: 1, alarm: true });
    updated.mark("firstCheck");
    await updated.app.updateCheck();
    updated.mark("nextCheck");
    return costs;
  } finally {
    clock.mockRestore();
    for (const key of [
      "storage",
      "getWebSockets",
      "getWebSocketAutoResponseTimestamp",
      "setWebSocketAutoResponse",
      "getTags",
      "waitUntil",
      "blockConcurrencyWhile",
    ])
      Reflect.deleteProperty(state, key);
  }
}

it("publishes the seeds of two objects at the same time", async () => {
  const objects = ["one", "two"].map((name) => namespace.getByName(crypto.randomUUID() + name));
  const pending = await Promise.all(
    objects.map((object, i) =>
      runInDurableObject(object, async (_, state) => {
        const sql = state.storage.sql;
        store.putMember(sql, {
          id: "owner",
          kind: "leaf",
          verifier: "person",
          externalId: `owner${i}@example.com`,
          body: {},
        });
        store.putWire(sql, wire("owner"));
        await publishSeed(state);
        return sql.exec("SELECT host, state FROM public_pages").toArray();
      }),
    ),
  );
  expect(pending).toEqual([[], []]);
});

it("rolls back failed retention and backs off across unrelated alarms", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), async (app, state) => {
    app.offlineZones = true;
    const sql = state.storage.sql;
    sql.exec(
      "INSERT INTO jobs(id,kind,caller,state,created_at) VALUES('finished','session','owner','succeeded',0)",
    );
    store.addChange(sql, { at: 0, member: "owner", summary: "audit", patch: [], undoes: null });
    store.putMeta(sql, "history_retention_due", "0");
    sql.exec(
      "CREATE TRIGGER fail_retention BEFORE DELETE ON changes BEGIN SELECT RAISE(ABORT,'retry later'); END",
    );
    const now = Date.now();
    await app.alarm();
    sql.exec("DROP TRIGGER fail_retention");
    const due = store.nextRetention(sql, now);
    expect(due).toBeGreaterThanOrEqual(now + DAY / 4);
    await app.alarm();
    expect(store.getJob(sql, "finished")).not.toBeNull();
    expect(store.nextRetention(sql, now)).toBe(due);
    expect(state.storage.transactionSync(() => store.pruneHistory(sql, due))).toEqual({
      jobs: 1,
      changes: 1,
    });
  }));

it("runs due retention in the alarm, preserves a live Pass and skips a second sweep", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), async (app, state) => {
    app.offlineZones = true;
    const sql = state.storage.sql;
    store.putMember(sql, {
      id: "owner",
      kind: "leaf",
      verifier: "person",
      externalId: owner.externalId,
      body: {},
    });
    store.putCard(sql, card("host", { capabilities: { place: { kind: "machine" } } }));
    sql.exec(
      "INSERT INTO jobs(id,kind,caller,state,created_at) VALUES('finished','session','owner','succeeded',0),('held','session','owner','succeeded',0),('never-started','exec.run','owner','queued',?1),('running','exec.run','owner','running',?1),('waits','exec.run','owner','queued',?1+?2)",
      Date.now() - 1.5 * DAY,
      DAY,
    );
    sql.exec(
      "INSERT INTO passes VALUES('p','held','host','owner','op','key','{}','hash','{}',?,NULL)",
      Date.now() + DAY,
    );
    const id = store.addChange(sql, { at: 0, member: "owner", summary: "audit", patch: [], undoes: null });
    expect(projectionImpact(sql, String(id))).toEqual({
      sites: new Set(),
      previouslyLive: new Set(),
      grants: false,
      schedules: false,
    });
    expect(projectionImpact(sql, null)).toBeNull();
    store.putMeta(sql, "history_retention_due", "0");
    const before = Date.now();
    await app.alarm();
    expect(projectionImpact(sql, String(id))).toBeNull();
    expect(store.getJob(sql, "finished")).toBeNull();
    expect(store.getJob(sql, "held")).not.toBeNull();
    expect(["never-started", "running", "waits"].map((job) => store.getJob(sql, job)?.state)).toEqual([
      "lost",
      "running",
      "queued",
    ]);
    const due = store.nextRetention(sql, Date.now());
    expect(due).toBeGreaterThanOrEqual(before + DAY);
    sql.exec("DELETE FROM passes");
    await app.alarm();
    expect(store.nextRetention(sql, Date.now())).toBe(due);
    expect(store.getJob(sql, "held")).not.toBeNull();
  }));

it("only accepts audiences for this host, including adopted Access apps with a path", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (app, state) => {
    for (const [key, aud] of [
      ["app:card:APP.Example.com/protected", "yes"],
      ["app:card:other.example.com/app.example.com", "wrong-host"],
      ["policy:card:app.example.com", "policy"],
      ["app::app.example.com", "missing-card"],
    ] as const)
      state.storage.sql.exec(
        "INSERT INTO cf_objects(kind,key,applied) VALUES('cf-access',?,?)",
        key,
        JSON.stringify({ aud }),
      );
    expect(app.contentAudiences("app.example.com")).toEqual({ login: ["yes"], passkey: [] });
  }));

it("keeps an aged five-machine installation under the daily SQLite budget", async () => {
  const run = (n: number) => {
    // The object writes its first deadlines when it starts, so its clock must run before that. It starts at noon, which
    // keeps the simulated refreshes and uploads on one UTC day.
    vi.spyOn(Date, "now").mockReturnValue(Math.floor(Date.now() / DAY) * DAY + DAY / 2);
    return runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) => measure(state, n));
  };
  const baseline = await run(5000);
  const costs = await run(10000);
  console.log("SQL costs", JSON.stringify({ baseline, costs }));
  for (const key of [
    "wake",
    "coldWake",
    "warmLease",
    "coldLease",
    "coldContent",
    "content",
    "publicFile",
    "publicSite",
    "contentAuth",
    "map",
    "history",
    "noop100",
    "stateRead",
  ])
    expect(costs[key]!.rowsRead, key).toBeLessThanOrEqual(baseline[key]!.rowsRead);
  for (const key of ["warmLease", "coldLease"]) {
    expect(costs[key]!.rowsRead).toBeLessThanOrEqual(4);
    expect(costs[key]!.rowsWritten).toBe(0);
  }
  // Going back must stay possible on a day with little of the limit left, so the check adds little to the map.
  expect(costs.firstCheck!.rowsRead).toBeLessThanOrEqual(costs.mapAfterStart!.rowsRead + 50);
  expect(costs.firstCheck!.rowsRead).toBeLessThanOrEqual(baseline.firstCheck!.rowsRead);
  expect(costs.firstCheck!.rowsWritten).toBe(0);
  expect(costs.nextCheck!.rowsWritten).toBe(0);
  for (const key of ["inspect", "inspectMissing"]) expect(costs[key]!.rowsRead, key).toBeLessThan(20);
  expect(costs.publicFile).toEqual(costs.content);
  expect(costs.publicSite!.rowsRead).toBeLessThanOrEqual(costs.content!.rowsRead + 4);
  expect(costs.contentAuth).toEqual(costs.separateAuth);
  expect(costs.contentAuth!.rowsRead).toBeLessThanOrEqual(4);
  expect(costs.matchingAuth!.rowsRead).toBeLessThanOrEqual(10);
  expect(costs.libraryAuth!.rowsRead).toBeLessThanOrEqual(1);
  for (const key of ["publicSite", "publicFile", "contentAuth", "libraryAuth"])
    expect(costs[key]!.rowsWritten).toBe(0);
  expect(costs.wake!.rowsWritten).toBe(0);
  expect(costs.coldWake!.rowsWritten).toBe(0);
  expect(costs.coldContent!.rowsRead).toBeLessThanOrEqual(5);
  expect(costs.snapshotContent!.rowsRead).toBeLessThanOrEqual(6);
  for (const key of ["coldSessionHealth", "coldLinkAudit"])
    expect(costs[key]!.rowsRead).toBeLessThanOrEqual(2);
  const refreshes = (machines * DAY) / POLICY_REFRESH_MS;
  const ticks = DAY / IDLE_USAGE_MS;
  const idle = (metric: "rowsRead" | "rowsWritten") =>
    refreshes * (costs.coldWake![metric] + costs.coldLease![metric]) +
    ticks *
      (costs.alarmFirst![metric] +
        machines * (costs.reconcilePolicy![metric] + costs.reconcileAck![metric])) +
    costs.retention![metric] +
    (metric === "rowsWritten" ? ticks : 0); // One setAlarm per tick.
  console.log(
    "Idle SQL",
    JSON.stringify({ rowsRead: idle("rowsRead"), rowsWritten: idle("rowsWritten"), ticks }),
  );
  // 21 Dec 2026. Use the individual counts (their sum exceeds the rounded HTTP estimate).
  // Keep the older test's extra edits and reads too. The obsolete tab is a separate incident below.
  const http = {
    upload: 5300,
    pending: 1700,
    mine: 1400,
    map: 1300,
    askRead: 800,
    devices: 500,
    inspect: 480,
    ask: 360,
    access: 340,
    checks: 500,
    history: 100,
    stateRead: 100,
    noop100: 10,
    write: 100,
  };
  const hostCalls = 22_000;
  const messages = 19_500;
  const alarms = 340;
  expect(costs.coldWake!.rowsRead).toBeLessThanOrEqual(7);
  expect(idle("rowsRead")).toBeLessThan(90_000);
  expect(idle("rowsWritten")).toBeLessThan(600);
  const calls = {
    ...http,
    coldWake: 25_000,
    coldLease: refreshes,
    fullPolicy: 200,
    coldSessionHealth: messages - refreshes - 200,
    firstUses: 1,
    coldContent: 500,
    content: 10_500,
    publicSite: 10_000,
    contentAuth: hostCalls - 21_000,
    alarmFirst: 96, // include a usage tick every 15 minutes
    alarm: alarms - 96,
    retention: 4,
  };
  const daily = (metric: "rowsRead" | "rowsWritten") =>
    Object.entries(calls).reduce((sum, [key, count]) => sum + costs[key]![metric] * count, 0);
  const workerRequests = Object.values(http).reduce((a, b) => a + b, 0) + 99 * http.noop100 + hostCalls;
  const day: Required<Omit<UsageTotals, "r2Bytes" | "accessSeats">> = {
    sqlRowsRead: daily("rowsRead"),
    // Reserve an alarm write per wake, even when an existing alarm wins.
    sqlRowsWritten: daily("rowsWritten") + calls.coldWake,
    workerRequests,
    doRequests: workerRequests + alarms + Math.ceil(messages / 20),
    doGbSeconds: 480, // observed account duration. workerd does not report billed active time.
  };
  const staleTab = 62_000;
  // Even if each legacy request wakes the object and misses, it must fit the daily row allowance.
  expect(day.sqlRowsRead + staleTab * (costs.coldWake!.rowsRead + costs.oldCheck!.rowsRead)).toBeLessThan(
    USAGE_QUOTAS.find((q) => q.key === "sqlRowsRead")!.limit,
  );
  console.log(
    "Daily budget",
    JSON.stringify({
      day,
      staleTab: {
        requests: staleTab,
        allMissReads: costs.oldCheck!.rowsRead * staleTab,
        repeatReads: costs.repeatCheck!.rowsRead,
        writes: costs.oldCheck!.rowsWritten * staleTab,
      },
    }),
  );
  for (const { key, limit, daily } of USAGE_QUOTAS) {
    if (daily && key !== "r2Bytes" && key !== "accessSeats")
      expect(day[key], key).toBeLessThanOrEqual(limit / 2);
  }
}, 60000);

it("reads nothing more for guests in a change that ends no share, and two rows by key in one that does", async () => {
  await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, { storage }) => {
    const { sql } = storage;
    seed(sql, 1);
    const change = (edit: (writer: Writer) => void) => {
      loadGraph(sql);
      const meter = trackSql(sql);
      storage.transactionSync(() => {
        const writer = new Writer(meter.sql);
        edit(writer);
        commit(meter.sql, writer, "owner" as MemberId, "test", Date.now(), null);
      });
      return meter.cost().rowsRead;
    };
    const rename = (name: string) =>
      change((writer) => writer.cardRow("app0", { ...store.getCard(sql, "app0")!, name }));
    // The second of each kind: after the seed, the first change reads the whole map.
    rename("The first change");
    const before = rename("Without guests");
    const end = (id: string) => {
      expect(store.getWire(sql, id)).not.toBeNull();
      return change((writer) => writer.wire(id, null));
    };
    const endedBefore = end("app2");
    const guests = Array.from({ length: 20 }, (_each, i) => "guest" + i);
    for (const id of guests) {
      const externalId = id + "@example.com";
      store.putMember(sql, { id, kind: "leaf", verifier: "person", externalId, body: { guest: true } });
      store.putWire(sql, wire(id, { who: id, targetKind: "card", targetId: "app0", level: "view" }));
    }
    // A change loads the tables that it changed: at most three rows for the Member and the Wire of each guest.
    const loaded = 3 * guests.length;
    expect(rename("With guests") - before).toBeLessThanOrEqual(loaded + 5);
    expect(end("app1") - endedBefore).toBeLessThanOrEqual(loaded + 10);
    end("guest0");
    expect(store.getMember(sql, "guest0")).toBeNull();
    expect(store.getMember(sql, "guest1")).not.toBeNull();
  });
});

it("reads only the pages that a request approved to know which requests stay, however many Sites are live", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, { storage }) => {
    const { sql } = storage;
    migrateV3(storage, "activate-identity");
    const plans: Record<string, string> = {
      approved: JSON.stringify({ page: true, combinedId: "r1" }),
      "no page": JSON.stringify({ combinedId: "r2" }),
      "no request": JSON.stringify({ page: true }),
      unreadable: "{",
    };
    for (let i = 0; i < 40; i++) plans[`site${i}`] = "{}";
    for (const [id, plan] of Object.entries(plans)) {
      store.putCard(sql, card(id));
      for (const current of [1, 0])
        sql.exec(
          "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES(?,?,'owner',?,'{}','confirmed',?,?)",
          id + current,
          id,
          `call${current}`,
          current,
          current ? plan : plan.replace("r1", "old"),
        );
    }
    const meter = trackSql(sql);
    expect(keptRequests(meter.sql)).toEqual(["r1"]);
    expect(meter.cost().rowsRead).toBeLessThanOrEqual(5);
  }));

it("uses partial indexes for service recovery, placements, active History and Ask deduplication", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) => {
    const db = state.storage.sql;
    const plan = (query: string) =>
      db
        .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + query)
        .toArray()
        .map((row) => row.detail);
    for (const listing of [
      "site_releases WHERE caller='owner' AND card_id='site1'",
      "site_releases INDEXED BY site_visible WHERE caller='owner'",
    ])
      expect(
        plan(
          `SELECT revision FROM ${listing} AND (current=1 OR state IN ('staging','activating')) AND state!='confirmed' AND json_extract(plan,'$.cancelled') IS NULL ORDER BY revision DESC LIMIT 50`,
        ).join(" "),
      ).toContain("site_visible");
    const queries = {
      cf_retry: "SELECT retry_at FROM cf_objects WHERE retry_at IS NOT NULL ORDER BY retry_at LIMIT 1",
      asks_release:
        "SELECT id FROM asks WHERE caller='owner' AND shape='release.deploy' AND json_extract(spec,'$.releaseRequest')='ref' ORDER BY created_at DESC LIMIT 1",
      asks_app:
        "SELECT * FROM asks WHERE json_extract(spec,'$.app')='1:app' ORDER BY created_at DESC LIMIT 1",
      // The other approvals that a change of an audience carries over (ask-keep.ts).
      asks_state_expires:
        "SELECT * FROM asks WHERE state='approved' AND expires_at>1 AND id<>'a' AND shape IN ('release.deploy','card.move')",
      asks_run: "SELECT id FROM asks WHERE json_extract(spec,'$.repoRun.runId')='1'",
      run_restarts_due: "SELECT * FROM run_restarts WHERE due IS NOT NULL ORDER BY due LIMIT 1",
      jobs_running_service: "SELECT id FROM jobs WHERE " + RUNNING_SERVICE,
      jobs_placement:
        "SELECT id FROM jobs WHERE " +
        PLACEMENT_JOBS +
        " AND card_id IN (SELECT value FROM json_each('[]')) ORDER BY card_id,COALESCE(ended_at,created_at),rowid",
      jobs_active:
        "SELECT * FROM jobs WHERE state IN ('queued','running') ORDER BY created_at DESC,id DESC LIMIT 100",
      changes_answers: "SELECT summary FROM changes WHERE summary GLOB 'ask.answer *'",
      site_visible:
        "SELECT revision FROM site_releases WHERE (current=1 OR state IN ('staging','activating')) AND (current=1 OR NOT json_valid(plan) OR json_extract(plan,'$.cancelled') IS NULL)",
    };
    const after = Object.fromEntries(Object.entries(queries).map(([key, query]) => [key, plan(query)]));
    for (const [name, details] of Object.entries(after)) expect(details.join(" ")).toContain(name);
    for (const index of [
      "jobs_running_service",
      "jobs_placement",
      "jobs_active",
      "jobs_card_created",
      "changes_answers",
    ])
      db.exec("DROP INDEX " + index);
    const before = {
      ...queries,
      jobs_placement:
        "SELECT id,card_id,place_id,kind,state FROM jobs WHERE " +
        PLACEMENT_JOBS +
        " ORDER BY COALESCE(ended_at,created_at),rowid",
      changes_answers: "SELECT summary FROM changes WHERE summary LIKE 'ask.answer %'",
      site_visible:
        "SELECT current,state,CASE WHEN json_valid(plan) THEN json_extract(plan,'$.placeId') END AS place FROM site_releases WHERE card_id='site1' AND (current=1 OR state='activating') AND (current=1 OR NOT json_valid(plan) OR json_extract(plan,'$.cancelled') IS NULL)",
    };
    for (const [key, query] of Object.entries(before)) console.log(key, plan(query), after[key]);
  }));

it("the daily copy reads each row of the map at most once, and writes one", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, { storage: { sql } }) => {
    seed(sql, 5_000);
    const meter = trackSql(sql);
    const files = new Map<string, number>();
    const bucket = {
      put: async (key: string, body: ReadableStream) =>
        files.set(key, (await new Response(body).arrayBuffer()).byteLength),
      list: async () => ({
        objects: [...files].map(([key, size]) => ({ key, size })),
        truncated: false,
      }),
      delete: async () => {},
    } as unknown as R2Bucket;
    const copies = new Copies({
      sql: () => meter.sql,
      bucket: () => bucket,
      masterKey: () => "recovery-key-with-at-least-32-characters",
      origin: () => ({ address: "home.example.com", account: "account" }),
      left: () => {},
      background: () => {},
      record: () => {},
      tellOwners: () => {},
      live: () => null,
      wake: () => {},
    });
    const cost = async (now: number) => {
      const before = meter.cost();
      await copies.daily(now);
      const { rowsRead, rowsWritten } = meter.cost();
      return { read: rowsRead - before.rowsRead, written: rowsWritten - before.rowsWritten };
    };
    // The first one also adds the row that every later one changes.
    await cost(Date.now());
    const map = Object.keys(copiedRows(sql)).reduce(
      (sum, table) => sum + Number(sql.exec(`SELECT count(*) AS n FROM "${table}"`).one()["n"]),
      0,
    );
    store.putLayout(sql, "map", { zoom: 2 });
    const busy = await cost(Date.now() + DAY);
    const quiet = await cost(Date.now() + 2 * DAY);
    const [, size] = [...files][1]!;
    expect(sql.exec("SELECT count(*) AS n FROM cards").one()["n"]).toBeGreaterThanOrEqual(137);
    expect(busy.written).toBe(1);
    expect(quiet.written).toBe(0);
    // 961 rows cost 994 reads: SQLite also counts one for each table and each kind of entry without a row.
    const kinds = Object.keys(KV_FATES).length;
    for (const { read } of [busy, quiet]) expect(read).toBeLessThanOrEqual(map + kinds + 12);
    expect(size).toBeLessThan(62_000);
  }));
