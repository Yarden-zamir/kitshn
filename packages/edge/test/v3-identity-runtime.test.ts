import { generateKeyPairSync, sign } from "node:crypto";
import { fingerprint } from "../src/v3/identity/enrollment.ts";
// The Worker loads this module at the first passkey. Loaded here, its time does not count for one test.
import "../src/v3/identity/browser-ceremony.ts";
import { saveRecipe } from "../src/v3/kernel/recipes.ts";
import { Refused, Sessions } from "../src/v3/identity/session.ts";
import { unattendedGraph } from "../src/v3/kernel/unattended.ts";
import { generateVapidJwk, type PushTarget } from "../src/v3/kernel/push.ts";
import { VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import {
  COMBINED_LIMIT,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  type AskId,
  type RequestView,
} from "@kitshn/core";
import type { HistoryAskItem, HistoryItem, HistoryResponse } from "@kitshn/core/history";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { samples } from "../../core/src/op-samples.ts";
import { contracts } from "../scripts/operations.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { opensToStrangers, SAYS } from "./stranger-site.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import {
  addMemberEdge,
  deleteWire,
  removeMemberEdge,
  getAsk,
  getCard,
  getRoom,
  getJob,
  putJob,
  putCard,
  putMember,
  putMeta,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { card } from "../src/v3/db/testkit.ts";
import { changeIdentity, identitySnapshot } from "../src/v3/db/identity-store.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";
import type { RuntimePolicy } from "../src/v3/identity/runtime.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";

const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
};
const origin = "https://" + settings.KITSHN_HOST;
const input = { roomId: "garden", name: "Orchard" };
const verification = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
const approval = { kind: "approval", memberId: "owner", self: true };
const second = { kind: "approval", memberId: "jo", self: true };
const owner = {
  id: "admin",
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  level: "control",
  who: "owner",
  ops: null,
  endsAt: null,
  asks: null,
  needsPasskey: false,
} as const;

async function fixture(state: DurableObjectState) {
  stubAccessCerts();
  migrateV3(state.storage, "activate-identity");
  const sql = state.storage.sql;
  beginProjectionDrain(sql, 0, true);
  for (const id of ["owner", "sam", "jo"])
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
  putCard(sql, card("app"));
  putWire(sql, owner);
  sql.exec("CREATE TABLE staged(payload TEXT)");
  const flags = {
    enabled: true,
    fail: false,
    writes: true,
    confirmed: true,
    outage: false,
  };
  const runtime: RuntimePolicy = {
    enabled: () => flags.enabled,
    stage(change) {
      sql.exec("INSERT INTO staged VALUES(?)", JSON.stringify(change));
      if (flags.fail) throw Error("outbox unavailable");
      return undefined;
    },
    sharing: {
      extendedWrites: () => flags.writes,
      changed(before, after, member) {
        sql.exec("INSERT INTO staged VALUES(?)", JSON.stringify([member, before.revision, after.revision]));
        if (flags.fail) throw Error("audit unavailable");
        return undefined;
      },
    },
  };
  const pushes: { endpoint: string; message: object }[] = [];
  class Integrated extends ProductionKitshnV3 {
    protected override sendPush(target: PushTarget, message: object) {
      pushes.push({ endpoint: target.endpoint, message });
      return Promise.resolve("delivered" as const);
    }
    protected override identityActivation() {
      return {
        installation: "home",
        passkeyPolicyPossible: () => flags.confirmed,
        passkeyPolicyConfirmed: () => {
          if (flags.outage) throw Error("inconclusive");
          return flags.confirmed;
        },
        preparePolicy: async () => {
          if (flags.outage) throw new Refused({ reason: "provider-unreachable" });
        },
        runtime,
      };
    }
  }
  let map = new Integrated(state, settings);
  const bindings = { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  /** `at`: when Cloudflare signed the person in. Two logins of one moment share that sign-in. */
  async function login(id: string, browser = false, minutes = 5, at = Date.now()) {
    const email = id + "@example.com";
    const issuedAt = Math.floor(at / 1000);
    const token = await accessToken("admin", { email }, { issuedAt, expiresAt: issuedAt + minutes * 60 });
    const proof = await accessToken("step", { email });
    const headers: Record<string, string> = browser ? { origin } : {};
    async function post(
      path: string,
      body: unknown = {},
      extra: Record<string, string> = {},
      withLogin = true,
    ) {
      const url = origin + (path.startsWith("/") ? path : "/api/identity/" + path);
      return worker.fetch(
        new Request(url, {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": path.startsWith("/op/passkey/") ? proof : token,
            ...(withLogin ? headers : {}),
            ...extra,
          },
        }),
        bindings,
      );
    }
    const r = await post("capabilities", { version: 1 });
    expect(r.status).toBe(200);
    if (browser) headers.cookie = r.headers.get("set-cookie")!.split(";")[0]!;
    else headers["Kitshn-Login"] = (await r.json<{ handle: string }>()).handle;
    const op = (name: string, body: unknown, parent?: string, request = "first") =>
      post("/op/" + name, body, {
        "Kitshn-Identity": "1",
        "x-kitshn-request-id": request,
        ...(parent ? { "x-kitshn-request-parent": parent } : {}),
      });
    const inbox = async (opened?: string) =>
      (await (await post("inbox", { opened })).json<{ requests: RequestView[] }>()).requests;
    async function action(requestId: string, action: "approve" | "deny" | "verify") {
      const view = (await inbox(requestId)).find((v) => v.id === requestId)!;
      const row = view.rows.find((r) => r.actions.includes(action))!;
      return { requestId, rowId: row.id, nonce: row.nonce!, action };
    }
    const legacy = (path: string, body: unknown) => post(path, body, {}, false);
    const state = (marked = true) =>
      worker.fetch(
        new Request(origin + "/api/state", {
          headers: {
            "cf-access-jwt-assertion": token,
            ...(browser && { cookie: headers.cookie! }),
            ...(marked && { "Kitshn-Identity": "1" }),
          },
        }),
        bindings,
      );
    async function listen() {
      const { cookie, ...login } = headers;
      const reply = await worker.fetch(
        new Request(origin + "/api/identity/events", {
          headers: {
            upgrade: "websocket",
            "cf-access-jwt-assertion": token,
            ...login,
            ...(cookie ? { cookie } : {}),
          },
        }),
        bindings,
      );
      const socket = reply.webSocket!;
      socket.accept();
      return socket;
    }
    /** `GET /api/history`, as the map reads it. */
    const historyText = async (query = "") => {
      const { cookie } = headers;
      const request = new Request(origin + "/api/history" + query, {
        headers: { "cf-access-jwt-assertion": token, ...(cookie ? { cookie } : {}) },
      });
      return (await worker.fetch(request, bindings)).text();
    };
    const history = async (query?: string) => JSON.parse(await historyText(query)) as HistoryResponse;
    return { post, op, inbox, action, legacy, state, listen, history, historyText };
  }
  const admin = await login("owner");
  const snapshot = async () =>
    (await admin.post("sharing/snapshot")).json<{ revision: string; extendedWrites: boolean }>();
  async function grant(requirements: unknown[], who = "sam") {
    const proposal = {
      viewer: "owner",
      revision: (await snapshot()).revision,
      requestId: crypto.randomUUID(),
      wires: [
        {
          id: crypto.randomUUID(),
          targetKind: "room",
          targetId: "garden",
          level: "control",
          who,
          ops: null,
          endsAt: null,
          requirements,
        },
      ],
    };
    const review = await admin.post("sharing/review", proposal);
    expect(review.status).toBe(200);
    const body = await review.json();
    expect(await (await admin.post("sharing/commit", body)).json()).toEqual({ state: "committed" });
    return { body, requestId: proposal.requestId };
  }
  return {
    bindings,
    storage: state.storage,
    pushes,
    sql,
    map,
    admin,
    login,
    grant,
    snapshot,
    flags,
    room: () => getRoom(sql, "garden")!.name,
    restart: () => {
      map = new Integrated(state, settings);
    },
  };
}
function scenario(name: string, test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  it(name, () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) =>
      test(await fixture(state)),
    ),
  );
}

scenario(
  "map env checks use the signed viewer and never borrow a conditional grant",
  async ({ storage, sql, login, grant }) => {
    const sam = await login("sam", true);
    putCard(sql, card("web", { roomId: "garden", capabilities: { workload: { driver: "compose" } } }));
    saveRecipe(storage, "42", "example/web", {
      at: Date.now(),
      source: { commit: "batch", sha256: "a".repeat(64) },
      inputs: {
        zone: "example.com",
        zones: ["example.com"],
        repo: { owner: "example", name: "web", slug: "web" },
      },
      apps: { web: { env: { HIDDEN: { kind: "secret" } } } },
      cards: { web: "web" },
    });
    await grant([verification]);
    const checks = () => sam.post("/api/stores/checks", { cardIds: ["web"] }, { "Kitshn-Identity": "1" });
    const gated = await checks();
    expect(gated.status).toBe(200);
    expect(await gated.json()).toEqual([]);
    await grant([]);
    const allowed = await checks();
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject([{ cardId: "web", keys: [{ key: "HIDDEN" }] }]);
    // An unmarked client holds the same plain grant, and an unenforceable share closes its partial view again.
    expect(await (await sam.legacy("/api/stores/checks", { cardIds: ["web"] })).json()).toMatchObject([
      { cardId: "web" },
    ]);
    await grant([second, approval]);
    expect((await sam.legacy("/api/stores/checks", { cardIds: ["web"] })).status).toBe(403);
  },
);
scenario(
  "signed map, access and sharing reads agree on partial sources across revocation",
  async ({ sql, login, grant, admin, flags }) => {
    const sam = await login("sam", true);
    putCard(
      sql,
      card("orchard", {
        roomId: "garden",
        capabilities: { values_meta: { keys: { PRIVATE_KEY_NAME: {} } } },
      }),
    );
    putMember(sql, { id: "team", kind: "set", body: {} });
    addMemberEdge(sql, "team", "sam");
    addMemberEdge(sql, "team", "jo");
    putWire(sql, {
      ...owner,
      id: "shared",
      who: "team",
      level: "view",
      targetKind: "card",
      targetId: "orchard",
    });
    putWire(sql, { ...owner, id: "private-grant", who: "jo", targetKind: "card", targetId: "orchard" });
    await grant([approval, verification]);
    const read = async () => {
      const state = await sam.state();
      expect(state.status).toBe(200);
      expect(state.headers.get("cache-control")).toBe("no-store");
      const map = await state.json<{ wires: { id: string }[] }>();
      const snapshot = await (await sam.post("sharing/snapshot")).json<{ wires: { id: string }[] }>();
      const summary = await (await sam.op("state.read", { _passive: true })).json();
      const access = await (await sam.op("state.access", { _passive: true, cardId: "orchard" })).json();
      for (const value of [map, snapshot, summary, access])
        expect(JSON.stringify(value)).not.toMatch(
          /PRIVATE_KEY_NAME|private-grant|"jo"|jo@example|"admin":true/,
        );
      expect(snapshot.wires.map((w) => w.id)).toEqual(map.wires.map((w) => w.id));
      expect(snapshot).toMatchObject({ extendedWrites: true, manageTrust: false });
      expect(summary).toMatchObject({
        ok: true,
        data: {
          admin: false,
          cards: [{ id: "orchard" }],
          rooms: expect.arrayContaining([expect.objectContaining({ id: "garden" })]),
        },
      });
      expect(access).toMatchObject({
        ok: true,
        data: {
          kind: "card",
          partial: true,
          directWiresComplete: false,
          site: null,
          inheritedWires: [{ requirements: expect.arrayContaining([approval, verification]) }],
        },
      });
      return { map, summary, access };
    };
    const before = await read();
    expect(before.map.wires).toHaveLength(2);
    expect(before.access).toMatchObject({
      data: { wires: [{ id: "shared" }], grants: [{ leafId: "sam" }, { leafId: "sam" }] },
    });
    expect(
      await (await admin.op("state.access", { _passive: true, cardId: "orchard" })).json(),
    ).toMatchObject({
      data: {
        partial: false,
        directWiresComplete: true,
        wires: expect.arrayContaining([expect.objectContaining({ id: "private-grant" })]),
      },
    });
    removeMemberEdge(sql, "team", "sam");
    const after = await read();
    expect(after.map.wires).toHaveLength(1);
    expect(JSON.stringify(after)).not.toContain('"shared"');
    for (const cardId of ["app", "missing"])
      expect(await (await sam.op("state.access", { _passive: true, cardId })).json()).toMatchObject({
        data: { kind: "unavailable", partial: true },
      });
    expect((await sam.state(false)).status).toBe(200);
    await grant([second, approval]);
    expect((await sam.state(false)).status).toBe(403);
    expect(
      (await sam.op("state.access", { _passive: true, cardId: "orchard", roomId: "garden" })).status,
    ).toBe(403);
    expect((await sam.op("state.access", { cardId: "orchard" })).status).toBe(403);
    expect((await sam.op("state.read", { viewer: "owner" })).status).toBe(403);
    const old = await sam.legacy("/op/state.read", {});
    expect(old.status).toBe(403);
    // The command line gets a new login by itself then.
    expect(old.headers.get("Kitshn-Identity")).toBe("on");
    expect(await old.json()).toMatchObject({
      error: {
        message: "Your login is from before combined approvals. Run kitshn login, or reload the page.",
      },
    });
    flags.enabled = false;
    expect((await sam.state()).status).toBe(403);
    expect((await sam.op("state.read", {})).status).toBe(403);
    expect((await sam.legacy("/op/state.read", {})).headers.get("Kitshn-Identity")).toBeNull();
  },
);

scenario("a review says what a share allows when only combined approvals can check it", async (f) => {
  const effects = async (requirements: unknown[]) =>
    ((await f.grant(requirements)).body as { effects: string[] }).effects.filter((effect) =>
      effect.includes("without asking anyone"),
    );
  expect(await effects([approval])).toEqual([]);
  expect(await effects([approval, verification])).toEqual([]);
  expect(await effects([second, approval])).toEqual([
    expect.stringMatching(
      /^With these requirements, kitshn refuses this without asking anyone: the live logs of a Worker/,
    ),
  ]);
});

scenario("a review says once who gets what, with the names of the approvers", async (f) => {
  // A new member has a UUID, so an id alone says nothing to a person.
  const body = { name: "Alice" };
  putMember(f.sql, { kind: "leaf", id: "jo", verifier: "person", externalId: "jo@example.com", body });
  const line = async (requirements: unknown[]) =>
    ((await f.grant(requirements)).body as { effects: string[] }).effects.find((e) =>
      e.startsWith("sam gets "),
    );
  expect(await line([approval])).toBe("sam gets control on Room Garden · without an end · Approval by owner");
  expect(await line([second, approval])).toBe(
    "sam gets control on Room Garden · without an end · Approval by Alice + Approval by owner",
  );
});

scenario("a share with two approvals shares and removes a share, as its review says", async (f) => {
  putWire(f.sql, { ...owner, id: "second", who: "jo" });
  const { body } = await f.grant([second, approval]);
  expect((body as { effects: string[] }).effects).toContainEqual(
    expect.stringMatching(
      /^With these requirements, kitshn refuses this without asking anyone: the live logs of a Worker/,
    ),
  );
  putMember(f.sql, { kind: "leaf", id: "kim", verifier: "person", externalId: "kim@example.com", body: {} });
  // A share names only people whom sam sees. Of the two approvers, the map shows sam only the first.
  for (const asks of ["owner", "kim"])
    putWire(f.sql, { ...owner, id: "ask-" + asks, who: "sam", targetKind: "card", targetId: "app", asks });
  const [sam, jo] = [await f.login("sam"), await f.login("jo")];
  const wire = {
    id: crypto.randomUUID(),
    targetKind: "room",
    targetId: "garden",
    who: "kim",
    level: "use",
    ops: null,
    endsAt: null,
    requirements: [second, approval],
  };
  const mine = (body as { proposal: { wires: { id: string }[] } }).proposal.wires[0]!.id;
  const held = (id: string) => f.sql.exec("SELECT 1 FROM wires WHERE id=?", id).toArray().length;
  for (const [edit, after] of [
    [wire, 1],
    // The map shows sam their own share, and not the one of kim.
    [{ id: mine, delete: true }, 0],
  ] as const) {
    const proposal = {
      viewer: "sam",
      revision: (await (await sam.post("sharing/snapshot")).json<{ revision: string }>()).revision,
      requestId: crypto.randomUUID(),
      wires: [edit],
    };
    const review = await (await sam.post("sharing/review", proposal)).json();
    const commit = async () =>
      (await sam.post("sharing/commit", review)).json<{ state: string; parent: string }>();
    const { state, parent } = await commit();
    expect(state).toBe("pending");
    for (const person of [f.admin, jo]) {
      expect(held(edit.id)).toBe(1 - after);
      expect(
        (await person.post("respond", { response: await person.action(parent, "approve") })).status,
      ).toBe(200);
    }
    expect(await commit()).toEqual({ state: "committed" });
    expect(held(edit.id)).toBe(after);
  }
});

