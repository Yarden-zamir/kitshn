import { startsOlder } from "./older-start.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  ACCESS_WINDOW_MS,
  CONTENT_MFA_MS,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  LEASE_MS,
  type WireRequirement,
  type CardId,
  type MemberId,
} from "@kitshn/core/client";
import { LOGIN_PASSKEY_PATH } from "@kitshn/core/active-site";
import { Schema } from "effect";
import { WorkerMessage } from "../../daemon/src/v3/protocol.ts";
import { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { changeIdentity } from "./change-identity.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import {
  markCapabilityDesired,
  pendingCapabilitySync,
  putCard,
  putMember,
  putMeta,
  putCfObject,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge, EDGE_SITE } from "../src/v3/kernel/connect.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { beginProjectionDrain, currentProjection } from "../src/v3/kernel/external-projection.ts";
import { resolveActiveSite, resolveContent, SIGNED_OUT_KEY } from "../src/v3/kernel/content.ts";
import { block } from "../src/v3/kernel/visitors.ts";
import { MachineAccess } from "../src/v3/kernel/machine-access.ts";
import { policyMap } from "../src/v3/sharing/map.ts";
import { planDesired, appKey, freshPasskeyPolicy, PUBLIC_OP_KEY } from "../src/v3/reconcile/plan.ts";

const db = () => (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
const host = "site.example.com";
const id = "site" as CardId;
const place = "box" as CardId;
const email = "ana@example.com";
const policy = { extendedWrites: true, supported: () => true, authorize: () => true };
const wire = {
  id: "w",
  who: "ana",
  targetKind: "card",
  targetId: id,
  level: "use",
  ops: null,
  endsAt: null,
  requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: null }],
} as const;
const { requirements: _, ...plainScope } = wire;
const plainWire = { ...plainScope, asks: null, needsPasskey: false };
function seed(storage: DurableObjectStorage) {
  const { sql } = storage;
  migrateV3(storage);
  putMember(sql, { id: "ana", kind: "leaf", verifier: "person", externalId: email, body: {} });
  putCard(sql, card(place, { capabilities: { place: { kind: "machine", ingress: "tunnel" } } }));
  putCard(
    sql,
    card(id, { capabilities: { workload: { driver: "site", hostname: host }, data: { state: true } } }),
  );
  putCard(
    sql,
    card("app", {
      placeId: place,
      capabilities: { workload: { driver: "site", hostname: "app.example.com" } },
    }),
  );
  return loadGraph(sql);
}
it("rechecks resumed and refresh sockets after the fence", async () => {
  startsOlder();
  await runInDurableObject(db(), async (_, { storage }) => {
    const graph = seed(storage);
    const { sql } = storage;
    const now = Date.now();
    let attachment = { phase: "v3", placeId: place, protocol: "4.8.0", plugins: [], version: "dev" };
    const sent: WorkerMessage[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => attachment,
      serializeAttachment: (a: typeof attachment) => (attachment = a),
      send: (text: string) => sent.push(Schema.decodeUnknownSync(WorkerMessage)(JSON.parse(text))),
    } as unknown as WebSocket;
    const bridge = () =>
      new ConnectBridge(
        { storage, getWebSockets: () => [socket] } as unknown as DurableObjectState,
        { hosts: [], release: "local", teamDomain: "example.com" },
        () => {},
      );
    markCapabilityDesired(sql, place, "place", 1);
    const pendingPlace = () => pendingCapabilitySync(sql).filter((row) => row.cardId === place);
    const beforeDrain = bridge();
    await beforeDrain.pushGrants(graph, now);
    const old = sent[0]!;
    if (old.type !== "grants") throw Error("missing legacy lease");
    sent.length = 0;
    beginProjectionDrain(sql, now - LEASE_MS - 5001, true);
    await beforeDrain.message(
      socket,
      JSON.stringify({ type: "policy-applied", revision: old.policy!.revision }),
      () => graph,
    );
    expect(pendingPlace()).toHaveLength(1);
    migrateV3(storage, "activate-identity");
    changeIdentity(
      storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: [
          { ...wire, targetId: "app" },
          { ...wire, id: "short", level: "view", targetId: "app", requirements: [], endsAt: now + 5000 },
        ],
      },
      policy,
    );
    for (const protocol of ["", "4.3.0", "4.6.0", "4.7.99", "5.0.0"]) {
      attachment = { ...attachment, protocol };
      const resumed = bridge();
      await resumed.pushGrants(graph, now);
      await resumed.message(socket, JSON.stringify({ type: "policy-refresh" }), () => graph);
      expect(resumed.connected(place)).toBe(false);
      expect(sent).toEqual([]);
    }
    attachment = { ...attachment, protocol: "4.8.0" };
    const active = bridge();
    const message = (body: object) => active.message(socket, JSON.stringify(body), () => loadGraph(sql));
    await message({ type: "policy-refresh" });
    expect(sent).toHaveLength(1);
    const first = sent[0]!;
    if (first.type !== "grants") throw Error("missing lease");
    expect(first.policy?.identityProjection).toBe(true);
    expect(first.tables.find((t) => t.cardId === "app")).toMatchObject({
      siteRoute: true,
      rows: [{ level: "view", needsPasskey: false }],
    });
    expect(first.policy?.transitions[0]?.value.tables.find((t) => t.cardId === "app")?.rows).toEqual([]);
    const ack = (revision: number) => message({ type: "policy-applied", revision });
    markCapabilityDesired(sql, place, "place", 1);
    await ack(first.policy!.revision);
    expect(pendingPlace()).toHaveLength(1);
    await message({ type: "policy-refresh" });
    const next = sent.at(-1)!;
    if (next.type !== "grants") throw Error("missing renewed lease");
    await ack(first.policy!.revision);
    expect(pendingPlace()).toHaveLength(1);
    changeIdentity(
      storage,
      {
        revision: identitySnapshot(sql).revision,
        trust: { defaultAgeMs: CONTENT_MFA_MS, providers: [] },
      },
      policy,
    );
    await ack(next.policy!.revision);
    expect(pendingPlace()).toHaveLength(1);
    await message({ type: "policy-refresh" });
    const latest = sent.at(-1)!;
    if (latest.type !== "grants") throw Error("missing current lease");
    await ack(latest.policy!.revision);
    expect(pendingPlace()).toEqual([]);
  });
});
const asks = (memberId: string) =>
  ({ kind: "approval", memberId: memberId as MemberId, self: true }) as const;