scenario("a limited owner may still change the default verification time", async (f) => {
  const browser = await f.login("jo", true);
  // Any enrolled browser passkey lets an owner plan this change. Nothing signs with it here.
  f.sql.exec(
    "INSERT INTO verification_keys SELECT 'key',member,authority,'browser',?,0,0 FROM auth_sessions WHERE member='jo' LIMIT 1",
    JSON.stringify({ id: "key", publicKey: "key" }),
  );
  const change = async (requirements: unknown[]) => {
    const id = crypto.randomUUID();
    const scope = { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", ops: null, endsAt: null };
    const edit = async (wires: unknown[]) => {
      const proposal = {
        viewer: "owner",
        revision: (await f.snapshot()).revision,
        requestId: crypto.randomUUID(),
        wires,
      };
      const review = await f.admin.post("sharing/review", proposal);
      expect(review.status).toBe(200);
      const commit = await f.admin.post("sharing/commit", await review.json());
      expect(await commit.json()).toEqual({ state: "committed" });
    };
    await edit([{ ...scope, id, who: "jo", requirements }]);
    const { status } = await browser.post("sharing/review", {
      viewer: "jo",
      revision: (await f.snapshot()).revision,
      requestId: crypto.randomUUID(),
      trust: { defaultAgeMs: 3_600_000, providers: [] },
    });
    await edit([{ id, delete: true }]);
    return status;
  };
  const recent = { kind: "verification", methods: ["browser-webauthn"], maxAgeMs: 60_000 };
  expect(await change([recent])).toBe(200);
  expect(await change([approval, recent])).toBe(409);
});

scenario("a review of the default says when it limits the shares that follow it", async (f) => {
  const browser = await f.login("owner", true);
  const { revision } = await f.snapshot();
  const effects = async (defaultAgeMs: number) => {
    const trust = { defaultAgeMs, providers: [] };
    const proposal = { viewer: "owner", revision, requestId: crypto.randomUUID(), trust };
    const review = await browser.post("sharing/review", proposal);
    expect(review.status).toBe(200);
    return (await review.json<{ effects: string[] }>()).effects;
  };
  expect(await effects(3_600_000)).not.toContainEqual(expect.stringContaining(COMBINED_LIMIT));
  expect(await effects(60_000)).toContainEqual(expect.stringContaining(COMBINED_LIMIT));
});

scenario(
  "direct control never discloses inherited grants or expands someone else's set",
  async ({ sql, login, grant }) => {
    const sam = await login("sam");
    await grant([]);
    putMember(sql, { id: "team", kind: "set", body: {} });
    addMemberEdge(sql, "team", "jo");
    putWire(sql, { ...owner, id: "mine", who: "sam", targetKind: "card", targetId: "app" });
    putWire(sql, { ...owner, id: "team-wire", who: "team", targetKind: "card", targetId: "app" });
    putWire(sql, { ...owner, id: "guarded", who: "sam", needsPasskey: true, ops: ["state.read"] });
    const access = await (await sam.op("state.access", { _passive: true, cardId: "app" })).json();
    const summary = await (await sam.op("state.read", {})).json();
    const snapshot = await (await sam.post("sharing/snapshot")).json();
    const map = await (await sam.state()).json();
    for (const result of [access, summary, snapshot, map]) {
      expect(JSON.stringify(result)).not.toMatch(/"jo"|jo@example|"owner"|"admin":true/);
      expect(JSON.stringify(result)).toContain("team-wire");
    }
    expect(access).toMatchObject({
      data: {
        partial: true,
        directWiresComplete: true,
        canInvite: true,
        canRemove: true,
        grants: [{ wireId: "mine" }, { wireId: "guarded" }],
      },
    });
    expect(snapshot).toMatchObject({ manageTrust: false, extendedWrites: true });
  },
);

scenario(
  "activated Site access reports projected routes separately from kernel grants",
  async ({ sql, grant, admin }) => {
    putCard(
      sql,
      card("orchard", {
        roomId: "garden",
        capabilities: {
          workload: { driver: "site", file: "orchard" },
          data: { queries: { items: { sql: "SELECT 1", level: "view" } } },
        },
      }),
    );
    await grant([verification]);
    putWire(sql, {
      ...owner,
      id: "legacy",
      who: "jo",
      targetKind: "card",
      targetId: "orchard",
      needsPasskey: true,
    });
    const result = await (await admin.op("state.access", { _passive: true, roomId: "garden" })).json();
    expect(result).toMatchObject({
      data: {
        kind: "room",
        partial: false,
        descendants: [
          {
            grants: expect.arrayContaining([
              expect.objectContaining({ leafId: "sam", requirements: [verification] }),
            ]),
            site: { public: false, passkeyLogin: ["jo"], queries: [{ name: "items", publicRead: false }] },
          },
        ],
      },
    });
    putWire(sql, {
      ...owner,
      id: "public",
      targetKind: "card",
      targetId: "orchard",
      who: "everyone",
      level: "view",
    });
    const summary = async () => (await admin.op("state.read", {})).json();
    expect(await summary()).toMatchObject({
      data: { cards: expect.arrayContaining([expect.objectContaining({ id: "orchard", publicView: true })]) },
    });
    putMeta(sql, "pause_mode", "lockdown");
    expect(await summary()).toMatchObject({
      data: {
        cards: expect.arrayContaining([expect.objectContaining({ id: "orchard", publicView: false })]),
      },
    });
    expect(
      await (await admin.op("state.access", { _passive: true, cardId: "orchard" })).json(),
    ).toMatchObject({ data: { canRemove: false, canInvite: false, site: { public: false } } });
  },
);

scenario(
  "signed HTTP binds answers, passkey, retry and lost reply to one command",
  async ({ login, grant, admin, room, sql, flags }) => {
    const sam = await login("sam");
    const other = await login("sam", true);
    const jo = await login("jo");
    await grant([approval, verification]);
    expect(await (await sam.op("state.read", {})).json()).toMatchObject({
      ok: true,
      data: { viewer: { memberId: "sam" } },
    });
    const run = (parent?: string) => sam.op("room.rename", input, parent);
    const first = await run();
    expect(first.status).toBe(202);
    const pending = await first.json<{ askId: string }>();
    expect(pending).toMatchObject({ identityRequest: true, ok: false });
    expect(pending).not.toHaveProperty("code");
    const id = pending.askId;
    expect(await jo.inbox(id)).toEqual([]);
    const response = await admin.action(id, "approve");
    expect((await jo.post("respond", { response })).status).toBe(409);
    expect(await (await admin.post("requirements", { response })).json()).toEqual({ requirements: [] });
    expect(await (await admin.post("respond", { response })).json()).toEqual({ accepted: true });
    expect((await admin.post("respond", { response })).status).toBe(409);
    // Any login of the same person verifies, here a browser for a request of the command line.
    const verify = { purpose: "access", response: await other.action(id, "verify") };
    expect((await jo.post("challenge", verify)).status).toBe(409);
    const { nonce } = await (await other.post("challenge", verify)).json<{ nonce: string }>();
    expect(await (await other.post("/op/passkey/identity/respond", { ...verify, nonce })).json()).toEqual({
      accepted: true,
    });
    expect(await sam.inbox(id)).toMatchObject([{ state: "ready" }]);
    expect(await (await other.op("room.rename", input, id)).json()).toEqual({
      ok: false,
      identityRequest: true,
      askId: id,
    });
    expect((await run(crypto.randomUUID())).ok).toBe(false);
    expect((await sam.op("room.rename", { ...input, name: "Wrong" }, id)).ok).toBe(false);
    flags.fail = true;
    expect((await run(id)).ok).toBe(false);
    expect(room()).toBe("Garden");
    flags.fail = false;
    const done = await (await run(id)).json<{ data: unknown }>();
    expect(done).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
    expect(room()).toBe("Orchard");
    // A lost reply: the same command answers with the same result.
    expect(await (await run(id)).json()).toEqual(done);
    expect(await (await sam.op("command.status", { requestId: "first" })).json()).toMatchObject({
      ok: true,
      data: { outcome: "confirmed", result: done.data },
    });
    expect((await jo.op("command.status", { requestId: "first" })).ok).toBe(false);
    expect(await sam.inbox(id)).toMatchObject([{ state: "consumed" }]);
    expect(await sam.inbox()).toEqual([]);
    expect(sql.exec("SELECT * FROM request_receipts").toArray()).toHaveLength(1);
  },
);

scenario(
  "sharing uses its own pending projection and login-scoped durable status",
  async ({ login, admin, sql, snapshot, flags }) => {
    putWire(sql, { ...owner, id: "read", who: "jo", ops: ["state.read"] });
    putWire(sql, { ...owner, id: "share", targetKind: "card", targetId: "app", who: "jo", asks: "owner" });
    const jo = await login("jo");
    const sam = await login("sam");
    expect(await (await sam.post("sharing/snapshot")).json()).toMatchObject({
      viewer: "sam",
      wires: [],
      manageTrust: false,
      extendedWrites: false,
    });
    flags.writes = false;
    expect((await snapshot()).extendedWrites).toBe(false);
    flags.writes = true;
    const requestId = crypto.randomUUID();
    const proposal = {
      viewer: "jo",
      revision: (await snapshot()).revision,
      requestId,
      wires: [
        {
          id: crypto.randomUUID(),
          targetKind: "card",
          targetId: "app",
          who: "sam",
          level: "use",
          endsAt: null,
          ops: null,
          requirements: [approval],
        },
      ],
    };
    const review = await (await jo.post("sharing/review", proposal)).json();
    const commit = async () =>
      (await jo.post("sharing/commit", review)).json<{ state: string; parent?: string }>();
    const pending = await commit();
    expect(pending.state).toBe("pending");
    const response = await admin.action(pending.parent!, "approve");
    expect(await (await admin.post("respond", { response })).json()).toEqual({ accepted: true });
    expect(await commit()).toEqual({ state: "committed" });
    expect(await commit()).toEqual({ state: "committed" });
    expect(await (await jo.post("sharing/status", { requestId })).json()).toEqual({ state: "committed" });
    expect(
      sql.exec("SELECT member,summary,patch FROM changes WHERE summary='sharing.update'").toArray(),
    ).toEqual([
      {
        member: "jo",
        summary: "sharing.update",
        patch: JSON.stringify([{ table: "wires", id: proposal.wires[0]!.id, before: null }]),
      },
    ]);
    expect(await (await (await login("jo")).post("sharing/status", { requestId })).json()).toEqual({
      state: "stale",
    });
    expect((await jo.post("sharing/status", { requestId, viewer: "jo" })).status).toBe(409);
  },
);

scenario(
  "absent opt-in, unsupported paths, stale revisions and changed membership fail closed",
  async ({ login, admin, room, snapshot, sql }) => {
    const sam = await login("sam");
    expect((await admin.post("/op/room.rename", input)).status).toBe(403);
    expect(
      (await admin.post("/op/room.rename", input, { "x-kitshn-request-parent": crypto.randomUUID() })).status,
    ).toBe(403);
    expect((await admin.op("state.read", {}, crypto.randomUUID())).status).toBe(403);
    expect((await admin.op("wire.set", {})).status).toBe(403);
    expect((await admin.op("room.rename", input, crypto.randomUUID())).ok).toBe(false);
    expect(room()).toBe("Garden");
    const proposal = {
      viewer: "owner",
      revision: (await snapshot()).revision,
      requestId: crypto.randomUUID(),
      wires: [{ id: "admin", delete: true }],
    };
    expect((await admin.post("sharing/review", proposal)).status).toBe(409);
    putWire(sql, { ...owner, id: "second", who: "jo" });
    expect((await admin.post("sharing/review", proposal)).status).toBe(409);
    sql.exec("UPDATE member_generations SET generation=hex(randomblob(16))");
    expect((await sam.post("inbox")).status).toBe(403);
    expect((await admin.op("room.rename", input)).status).toBe(403);
  },
);

scenario(
  "step-up must belong to the approving login before explicit approval",
  async ({ login, grant, sql, admin }) => {
    const sam = await login("sam");
    const browser = await login("owner", true);
    await grant([approval]);
    putWire(sql, { ...owner, needsPasskey: true });
    const first = await sam.op("room.rename", input);
    expect(first.status).toBe(202);
    const { askId } = await first.json<{ askId: string }>();
    const response = await browser.action(askId, "approve");
    const { requirements } = await (
      await browser.post("requirements", { response })
    ).json<{ requirements: { id: string }[] }>();
    expect(requirements).toMatchObject([{ methods: ["access-passkey", "trusted-device"], maxAgeMs: 600000 }]);
    expect((await browser.post("respond", { response })).status).toBe(409);
    const challenge = { response, requirement: requirements[0]!.id, purpose: "access" };
    const { nonce } = await (await browser.post("challenge", challenge)).json<{ nonce: string }>();
    expect(
      await (await browser.post("/op/passkey/identity/respond", { ...challenge, nonce })).json(),
    ).toEqual({ accepted: true });
    expect((await admin.post("respond", { response })).status).toBe(409);
    expect(await (await browser.post("respond", { response })).json()).toEqual({ accepted: true });
    expect((await sam.op("room.rename", input, askId)).status).toBe(200);
  },
);

scenario(
  "expiry closes the parent, erases expired sharing receipts and stages dismissal",
  async ({ login, grant, sql, map, room }) => {
    const sam = await login("sam");
    await grant([verification]);
    const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
    sql.exec("UPDATE request_parents SET expires_at=1,frozen=json_set(frozen,'$.expiresAt',1)");
    sql.exec("UPDATE sharing_receipts SET expires=1");
    await map.alarm();
    expect(sql.exec("SELECT closed FROM request_parents WHERE id=?", askId).one().closed).toBe("expired");
    expect(sql.exec("SELECT * FROM sharing_receipts").toArray()).toHaveLength(0);
    expect(sql.exec("SELECT payload FROM staged ORDER BY rowid DESC LIMIT 1").one().payload).toContain(
      '"dismiss":["',
    );
    expect((await sam.op("room.rename", input, askId)).ok).toBe(false);
    expect(room()).toBe("Garden");
  },
);

scenario(
  "metadata publication does not replay or project extended grants through the legacy graph",
  async ({ admin, grant }) => {
    await grant([verification]);
    expect(
      await (await admin.op("card.set_tags", { cardId: "app", tags: ["disabled"] })).json(),
    ).toMatchObject({
      ok: true,
    });
  },
);

scenario(
  "existing plain Asks remain unmarked and readable through verified dispatch",
  async ({ sql, login }) => {
    putWire(sql, { ...owner, id: "ask", who: "sam", targetId: "garden", asks: "owner" });
    const sam = await login("sam");
    const pending = await sam.op("room.rename", input);
    expect(pending.status).toBe(202);
    const result = await pending.json<{ askId: string }>();
    expect(result).not.toHaveProperty("identityRequest");
    expect((await sam.op("ask.read", { askId: result.askId })).status).toBe(200);
  },
);

scenario(
  "the same command of a later process finds its request, reads it and runs once",
  async ({ login, grant, admin, sql, room }) => {
    putWire(sql, { ...owner, id: "second", who: "jo" });
    await grant([second, approval]);
    const [sam, jo] = [await login("sam"), await login("jo")];
    // Each run of the command line has a request ID of its own.
    const rename = (request: string, repeats = false) =>
      sam.post("/op/room.rename", input, {
        "Kitshn-Identity": "1",
        "x-kitshn-request-id": request,
        ...(repeats ? { "x-kitshn-repeat": "1" } : {}),
      });
    const pending = await (await rename("one")).json<{ askId: string }>();
    expect(pending).toMatchObject({ ok: false, identityRequest: true });
    const { askId } = pending;
    const read = async () => (await (await sam.op("ask.read", { askId })).json<{ data: object }>()).data;
    expect(await (await rename("two")).json()).toMatchObject({ askId });
    expect(await read()).toMatchObject({ op: "room.rename", state: "pending", nextAction: { kind: "wait" } });
    for (const person of [admin, jo])
      expect((await person.post("respond", { response: await person.action(askId, "approve") })).status).toBe(
        200,
      );
    expect(await read()).toMatchObject({
      state: "approved",
      used: false,
      nextAction: { kind: "retryExact" },
    });
    expect(room()).toBe("Garden");
    expect((await rename("three", true)).status).toBe(200);
    expect(room()).toBe("Orchard");
    // The approvals are used, and a repeated call never asks everybody again by itself.
    expect(await (await rename("four", true)).json()).toMatchObject({ error: { code: "approval" } });
  },
);

scenario(
  "disabled rollout preserves legacy operations and refuses identity routes",
  async ({ admin, flags, room }) => {
    flags.enabled = false;
    const inbox = await admin.post("inbox");
    expect([inbox.status, inbox.headers.get("Kitshn-Identity")]).toEqual([404, "off"]);
    // The command line of somebody who signed in before goes on, without the request that it waited for.
    expect((await admin.op("room.rename", input, crypto.randomUUID())).status).toBe(403);
    expect(room()).toBe("Garden");
    expect((await admin.op("room.rename", input)).status).toBe(200);
    expect(room()).toBe("Orchard");
    expect(await (await admin.op("state.read", {})).json()).toMatchObject({ ok: true });
    expect((await admin.legacy("/op/room.rename", { ...input, name: "Garden" })).status).toBe(200);
  },
);

scenario(
  "a pending verification and the live methods do not survive policy drift",
  async ({ flags, admin, login, grant, sql, room }) => {
    await grant([verification]);
    const sam = await login("sam");
    const first = await sam.op("room.rename", input);
    expect(first.status).toBe(202);
    const { askId } = await first.json<{ askId: string }>();
    expect(await sam.inbox(askId)).toMatchObject([{ state: "pending", rows: [{ kind: "verification" }] }]);
    flags.confirmed = false;
    expect(await sam.inbox(askId)).toMatchObject([{ state: "stale" }]);
    expect((await sam.op("room.rename", input, askId)).ok).toBe(false);
    expect(room()).toBe("Garden");
    flags.confirmed = true;
    sql.exec(
      "INSERT INTO verification_keys SELECT 'key',member,authority,'browser','{}',0,0 FROM auth_sessions WHERE member='owner'",
    );
    const methods = async () =>
      (await (await admin.post("sharing/snapshot")).json<{ methods: { id: string }[] }>()).methods;
    expect(await methods()).toHaveLength(2);
    sql.exec("UPDATE verification_keys SET revoked=1");
    expect(await methods()).toHaveLength(1);
  },
);

scenario(
  "only eligible devices receive generic prompts, once per phase",
  async ({ sql, pushes, grant, login, admin }) => {
    const sam = await login("sam");
    await grant([approval, verification]);
    await registerDevices(sql);
    const run = () => sam.op("room.rename", input);
    const { askId } = await (await run()).json<{ askId: string }>();
    await run();
    const response = await admin.action(askId, "approve");
    expect(await (await admin.post("respond", { response })).json()).toEqual({ accepted: true });
    await sam.inbox(askId);
    await expect.poll(() => pushes.length).toBe(2);
    expect(pushes.map((p) => p.endpoint)).toEqual([
      "https://push.example.com/owner",
      "https://push.example.com/sam",
    ]);
    for (const { message } of pushes) {
      expect(message).toMatchObject({ path: "/ask/" + askId + "?request=1" });
      expect(JSON.stringify(message)).not.toMatch(/Orchard|owner|sam|nonce|garden/);
    }
  },
);

scenario(
  "the installation marks its map and approval documents while identity is on, also for a browser with an older copy",
  async ({ map, flags }) => {
    const html = { "content-type": "text/html; charset=utf-8", etag: '"old"' };
    const bindings = {
      ...settings,
      KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"],
      ASSETS: {
        fetch: async (request: Request) =>
          request.headers.get("if-none-match") === '"old"'
            ? new Response(null, { status: 304, headers: { etag: '"old"' } })
            : new Response("<html><head></head></html>", { headers: html }),
      } as unknown as Fetcher,
    };
    const page = (path: string, headers: Record<string, string> = {}) =>
      worker.fetch(new Request(origin + path, { headers }), bindings);
    const held = { "if-none-match": '"old"', "sec-fetch-dest": "document" };
    for (const path of ["/", "/ask/test"])
      for (const headers of [{}, held]) {
        const response = await page(path, headers);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("etag")).toBeNull();
        expect(await response.text()).toContain('name="kitshn-identity"');
      }
    // A script keeps its cached copy.
    expect((await page("/assets/app.js", { ...held, "sec-fetch-dest": "script" })).status).toBe(304);
    for (const path of ["/join/device", "/join/join.html"])
      expect(await (await page(path)).text()).not.toContain("kitshn-identity");
    flags.enabled = false;
    expect(await (await page("/")).text()).not.toContain("kitshn-identity");
    expect((await page("/", held)).status).toBe(304);
    // The page loads without the marker when the authority does not answer.
    flags.enabled = true;
    vi.spyOn(map, "identityUiEnabled").mockRejectedValue(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const unknown = await page("/");
    expect([unknown.status, (await unknown.text()).includes("kitshn-identity")]).toEqual([200, false]);
  },
);

scenario(
  "unattended jobs keep unconditional authority and never inherit an interactive grant",
  async ({ map, grant, sql }) => {
    await grant([approval, verification]);
    const graph = unattendedGraph(sql);
    expect([...graph.wires.values()].map((w) => w.id)).toEqual(["admin"]);
    await map.runActionSchedules(Date.now());
  },
);

scenario(
  "a service retries its approved command with a renewed Access assertion and no person login",
  async ({ sql, admin, storage, room, login }) => {
    putWire(sql, { ...owner, id: "jo", who: "jo" });
    const jo = await login("jo");
    for (const id of ["build", "other"])
      putMember(sql, { id, kind: "leaf", verifier: "token", externalId: id, body: {} });
    changeIdentity(
      storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: [
          {
            id: "build",
            targetKind: "room",
            targetId: "garden",
            level: "control",
            who: "build",
            ops: null,
            endsAt: null,
            requirements: [approval, second],
          } as never,
        ],
      },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
    const run = async (id: string, parent?: string, login = false) =>
      admin.post(
        "/op/room.rename",
        input,
        {
          "cf-access-jwt-assertion": await accessToken(
            "admin",
            { common_name: id },
            { expiresAt: Math.floor(Date.now() / 1000) + (parent ? 180 : 240) },
          ),
          "x-kitshn-request-id": "service",
          ...(parent ? { "x-kitshn-request-parent": parent } : {}),
        },
        login,
      );
    const pending = await run("build");
    expect(pending.status).toBe(202);
    const { askId } = await pending.json<{ askId: string }>();
    for (const who of [admin, jo]) {
      const response = await who.action(askId, "approve");
      expect(await (await who.post("respond", { response })).json()).toEqual({ accepted: true });
    }
    expect((await run("other", askId)).ok).toBe(false);
    expect((await run("build", askId, true)).ok).toBe(false);
    expect(room()).toBe("Garden");
    expect(await (await run("build", askId)).json()).toMatchObject({ ok: true });
    expect(room()).toBe("Orchard");
  },
);

scenario(
  "extended graphs still admit only a registered machine to the connection challenge",
  async ({ sql, grant, bindings }) => {
    putCard(
      sql,
      card("machine", {
        capabilities: {
          place: {
            kind: "machine",
            ingress: "tunnel",
            machine: { clientId: "machine.access", key: { kind: "waiting" } },
          },
        },
      }),
    );
    await grant([approval, verification]);
    const probe = async (claims: { common_name: string } | { email: string }) =>
      worker.fetch(
        new Request(origin + "/connect", {
          headers: { "cf-access-jwt-assertion": await accessToken("admin", claims) },
        }),
        bindings,
      );
    expect((await probe({ email: "owner@example.com" })).status).toBe(403);
    expect((await probe({ common_name: "unknown.access" })).status).toBe(403);
    expect((await probe({ common_name: "machine.access" })).status).toBe(426);
  },
);

scenario(
  "temporary access counts only used approvals, reviews one operation and recovers receipts",
  async ({ sql, admin, login, snapshot, flags }) => {
    const sam = await login("sam");
    const browser = await login("owner", true);
    const temporary = (action: string, body: object = {}) =>
      browser.post("temporary", { installation: "home", viewer: "owner", action, ...body });
    const list = async () =>
      (await temporary("list")).json<{
        revision: string;
        grants: { id: string }[];
        suggestions: { id: string; count: number; expiresAt: number }[];
      }>();
    const endsAt = Date.now() + 600000;
    const source = {
      ...owner,
      id: crypto.randomUUID(),
      who: "sam",
      targetKind: "card",
      targetId: "app",
      endsAt,
    };
    const { asks: _, needsPasskey: __, ...scope } = source;
    const edit = {
      viewer: "owner",
      revision: (await snapshot()).revision,
      requestId: crypto.randomUUID(),
      wires: [{ ...scope, requirements: [approval] }],
    };
    const review = await (await admin.post("sharing/review", edit)).json();
    expect(await (await admin.post("sharing/commit", review)).json()).toEqual({ state: "committed" });
    for (const tag of ["disabled", "archived"]) {
      const run = (parent?: string) => sam.op("card.set_tags", { cardId: "app", tags: [tag] }, parent, tag);
      const pending = await run();
      expect(pending.status).toBe(202);
      const { askId } = await pending.json<{ askId: string }>();
      expect((await admin.post("respond", { response: await admin.action(askId, "approve") })).status).toBe(
        200,
      );
      expect((await list()).suggestions).toEqual([]);
      expect((await run(askId)).status).toBe(200);
    }
    const { revision, suggestions, grants } = await list();
    expect(grants).toHaveLength(1);
    expect(suggestions).toEqual([
      {
        id: expect.any(String),
        label: "sam · card:app · control · card.set_tags",
        count: 2,
        expiresAt: endsAt,
      },
    ]);
    const requestId = crypto.randomUUID();
    const grant = { requestId, id: suggestions[0]!.id, revision, endsAt };
    expect((await temporary("review", { ...grant, endsAt: endsAt + 1 })).status).toBe(409);
    expect((await temporary("review", { ...grant, viewer: "sam" })).status).toBe(409);
    for (const [mode, reason] of [
      ["pause", "paused"],
      ["off", null],
    ] as const) {
      putMeta(sql, "pause_mode", mode);
      const body = await (await temporary("review", grant)).json<{ error?: { reason: string } }>();
      expect(body.error?.reason ?? null).toBe(reason);
    }
    expect((await temporary("review", { ...grant, requestId: source.id })).status).toBe(409);
    const { binding } = await (await temporary("review", grant)).json<{ binding: string }>();
    expect(binding).toBeTruthy();
    expect((await temporary("commit", { ...grant, binding: "wrong" })).status).toBe(409);
    expect((await temporary("commit", { ...grant, endsAt: endsAt - 1, binding })).status).toBe(409);
    flags.fail = true;
    expect((await temporary("commit", { ...grant, binding })).status).toBe(500);
    flags.fail = false;
    expect((await list()).grants).toHaveLength(1);
    expect(await (await temporary("commit", { ...grant, binding })).json()).toEqual({ state: "committed" });
    expect(await (await temporary("status", { requestId })).json()).toEqual({ state: "committed" });
    expect(await (await admin.post("sharing/status", { requestId })).json()).toEqual({ state: "stale" });
    const after = await list();
    expect(after.suggestions).toEqual([]);
    expect(after.grants).toHaveLength(2);
    expect((await sam.op("card.set_tags", { cardId: "app", tags: [] }, undefined, "blue")).status).toBe(200);
    expect(
      (await sam.op("card.set_data", { cardId: "app", name: "New" }, undefined, "different")).status,
    ).toBe(202);
    const revoke = {
      revision: (await list()).revision,
      id: requestId,
      requestId: crypto.randomUUID(),
      endsAt: null,
    };
    expect((await temporary("review", { ...revoke, id: owner.id })).status).toBe(409);
    expect((await temporary("review", { ...revoke, revision })).status).toBe(409);
    const removal = await (await temporary("review", revoke)).json<{ binding: string }>();
    expect(removal.binding).toBeTruthy();
    flags.writes = false;
    expect((await temporary("commit", { ...revoke, binding: removal.binding })).status).toBe(409);
    flags.writes = true;
    expect(await (await temporary("commit", { ...revoke, binding: removal.binding })).json()).toEqual({
      state: "committed",
    });
    expect((await list()).grants.map((w) => w.id)).toEqual([source.id]);
    expect(
      (await sam.op("card.set_tags", { cardId: "app", tags: ["archived", "disabled"] }, undefined, "black"))
        .status,
    ).toBe(202);
  },
);

scenario(
  "temporary revocation requires the original login and explicit retry after approval",
  async ({ admin, login, sql, snapshot }) => {
    putWire(sql, { ...owner, id: "read", who: "jo", ops: ["state.read"] });
    putWire(sql, { ...owner, id: "share", targetKind: "card", targetId: "app", who: "jo", asks: "owner" });
    const id = crypto.randomUUID();
    putWire(sql, {
      ...owner,
      id,
      targetKind: "card",
      targetId: "app",
      who: "sam",
      endsAt: Date.now() + 600000,
    });
    const jo = await login("jo");
    const second = await login("jo");
    const change = {
      viewer: "jo",
      installation: "home",
      id,
      revision: (await snapshot()).revision,
      requestId: crypto.randomUUID(),
      endsAt: null,
    };
    const { binding } = await (
      await jo.post("temporary", { ...change, action: "review" })
    ).json<{ binding: string }>();
    const commit = { ...change, binding, action: "commit" };
    const status = { viewer: "jo", installation: "home", action: "status", requestId: change.requestId };
    const pending = await (await jo.post("temporary", commit)).json<{ parent: string }>();
    expect(pending.parent).toBeTruthy();
    expect(await (await jo.post("temporary", status)).json()).toMatchObject({
      state: "pending",
      ready: false,
    });
    expect((await second.post("temporary", commit)).status).toBe(409);
    const response = await admin.action(pending.parent, "approve");
    expect((await admin.post("respond", { response })).status).toBe(200);
    expect(await (await jo.post("temporary", status)).json()).toMatchObject({
      state: "pending",
      ready: true,
    });
    expect(await (await second.post("temporary", status)).json()).toEqual({ state: "stale" });
    expect(await (await jo.post("temporary", commit)).json()).toEqual({ state: "committed" });
    expect(await (await jo.post("temporary", status)).json()).toEqual({ state: "committed" });
  },
);

scenario(
  "machine deliveries recheck unconditional authority on an extended graph",
  async ({ sql, map, grant, login, admin, flags }) => {
    putCard(
      sql,
      card("machine", {
        roomId: "garden",
        capabilities: {
          place: {
            kind: "machine",
            ingress: "tunnel",
            machine: {
              clientId: "machine.access",
              key: { kind: "public", publicKey: "test", fingerprint: "test" },
            },
          },
        },
      }),
    );
    putMember(sql, { id: "daemon", kind: "leaf", verifier: "place", externalId: "machine", body: {} });
    putWire(sql, { ...owner, id: "run", who: "sam", targetId: "garden" });
    const sam = await login("sam");
    const spec = {
      on: "site.submitted",
      where: { subject: "machine" },
      runOn: "machine",
      handler: { kind: "command", run: "process" },
      catchUp: true,
    };
    expect(await (await sam.legacy("/op/subscriptions.create", spec)).json()).toMatchObject({ ok: true });
    await grant([approval], "jo");
    const token = await accessToken("admin", { common_name: "machine.access" });
    // Only the version of a connected daemon says that it runs a command, and none connects here.
    vi.spyOn(map["bridge"]()!, "takesRuns").mockReturnValue(true);
    const call = (name: string, body = {}, assertion = token) =>
      admin.post("/op/" + name, body, { "cf-access-jwt-assertion": assertion }, false);
    expect((await call("subscriptions.create", spec)).status).toBe(403);
    // With the features off again, the machine keeps its events on the ordinary path.
    flags.enabled = false;
    expect(await (await call("deliveries.claim")).json()).toMatchObject({ data: { delivery: null } });
    flags.enabled = true;
    expect(
      (await call("deliveries.claim", {}, await accessToken("admin", { common_name: "other.access" })))
        .status,
    ).toBe(403);
    // Outside its own event path the machine keeps only the ordinary rights of its leaf.
    expect(await (await call("deliveries.list")).json()).toMatchObject({
      ok: true,
      data: { deliveries: [] },
    });
    expect((await call("deliveries.replay", { deliveryId: "old" })).ok).toBe(false);
    expect(
      await (
        await call("events.publish", {
          type: "place.wake",
          subject: "machine",
          id: "w1",
          data: { placeId: "machine", sleptMs: 10 },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    const event = {
      siteId: "machine",
      id: crypto.randomUUID(),
      time: Date.now(),
      collection: "orders",
      rowId: "one",
      cause: null,
    };
    expect(map.publishSiteSubmission(event)).toBe("ack");
    expect(map.publishSiteSubmission(event)).toBe("ack");
    const claimed = await (
      await call("deliveries.claim")
    ).json<{ data: { delivery: { deliveryId: string; attempt: number } } }>();
    expect(claimed).toMatchObject({ data: { delivery: { attempt: 1, event: { id: event.id } } } });
    const { deliveryId, attempt } = claimed.data.delivery;
    const lease = { deliveryId, attempt };
    expect(await (await call("deliveries.heartbeat", lease)).json()).toMatchObject({
      data: { status: "ok" },
    });
    expect(await (await call("deliveries.credentials", lease)).json()).toMatchObject({
      data: { secrets: {}, repo: null },
    });
    deleteWire(sql, "run");
    await grant([approval, verification]);
    expect((await call("deliveries.credentials", lease)).status).toBe(403);
    expect(await (await call("deliveries.heartbeat", lease)).json()).toMatchObject({
      data: { status: "canceled" },
    });
    expect(
      await (await call("deliveries.complete", { ...lease, outcome: { _tag: "ack" } })).json(),
    ).toMatchObject({ data: { status: "fenced" } });
    expect(map.publishSiteSubmission({ ...event, id: crypto.randomUUID() })).toBe("ack");
    expect(await (await call("deliveries.claim")).json()).toMatchObject({ data: { delivery: null } });
  },
);

async function registerDevices(sql: SqlStorage) {
  putMeta(sql, VAPID_META_KEY, await generateVapidJwk());
  for (const id of ["sam", "owner", "jo"])
    writeDevices(sql, id, [
      {
        id,
        label: null,
        endpoint: "https://push.example.com/" + id,
        keys: { p256dh: "p", auth: "a" },
        createdAt: 1,
      },
    ]);
}

scenario(
  "scheduled job health and pushes use only unconditional access",
  async ({ map, sql, grant, pushes }) => {
    await registerDevices(sql);
    putCard(
      sql,
      card("runner", {
        roomId: "garden",
        capabilities: {
          place: { kind: "machine", ingress: "tunnel" },
          actions: {
            backup: {
              title: "Back up",
              level: "control",
              run: ["backup.sh"],
              schedule: "* * * * *",
              grantedBy: "owner",
            },
          },
        },
      }),
    );
    await grant([approval, verification]);
    map.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
    for (const state of ["failed", "succeeded"] as const) {
      const id = crypto.randomUUID();
      putJob(sql, {
        id,
        placeId: "runner",
        cardId: "runner",
        kind: "action",
        caller: "owner",
        state,
        progress: { action: "backup" },
        summary: "Back up",
        createdAt: Date.now(),
        notify: true,
      });
      map.publish([
        {
          event: { type: "job.updated", jobId: id, state, cardId: "runner", kind: "action", progress: null },
          to: "all",
        },
      ]);
      expect(getJob(sql, id)?.progress).toMatchObject({ health: true });
    }
    await expect
      .poll(() => pushes.map((p) => p.endpoint))
      .toEqual(["https://push.example.com/owner", "https://push.example.com/owner"]);
    expect(pushes.map((p) => p.message)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "action of runner failed" }),
        expect.objectContaining({ title: "Back up on runner ended" }),
      ]),
    );
  },
);

scenario(
  "plain shares keep legacy browser operations available without bypassing protected dispatch",
  async ({ sql, grant, login }) => {
    const browser = await login("owner", true);
    await grant([]);
    expect(sql.exec("SELECT * FROM wire_requirements").toArray()).toEqual([]);
    expect((await browser.post("/op/room.rename", input)).status).toBe(200);
    const created = await browser.post("/op/room.create", { name: "Orchard", parentRoomId: "garden" });
    expect(await created.json()).toMatchObject({ ok: true });
  },
);

scenario(
  "a management outage keeps an approval pending and permits independent operations",
  async ({ grant, login, admin, flags, room }) => {
    await grant([approval]);
    const sam = await login("sam");
    const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
    flags.outage = true;
    expect((await admin.op("state.read", {})).ok).toBe(true);
    expect(await sam.inbox(askId)).toMatchObject([{ state: "pending" }]);
    const response = await admin.action(askId, "approve");
    expect(await (await admin.post("respond", { response })).json()).toEqual({ accepted: true });
    expect((await sam.op("room.rename", input, askId)).ok).toBe(true);
    expect(room()).toBe("Orchard");
  },
);

scenario(
  "a personal CLI can run ordinary operations until sign-out, also beside combined requirements",
  async ({ admin, grant, login }) => {
    const input = { name: "Kitchen", parentRoomId: "garden" };
    expect(await (await admin.op("room.create", input)).json()).toMatchObject({ ok: true });
    const jo = await login("jo", true);
    expect((await jo.post("logout")).status).toBe(200);
    expect((await jo.legacy("/op/room.create", input)).status).toBe(401);
    await grant([approval, verification]);
    expect((await admin.op("room.create", { ...input, name: "Yard" }, undefined, "next")).status).toBe(200);
  },
);

scenario(
  "an overflow wake hands back to maintenance even after the prompt queue empties",
  async ({ login, grant, sql, storage, map, pushes }) => {
    const sam = await login("sam");
    await grant([approval]);
    const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
    putMeta(sql, VAPID_META_KEY, await generateVapidJwk());
    writeDevices(sql, "owner", [
      {
        id: "tablet",
        endpoint: "https://push.example.com/tablet",
        keys: { p256dh: "a", auth: "b" },
        label: null,
        createdAt: 1,
      },
    ]);
    sql.exec(
      "INSERT INTO request_prompts SELECT parent,id,'owner',nonce,?,0 FROM request_rows WHERE parent=?",
      JSON.stringify(["tablet"]),
      askId,
    );
    await map.alarm();
    expect(pushes).toHaveLength(1);
    expect(await storage.get("identity:resume-maintenance")).toBe(true);
    await map.alarm();
    expect(await storage.get("identity:resume-maintenance")).toBeUndefined();
    expect(pushes).toHaveLength(1);
  },
);

scenario(
  "a renewed sign-in keeps the approval and the verification that it began, and private recovery",
  async ({ login, admin, sql, snapshot }) => {
    putWire(sql, { ...owner, id: "read", who: "jo", ops: ["state.read"] });
    putWire(sql, {
      ...owner,
      id: "share",
      targetKind: "card",
      targetId: "app",
      who: "jo",
      asks: "owner",
      needsPasskey: true,
    });
    const jo = await login("jo", true);
    const requestId = crypto.randomUUID();
    const proposal = {
      viewer: "jo",
      revision: (await snapshot()).revision,
      requestId,
      wires: [
        {
          id: crypto.randomUUID(),
          targetKind: "card",
          targetId: "app",
          who: "sam",
          level: "use",
          endsAt: null,
          ops: null,
          requirements: [approval],
        },
      ],
    };
    const review = await (await jo.post("sharing/review", proposal)).json<Record<string, unknown>>();
    const first = await (await jo.post("sharing/commit", review)).json<{ parent: string }>();
    expect(first.parent).toBeTruthy();
    const response = await admin.action(first.parent, "approve");
    expect(await (await admin.post("respond", { response })).json()).toEqual({ accepted: true });
    const old = await jo.action(first.parent, "verify");
    const active = await login("jo", true);
    expect(await (await active.post("sharing/commit", review)).json()).toEqual({ state: "stale" });
    const oldChallenge = await (
      await jo.post("challenge", { response: old, purpose: "access" })
    ).json<{ nonce: string }>();
    const rotated = {
      "cf-access-jwt-assertion": await accessToken(
        "admin",
        { email: "jo@example.com" },
        { expiresAt: Math.floor(Date.now() / 1000) + 900 },
      ),
    };
    const post = (path: string, body: unknown) => jo.post(path, body, rotated);
    expect(await (await post("sharing/status", { requestId })).json()).toEqual({
      state: "pending",
      parent: first.parent,
    });
    putCard(sql, card("unrelated"));
    expect(await admin.inbox(first.parent)).toMatchObject([{ state: "pending" }]);
    expect(await (await post("sharing/commit", { ...review, effects: [] })).json()).toEqual({
      state: "stale",
    });
    const retry = await (await post("sharing/commit", review)).json<{ parent: string }>();
    expect(retry.parent).toBe(first.parent);
    // Another device confirms for the login that asked, with what it began before the renewal.
    const verified = { response: old, purpose: "access", nonce: oldChallenge.nonce };
    expect(await (await active.post("/op/passkey/identity/respond", verified)).json()).toEqual({
      accepted: true,
    });
    expect(await (await post("sharing/commit", review)).json()).toEqual({ state: "committed" });
    expect(await (await post("sharing/commit", review)).json()).toEqual({ state: "committed" });
    const renewed = await accessToken(
      "admin",
      { email: "jo@example.com" },
      { expiresAt: Math.floor(Date.now() / 1000) + 1200 },
    );
    expect(
      await (await jo.post("sharing/status", { requestId }, { "cf-access-jwt-assertion": renewed })).json(),
    ).toEqual({ state: "committed" });
    expect(await (await active.post("sharing/status", { requestId })).json()).toEqual({ state: "stale" });
    expect(sql.exec("SELECT 1 FROM changes WHERE summary='sharing.update'").toArray()).toHaveLength(1);
  },
);

scenario(
  "signed answers permit a sibling denial without a second reservation",
  async ({ login, grant, admin, sql, room }) => {
    putMember(sql, { id: "team", kind: "set", body: {} });
    addMemberEdge(sql, "team", "owner");
    addMemberEdge(sql, "team", "jo");
    putWire(sql, { ...owner, id: "second", who: "jo" });
    await grant([approval, { kind: "approval", memberId: "team", self: true }]);
    const sam = await login("sam");
    const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
    const response = await admin.action(askId, "approve");
    expect((await admin.post("respond", { response })).status).toBe(200);
    const [view] = await admin.inbox(askId);
    const row = view!.rows.find((r) => !r.answered)!;
    expect(row.actions).toEqual(["deny"]);
    const deny = { requestId: askId, rowId: row.id, nonce: row.nonce, action: "deny" };
    expect((await admin.post("respond", { response: { ...deny, action: "approve" } })).status).toBe(409);
    expect(await (await admin.post("requirements", { response: deny })).json()).toEqual({ requirements: [] });
    expect((await admin.post("respond", { response: deny })).status).toBe(200);
    expect((await admin.post("respond", { response: deny })).status).toBe(409);
    expect(await sam.inbox(askId)).toMatchObject([{ state: "denied" }]);
    expect(room()).toBe("Garden");
  },
);

scenario(
  "a gated owner shares after action verification without opening passive reads",
  async ({ sql, login }) => {
    putWire(sql, { ...owner, needsPasskey: true });
    putWire(sql, { ...owner, id: "hidden", who: "jo", targetKind: "card", targetId: "app" });
    const browser = await login("owner", true);
    const read = async () => {
      const snapshot = await (await browser.post("sharing/snapshot")).json<{ revision: string }>();
      expect(snapshot).toMatchObject({ manageTrust: true, extendedWrites: true, wires: [{ id: "admin" }] });
      const access = await (await browser.op("state.access", { _passive: true, cardId: "app" })).json();
      expect(access).toMatchObject({ data: { partial: true, canInvite: true, directWiresComplete: false } });
      for (const value of [snapshot, access, await (await browser.state()).json()])
        expect(JSON.stringify(value)).not.toMatch(/"jo"|jo@example|"hidden"|"admin":true/);
      return snapshot.revision;
    };
    const id = crypto.randomUUID();
    const proposal = {
      viewer: "owner",
      revision: await read(),
      requestId: crypto.randomUUID(),
      wires: [
        {
          id,
          who: "sam",
          targetKind: "card",
          targetId: "app",
          level: "use",
          endsAt: null,
          ops: null,
          requirements: [],
        },
      ],
    };
    const review = await browser.post("sharing/review", proposal);
    expect(review.status).toBe(200);
    const body = await review.json();
    expect(JSON.stringify(body)).not.toMatch(/"jo"|"hidden"/);
    const commit = async () =>
      (await browser.post("sharing/commit", body)).json<{ state: string; parent: string }>();
    const pending = await commit();
    expect(pending.state).toBe("pending");
    const challenge = { purpose: "access", response: await browser.action(pending.parent, "verify") };
    const { nonce } = await (await browser.post("challenge", challenge)).json<{ nonce: string }>();
    expect((await browser.post("/op/passkey/identity/respond", { ...challenge, nonce })).status).toBe(200);
    expect(sql.exec("SELECT id FROM wires WHERE id=?", id).toArray()).toHaveLength(0);
    expect(await commit()).toEqual({ state: "committed" });
    expect(sql.exec("SELECT id FROM wires WHERE id=?", id).one()).toEqual({ id });
    await read();
  },
);

scenario(
  "a partial controller can invite a visible leaf without learning hidden sources",
  async ({ sql, login }) => {
    const direct = { ...owner, targetKind: "card", targetId: "app" } as const;
    putWire(sql, { ...direct, id: "controller", who: "sam" });
    putWire(sql, { ...direct, id: "direct", who: "jo", level: "view" });
    putWire(sql, { ...owner, id: "unseen", who: "jo", level: "view" });
    const sam = await login("sam");
    const snapshot = await (await sam.post("sharing/snapshot")).json<{ revision: string }>();
    const wire = {
      id: crypto.randomUUID(),
      who: "jo",
      targetKind: "card",
      targetId: "app",
      level: "use",
      endsAt: null,
      ops: null,
      requirements: [],
    };
    const review = (edit: unknown) =>
      sam.post("sharing/review", {
        viewer: "sam",
        revision: snapshot.revision,
        requestId: crypto.randomUUID(),
        wires: [edit],
      });
    expect((await review({ id: "unseen", delete: true })).status).toBe(409);
    expect((await review({ ...wire, who: "owner" })).status).toBe(409);
    expect((await review({ ...wire, targetKind: "room", targetId: "garden" })).status).toBe(409);
    const result = await review(wire);
    expect(result.status).toBe(200);
    const body = await result.json();
    for (const value of [body, snapshot])
      expect(JSON.stringify(value)).not.toMatch(/unseen|owner|admin|Viable owners/);
    expect(await (await sam.post("sharing/commit", body)).json()).toEqual({ state: "committed" });
  },
);

describe("a request of several people that somebody takes back", () => {
  type Login = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["login"]>>;
  const cancel = async (from: Login, askId: string) => {
    const response = await from.op("ask.cancel", { askId }, undefined, crypto.randomUUID());
    return (await response.json()) as { ok: boolean; error?: { code: string; message: string } };
  };
  /** Sam asks. The owner of everything approves, and Jo, who may do only this here. */
  const asked = async (f: Awaited<ReturnType<typeof fixture>>) => {
    putWire(f.sql, {
      ...owner,
      id: "second",
      who: "jo",
      targetId: "garden",
      ops: ["room.rename", "wire.set", "wire.delete"],
    });
    await f.grant([second, approval]);
    const [sam, jo] = [await f.login("sam"), await f.login("jo")];
    const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
    const approve = async (who: Login) =>
      expect((await who.post("respond", { response: await who.action(askId, "approve") })).status).toBe(200);
    const read = async (who: Login) =>
      (await (await who.op("ask.read", { askId })).json<{ data?: { next: string } }>()).data;
    const again = (id: string) => sam.op("room.rename", input, undefined, id);
    return { sam, jo, askId, approve, read, again };
  };

  scenario("ends each approval so far, and its pages say who did it", async (f) => {
    const { sam, jo, askId, approve, read, again } = await asked(f);
    await approve(jo);
    const window = await jo.listen();
    const heard = new Promise((resolve) => window.addEventListener("message", (e) => resolve(e.data)));
    expect(await cancel(sam, askId)).toEqual({ ok: true, data: {} });
    expect(await heard).toBe('{"type":"changed"}');
    for (const who of [sam, jo, f.admin]) {
      expect(await who.inbox()).toEqual([]);
      expect(await who.inbox(askId)).toMatchObject([
        { state: "cancelled", takenBackBy: "sam", rows: [{ actions: [] }, { actions: [] }] },
      ]);
      expect((await read(who))?.next).toMatch(/^sam took this request back, so nothing ran\./);
    }
    expect(await read(sam)).toMatchObject({
      state: "denied",
      used: false,
      nextAction: { kind: "stop", reason: "cancelled" },
    });
    // The same call of then hears of it, and a new one starts over with nobody's approval.
    expect(await (await again("first")).json()).toMatchObject({
      error: { message: expect.stringContaining("This request was cancelled.") },
    });
    const next = await (await again("next")).json<{ askId: string }>();
    expect(next.askId).not.toBe(askId);
    expect(f.room()).toBe("Garden");
    const [entry, ...rest] = f.sql.exec("SELECT * FROM changes WHERE summary LIKE 'request.%'").toArray();
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      member: "sam",
      summary: "request.cancel sam room:garden " + askId,
      patch: "[]",
    });
  });

  scenario("takes an answer that comes at the same time no more", async (f) => {
    const { sam, jo, askId } = await asked(f);
    const response = await jo.action(askId, "approve");
    expect(await cancel(sam, askId)).toMatchObject({ ok: true });
    const late = await jo.post("respond", { response });
    expect([late.status, await late.json()]).toMatchObject([409, { error: { reason: "request-closed" } }]);
  });

  scenario("can be taken back by an owner of its target, and by nobody else", async (f) => {
    const { sam, jo, askId, read } = await asked(f);
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "kim@example.com",
      body: {},
    });
    // Jo has to approve it, and controls only a part of the Room.
    expect(await cancel(jo, askId)).toMatchObject({
      error: { code: "refused", message: expect.stringContaining("Only the one who asked, or an owner") },
    });
    // Kim may not know of it. Neither may Sam's own share, which needs approvals, make them an owner of anything.
    expect(await cancel(await f.login("kim"), askId)).toMatchObject({ error: { code: "not-found" } });
    expect(f.sql.exec("SELECT closed FROM request_parents WHERE id=?", askId).one()).toEqual({
      closed: null,
    });
    expect(await cancel(f.admin, askId)).toMatchObject({ ok: true });
    expect((await read(jo))?.next).toMatch(/^An owner took this request back/);
    // Neither Jo nor Sam sees that person on their map. The owner does.
    expect((await sam.inbox(askId))[0]?.takenBackBy).toBe("An owner");
    expect((await f.admin.inbox(askId))[0]?.takenBackBy).toBe("owner");
    expect(f.sql.exec("SELECT member, summary FROM changes ORDER BY id DESC LIMIT 1").one()).toEqual({
      member: "owner",
      summary: "request.cancel sam room:garden " + askId,
    });
  });

  scenario("lets nothing run once everybody approved, and changes nothing once it ran", async (f) => {
    const first = await asked(f);
    await first.approve(first.jo);
    await first.approve(f.admin);
    expect(await cancel(first.sam, first.askId)).toMatchObject({ ok: true });
    expect((await first.sam.op("room.rename", input, first.askId, "late")).ok).toBe(false);
    expect(f.room()).toBe("Garden");

    const { askId } = await (await first.again("second")).json<{ askId: string }>();
    for (const who of [first.jo, f.admin])
      await who.post("respond", { response: await who.action(askId, "approve") });
    expect((await first.again("third")).status).toBe(200);
    expect(f.room()).toBe("Orchard");
    const before = f.sql.exec("SELECT count(*) AS n FROM changes").one();
    expect(await cancel(first.sam, askId)).toMatchObject({
      error: { code: "invalid", message: expect.stringContaining("This request already ran.") },
    });
    expect(f.room()).toBe("Orchard");
    expect(f.sql.exec("SELECT count(*) AS n FROM changes").one()).toEqual(before);
    expect((await first.sam.inbox(askId))[0]).toMatchObject({ state: "consumed" });
    // Twice, or one that never was.
    expect(await cancel(first.sam, first.askId)).toMatchObject({
      error: { message: expect.stringContaining("This request was cancelled.") },
    });
    expect(await cancel(first.sam, crypto.randomUUID())).toMatchObject({ error: { code: "not-found" } });
  });
});

const named = (f: { sql: SqlStorage }) =>
  f.sql.exec("UPDATE auth_sessions SET name='Chrome on a Mac' WHERE member='sam'");
async function disown(from: { post(path: string, body: unknown): Promise<Response> }, requestId: string) {
  const response = await from.post("disown", { requestId });
  return [response.status, await response.json()];
}
// The button does not depend on who has to answer: with only an approval, nothing ever verifies.
for (const requirements of [[approval], [approval, verification]])
  scenario(
    `a person closes a request that they did not start (${requirements.length} requirements)`,
    async (f) => {
      const { sql, login, grant, admin } = f;
      await grant(requirements);
      const thief = await login("sam", false, 9);
      const sam = await login("sam", true);
      named(f);
      const { askId } = await (await thief.op("room.rename", input)).json<{ askId: string }>();
      expect((await sam.inbox(askId))[0]).toMatchObject({
        state: "pending",
        originDevice: "Chrome on a Mac",
        login: { current: false, shared: false },
      });
      expect((await thief.inbox(askId))[0]).toMatchObject({ login: { current: true } });
      // The approver sees who asks, and nothing about their logins.
      const [other] = await admin.inbox(askId);
      expect(other).toMatchObject({
        caller: "sam",
        originDevice: null,
        names: { caller: "sam", target: "Room Garden" },
      });
      expect(other).not.toHaveProperty("login");
      expect(await disown(admin, askId)).toMatchObject([409, { error: { reason: "request-gone" } }]);
      expect(await disown(thief, askId)).toMatchObject([409, { error: { reason: "this-login" } }]);
      const message = "Chrome on a Mac is signed out, and the request is closed.";
      expect(await disown(sam, askId)).toEqual([200, { message }]);
      expect(await sam.inbox(askId)).toMatchObject([{ state: "cancelled" }]);
      const again = "Chrome on a Mac was signed out already.";
      expect(await disown(sam, askId)).toEqual([200, { message: again }]);
      expect(await sam.inbox(askId)).toMatchObject([{ login: { current: false, ended: true } }]);
      // Neither its handle nor its Access assertion works again.
      expect((await thief.post("inbox")).status).toBe(403);
      expect((await thief.post("capabilities", { version: 1 }, {}, false)).status).toBe(403);
      const change = sql.exec("SELECT member,summary FROM changes ORDER BY id DESC LIMIT 1").one();
      expect(change).toEqual({ member: "sam", summary: "request.disown " + askId });
    },
  );