const verifies = wire.requirements[0];
it.each([
  ["no approval", { requirements: [] }, true],
  ["one approver, in the older form", { asks: "ana", needsPasskey: false }, false],
  ["one approver", { requirements: [asks("ana")] }, false],
  ["several approvers", { requirements: [asks("ana"), asks("jo")] }, false],
  ["several approvers and a passkey", { requirements: [verifies, asks("ana"), asks("jo")] }, false],
])("opens /public/op for a share of everyone with %s: %#", async (_name, conditions, open) => {
  await runInDurableObject(db(), async (_, { storage }) => {
    seed(storage);
    const { sql } = storage;
    putMember(sql, { id: "jo", kind: "leaf", verifier: "person", externalId: "jo@example.com", body: {} });
    putWire(sql, {
      ...plainWire,
      id: "admin",
      targetKind: "room",
      targetId: KITSHN_ROOM_ID,
      level: "control",
    });
    migrateV3(storage, "activate-identity");
    // A share from before combined approvals keeps its form.
    if ("asks" in conditions) putWire(sql, { ...plainWire, who: "everyone", ...conditions });
    else {
      const { revision } = identitySnapshot(sql);
      changeIdentity(
        storage,
        { revision, wires: [{ ...plainScope, who: "everyone", ...conditions }] } as never,
        policy,
      );
    }
    const now = Date.now();
    const { objects } = planDesired({
      graph: loadGraph(sql),
      projection: currentProjection(sql),
      exposures: [],
      now,
      edgeScript: "edge",
      serviceTokenId: () => null,
      pauseMode: "off",
      teamName: null,
      accessApps: [],
      tunnels: new Map(),
      adminHost: "kit.example.com",
    });
    expect(objects.some(({ key }) => key === PUBLIC_OP_KEY)).toBe(open);
    // What the map gets: Health reads there whether somebody is asked (`visitors_ask`).
    const shown = policyMap(identitySnapshot(sql), "ana" as MemberId, now).visible.wires;
    expect(shown.find((each) => each.id === "w")!.asks === null).toBe(open);
  });
});
it("keeps kernel discovery separate from Access and rechecks actual and hypothetical site levels", async () => {
  await runInDurableObject(db(), async (_, { storage }) => {
    const graph = seed(storage);
    const { sql } = storage;
    migrateV3(storage, "activate-identity");
    const now = Date.now();
    const iat = Math.floor(now / 1000) - 30;
    const token = "e30." + btoa(JSON.stringify({ aud: "aud" })) + ".x";
    const login = { email, issuedAt: iat, expiresAt: iat + 300, token, passkey: true };
    const view = (proofs?: MachineAccess) => resolveActiveSite(sql, host, { login, now, proofs });
    const read = () => resolveContent(sql, { kind: "host", hostname: host, pathname: "/" }, { login, now });
    const plan = () =>
      planDesired({
        graph,
        projection: currentProjection(sql),
        exposures: [{ cardId: id, hostname: host, zoneId: "z", target: { kind: "r2" } }],
        now,
        edgeScript: "edge",
        serviceTokenId: () => null,
        pauseMode: "off",
        teamName: null,
        accessApps: [],
        tunnels: new Map(),
      });
    const snapshot = changeIdentity(
      storage,
      { revision: identitySnapshot(sql).revision, wires: [wire] },
      policy,
    );
    expect(view()).toMatchObject({ kind: "site", caller: { level: null, passkeyLevel: null } });
    expect(read()).toMatchObject({ kind: "private", passkeyLogin: false });
    expect(JSON.stringify(plan().objects)).not.toContain(email);
    expect(JSON.stringify(freshPasskeyPolicy(graph, now, currentProjection(sql)))).toContain(email);
    changeIdentity(
      storage,
      { revision: snapshot.revision, trust: { defaultAgeMs: CONTENT_MFA_MS, providers: [] } },
      policy,
    );
    expect(view()).toMatchObject({ caller: { level: null, passkeyLevel: "use", passkey: false } });
    expect(read()).toEqual({ kind: "private", unprovenLogin: true });
    expect(
      plan()
        .objects.filter((o) => o.kind === "access_app")
        .map((o) => o.body.session_duration),
    ).toEqual(["24h", "24h"]);
    const domain = host + LOGIN_PASSKEY_PATH;
    const role = "login-passkey-people-passkey";
    const app = {
      kind: "access_app",
      key: appKey(id, domain),
      error: null,
      retryAt: null,
      desired: { domain, policyKeys: [id + ":" + role] },
      applied: {
        id: "a",
        aud: "aud",
        revoke: false,
        body: { domain, policies: [{ id: "p", precedence: 1 }] },
      },
    };
    putCfObject(sql, app);
    const updated_at = new Date(now - 60000).toISOString();
    for (const session_duration of ["48h", "24h"]) {
      const proofs = new MachineAccess(
        sql,
        async () => [
          {
            domain,
            id: "a",
            aud: "aud",
            updated_at,
            name: "kitshn " + domain,
            session_duration,
            policies: [
              {
                id: "p",
                name: "kitshn site " + role,
                updated_at,
                decision: "allow",
                mfa_config: {
                  session_duration: "24h",
                  mfa_disabled: false,
                  allowed_authenticators: ["security_key"],
                },
              },
            ],
          },
        ],
        () => {},
      );
      expect(view(proofs)).toMatchObject({ caller: { level: null } });
      await proofs.pending;
      expect(view(proofs)).toMatchObject({ caller: { level: session_duration === "24h" ? "use" : null } });
    }
    putMeta(sql, SIGNED_OUT_KEY, String(now));
    expect(view()).toMatchObject({ caller: { signedIn: false, level: null } });
  });
});