describe("a request stays closed, whatever changed around it", () => {
  type F = Awaited<ReturnType<typeof fixture>>;
  const closed = (f: F, id: string) =>
    f.sql.exec<{ closed: string | null }>("SELECT closed FROM request_parents WHERE id=?", id).one().closed;
  /** Something suspends the request, and then it is as before. */
  const changes: Record<string, (f: F) => () => void> = {
    "a Pause": (f) => {
      putMeta(f.sql, "pause_mode", "pause");
      return () => putMeta(f.sql, "pause_mode", "off");
    },
    "a move": (f) => {
      const garden = getRoom(f.sql, "garden")!;
      putRoom(f.sql, { id: "shed", name: "Shed", parentRoomId: null });
      putRoom(f.sql, { ...garden, parentRoomId: "shed" });
      return () => putRoom(f.sql, garden);
    },
    "a share that is away": (f) => {
      const save = (wires: object[]) => {
        const policy = { extendedWrites: true, supported: () => true, authorize: () => true };
        const { revision } = identitySnapshot(f.sql);
        changeIdentity(f.storage, { revision, wires: wires as never }, policy);
      };
      const shares = identitySnapshot(f.sql).wires.filter(({ who }) => who === "sam");
      save(shares.map(({ id }) => ({ id, delete: true })));
      return () => save(shares);
    },
  };
  for (const [what, change] of Object.entries(changes))
    for (const seen of [false, true])
      scenario(`after ${what}, for a person who did not start it (page open before: ${!seen})`, async (f) => {
        await f.grant([approval]);
        const other = await f.login("sam", false, 9);
        const sam = await f.login("sam", true);
        named(f);
        const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
        const back = change(f);
        // A look at a request that does not count now closes it.
        if (seen)
          expect(await sam.inbox(askId)).toMatchObject([{ state: "stale", login: { current: false } }]);
        const message = `Chrome on a Mac is signed out${seen ? "" : ", and the request is closed"}.`;
        expect(await disown(sam, askId)).toEqual([200, { message }]);
        back();
        expect(closed(f, askId)).toBe("cancelled");
        // A second press finds nothing to do, and adds nothing to History.
        const again = "Chrome on a Mac was signed out already.";
        expect(await disown(sam, askId)).toEqual([200, { message: again }]);
        const entries = f.sql.exec("SELECT id FROM changes WHERE summary LIKE 'request.disown %'").toArray();
        expect(entries).toHaveLength(1);
        expect((await other.post("inbox")).status).toBe(403);
        expect(await f.admin.inbox()).toEqual([]);
        expect(f.room()).toBe("Garden");
      });

  /** The owner wants to deny it, and their share asks for a passkey first. */
  const denies = async (f: F) => {
    const browser = await f.login("owner", true);
    const sam = await f.login("sam");
    await f.grant([approval]);
    putWire(f.sql, { ...owner, needsPasskey: true });
    const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
    const response = await browser.action(askId, "deny");
    const asked = await browser.post("requirements", { response });
    const { requirements } = await asked.json<{ requirements: { id: string }[] }>();
    return { askId, browser, step: { response, requirement: requirements[0]!.id, purpose: "access" } };
  };
  const over = async (answer: Response) =>
    expect([answer.status, await answer.json()]).toMatchObject([409, { error: { code: "refused" } }]);

  scenario("after a Pause, for one who denies it and has to verify first", async (f) => {
    const { askId, browser, step } = await denies(f);
    const back = changes["a Pause"]!(f);
    await over(await browser.post("challenge", step));
    back();
    expect(closed(f, askId)).toBe("stale");
  });

  scenario("after the person closed it while somebody verified to deny it", async (f) => {
    const { askId, browser, step } = await denies(f);
    const { nonce } = await (await browser.post("challenge", step)).json<{ nonce: string }>();
    expect((await disown(await f.login("sam", true, 5, Date.now() - 60_000), askId))[0]).toBe(200);
    await over(await browser.post("/op/passkey/identity/respond", { ...step, nonce }));
    expect(closed(f, askId)).toBe("cancelled");
  });

  scenario("after a Pause that began while they verified", async (f) => {
    const { askId, browser, step } = await denies(f);
    const { nonce } = await (await browser.post("challenge", step)).json<{ nonce: string }>();
    let back: (() => void) | undefined;
    let calls = 0;
    const { passkey } = Sessions.prototype;
    const checks = vi.spyOn(Sessions.prototype, "passkey").mockImplementation(async function (
      this: Sessions,
      ...call
    ) {
      const proof = await passkey.apply(this, call);
      calls += 1;
      if (calls === 2) back = changes["a Pause"]!(f);
      return proof;
    });
    await over(await browser.post("/op/passkey/identity/respond", { ...step, nonce }));
    checks.mockRestore();
    expect(calls).toBe(2);
    back!();
    expect(closed(f, askId)).toBe("stale");
  });
});