it("closes a Site for a blocked visitor with combined approvals on too", async () => {
  await runInDurableObject(db(), async (_, { storage }) => {
    seed(storage);
    const { sql } = storage;
    putMember(sql, { id: KERNEL_SETS.signedIn.id, kind: "set", body: { name: KERNEL_SETS.signedIn.name } });
    putWire(sql, { ...plainWire, id: "anyone", who: KERNEL_SETS.signedIn.id });
    migrateV3(storage, "activate-identity");
    expect(currentProjection(sql)).toBeDefined();
    const now = Date.now();
    const iat = Math.floor(now / 1000) - 30;
    const token = "e30." + btoa(JSON.stringify({ aud: "aud" })) + ".x";
    const as = (email: string) => {
      const viewer = {
        login: { email, issuedAt: iat, expiresAt: iat + 300, token, passkey: false },
        now,
      };
      const site = resolveActiveSite(sql, host, viewer);
      if (site.kind !== "site") throw new Error(site.kind);
      const page = resolveContent(sql, { kind: "host", hostname: host, pathname: "/" }, viewer);
      return { id: site.caller.principalId!, level: site.caller.level, page: page.kind };
    };
    const [eve, fred] = ["eve@elsewhere.example", "fred@elsewhere.example"] as const;
    const before = as(eve);
    expect(before).toMatchObject({ level: "use" });
    expect(before.page).not.toBe("private");
    block(sql, id, before.id, now);
    expect(as(eve)).toEqual({ id: before.id, level: null, page: "private" });
    expect(as(fred)).toMatchObject({ level: "use", page: before.page });
  });
});