describe("a request that ended, under the name of a person who did not send it", () => {
  const signedOut = "Chrome on a Mac is signed out.";
  type F = Awaited<ReturnType<typeof fixture>>;
  type Login = Awaited<ReturnType<F["login"]>>;
  const close = (state: string) => async (f: F, askId: string) =>
    void f.sql.exec("UPDATE request_parents SET closed=?,closed_at=1 WHERE id=?", state, askId);
  const answers = (action: "approve" | "deny") => async (f: F, askId: string, other: Login) => {
    await f.admin.post("respond", { response: await f.admin.action(askId, action) });
    if (action === "approve") expect((await other.op("room.rename", input, askId)).status).toBe(200);
  };
  const ways: Record<string, [(f: F, askId: string, other: Login) => Promise<void>, string, string]> = {
    "somebody denied": [answers("deny"), "Garden", signedOut],
    "somebody took back": [close("cancelled"), "Garden", signedOut],
    "nobody answered": [close("expired"), "Garden", signedOut],
    ran: [
      answers("approve"),
      "Orchard",
      `${signedOut} What the request did stays. What kitshn can undo is in History.`,
    ],
  };
  for (const [what, [end, room, message]] of Object.entries(ways))
    scenario(`that ${what}: they sign its login out`, async (f) => {
      await f.grant([approval]);
      const other = await f.login("sam", false, 9);
      const sam = await f.login("sam", true);
      named(f);
      const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
      await end(f, askId, other);
      const [{ state, login }] = (await sam.inbox(askId)) as [RequestView];
      expect(login).toMatchObject({ current: false });
      expect(login).not.toHaveProperty("ended");
      expect(await disown(f.admin, askId)).toMatchObject([409, { error: { reason: "request-gone" } }]);
      expect(await disown(other, askId)).toMatchObject([409, { error: { reason: "this-login" } }]);
      expect(await disown(sam, askId)).toEqual([200, { message }]);
      expect((await other.post("inbox")).status).toBe(403);
      // It ended as it did, and nothing that it did is taken back.
      const after = state === "expired" ? "cancelled" : state;
      for (const who of [sam, f.admin])
        expect(await who.inbox(askId)).toMatchObject([{ state: after, disowned: true }]);
      expect(await sam.inbox(askId)).toMatchObject([{ login: { ended: true } }]);
      expect(f.room()).toBe(room);
      const entries = () =>
        f.sql.exec("SELECT id FROM changes WHERE summary LIKE 'request.disown %'").toArray();
      expect(entries()).toHaveLength(1);
      expect(await disown(sam, askId)).toEqual([
        200,
        { message: message.replace("is signed out", "was signed out already") },
      ]);
      expect(entries()).toHaveLength(1);
    });
});

describe('who "This wasn\'t me" signs out', () => {
  type F = Awaited<ReturnType<typeof fixture>>;
  type Login = Awaited<ReturnType<F["login"]>>;
  const sent = async (f: F, at?: number) => {
    await f.grant([approval]);
    const other = await f.login("sam", false, 9, at);
    const sam = await f.login("sam", true, 9, at === undefined ? Date.now() - 60_000 : at);
    named(f);
    const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
    return { other, sam, askId };
  };
  const over = async (who: Login) => (await who.post("inbox")).status === 403;
  /** Cloudflare renewed the sign-in of a login. */
  const renew = async (login: Login) => {
    const expiresAt = Math.floor(Date.now() / 1000) + 900;
    const token = await accessToken("admin", { email: "sam@example.com" }, { expiresAt });
    const headers = { "cf-access-jwt-assertion": token };
    expect((await login.post("inbox", {}, headers)).status).toBe(200);
    return headers;
  };
  const signsIn = async (login: Login, headers: Record<string, string> = {}) =>
    (await login.post("capabilities", { version: 1 }, headers, false)).status === 200;

  for (const seen of [false, true]) {
    scenario(`after their sign-ins became one account (page open before: ${!seen})`, async (f) => {
      const { other, sam, askId } = await sent(f);
      const work = {
        kind: "leaf",
        id: "samwork",
        verifier: "person",
        externalId: "samwork@example.com",
      } as const;
      putMember(f.sql, { ...work, body: {} });
      putMember(f.sql, { id: "samuel", kind: "identity", body: { name: "Sam" } });
      for (const id of ["sam", "samwork"]) addMemberEdge(f.sql, "samuel", id);
      if (seen) await sam.inbox(askId);
      // The other account of the same person sent nothing.
      expect((await disown(await f.login("samwork", true), askId))[0]).toBe(409);
      expect((await disown(sam, askId))[0]).toBe(200);
      expect([await over(other), await over(sam)]).toEqual([true, false]);
    });

    scenario(`after its Room is gone (page open before: ${!seen})`, async (f) => {
      const { other, sam, askId } = await sent(f);
      f.sql.exec("DELETE FROM wires WHERE target_id='garden'");
      f.sql.exec("DELETE FROM rooms WHERE id='garden'");
      if (seen) await sam.inbox(askId);
      expect((await disown(sam, askId))[0]).toBe(200);
      expect(await over(other)).toBe(true);
    });

    scenario(`after its time was over (page open before: ${!seen})`, async (f) => {
      const { other, sam, askId } = await sent(f);
      f.sql.exec("UPDATE request_parents SET expires_at=1, frozen=json_set(frozen,'$.expiresAt',1)");
      if (seen) await sam.inbox(askId);
      expect((await disown(sam, askId))[0]).toBe(200);
      expect(await over(other)).toBe(true);
    });
  }

  scenario("nobody, for another person whom an owner gave the same Member later", async (f) => {
    const { other, askId } = await sent(f);
    const leaf = { kind: "leaf", verifier: "person", body: {} } as const;
    putMember(f.sql, { ...leaf, id: "sam", externalId: "kim@example.com" });
    putMember(f.sql, { ...leaf, id: "samnew", externalId: "sam@example.com" });
    // The first person signs in again, with the same sign-in at Cloudflare.
    const again = await other.post("capabilities", { version: 1 }, {}, false);
    const { handle } = await again.json<{ handle: string }>();
    const kim = await f.login("kim", true);
    // They learn nothing of the request, also once it is closed.
    const missing = await disown(kim, crypto.randomUUID());
    expect(await kim.inbox(askId)).toEqual([]);
    expect(await disown(kim, askId)).toEqual(missing);
    f.sql.exec("UPDATE request_parents SET closed='denied',closed_at=1");
    expect(await disown(kim, askId)).toEqual(missing);
    expect((await other.post("inbox", {}, { "Kitshn-Login": handle })).status).toBe(200);
  });

  scenario("after a change of shares that they did not ask for lost its receipt", async (f) => {
    const { body } = await f.grant([approval]);
    const id = (body as { proposal: { wires: { id: string }[] } }).proposal.wires[0]!.id;
    const [other, sam] = [await f.login("sam", false, 9), await f.login("sam", true, 9, Date.now() - 60_000)];
    const { revision } = await (await other.post("sharing/snapshot")).json<{ revision: string }>();
    const wires = [{ id, delete: true }];
    const proposal = { viewer: "sam", revision, requestId: crypto.randomUUID(), wires };
    const review = await (await other.post("sharing/review", proposal)).json();
    const { parent } = await (await other.post("sharing/commit", review)).json<{ parent: string }>();
    f.sql.exec("DELETE FROM sharing_receipts");
    expect((await disown(await f.login("jo", true), parent))[0]).toBe(409);
    expect((await disown(sam, parent))[0]).toBe(200);
    expect([await over(other), await over(sam)]).toEqual([true, false]);
  });

  for (const change of ["grouped", "taken apart"])
    scenario(`nobody, for the other account of a person after they were ${change}`, async (f) => {
      const leaf = { kind: "leaf", verifier: "person", body: {} } as const;
      putMember(f.sql, { ...leaf, id: "work", externalId: "work@example.com" });
      const edit = (group: boolean) => {
        putMember(f.sql, { id: "samuel", kind: "identity", body: { name: "Sam" } });
        for (const id of ["sam", "work"]) (group ? addMemberEdge : removeMemberEdge)(f.sql, "samuel", id);
      };
      if (change === "taken apart") edit(true);
      const { other, sam, askId } = await sent(f);
      const work = await f.login("work", true);
      edit(change === "grouped");
      expect(await disown(work, askId)).toMatchObject([409, { error: { reason: "request-gone" } }]);
      expect(await over(other)).toBe(false);
      expect((await disown(sam, askId))[0]).toBe(200);
      expect([await over(other), await over(sam), await over(work)]).toEqual([true, false, false]);
    });

  scenario("each sign-in of a login that Cloudflare renewed, and nobody else", async (f) => {
    const { other, sam, askId } = await sent(f);
    const third = await f.login("sam", true, 7, Date.now() - 120_000);
    const jo = await f.login("jo", true);
    const renewed = await renew(other);
    expect(await sam.inbox(askId)).toMatchObject([{ login: { current: false, shared: false } }]);
    // Nobody else learns that the request is there.
    const missing = await disown(jo, crypto.randomUUID());
    for (const who of [jo, f.admin]) expect(await disown(who, askId)).toEqual(missing);
    expect(await disown(sam, askId)).toEqual([
      200,
      { message: "Chrome on a Mac is signed out, and the request is closed." },
    ]);
    expect((await other.post("inbox", {}, renewed)).status).toBe(403);
    expect([await over(other), await signsIn(other), await signsIn(other, renewed)]).toEqual([
      true,
      false,
      false,
    ]);
    expect([await over(sam), await over(third), await over(jo)]).toEqual([false, false, false]);
  });

  scenario("also the person who presses, with a warning, when they share an older sign-in", async (f) => {
    const { other, sam, askId } = await sent(f, Date.now());
    await renew(other);
    expect(await sam.inbox(askId)).toMatchObject([{ login: { current: false, shared: true } }]);
    expect(await disown(sam, askId)).toMatchObject([
      200,
      { message: expect.stringContaining("You are signed out here too.") },
    ]);
    expect(await over(sam)).toBe(true);
  });

  scenario("ends the other open requests of that login too, and says why", async (f) => {
    const { other, sam, askId } = await sent(f);
    const ask = async (who: Login, name: string) =>
      (await (await who.op("room.rename", { ...input, name }, undefined, name)).json<{ askId: string }>())
        .askId;
    const [second, own] = [await ask(other, "Meadow"), await ask(sam, "Field")];
    await f.admin.post("respond", { response: await f.admin.action(second, "approve") });
    expect(await disown(sam, askId)).toEqual([
      200,
      {
        message:
          "Chrome on a Mac is signed out, and the request is closed. Its other open request is closed too.",
      },
    ]);
    const why = "The person whose name this request has did not send it, so nothing ran.";
    for (const id of [askId, second]) {
      expect(await f.admin.inbox(id)).toEqual(
        expect.arrayContaining([expect.objectContaining({ id, state: "cancelled", disowned: true })]),
      );
      const read = await sam.op("ask.read", { askId: id });
      expect(await read.json()).toMatchObject({ data: { state: "denied", next: why } });
    }
    // Nobody is asked for nothing, and the person goes on with a request of their own.
    expect((await f.admin.inbox()).map(({ id }) => id)).toEqual([own]);
    expect(f.room()).toBe("Garden");
  });

  scenario("once, when two tabs press and somebody approves at the same moment", async (f) => {
    const { other, sam, askId } = await sent(f);
    const response = await f.admin.action(askId, "approve");
    const [one, , two] = await Promise.all([
      disown(sam, askId),
      f.admin.post("respond", { response }),
      disown(sam, askId),
    ]);
    expect([one[0], two[0]]).toEqual([200, 200]);
    expect([f.room(), await over(other)]).toEqual(["Garden", true]);
    expect(f.sql.exec("SELECT id FROM changes WHERE summary LIKE 'request.disown %'").toArray()).toHaveLength(
      1,
    );
  });
});

scenario("a request of a login that ended still closes, and nothing else ends", async (f) => {
  const { sql, login, grant } = f;
  await grant([approval]);
  const thief = await login("sam", false, 9);
  const sam = await login("sam", true);
  named(f);
  const { askId } = await (await thief.op("room.rename", input)).json<{ askId: string }>();
  expect((await thief.post("logout")).status).toBe(200);
  const message = "The request is closed. Chrome on a Mac was signed out already.";
  expect(await disown(sam, askId)).toEqual([200, { message }]);
  expect(await sam.inbox(askId)).toMatchObject([{ state: "cancelled" }]);
  // One entry for each closed request, and it names no device: every owner reads it.
  const [entry, ...rest] = sql.exec("SELECT * FROM changes WHERE summary LIKE 'request.disown%'").toArray();
  expect(rest).toEqual([]);
  expect(entry).toMatchObject({ member: "sam", summary: "request.disown " + askId });
  expect(JSON.stringify(entry)).not.toContain("Chrome");
});

scenario("a request that goes on in another login still belongs to the one that started it", async (f) => {
  const { login, grant } = f;
  await grant([approval, verification]);
  const laptop = await login("sam", false, 9);
  const phone = await login("sam", true);
  named(f);
  const { askId } = await (await laptop.op("room.rename", input)).json<{ askId: string }>();
  expect((await laptop.post("logout")).status).toBe(200);
  expect(await (await phone.op("room.rename", input, askId)).json()).toMatchObject({ askId });
  expect((await phone.inbox(askId))[0]).toMatchObject({
    originDevice: "Chrome on a Mac",
    login: { current: false, shared: false },
  });
  const message = "The request is closed. Chrome on a Mac was signed out already.";
  expect(await disown(phone, askId)).toEqual([200, { message }]);
});

scenario("the approver and the ended login hear at once that a request was closed", async (f) => {
  const { login, grant, admin } = f;
  await grant([approval]);
  const thief = await login("sam", false, 9);
  const sam = await login("sam", true);
  const { askId } = await (await thief.op("room.rename", input)).json<{ askId: string }>();
  const [approver, ended] = [await admin.listen(), await thief.listen()];
  const heard = new Promise((resolve) => approver.addEventListener("message", (e) => resolve(e.data)));
  const closed = new Promise((resolve) => ended.addEventListener("close", (e) => resolve(e.code)));
  expect((await disown(sam, askId))[0]).toBe(200);
  expect(await heard).toBe('{"type":"changed"}');
  expect(await closed).toBe(4001);
  expect(await admin.inbox()).toEqual([]);
});

scenario("only a change of a request tells the open windows, and never a read", async (f) => {
  const { login, grant, admin } = f;
  await grant([approval]);
  const sam = await login("sam", true);
  const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
  // Of another moment than the login of `admin`, because two of one moment end together.
  const quiet = await login("owner", true, 5, Date.now() - 60_000);
  const window = await quiet.listen();
  let heard = 0;
  window.addEventListener("message", () => (heard += 1));
  // What each window reads again when it hears of a change. One message here would start all of them over.
  for (const who of [sam, admin, quiet]) {
    for (const route of ["refresh", "inbox", "sharing/snapshot"])
      expect((await who.post(route)).status).toBe(200);
    expect((await who.op("state.access", { _passive: true, roomId: "garden" })).status).toBe(200);
    expect((await who.op("jobs.list", { cardId: "app" })).status).toBeLessThan(500);
  }
  // The caller asks for the same thing again while it waits.
  expect(await (await sam.op("room.rename", input, askId)).json()).toMatchObject({ askId });
  // The close of a socket comes after each message that was sent before, however slow the machine is.
  const closed = new Promise((resolve) => window.addEventListener("close", resolve));
  expect((await quiet.post("logout")).status).toBe(200);
  await closed;
  expect(heard).toBe(0);

  const socket = await admin.listen();
  const told = new Promise((resolve) => socket.addEventListener("message", resolve));
  expect((await admin.post("respond", { response: await admin.action(askId, "approve") })).status).toBe(200);
  // The time limit of the test ends this if no message comes.
  await told;
});

scenario("a request that is ready can still be closed, and then nothing runs", async (f) => {
  const { login, grant, admin, room } = f;
  await grant([approval]);
  const thief = await login("sam", false, 9);
  const sam = await login("sam", true);
  const { askId } = await (await thief.op("room.rename", input)).json<{ askId: string }>();
  await admin.post("respond", { response: await admin.action(askId, "approve") });
  expect((await sam.inbox(askId))[0]).toMatchObject({ state: "ready", login: { current: false } });
  expect((await disown(sam, askId))[0]).toBe(200);
  expect((await sam.op("room.rename", input, askId)).ok).toBe(false);
  expect(room()).toBe("Garden");
});

scenario(
  "a request says when its login shares the Cloudflare sign-in, and closing it ends both",
  async (f) => {
    const { login, grant } = f;
    await grant([approval]);
    const at = Date.now();
    const [thief, sam] = [await login("sam", false, 5, at), await login("sam", true, 5, at)];
    named(f);
    const { askId } = await (await thief.op("room.rename", input)).json<{ askId: string }>();
    expect((await sam.inbox(askId))[0]).toMatchObject({ login: { current: false, shared: true } });
    expect(await disown(sam, askId)).toMatchObject([
      200,
      { message: expect.stringContaining("You are signed out here too.") },
    ]);
    expect((await sam.post("inbox")).status).toBe(403);
  },
);

scenario("only a body that no client sends is malformed, and a failure has no reason", async (f) => {
  const { admin, flags, snapshot } = f;
  const review = async (proposal: unknown) => {
    const response = await admin.post("sharing/review", proposal);
    return [response.status, await response.json()] as const;
  };
  const proposal = {
    viewer: "owner",
    revision: (await snapshot()).revision,
    requestId: crypto.randomUUID(),
    trust: { defaultAgeMs: 3_600_000, providers: [] },
  };
  for (const body of [{}, { ...proposal, trust: null }, { ...proposal, extra: 1 }])
    expect(await review(body)).toMatchObject([409, { error: { reason: "malformed" } }]);
  expect(await (await admin.post("respond", { response: { requestId: 1 } })).json()).toMatchObject({
    error: { reason: "malformed" },
  });
  const [, reviewed] = await review(proposal);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  flags.fail = true;
  const failed = await admin.post("sharing/commit", reviewed);
  expect([failed.status, await failed.json()]).toEqual([500, { error: "unavailable" }]);
  expect(log).toHaveBeenCalled();
  flags.fail = false;
  expect(await (await admin.post("sharing/commit", reviewed)).json()).toEqual({ state: "committed" });
});

scenario("each advice for a verification leads to a share that kitshn saves", async (f) => {
  const { admin, snapshot, sql, login, flags } = f;
  await login("sam");
  const always = (...methods: string[]) => ({ kind: "verification", methods: methods.sort(), maxAgeMs: 0 });
  const review = async (requirement: object) => {
    const response = await admin.post("sharing/review", {
      viewer: "owner",
      revision: (await snapshot()).revision,
      requestId: crypto.randomUUID(),
      wires: [
        {
          id: crypto.randomUUID(),
          targetKind: "card",
          targetId: "app",
          level: "use",
          ops: null,
          endsAt: null,
          who: "sam",
          requirements: [requirement],
        },
      ],
    });
    const body = await response.json<{ error?: { reason: string; next: string } }>();
    return body.error ? [body.error.reason, body.error.next] : response.status;
  };
  const tenMinutes = 600_000;
  const both = ["access-passkey", "trusted-device"];
  const trusted = always("trusted-device");
  expect(await review(trusted)).toEqual([
    "cannot-verify",
    "They add a trusted device first. Or allow the Cloudflare passkey and choose ten minutes or more.",
  ]);
  expect(await review({ ...trusted, methods: both, maxAgeMs: tenMinutes })).toBe(200);
  expect(await review({ ...trusted, maxAgeMs: tenMinutes })).toEqual([
    "cannot-verify",
    "They add a trusted device first. Or allow the Cloudflare passkey.",
  ]);
  expect(await review(always("trusted-device", "access-passkey"))).toEqual([
    "cannot-verify",
    "They add a trusted device first. Or choose ten minutes or more.",
  ]);
  const passkey = always("access-passkey");
  expect(await review(passkey)).toEqual(["cannot-verify", "Choose ten minutes or more."]);
  expect(await review({ ...passkey, maxAgeMs: tenMinutes })).toBe(200);
  // Without a Cloudflare passkey, only a device helps.
  flags.confirmed = false;
  expect(await review(trusted)).toEqual(["cannot-verify", "They add a trusted device first."]);
  flags.confirmed = true;
  sql.exec(
    "INSERT INTO verification_keys SELECT 'key',member,authority,'native','{}',0,0 FROM auth_sessions WHERE member='sam' LIMIT 1",
  );
  expect(await review(trusted)).toBe(200);
});