it("requires a complete unprotected Wire for a named door", async () => {
  await runInDurableObject(db(), async (_, ctx) => {
    const { storage } = ctx;
    seed(storage);
    const { sql } = storage;
    migrateV3(storage, "activate-identity");
    const now = Date.now();
    const targetId = "port" as CardId;
    const ana = "ana" as MemberId;
    putCard(sql, card(targetId, { placeId: place, capabilities: { workload: { driver: "port" } } }));
    const bridge = new ConnectBridge(ctx, { hosts: [], release: "local" }, () => {});
    const door = () =>
      bridge.call(place, {
        op: "ports.open_door",
        cardId: targetId,
        caller: { leafId: ana, externalId: email, verifier: "person" },
        input: {},
      });
    const port = { ...wire, targetId };
    const required = [{ targetKind: "card", targetId, level: "use", op: "ports.open_door" }] as const;
    const blocked = changeIdentity(
      storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: [
          { ...port, id: "view", level: "view", requirements: [] },
          {
            ...port,
            requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: CONTENT_MFA_MS }],
          },
        ],
      },
      policy,
    );
    expect(currentProjection(sql)?.permits(ana, required, now)).toBe(false);
    await expect(door()).rejects.toThrow("a share that needs a passkey does not count");
    changeIdentity(
      storage,
      {
        revision: blocked.revision,
        wires: [{ ...port, requirements: [] }],
      },
      policy,
    );
    expect(currentProjection(sql)?.permits(ana, required, now)).toBe(true);
    await expect(door()).rejects.toThrow("not connected");
  });
});

// Regression: with identity on, the site sent a person with a passkey login to sign in with a passkey, forever.
it.each([
  ["with visitor data", true],
  ["without a feature of its own", false],
])(
  "opens a passkey site %s on the first visit, and never redirects an unproven login",
  async (_name, data) => {
    await runInDurableObject(db(), async (_, ctx) => {
      const { storage } = ctx;
      const { sql } = storage;
      seed(storage);
      if (!data) putCard(sql, card(id, { capabilities: { workload: { driver: "site", hostname: host } } }));
      putWire(sql, { ...plainWire, needsPasskey: true });
      migrateV3(storage, "activate-identity");
      const domain = host + LOGIN_PASSKEY_PATH;
      const role = "login-passkey-people-passkey";
      const updated_at = new Date(Date.now() - ACCESS_WINDOW_MS).toISOString();
      putCfObject(sql, {
        kind: "access_app",
        key: appKey(id, domain),
        error: null,
        retryAt: null,
        desired: { domain, policyKeys: [id + ":" + role] },
        applied: {
          id: "a",
          aud: "aud",
          revoke: false,
          body: { domain, policies: [{ id: "p", precedence: 1 }] },
        },
      });
      let reads = 0;
      const app = {
        domain,
        id: "a",
        aud: "aud",
        updated_at,
        name: "kitshn " + domain,
        session_duration: "24h",
        policies: [
          {
            id: "p",
            name: "kitshn site " + role,
            updated_at,
            decision: "allow",
            mfa_config: {
              session_duration: "24h",
              mfa_disabled: false,
              allowed_authenticators: ["security_key"],
            },
          },
        ],
      };
      class Observed extends ProductionKitshnV3 {
        protected override createCloudflare() {
          return { client: { listAccessApps: async () => (reads++, [app]) } } as unknown as ReturnType<
            ProductionKitshnV3["createCloudflare"]
          >;
        }
      }
      const map = new Observed(ctx, env as unknown as V3Env);
      const token = "e30." + btoa(JSON.stringify({ aud: "aud" })) + ".x";
      const login = (issuedAt: number) => ({
        email,
        issuedAt,
        expiresAt: issuedAt + 86_400,
        token,
        passkey: true,
      });
      const open = (at: number) =>
        map.content({ kind: "host", hostname: host, pathname: "/" }, login(Math.floor(at / 1000)));
      expect(await open(Date.now())).toMatchObject({ kind: "objects", public: false });
      expect(await map.activeSite(host, login(Math.floor(Date.now() / 1000)))).toMatchObject(
        data ? { caller: { passkey: true, level: "use" } } : { kind: "none" },
      );
      // Older than the current rules of the app: a further redirect would bring the same login back.
      expect(await open(Date.parse(updated_at) - 1000)).toEqual({ kind: "private", unprovenLogin: true });
      const before = reads;
      for (let i = 0; i < 5; i++) await open(Date.parse(updated_at) - 1000);
      expect(reads - before).toBeLessThanOrEqual(2);
      // The same for a Site on a machine, which passes the login on (`/connect/site`).
      putCard(
        sql,
        card(place, {
          capabilities: {
            place: {
              machine: { clientId: "box.access", key: { kind: "public", publicKey: "k", fingerprint: "f" } },
            },
          },
        }),
      );
      putCard(
        sql,
        card(id, {
          placeId: place,
          capabilities: { workload: { driver: "site", hostname: host }, data: { state: true } },
        }),
      );
      // Another object, so no earlier observation of the application helps.
      const cold = new Observed(ctx, env as unknown as V3Env);
      const passed = (hostname: string) =>
        cold.machineSite("box.access", id, hostname, login(Math.floor(Date.now() / 1000)));
      expect(await passed(host)).toMatchObject({ caller: { passkey: true, level: "use" } });
      expect(await passed("other.example.com")).toMatchObject({ caller: { signedIn: false } });
    });
  },
);