for (const requirements of [[verification], [approval, verification]])
  scenario(`an owner with ${requirements.length} conditions shares a Card and a Room`, async (f) => {
    const { sql, admin, snapshot, login } = f;
    // Full control with a condition. Another owner keeps the plain one that kitshn needs.
    const scope = { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", ops: null, endsAt: null };
    const grant = await (
      await admin.post("sharing/review", {
        viewer: "owner",
        revision: (await snapshot()).revision,
        requestId: crypto.randomUUID(),
        wires: [{ ...scope, id: crypto.randomUUID(), who: "jo", requirements }],
      })
    ).json();
    expect(await (await admin.post("sharing/commit", grant)).json()).toEqual({ state: "committed" });
    putRoom(sql, { id: "shed", name: "Shed", parentRoomId: null });
    const jo = await login("jo");
    for (const target of [
      { targetKind: "card", targetId: "app" },
      { targetKind: "room", targetId: "shed" },
    ]) {
      const response = await jo.post("sharing/review", {
        viewer: "jo",
        revision: (await snapshot()).revision,
        requestId: crypto.randomUUID(),
        wires: [
          {
            ...target,
            id: crypto.randomUUID(),
            level: "view",
            ops: null,
            endsAt: null,
            who: "jo",
            requirements,
          },
        ],
      });
      expect([target.targetId, response.status, await response.json()]).toMatchObject([
        target.targetId,
        200,
        { effects: expect.any(Array) },
      ]);
    }
  });

scenario("an approver whose own share asks for a trusted device verifies there, then approves", async (f) => {
  const { sql, login, grant, room } = f;
  const jo = await login("jo");
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  const key = { algorithm: "ES256" as const, spki };
  const keyId = fingerprint(key);
  // The login of Kitshn Desktop, with its device trusted and linked.
  sql.exec(
    "INSERT INTO verification_keys SELECT ?,member,authority,'native',?,0,0 FROM auth_sessions WHERE member='jo'",
    keyId,
    JSON.stringify(key),
  );
  sql.exec("UPDATE auth_sessions SET device=? WHERE member='jo'", keyId);
  await grant([{ kind: "verification", methods: ["trusted-device"], maxAgeMs: 0 }], "jo");
  await grant([second]);
  const sam = await login("sam");
  const run = (parent?: string) => sam.op("room.rename", input, parent);
  const { askId } = await (await run()).json<{ askId: string }>();
  const response = await jo.action(askId, "approve");
  const early = await jo.post("respond", { response });
  expect(early.status).toBe(409);
  expect(await early.json()).toMatchObject({
    error: { reason: "verify-first", next: "Verify, then approve." },
  });
  const { requirements } = await (
    await jo.post("requirements", { response })
  ).json<{
    requirements: { id: string }[];
  }>();
  expect(requirements).toHaveLength(1);
  const step = { purpose: "key:" + keyId, response, requirement: requirements[0]!.id };
  const { nonce } = await (await jo.post("challenge", { ...step, key })).json<{ nonce: string }>();
  const signed = (by: typeof pair) =>
    sign("sha256", Buffer.from(nonce, "base64url"), {
      key: by.privateKey.export({ type: "pkcs8", format: "pem" }),
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
  const forged = await jo.post("respond", {
    ...step,
    nonce,
    signature: signed(generateKeyPairSync("ec", { namedCurve: "P-256" })),
  });
  expect(await forged.json()).toMatchObject({ error: { reason: "wrong-key" } });
  expect((await jo.post("respond", { ...step, nonce, signature: signed(pair) })).status).toBe(200);
  expect(room()).toBe("Garden");
  expect(await (await jo.post("respond", { response })).json()).toEqual({ accepted: true });
  expect(await (await run(askId)).json()).toMatchObject({ ok: true });
  expect(room()).toBe("Orchard");
  const late = await jo.post("respond", { response });
  expect(await late.json()).toMatchObject({
    error: { reason: "request-closed", message: "This request already ran." },
  });
});

const by = (memberId: string, self: boolean) => ({ kind: "approval", memberId, self });
scenario(
  "a share where only the asking person could approve is refused when somebody saves it",
  async (f) => {
    const { admin, snapshot, sql } = f;
    putMember(sql, { id: "team", kind: "set", body: {} });
    addMemberEdge(sql, "team", "sam");
    addMemberEdge(sql, "team", "jo");
    const review = async (who: string, ...requirements: unknown[]) => {
      const response = await admin.post("sharing/review", {
        viewer: "owner",
        revision: (await snapshot()).revision,
        requestId: crypto.randomUUID(),
        wires: [
          {
            id: crypto.randomUUID(),
            targetKind: "room",
            targetId: "garden",
            level: "use",
            ops: null,
            endsAt: null,
            who,
            requirements,
          },
        ],
      });
      const { error } = await response.json<{ error?: { reason: string; message: string; next: string } }>();
      return error ? [error.reason, error.message] : response.status;
    };
    const refused = (name: string) => [
      "only-they-can-approve",
      `Everybody who gets this share would need ${name}, and nobody can approve their own request here.`,
    ];
    expect(await review("sam", by("sam", false))).toEqual(refused("sam"));
    expect(await review("sam", by("jo", true), by("sam", false))).toEqual(refused("sam"));
    expect(await review("sam", by("sam", true))).toBe(200);
    expect(await review("sam", by("jo", true), by("sam", true))).toBe(200);
    // Somebody else in the group can answer, so the same choice is fine there.
    expect(await review("sam", by("team", false))).toBe(200);
    expect(await review("team", by("sam", false))).toBe(200);
    // Two approvals from one person stay impossible, whatever the choice says.
    expect((await review("team", by("sam", true), by("sam", false))) !== 200).toBe(true);
  },
);

for (const self of [true, false])
  scenario(
    `one of two approvers approves their own request only if the share says so (${self})`,
    async (f) => {
      const { sql, login, grant, room } = f;
      putMember(sql, {
        kind: "leaf",
        id: "sam-work",
        verifier: "person",
        externalId: "sam-work@example.com",
        body: {},
      });
      putMember(sql, { id: "Sam", kind: "identity", body: {} });
      for (const id of ["sam", "sam-work"]) addMemberEdge(sql, "Sam", id);
      putMember(sql, { id: "team", kind: "set", body: {} });
      for (const id of ["Sam", "jo"]) addMemberEdge(sql, "team", id);
      // The other address of Sam, and jo, can do this without asking.
      for (const who of ["sam-work", "jo"])
        putWire(sql, { ...owner, id: "direct-" + who, who, targetId: "garden" });
      await grant(
        [approval, by("team", self)].sort((a, b) => (a.memberId < b.memberId ? -1 : 1)),
        "sam",
      );
      const sam = await login("sam");
      const run = (parent?: string) => sam.op("room.rename", input, parent);
      const { askId } = await (await run()).json<{ askId: string }>();
      const open = async (id: string) => {
        const [view] = await (await login(id)).inbox(askId);
        return view?.rows.flatMap((row) => row.actions) ?? [];
      };
      expect(await open("sam-work")).toEqual(self ? ["approve"] : []);
      expect(await open("jo")).toEqual(["approve", "deny"]);
      for (const id of ["owner", self ? "sam-work" : "jo"]) {
        const approver = await login(id);
        const response = await approver.action(askId, "approve");
        expect((await approver.post("respond", { response })).status).toBe(200);
      }
      expect(await (await run(askId)).json()).toMatchObject({ ok: true });
      expect(room()).toBe("Orchard");
    },
  );

scenario(
  "a refused share says why, and names nobody whom the reader cannot see",
  async ({ sql, login, admin, snapshot }) => {
    const review = async (from: typeof admin, viewer: string, targetId: string, requirements: unknown[]) => {
      const scope = { targetKind: "card", targetId, level: "use", ops: null, endsAt: null };
      const response = await from.post("sharing/review", {
        viewer,
        revision: (await snapshot()).revision,
        requestId: crypto.randomUUID(),
        wires: [{ ...scope, id: crypto.randomUUID(), who: "sam", requirements }],
      });
      return [response.status, await response.json()];
    };
    const always = { kind: "verification", methods: ["trusted-device"], maxAgeMs: 0 };
    expect(await review(admin, "owner", "app", [always])).toEqual([
      409,
      {
        error: {
          code: "refused",
          reason: "cannot-verify",
          message: "sam can't do this verification yet.",
          next: expect.stringContaining("trusted device"),
        },
      },
    ]);
    // Sam may share the Card, and cannot see jo.
    putWire(sql, { ...owner, id: "sams", who: "sam", targetKind: "card", targetId: "app" });
    const [status, body] = await review(await login("sam"), "sam", "app", [second]);
    expect(status).toBe(409);
    expect(body).toMatchObject({ error: { reason: "approver-not-visible" } });
    expect(JSON.stringify(body)).not.toMatch(/\bjo\b/);
  },
);

scenario(
  "an owner whose share asks for nothing changes the default at once",
  async ({ sql, login, snapshot }) => {
    const browser = await login("owner", true);
    const review = await browser.post("sharing/review", {
      viewer: "owner",
      requestId: crypto.randomUUID(),
      revision: (await snapshot()).revision,
      trust: { defaultAgeMs: 3600000, providers: [] },
    });
    expect(review.status).toBe(200);
    expect(await (await browser.post("sharing/commit", await review.json())).json()).toEqual({
      state: "committed",
    });
    expect(sql.exec("SELECT default_age_ms FROM trust_settings").one().default_age_ms).toBe(3600000);
  },
);

scenario(
  "a change of the default asks for exactly what the share of the owner asks for",
  async ({ sql, login }) => {
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = key.publicKey.export({ format: "jwk" });
    putWire(sql, { ...owner, needsPasskey: true });
    const browser = await login("owner", true);
    const provider = {
      id: "hidden-ci",
      issuer: "private.example",
      subject: "deployment",
      predicate: "built",
      algorithm: "ES256",
      maxLifetimeMs: 60000,
      publicKey: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
    };
    sql.exec("UPDATE trust_settings SET providers=?", JSON.stringify([provider]));
    const snapshot = await (await browser.post("sharing/snapshot")).json<{ revision: string }>();
    const { revision } = snapshot;
    expect(snapshot).toMatchObject({ trust: { providers: [] } });
    expect(
      (
        await browser.post("sharing/review", {
          viewer: "owner",
          requestId: crypto.randomUUID(),
          revision,
          trust: { defaultAgeMs: 3600000, providers: [provider] },
        })
      ).status,
    ).toBe(409);
    const review = await browser.post("sharing/review", {
      viewer: "owner",
      requestId: crypto.randomUUID(),
      revision,
      trust: { defaultAgeMs: 3600000, providers: [] },
    });
    expect(review.status).toBe(200);
    const body = await review.json();
    const commit = async () =>
      (await browser.post("sharing/commit", body)).json<{ state: string; parent: string }>();
    const { parent } = await commit();
    const [view] = await browser.inbox(parent);
    expect(JSON.stringify([snapshot, body, view])).not.toMatch(/hidden-ci|private.example/);
    expect(view?.op).toBe("identity.trust");
    expect(view?.rows).toMatchObject([
      { kind: "verification", label: expect.stringContaining("Cloudflare") },
    ]);
    const [row] = view!.rows;
    const challenge = {
      purpose: "access",
      response: { requestId: parent, rowId: row!.id, nonce: row!.nonce, action: "verify" },
    };
    const { nonce } = await (await browser.post("challenge", challenge)).json<{ nonce: string }>();
    expect((await browser.post("/op/passkey/identity/respond", { ...challenge, nonce })).status).toBe(200);
    expect(sql.exec("SELECT default_age_ms FROM trust_settings").one().default_age_ms).toBe(600000);
    expect(await commit()).toEqual({ state: "committed" });
    expect(sql.exec("SELECT default_age_ms, providers FROM trust_settings").one()).toEqual({
      default_age_ms: 3600000,
      providers: JSON.stringify([provider]),
    });
  },
);

scenario(
  "Undo of an older change never brings back what a sharing change took away",
  async ({ sql, admin, snapshot }) => {
    const run = async (name: string, input: object) => {
      const response = await admin.legacy("/op/passkey/" + name, input);
      return response.json<{ ok: boolean; data: { wireId: string; changeId: string } }>();
    };
    const fields = {
      targetKind: "room",
      targetId: "garden",
      who: "sam",
      level: "control",
      ops: null,
      endsAt: null,
    } as const;
    const ordinary = { ...fields, asks: null, needsPasskey: false };
    const share = async (edit: object) => {
      const review = await admin.post("sharing/review", {
        viewer: "owner",
        requestId: crypto.randomUUID(),
        revision: (await snapshot()).revision,
        wires: [edit],
      });
      expect(await (await admin.post("sharing/commit", await review.json())).json()).toEqual({
        state: "committed",
      });
    };
    const later = { ok: false, error: { message: expect.stringMatching(/later change touches/) } };
    for (const edit of [
      { delete: true },
      { ...fields, level: "view", requirements: [] },
      { ...fields, level: "view", requirements: [second, approval] },
    ]) {
      const made = await run("wire.set", { ...ordinary, wireId: null });
      expect(made).toMatchObject({ ok: true });
      const id = made.data.wireId;
      const ended = await run("wire.set", { ...ordinary, wireId: id, endsAt: Date.now() + 3_600_000 });
      expect(ended).toMatchObject({ ok: true });
      await share({ id, ...edit });
      const stored = () => sql.exec("SELECT level,ends_at FROM wires WHERE id=?", id).toArray();
      const after = stored();
      for (const { changeId } of [ended.data, made.data])
        expect(await run("change.undo", { changeId })).toMatchObject(later);
      expect(stored()).toEqual(after);
      const [last] = sql.exec<{ id: number }>("SELECT id FROM changes ORDER BY id DESC LIMIT 1").toArray();
      expect(await run("change.undo", { changeId: String(last!.id) })).toMatchObject({
        ok: false,
        error: { code: "refused", message: expect.stringMatching(/Review the current access/) },
      });
    }
  },
);

for (const verifier of ["oauth", "proxy_token"] as const)
  scenario(
    "revoking the last " + verifier + " grant retires the credential atomically",
    async ({ sql, admin, snapshot, flags }) => {
      const who = "delegated";
      putMember(sql, {
        id: who,
        kind: "leaf",
        verifier,
        externalId: verifier === "oauth" ? "connection" : "app:nonce",
        body: {},
      });
      const wire = {
        ...owner,
        id: "restricted",
        targetKind: "card",
        targetId: "app",
        who,
        level: "use",
        ops: [verifier === "oauth" ? "card.read" : "proxy.call"],
        endsAt: Date.now() + 3600000,
      } as const;
      putWire(sql, wire);
      if (verifier === "oauth") {
        putCard(sql, card("other"));
        putWire(sql, { ...wire, id: "other-grant", targetId: "other" });
        sql.exec(`INSERT INTO oauth_clients
        (client_id,kind,client_name,redirect_uris,token_endpoint_auth_method,allows_refresh,metadata,created_at,last_used_at)
        VALUES ('client','dcr','Example','["https://app.example/cb"]','none',1,'{}',1,1)`);
        sql.exec(
          `INSERT INTO oauth_connections
        (id,client_id,client_name,redirect_host,issuer,resource,scope,allows_refresh,card_ids,member_id,granted_by,state,created_at,expires_at)
        VALUES ('connection','client','Example','app.example','https://home.example','https://home.example/oauth/mcp',
        'mcp:read',1,'["app","other"]','delegated','owner','connected',1,?)`,
          wire.endsAt,
        );
        for (const kind of ["access", "refresh"])
          sql.exec(
            `INSERT INTO oauth_tokens
          (token_hash,connection_id,kind,family_id,generation,issuer,resource,issued_at,expires_at)
          VALUES (?,'connection',?,'family',1,'https://home.example','https://home.example/oauth/mcp',1,?)`,
            (kind === "access" ? "a" : "b").repeat(64),
            kind,
            wire.endsAt,
          );
      }
      const review = async (edit: unknown) =>
        admin.post("sharing/review", {
          viewer: "owner",
          requestId: crypto.randomUUID(),
          revision: (await snapshot()).revision,
          wires: [edit],
        });
      const grant = {
        who,
        level: "use",
        targetKind: "card",
        targetId: "app",
        ops: null,
        endsAt: null,
        requirements: [],
      };
      expect((await review({ ...grant, id: crypto.randomUUID() })).status).toBe(409);
      expect((await review({ ...grant, id: wire.id, who: "sam" })).status).toBe(409);
      if (verifier === "oauth") {
        const first = await review({ id: "other-grant", delete: true });
        expect(await (await admin.post("sharing/commit", await first.json())).json()).toEqual({
          state: "committed",
        });
        expect(sql.exec("SELECT id FROM wires WHERE who=?", who).toArray()).toEqual([{ id: wire.id }]);
        expect(sql.exec("SELECT state FROM oauth_connections").one().state).toBe("connected");
        expect(sql.exec("SELECT 1 FROM oauth_tokens WHERE revoked_at IS NULL").toArray()).toHaveLength(2);
      }
      const result = await review({ id: wire.id, delete: true });
      expect(result.status).toBe(200);
      const body = await result.json();
      const commit = () => admin.post("sharing/commit", body);
      flags.fail = true;
      expect((await commit()).ok).toBe(false);
      expect(sql.exec("SELECT id FROM members WHERE id=?", who).toArray()).toHaveLength(1);
      expect(sql.exec("SELECT id FROM wires WHERE id=?", wire.id).toArray()).toHaveLength(1);
      if (verifier === "oauth")
        expect(sql.exec("SELECT 1 FROM oauth_tokens WHERE revoked_at IS NULL").toArray()).toHaveLength(2);
      flags.fail = false;
      expect(await (await commit()).json()).toEqual({ state: "committed" });
      expect(sql.exec("SELECT id FROM members WHERE id=?", who).toArray()).toHaveLength(0);
      // History names the credential, so Undo of an older change cannot miss that it went.
      const [last] = sql
        .exec<{ patch: string }>("SELECT patch FROM changes ORDER BY id DESC LIMIT 1")
        .toArray();
      expect(JSON.parse(last!.patch)).toMatchObject([
        { table: "wires", id: wire.id, before: { who } },
        { table: "members", id: who, before: { member: { id: who, verifier } } },
      ]);
      expect(sql.exec("SELECT id FROM wires WHERE id=?", wire.id).toArray()).toHaveLength(0);
      if (verifier === "oauth") {
        expect(sql.exec("SELECT 1 FROM oauth_tokens WHERE revoked_at IS NULL").toArray()).toHaveLength(0);
        expect(sql.exec("SELECT state,member_id FROM oauth_connections").one()).toEqual({
          state: "revoked",
          member_id: null,
        });
      }
    },
  );

scenario(
  "enrollment is offered only for immediate member.set on a representable graph",
  async ({ sql, admin, login, grant }) => {
    const sam = await login("sam");
    const access = async (actor: typeof sam) =>
      (await actor.op("state.access", { _passive: true, cardId: "app" })).json();
    expect(await access(admin)).toMatchObject({ data: { canEnroll: true } });
    putWire(sql, { ...owner, id: "member", who: "sam", needsPasskey: true, ops: ["member.set"] });
    expect(await access(sam)).toMatchObject({ data: { canEnroll: false, canInvite: false } });
    putWire(sql, { ...owner, id: "member", who: "sam", ops: ["member.set"] });
    expect(await access(sam)).toMatchObject({ data: { canEnroll: true, canInvite: false } });
    await grant([verification]);
    expect(await access(admin)).toMatchObject({ data: { canEnroll: false } });
  },
);

scenario(
  "a combined share never stops ordinary operations, Pause, agents or the alarm",
  async ({ sql, map, grant, login, admin }) => {
    putMember(sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot.access", body: {} });
    putWire(sql, { ...owner, id: "bot", who: "bot" });
    const bot = await accessToken("admin", { common_name: "bot.access" });
    const agent = (name: string, body = {}) =>
      admin.post("/op/" + name, body, { "cf-access-jwt-assertion": bot }, false);
    await grant([second, approval]);
    await grant([approval, verification], "jo");
    for (const [i, call] of [
      admin.legacy.bind(null),
      (p: string, b: object) => agent(p.slice(4), b),
    ].entries())
      expect(
        await (await call("/op/room.create", { name: "Yard" + i, parentRoomId: "garden" })).json(),
      ).toMatchObject({ ok: true });
    expect(await (await agent("state.read")).json()).toMatchObject({ ok: true });
    for (const paused of [true, false])
      expect(await (await admin.legacy("/op/pause.set", { paused })).json()).toMatchObject({
        data: { paused },
      });
    await map.alarm();
    // Two approvers exceed one Ask, so the ordinary kernel grants Sam nothing. Jo keeps the passkey and the Ask.
    const sam = await login("sam");
    expect((await sam.legacy("/op/room.create", { name: "No", parentRoomId: "garden" })).status).toBe(403);
    const jo = await login("jo");
    expect(
      await (await jo.legacy("/op/room.create", { name: "No", parentRoomId: "garden" })).json(),
    ).toMatchObject({
      ok: false,
      error: { code: "passkey" },
    });
    expect(
      await (await jo.legacy("/op/passkey/room.create", { name: "No", parentRoomId: "garden" })).json(),
    ).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(sql.exec("SELECT 1 FROM rooms WHERE name='No'").toArray()).toEqual([]);
  },
);
scenario(
  "ordinary clients refuse to edit a combined share, and deletion of its Room removes it",
  async ({ sql, grant, admin }) => {
    const { body } = await grant([approval, verification]);
    const { id } = (body as { proposal: { wires: { id: string }[] } }).proposal.wires[0]!;
    const refused = {
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("under Share") },
    };
    expect(await (await admin.legacy("/op/wire.delete", { wireId: id })).json()).toMatchObject(refused);
    const { needsPasskey, asks, level, ops, endsAt } = owner;
    const plain = {
      wireId: id,
      targetKind: "room",
      targetId: "garden",
      who: "sam",
      needsPasskey,
      asks,
      level,
      ops,
      endsAt,
    };
    expect(await (await admin.legacy("/op/wire.set", plain)).json()).toMatchObject(refused);
    expect(sql.exec("SELECT 1 FROM wire_requirements WHERE wire_id=?", id).toArray()).toHaveLength(1);
    expect(await (await admin.legacy("/op/room.delete", { roomId: "garden" })).json()).toMatchObject({
      ok: true,
    });
    expect(sql.exec("SELECT 1 FROM wire_requirements").toArray()).toEqual([]);
    expect(sql.exec("SELECT 1 FROM wires WHERE id=?", id).toArray()).toEqual([]);
  },
);

scenario("an ordinary request says which command strangers can start too", async ({ sql, login }) => {
  opensToStrangers(sql, "owner");
  putWire(sql, { ...owner, id: "asks", who: "sam", asks: "owner" });
  const sam = await login("sam");
  const who = KERNEL_SETS.signedIn.id;
  const grant = { targetKind: "card", targetId: "site", level: "use", ops: null, needsPasskey: false };
  for (const [name, input] of [
    ["wire.set", { ...grant, asks: null, endsAt: null, wireId: null, who }],
    ["wire.share", { ...grant, asks: null, endsAt: null, who: [{ memberId: who }] }],
  ] as const) {
    const asked = await (await sam.legacy("/op/" + name, input)).json<{ askId: AskId }>();
    expect(asked.askId, name).toBeTypeOf("string");
    expect(JSON.stringify(getAsk(sql, asked.askId)!.spec), name).toContain(SAYS);
  }
});

describe("a person whose share needs a passkey, at a command line", () => {
  type Answer = {
    ok: boolean;
    askId?: string;
    identityRequest?: true;
    data?: object;
    error?: { code: string; message: string };
  };
  const values = (key: string) => ({ cardId: "app", key, value: "1", preview: false });
  const cli = (name: string, test: (f: Awaited<ReturnType<typeof world>>) => Promise<void>) =>
    scenario(name, async (f) => test(await world(f)));
  async function world(f: Awaited<ReturnType<typeof fixture>>) {
    const { sql, login } = f;
    putCard(sql, card("app", { roomId: "garden" }));
    putWire(sql, { ...owner, id: "sam", targetId: "garden", who: "sam", needsPasskey: true });
    const terminal = await login("sam");
    const phone = await login("sam", true);
    const call = async (name: string, body: object, parent?: string, from = terminal) =>
      (await from.op(name, body, parent, crypto.randomUUID())).json<Answer>();
    /** The passkey prompt on the phone. */
    const verify = async (id: string, from = phone) => {
      const challenge = { purpose: "access", response: await phone.action(id, "verify") };
      const { nonce } = await (await from.post("challenge", challenge)).json<{ nonce: string }>();
      const reply = await from.post("/op/passkey/identity/respond", { ...challenge, nonce });
      expect(await reply.json()).toEqual({ accepted: true });
    };
    const asks = async (name: string, body: object, from = terminal) => {
      const answer = await call(name, body, undefined, from);
      expect(answer, name + JSON.stringify(answer)).toMatchObject({ ok: false, identityRequest: true });
      return answer.askId!;
    };
    /** One verified command, which opens the ten minutes. */
    const open = async () => {
      const id = await asks("jobs.list", { cardId: "app" });
      await verify(id);
      expect(await call("jobs.list", { cardId: "app" }, id)).toMatchObject({ ok: true });
    };
    const share = (targetId: string, who: string, requirements: object[]) =>
      changeIdentity(
        f.storage,
        {
          revision: identitySnapshot(sql).revision,
          wires: [
            {
              id: targetId + "-" + who,
              targetKind: "room",
              targetId,
              level: "control",
              who,
              ops: null,
              endsAt: null,
              requirements,
            } as never,
          ],
        },
        { extendedWrites: true, supported: () => true, authorize: () => true },
      );
    return { ...f, terminal, phone, call, verify, asks, open, share };
  }

  cli("verifies once on the phone, and then uses every operation for ten minutes", async (f) => {
    const id = await f.asks("jobs.list", { cardId: "app" });
    expect(await f.asks("jobs.list", { cardId: "app" })).toBe(id);
    const [view] = await f.phone.inbox(id);
    expect(view).toMatchObject({ op: "jobs.list", login: { current: false, minutes: 10 } });
    await f.verify(id);
    expect(await f.call("jobs.list", { cardId: "app" }, id)).toMatchObject({ ok: true });
    expect(await f.phone.inbox(id)).toMatchObject([{ state: "consumed" }]);
    for (const [name, body] of [
      ["values.set", values("PORT")],
      ["card.set_data", { cardId: "app", notes: "one" }],
      ["card.move", { cardId: "app", toRoomId: PRIVATE_ROOM_ID }],
    ] as const)
      expect(await f.call(name, body), name).not.toHaveProperty("askId");
    expect(getCard(f.sql, "app")).toMatchObject({ notes: "one" });
  });

  cli("asks again after the ten minutes", async (f) => {
    await f.open();
    f.sql.exec("UPDATE verification_proofs SET issued=issued-600000");
    await f.asks("values.set", values("PORT"));
  });

  cli("also for an operation that checks its caller itself", async (f) => {
    putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    const files = [{ path: "index.html", contentType: "text/html", sha256: "0".repeat(64) }];
    const manifest = { key: "site", move: false, files, hostnames: [] };
    for (const [name, body] of [
      ["release.deploy", { cardId: "site", manifest }],
      ["secrets.list", { cardId: "app" }],
      ["deploy.ensure_card", { cardId: "site", key: "site", driver: "site", hostnames: [] }],
    ] as const) {
      const id = await f.asks(name, body);
      f.sql.exec("DELETE FROM verification_proofs");
      await f.verify(id);
      expect((await f.call(name, body, id)).error?.code, name).not.toBe("refused");
      f.sql.exec("DELETE FROM verification_proofs");
    }
  });

  // `verifyFirst` runs the call again from its start, so nothing may have happened before.
  cli("does nothing before it asks, whatever the operation", async (f) => {
    putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    const own = /^(request_|verification_|auth_|command_|prompt|staged$)/;
    const tables = f.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_%' ESCAPE '\\'",
      )
      .toArray()
      .filter(({ name }) => !own.test(name));
    const kept = () =>
      tables.flatMap(({ name }) =>
        f.sql
          .exec(`SELECT * FROM "${name}"`)
          .toArray()
          // When each operation was last used, for Health.
          .filter((row) => row["key"] !== "operation_usage")
          .map((row) => JSON.stringify([name, row])),
      );
    const files = [{ path: "index.html", contentType: "text/html", sha256: "0".repeat(64) }];
    const inputs: Record<string, object> = {
      ...(JSON.parse(
        JSON.stringify(samples).replaceAll('"c1"', '"app"').replaceAll('"r1"', '"garden"'),
      ) as typeof samples),
      "secrets.set": { cardId: "app", key: "TOKEN", value: "x", preview: false },
      "site.configure": { cardId: "app", active: {} },
      "actions.configure": { cardId: "app", actions: {} },
      "proxy.configure": { cardId: "app", proxy: { endpoints: {} } },
      "release.deploy": { cardId: "site", manifest: { key: "site", move: false, files, hostnames: [] } },
      "deploy.ensure_card": { cardId: "site", key: "site", driver: "site", hostnames: [] },
    };
    const asked: string[] = [];
    for (const name of Object.keys(contracts(f.storage).all)) {
      const before = kept();
      const answer = await f.call(name, inputs[name] ?? { cardId: "app" });
      if (answer.identityRequest) {
        asked.push(name);
        expect(kept(), name).toEqual(before);
      }
      f.sql.exec("DELETE FROM request_parents");
    }
    expect(asked).toEqual(expect.arrayContaining(["release.deploy", "deploy.ensure_card", "secrets.list"]));
    expect(asked.length).toBeGreaterThan(25);
  });

  for (const parent of [true, false])
    cli(`goes on after a restart, ${parent ? "with the request" : "with its own ID alone"}`, async (f) => {
      const send = async (id?: string) =>
        (await f.terminal.op("room.rename", input, id, "rename")).json<Answer>();
      const { askId } = await send();
      await f.verify(askId!);
      f.restart();
      const done = await send(parent ? askId : undefined);
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
      expect(await send(parent ? askId : undefined)).toEqual(done);
      expect(f.room()).toBe("Orchard");
      expect(f.sql.exec("SELECT 1 FROM changes WHERE member='sam'").toArray()).toHaveLength(1);
    });

  cli("asks also where only the release names the card, and never for a passive read", async (f) => {
    putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    const files = [{ path: "index.html", contentType: "text/html", sha256: "0".repeat(64) }];
    const manifest = { key: "site", move: false, files, hostnames: [] };
    const release = { cardId: "site", requestId: "build-1", manifest };
    const id = await f.asks("release.deploy", release);
    await f.verify(id);
    expect(await f.call("release.deploy", release, id)).toMatchObject({ ok: true });
    f.sql.exec("UPDATE verification_proofs SET issued=issued-600000");
    await f.asks("release.inspect", { requestId: "build-1" });
    f.sql.exec("DELETE FROM request_parents");
    for (const [name, body] of [
      ["state.readiness", { _passive: true, call: { op: "exec.run", input: { cardId: "app" } } }],
      ["secrets.names", { _passive: true, cardId: "app" }],
    ] as const)
      expect(await f.call(name, body), name).not.toHaveProperty("askId");
    expect(
      await f.call("state.readiness", {
        _passive: true,
        call: { op: "jobs.list", input: { cardId: "app" } },
      }),
    ).toMatchObject({ ok: true });
    expect(f.sql.exec("SELECT 1 FROM request_parents").toArray()).toEqual([]);
  });

  cli("says what a call of an outside plugin lacks before anybody verifies", async (f) => {
    putCard(f.sql, card("box", { capabilities: { place: { kind: "machine" } } }));
    putCard(f.sql, card("tree", { roomId: "garden", placeId: "box", capabilities: { "external:acme": {} } }));
    const schema = { type: "object", properties: { fruit: { type: "string" } }, required: ["fruit"] };
    const ops = [{ name: "acme.deploy", mode: "call", level: "control" }];
    const recipe = { schema, env: false, backup: false };
    const plugins = [{ plugin: "acme", version: "1.0.0", external: true, ops, recipe }];
    const bridge = f.map["bridge"]() as unknown as { socketOf: (id: string) => unknown };
    vi.spyOn(bridge, "socketOf").mockImplementation((id) =>
      id === "box" ? { attachment: { plugins } } : null,
    );
    expect(await f.call("acme.deploy", { cardId: "tree", config: {} })).toMatchObject({
      error: { code: "invalid", message: expect.stringContaining("fruit") },
    });
    await f.asks("acme.deploy", { cardId: "tree", config: { fruit: "apple" } });
  });

  cli("gives access on as after a passkey login", async (f) => {
    putWire(f.sql, { ...owner, id: "sam", who: "sam", needsPasskey: true });
    await f.open();
    const dana = { create: { verifier: "person", externalId: "dana@example.com" } };
    const wire = {
      targetKind: "room",
      targetId: "garden",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    };
    const shared = await f.call("wire.share", { ...wire, who: [dana] });
    expect(shared, JSON.stringify(shared)).toMatchObject({ ok: true });
    for (const [name, body] of [
      ["member.set", { memberId: null, kind: "set", name: "Crew", memberIds: [] }],
      ["machine.join", { name: "Attic", roomId: "garden" }],
      ["room.rename", input],
    ] as const) {
      const answer = await f.call(name, body);
      // Joining a machine stops later, because this kitshn has no Cloudflare account.
      expect(answer.askId ?? answer.error?.code ?? "ok", name).toBe(
        name === "machine.join" ? "internal" : "ok",
      );
      if (name === "room.rename") {
        const { changeId } = answer.data as { changeId: string };
        expect(await f.call("change.undo", { changeId })).toMatchObject({ ok: true });
      }
    }
  });

  cli("counts for this login only", async (f) => {
    await f.open();
    const other = await f.login("sam");
    await f.asks("values.set", values("PORT"), other);
    await f.asks("values.set", values("PORT"), f.phone);
    // An agent that the computer vouches for never goes with the login of the person.
    const attested = { "Kitshn-Identity": "1", "x-kitshn-attest": "agent" };
    expect((await f.terminal.post("/op/values.set", values("PORT"), attested)).status).toBe(403);
  });

  cli("never answers a request", async (f) => {
    await f.open();
    putWire(f.sql, { ...owner, id: "jo", targetId: "garden", who: "jo", asks: "sam" });
    const jo = await f.login("jo");
    const asked = await f.call("card.set_data", { cardId: "app", notes: "jo" }, undefined, jo);
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.call("ask.answer", answer)).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining("Do it in the map") },
    });
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.share("garden", "jo", [{ kind: "approval", memberId: "sam", self: true }, approval]);
    const several = (await f.call("room.rename", input, undefined, jo)).askId!;
    const response = await f.terminal.action(several, "approve");
    expect((await f.terminal.post("respond", { response })).status).toBe(409);
  });

  cli("opens no stricter share, and nothing that an owner does in person", async (f) => {
    await f.open();
    putRoom(f.sql, { id: "safe", name: "Safe", parentRoomId: null });
    putCard(f.sql, card("vault", { roomId: "safe" }));
    for (const requirement of [
      { ...verification, maxAgeMs: 60_000 },
      { ...verification, maxAgeMs: 0 },
      { ...verification, methods: ["trusted-device"] },
    ]) {
      f.share("safe", "sam", [requirement]);
      expect(await f.call("values.set", { ...values("PORT"), cardId: "vault" })).toMatchObject({ ok: false });
    }
    putWire(f.sql, { ...owner, needsPasskey: true });
    const own = await f.login("owner");
    const phone = await f.login("owner", true);
    const id = await f.asks("jobs.list", { cardId: "app" }, own);
    const challenge = { purpose: "access", response: await phone.action(id, "verify") };
    const { nonce } = await (await phone.post("challenge", challenge)).json<{ nonce: string }>();
    await phone.post("/op/passkey/identity/respond", { ...challenge, nonce });
    expect(await f.call("jobs.list", { cardId: "app" }, id, own)).toMatchObject({ ok: true });
    for (const [name, body] of [
      ["copies.list", {}],
      ["identity.set", { enabled: true }],
    ] as const)
      expect(await f.call(name, body, undefined, own), name).toMatchObject({
        ok: false,
        error: {
          code: "refused",
          message: `${name} needs you in person, with your passkey. Do it in the map.`,
        },
      });
  });

  cli("a trusted device opens the ten minutes, unless a share takes only the passkey", async (f) => {
    await f.open();
    f.sql.exec(
      "INSERT INTO verification_keys SELECT 'key',member,authority,'native','{}',0,0 FROM auth_sessions WHERE member='sam' LIMIT 1",
    );
    f.sql.exec(
      "UPDATE verification_proofs SET method='native',key_id='key',digest=NULL,provider_issued=NULL",
    );
    expect(await f.call("values.set", values("PORT"))).not.toHaveProperty("askId");
    putRoom(f.sql, { id: "safe", name: "Safe", parentRoomId: null });
    f.share("safe", "sam", [{ ...verification, methods: ["access-passkey"] }]);
    await f.asks("values.set", values("HOST"));
  });

  cli("asks nobody twice when a share needs an approval too", async (f) => {
    putWire(f.sql, {
      ...owner,
      id: "sam",
      targetId: "garden",
      who: "sam",
      needsPasskey: true,
      asks: "owner",
    });
    // The map keeps such a request for both of them.
    const { askId, identityRequest } = await f.call("card.set_data", { cardId: "app", notes: "one" });
    expect([typeof askId, identityRequest]).toEqual(["string", true]);
    f.sql.exec("DELETE FROM request_parents");
    expect(await f.call("jobs.list", { cardId: "app" })).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining("Do it in the map") },
    });
    expect(f.sql.exec("SELECT 1 FROM request_parents").toArray()).toEqual([]);
  });

  cli("asks nobody to verify for a call that a person makes on the spot", async (f) => {
    putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    expect(await f.call("site.go_back", { cardId: "site", to: "2026-12-20T10:00:00Z" })).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining("Do it in the map") },
    });
    expect(f.sql.exec("SELECT 1 FROM request_parents").toArray()).toEqual([]);
  });

  cli("ends with a logout, a revoked login, a Pause and a lockdown", async (f) => {
    for (const lockdown of [false, true]) {
      await f.open();
      putMeta(f.sql, "pause_mode", "off");
      for (const body of [{ paused: true, lockdown }, { paused: false }])
        expect(await f.call("pause.set", body, undefined, f.admin as never)).toMatchObject({ ok: true });
      await f.asks("values.set", values("PORT"));
    }
    await f.open();
    const { sessions } = await (await f.phone.post("inbox")).json<{ sessions: { id: string }[] }>();
    for (const { id } of sessions) await f.phone.post("revoke", { kind: "sessions", target: id });
    expect([401, 403]).toContain((await f.terminal.op("values.set", values("PORT"))).status);
    const again = await f.login("sam", false, 6);
    const id = await f.asks("jobs.list", { cardId: "app" }, again);
    await f.verify(id);
    expect(await f.call("jobs.list", { cardId: "app" }, id, again)).toMatchObject({ ok: true });
    await again.post("logout");
    expect([401, 403]).toContain((await again.op("values.set", values("PORT"))).status);
  });
});

describe("History lists the requests that several people decide", () => {
  type F = Awaited<ReturnType<typeof fixture>>;
  type Login = Awaited<ReturnType<F["login"]>>;
  const isAsk = (item: HistoryItem): item is HistoryAskItem => item.kind === "ask";
  const asks = async (who: Login, query?: string) => (await who.history(query)).items.filter(isAsk);
  /** Sam asks from a login at the terminal, and reads in a browser. The owner and Jo decide. */
  const start = async (f: F) => {
    const ops = ["room.rename", "wire.set", "wire.delete"];
    putWire(f.sql, { ...owner, id: "second", who: "jo", targetId: "garden", ops });
    await f.grant([second, approval]);
    const terminal = await f.login("sam", false, 9);
    named(f);
    const [sam, jo] = [await f.login("sam", true), await f.login("jo", true)];
    f.sql.exec("UPDATE auth_sessions SET name='Safari' WHERE name<>'Chrome on a Mac' AND member='sam'");
    let count = 0;
    const ask = async (from = terminal) => {
      const name = "Name" + ++count;
      const reply = await from.op("room.rename", { ...input, name }, undefined, name);
      const said = await reply.json<{ askId: string }>();
      expect(said).toMatchObject({ askId: expect.any(String) });
      return said.askId;
    };
    const answer = async (who: Login, id: string, action: "approve" | "deny") =>
      expect((await who.post("respond", { response: await who.action(id, action) })).status).toBe(200);
    return { terminal, sam, jo, ask, answer };
  };

  scenario("in the rows of the ordinary ones, to exactly those who may open its page", async (f) => {
    const { sam, jo, ask, answer } = await start(f);
    const askId = await ask();
    await answer(jo, askId, "approve");
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "kim@example.com",
      body: {},
    });
    putWire(f.sql, { ...owner, id: "kims", who: "kim" });
    const kim = await f.login("kim", true);
    const all = { sam, jo, owner: f.admin, kim };
    for (const [name, who] of Object.entries(all)) {
      const [page] = await who.inbox(askId);
      const [row, ...more] = await asks(who);
      expect(more).toEqual([]);
      // Kim owns everything, and still does not see this page.
      expect([name, row?.askId ?? null]).toEqual([name, page ? askId : null]);
      if (!page || !row) continue;
      expect(row).toMatchObject({
        several: true,
        readable: true,
        state: "pending",
        op: page.op,
        text: page.text,
        effects: page.effects,
        actorId: "sam",
        actorName: page.names!.caller,
        approverName: "jo and owner",
        answeredByName: "jo",
        roomId: "garden",
        at: page.expiresAt - 24 * 60 * 60 * 1000,
        expiresAt: page.expiresAt,
      });
    }
    expect((await asks(kim)).length).toBe(0);
    // Only Sam reads which login of theirs it was.
    expect((await asks(sam))[0]!.from).toBe("Chrome on a Mac");
    for (const who of [jo, f.admin]) expect((await asks(who))[0]).not.toHaveProperty("from");
    const own = await ask(sam);
    expect((await asks(sam)).find((row) => row.askId === own)).not.toHaveProperty("from");
  });

  scenario("with how each ended, under the same filters and counts", async (f) => {
    const { terminal, sam, jo, ask, answer } = await start(f);
    const denied = await ask();
    await answer(jo, denied, "approve");
    await answer(f.admin, denied, "deny");
    const ran = await ask();
    for (const who of [jo, f.admin]) await answer(who, ran, "approve");
    expect((await terminal.op("room.rename", { ...input, name: "Name2" }, ran, "Name2")).status).toBe(200);
    const [open, back, gone] = [await ask(), await ask(), await ask()];
    await sam.op("ask.cancel", { askId: back }, undefined, "back");
    f.sql.exec("UPDATE request_parents SET closed='stale',closed_at=? WHERE id=?", Date.now(), gone);
    const rows = await asks(f.admin);
    const of = (id: string) => rows.find((row) => row.askId === id);
    // The page does not say who denied it, so neither does the row.
    expect(of(denied)).toMatchObject({ state: "denied", canceled: false, answeredByName: null });
    expect(of(ran)).toMatchObject({ state: "approved", answeredByName: "jo and owner" });
    expect(of(open)).toMatchObject({ state: "pending", answeredByName: null });
    expect(of(back)).toMatchObject({ state: "denied", canceled: true, takenBackBy: "sam" });
    expect(of(gone)).toMatchObject({ state: "expired" });
    const ids = async (query: string) => new Set((await asks(f.admin, query)).map(({ askId }) => askId));
    const every = new Set([denied, ran, open, back, gone]);
    expect(await ids("?status=running")).toEqual(new Set([open]));
    expect(await ids("?status=failed")).toEqual(new Set([denied, gone]));
    expect(await ids("?category=failures")).toEqual(new Set([denied, gone]));
    expect(await ids("?category=access")).toEqual(every);
    expect(await ids("?category=map")).toEqual(new Set());
    expect(await ids("?roomId=garden")).toEqual(every);
    expect(await ids("?roomId=private")).toEqual(new Set());
    expect(await ids("?actor=sam")).toEqual(every);
    expect(await ids("?actor=jo")).toEqual(new Set());
    expect(await ids("?q=canceled")).toEqual(new Set([back]));
    expect((await f.admin.history()).counts).toEqual({ running: 1, failed: 2 });
    // One line for one request, page by page, in the order of the whole.
    const { items } = await f.admin.history("?limit=200");
    const paged: string[] = [];
    for (let next: string | null = ""; next !== null;) {
      const page: HistoryResponse = await f.admin.history("?limit=2" + (next && "&before=" + next));
      paged.push(...page.items.map(({ key }) => key));
      next = page.next;
    }
    expect(paged).toEqual(items.map(({ key }) => key));
    expect(new Set(paged).size).toBe(paged.length);
  });

  scenario("also a change of shares", async (f) => {
    await f.grant([approval]);
    const id = identitySnapshot(f.sql).wires.find(({ who }) => who === "sam")!.id;
    const sam = await f.login("sam", true);
    const { revision } = await (await sam.post("sharing/snapshot")).json<{ revision: string }>();
    const proposal = {
      viewer: "sam",
      revision,
      requestId: crypto.randomUUID(),
      wires: [{ id, delete: true }],
    };
    const review = await (await sam.post("sharing/review", proposal)).json();
    const { parent } = await (await sam.post("sharing/commit", review)).json<{ parent: string }>();
    // Another object of the same kitshn has nothing loaded yet.
    f.restart();
    for (const who of [sam, f.admin]) {
      const [page] = await who.inbox(parent);
      expect(await asks(who)).toMatchObject([
        { askId: parent, state: "pending", op: page!.op, text: page!.text },
      ]);
    }
  });

  scenario("and never tells the same thing twice", async (f) => {
    const { sam, ask } = await start(f);
    const [back, theirs] = [await ask(sam), await ask()];
    await f.admin.op("ask.cancel", { askId: back }, undefined, "back");
    expect((await disown(sam, theirs))[0]).toBe(200);
    const lines = async (who: Login) =>
      (await who.history()).items.flatMap((item) =>
        item.kind === "change"
          ? item.op.startsWith("request.")
            ? [item.op]
            : []
          : isAsk(item)
            ? [item.askId]
            : [],
      );
    expect((await lines(f.admin)).toSorted()).toEqual([back, theirs].toSorted());
    const rows = await asks(f.admin);
    expect(rows.find((row) => row.askId === theirs)).toMatchObject({ canceled: true, disowned: true });
    expect(rows.find((row) => row.askId === back)).toMatchObject({ canceled: true, takenBackBy: "owner" });
    // An owner who may not open the page still reads what happened, and so does everybody once the page is gone.
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "kim@example.com",
      body: {},
    });
    putWire(f.sql, { ...owner, id: "kims", who: "kim" });
    const both = ["request.cancel", "request.disown"];
    expect((await lines(await f.login("kim", true))).toSorted()).toEqual(both);
    f.sql.exec("DELETE FROM request_parents");
    expect((await lines(f.admin)).toSorted()).toEqual(both);
  });

  scenario("without a write, also where a look at the page would end the request", async (f) => {
    const { jo, sam, ask } = await start(f);
    const askId = await ask();
    putMeta(f.sql, "pause_mode", "pause");
    const stored = () =>
      ["request_parents", "request_rows", "request_answers", "request_prompts", "staged"].map((table) =>
        f.sql.exec(`SELECT * FROM ${table}`).toArray(),
      );
    const before = stored();
    // It says what the page would say.
    expect(await asks(sam)).toMatchObject([{ askId, state: "expired" }]);
    expect(await asks(jo)).toEqual([]);
    expect(stored()).toEqual(before);
    putMeta(f.sql, "pause_mode", "off");
    expect(await asks(sam)).toMatchObject([{ askId, state: "pending" }]);
    expect(await sam.inbox(askId)).toMatchObject([{ state: "pending" }]);
  });

  scenario("with the map read once for all of them", async (f) => {
    const { terminal, sam, jo, ask, answer } = await start(f);
    const id = await ask();
    for (const who of [jo, f.admin]) await answer(who, id, "approve");
    expect((await terminal.op("room.rename", { ...input, name: "Name1" }, id, "Name1")).status).toBe(200);
    const more = 40;
    for (let n = 1; n <= more; n++) {
      const next = crypto.randomUUID();
      f.sql.exec(
        `INSERT INTO request_parents SELECT ?, caller, json_set(frozen,'$.id',?,'$.expiresAt',expires_at-?), attempt,
          expires_at-?, closed, closed_at FROM request_parents WHERE id=?`,
        next,
        next,
        n,
        n,
        id,
      );
      for (const [table, columns] of [
        ["request_rows", "id, requirement, nonce"],
        ["request_answers", "row_id, principal, decision"],
        ["request_operation_refs", "projection"],
      ])
        f.sql.exec(`INSERT INTO ${table} SELECT ?, ${columns} FROM ${table} WHERE parent=?`, next, id);
    }
    const { storage } = (f.map as unknown as { ctx: { storage: DurableObjectStorage } }).ctx;
    for (const who of [sam, f.admin]) {
      expect(await asks(who)).toHaveLength(more + 1);
      const plain = Object.getOwnPropertyDescriptor(storage, "sql");
      const { sql: value, cost } = trackSql(storage.sql);
      Object.defineProperty(storage, "sql", { value, configurable: true });
      try {
        await who.history();
      } finally {
        if (plain) Object.defineProperty(storage, "sql", plain);
        else Reflect.deleteProperty(storage, "sql");
      }
      const { rowsRead, rowsWritten } = cost();
      expect(rowsWritten).toBe(0);
      expect(rowsRead).toBeLessThan(100 + 30 * more);
    }
  });

  scenario("not at all while combined approvals are off", async (f) => {
    const { sam, ask } = await start(f);
    await sam.op("ask.cancel", { askId: await ask(sam) }, undefined, "back");
    await ask();
    f.flags.enabled = false;
    const off = await f.admin.historyText();
    expect(off).toContain("request.cancel");
    expect(off).not.toContain("several");
    f.flags.enabled = true;
    expect(await f.admin.historyText()).toContain("several");
    f.sql.exec("DELETE FROM request_parents");
    expect(await f.admin.historyText()).toBe(off);
  });
});