it("opens a Site to a machine only through a share that asks for nothing", async () => {
  await runInDurableObject(db(), async (_, { storage }) => {
    seed(storage);
    const { sql } = storage;
    putMember(sql, { id: "jo", kind: "leaf", verifier: "person", externalId: "jo@example.com", body: {} });
    putMember(sql, { id: "box", kind: "leaf", verifier: "place", externalId: place, body: {} });
    const machine = { clientId: "box.access", key: { kind: "public", publicKey: "x", fingerprint: "f" } };
    putCard(sql, card(place, { capabilities: { place: { kind: "machine", ingress: "tunnel", machine } } }));
    putCfObject(sql, {
      kind: "worker_route",
      key: host,
      desired: null,
      applied: {
        id: "r",
        aud: "",
        revoke: false,
        body: { pattern: host + "/*", script: "kitshn", zoneId: "z" },
      },
      error: null,
      retryAt: null,
    });
    putCfObject(sql, {
      kind: "dns",
      key: host,
      desired: null,
      applied: { id: "d", aud: "", revoke: false, body: { proxied: true, zoneId: "z" } },
      error: null,
      retryAt: null,
    });
    const now = Date.now();
    beginProjectionDrain(sql, now - LEASE_MS - 5001, true);
    migrateV3(storage, "activate-identity");
    const peers = async () => {
      let attachment = { phase: "v3", placeId: place, protocol: "4.8.0", plugins: [], version: "dev" };
      const sent: WorkerMessage[] = [];
      const socket = {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => attachment,
        serializeAttachment: (a: typeof attachment) => (attachment = a),
        send: (text: string) => sent.push(Schema.decodeUnknownSync(WorkerMessage)(JSON.parse(text))),
      } as unknown as WebSocket;
      const bridge = new ConnectBridge(
        { storage, getWebSockets: () => [socket] } as unknown as DurableObjectState,
        { hosts: [], release: "local", teamDomain: "example.com", zone: "example.com", edgeScript: "kitshn" },
        () => {},
      );
      await bridge.message(socket, JSON.stringify({ type: "policy-refresh" }), () => loadGraph(sql));
      const [grants] = sent;
      if (grants?.type !== "grants") throw Error("missing lease");
      return grants.policy!.peers.filter(({ cardId }) => cardId === id);
    };
    const share = (requirements: readonly WireRequirement[], more: object = {}) =>
      changeIdentity(
        storage,
        {
          revision: identitySnapshot(sql).revision,
          wires: [{ ...wire, who: "box" as MemberId, requirements, ...more } as never],
        },
        policy,
      );
    const viewer = { login: null, service: "box.access", now };
    const opens = () => ({
      level: (resolveActiveSite(sql, host, viewer) as { caller: { level: string | null } }).caller.level,
      page: resolveContent(sql, { kind: "host", hostname: host, pathname: "/" }, viewer).kind !== "private",
    });

    share([]);
    expect(await peers()).toMatchObject([{ cardId: id, machineId: EDGE_SITE, address: host, level: "use" }]);
    expect(opens()).toEqual({ level: "use", page: true });
    const limits: [readonly WireRequirement[], object?][] = [
      [[{ kind: "approval", memberId: "ana" as MemberId, self: false }]],
      [
        [
          { kind: "approval", memberId: "ana" as MemberId, self: false },
          { kind: "approval", memberId: "jo" as MemberId, self: false },
        ],
      ],
      [[], { ops: ["site.rows_list"] }],
      [[], { endsAt: now - 1 }],
    ];
    for (const [requirements, more] of limits) {
      share(requirements, more);
      expect(await peers(), JSON.stringify([requirements, more])).toEqual([]);
      expect(opens()).toEqual({ level: null, page: false });
    }
  });
});
