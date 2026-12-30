// `access/signed-in`: who may give a Site to anyone who signs in, what the approver reads, and the sign-in seats.
import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import { KERNEL_SETS, SIGNED_IN_SEATS } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  getMeta,
  putCard,
  putMember,
  putRoom,
  putWire,
  SEATS_META_KEY,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { SEATS_EVERY_MS, SEATS_STALE_MS, seatsUsed } from "../src/v3/kernel/seats.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const ANYONE = KERNEL_SETS.signedIn.id;
const ana = { verifier: "person", externalId: "ana@example.com" };
const agent = { verifier: "token", externalId: "agent.access" };
const shop = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };
const SHOP = "repo:acme/shop";
const LINE = /Anyone who proves an email address can sign in.*50 sign-in seats.*stop at 40/;

/** ana owns kitshn, and the agent and the repo ask her. The card `box-site` runs on a machine, `app` is no Site. */
async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "work", parentRoomId: null, name: "Work" });
    const site = (id: string, placeId: string | null) =>
      card(id, {
        roomId: "work",
        placeId,
        capabilities: { workload: { driver: "site", hostname: `${id}.example.com` } },
      });
    putCard(sql, card("box", { roomId: "work", capabilities: { place: {} } }));
    putCard(sql, site("site", null));
    putCard(sql, site("box-site", "box"));
    putCard(
      sql,
      card("app", { roomId: "work", capabilities: { "external:worker": { hostname: "app.example.com" } } }),
    );
    for (const [id, who] of Object.entries({ ana, agent, [SHOP]: shop }))
      putMember(sql, {
        id,
        kind: "leaf",
        verifier: who.verifier,
        externalId: who.externalId,
        body: { name: id },
      });
    putMember(sql, { id: "approvers", kind: "set", body: { name: "Approvers" } });
    addMemberEdge(sql, "approvers", "ana");
    putWire(sql, wire("w-owner", {}));
    putWire(sql, wire("w-agent", { who: "agent", asks: "ana" }));
    putWire(sql, wire("w-shop", { targetId: "work", who: SHOP, asks: "approvers" }));
  });
  return object;
}
interface Answer {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
}
const request = async <T>(object: string, who: object, path: string, body?: unknown) =>
  (await (
    await worker.fetch(
      new Request(`https://kit.example.com${path}`, {
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        headers: {
          [TEST_OBJECT_HEADER]: object,
          [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }),
        },
      }),
      testEnv,
    )
  ).json()) as T;
const op = (object: string, who: object, name: string, input: unknown) =>
  request<Answer>(object, who, `/op/${name}`, input);
const effects = async (object: string, askId: string | undefined) =>
  JSON.stringify((await request<{ effects: unknown }>(object, ana, `/api/asks/${askId}`)).effects);
const approve = (object: string, askId: string | undefined, extra = {}) =>
  op(object, ana, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...extra,
  });

const grant = {
  targetKind: "card",
  targetId: "site",
  level: "use",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
};
/** Each Wire that means nothing to a login with no Member. */
const BAD: Record<string, object> = {
  "a site on a machine": { targetId: "box-site" },
  "a card that is no site": { targetId: "app" },
  "a Room": { targetKind: "room", targetId: "work" },
  control: { level: "control" },
  "single ops": { ops: ["card.read"] },
  "a passkey": { needsPasskey: true },
  "an approver": { asks: "ana" },
};
const REFUSED = { code: "invalid", message: expect.stringMatching(/^Anyone who signs in (takes|can hold)/) };
const wiresTo = (object: string) =>
  inDb(object, (sql) => [...loadGraph(sql).wires.values()].filter((each) => each.who === ANYONE).length);
const asks = (object: string) =>
  inDb(object, (sql) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM asks").one().n);

describe("a Wire to Anyone who signs in", () => {
  it.each(Object.entries(BAD))("is refused with %s, before anybody is asked", async (_, bad) => {
    const object = await seed();
    for (const who of [ana, agent]) {
      const set = await op(object, who, "wire.set", { ...grant, ...bad, wireId: null, who: ANYONE });
      expect(set.error).toMatchObject(REFUSED);
      const share = await op(object, who, "wire.share", { ...grant, ...bad, who: [{ memberId: ANYONE }] });
      expect(share.error).toMatchObject(REFUSED);
    }
    expect([await wiresTo(object), await asks(object)]).toEqual([0, 0]);
  });

  it("is refused before an Ask also for a caller who holds the access, or who replaces a Wire", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-agent-use", { who: "agent", level: "use" }));
      putWire(sql, wire("w-old", { who: "approvers", targetId: "work", level: "view" }));
    });
    for (const wireId of [null, "w-old"]) {
      const bad = { ...grant, ...BAD["a Room"], wireId, who: ANYONE };
      expect((await op(object, agent, "wire.set", bad)).error, String(wireId)).toMatchObject({
        code: "invalid",
      });
    }
    expect(await asks(object)).toBe(0);
  });

  it("never approves, and sits in no set", async () => {
    const object = await seed();
    const approver = await op(object, ana, "wire.set", {
      ...grant,
      wireId: null,
      who: "agent",
      asks: ANYONE,
    });
    expect(approver.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("cannot approve"),
    });
    const guest = { create: { verifier: "person", externalId: "new@example.com" } };
    const share = await op(object, ana, "wire.share", { ...grant, who: [guest], asks: ANYONE });
    expect(share.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("cannot approve"),
    });
    for (const memberId of [null, "approvers"])
      expect(
        (
          await op(object, ana, "member.set", {
            memberId,
            kind: "set",
            name: "Approvers",
            memberIds: ["ana", ANYONE],
          })
        ).error,
      ).toMatchObject({ code: "invalid", message: expect.stringContaining("sits in no set") });
    const removed = await op(object, ana, "member.delete", { memberId: ANYONE });
    expect(removed.error?.code).toBe("invalid");
    expect(
      (
        await op(object, ana, "organize.createRoomAndMove", {
          name: "New",
          parentRoomId: null,
          cards: [{ cardId: "site", fromRoomId: "work" }],
          wires: [{ who: ANYONE, level: "use", ops: null, needsPasskey: false, asks: null, endsAt: null }],
          promoteWireIds: [],
        })
      ).ok,
    ).toBe(false);
    expect(await wiresTo(object)).toBe(0);
  });

  it("tells the approver of a requested Wire or share who gets in and what it costs", async () => {
    for (const [name, input] of [
      ["wire.set", { ...grant, wireId: null, who: ANYONE }],
      ["wire.share", { ...grant, who: [{ memberId: ANYONE }] }],
    ] as const) {
      const object = await seed();
      const asked = await op(object, agent, name, input);
      expect(asked.askId, name).toBeTypeOf("string");
      expect(await effects(object, asked.askId), name).toMatch(LINE);
      expect(await wiresTo(object)).toBe(0);
      expect((await approve(object, asked.askId)).ok, name).toBe(true);
      expect((await op(object, agent, name, input)).ok, name).toBe(true);
      expect(await wiresTo(object), name).toBe(1);
    }
  });

  it("can be named by a caller who may request the Wire, and by nobody who only reads", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, {
        id: "bob",
        kind: "leaf",
        verifier: "person",
        externalId: "bob@example.com",
        body: {},
      });
      putWire(sql, wire("w-bob", { targetId: "work", who: "bob", level: "use" }));
    });
    const bob = { verifier: "person", externalId: "bob@example.com" };
    const names = async (who: object) => {
      const { data } = await op(object, who, "state.read", {});
      return ((data?.["members"] ?? []) as { id: string }[]).map(({ id }) => id);
    };
    expect(await names(agent)).toContain(ANYONE);
    const read = await names(bob);
    expect(read).toContain("bob");
    expect(read).not.toContain(ANYONE);

    // What `kitshn access grant` reads before it sends the request.
    const call = { op: "wire.set", input: { ...grant, wireId: null, who: ANYONE } };
    const review = await op(object, agent, "state.access", { _passive: true, call });
    expect(review.data).toMatchObject({ kind: "approval", approverId: "ana" });
  });

  const deploy = (object: string, level: string, driver: string, room = "Work") =>
    op(object, shop, "deploy.ensure_card", {
      key: "app",
      driver,
      hostnames: [],
      suggest: { room, wires: [{ who: { kind: "member", name: KERNEL_SETS.signedIn.name }, level }] },
    });
  it("comes with a first deploy only for a Site, and the approver reads the same line", async () => {
    const object = await seed();
    const asked = await deploy(object, "use", "site");
    expect(asked.askId).toBeTypeOf("string");
    expect(await effects(object, asked.askId)).toMatch(LINE);
    expect((await approve(object, asked.askId, { targetScope: "room", opScope: "level" })).ok).toBe(true);
    expect((await deploy(object, "use", "site")).ok).toBe(true);
    expect(await wiresTo(object)).toBe(1);

    // An approver cannot add it by hand to a request that says nothing of it.
    const plain = await seed();
    const silent = await op(plain, shop, "deploy.ensure_card", {
      key: "app",
      driver: "site",
      hostnames: [],
      suggest: { room: "Work", wires: [] },
    });
    const added = await approve(plain, silent.askId, {
      targetScope: "room",
      opScope: "level",
      wires: [
        {
          who: { memberId: ANYONE },
          level: "use",
          ops: null,
          needsPasskey: false,
          asks: null,
          expiresIn: null,
        },
      ],
    });
    expect(added.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("after the deploy"),
    });
    expect(JSON.stringify(await request(plain, ana, `/api/asks/${silent.askId}`))).not.toContain(ANYONE);

    // A suggestion that no Site can hold gives nothing, and the request says no word of it.
    for (const [level, driver] of [
      ["control", "site"],
      ["use", "worker"],
    ] as const) {
      const other = await seed();
      const refused = await deploy(other, level, driver);
      if (refused.askId !== undefined) {
        expect(await effects(other, refused.askId)).not.toMatch(LINE);
        await approve(other, refused.askId, { targetScope: "room", opScope: "level" });
        expect((await deploy(other, level, driver)).ok).toBe(true);
      }
      expect(await wiresTo(other), `${level} ${driver}`).toBe(0);
    }
  });
});

describe("the sign-in seats", () => {
  const T0 = Date.now();
  const MINUTE = SEATS_EVERY_MS;
  const signIn = async (object: string) =>
    (await request<{ signIn?: { open: boolean; reason: string | null } }>(object, ana, "/api/usage")).signIn;

  it("closes the Sites at the limit, when Cloudflare refuses the count and when the count is old", async () => {
    const object = await seed();
    await stub(object).stopReconciler();
    await runInDurableObject(stub(object), async (app) => {
      // No Site lets anyone sign in, so nothing is counted.
      await app.usageTickNow(T0, true);
      expect(app.account.calls.filter((call) => call.includes("/access/users"))).toEqual([]);
    });
    expect((await op(object, ana, "wire.set", { ...grant, wireId: null, who: ANYONE })).ok).toBe(true);
    await runInDurableObject(stub(object), async (app, state) => {
      const { sql } = state.storage;
      const count = async (now: number) => {
        await app.usageTickNow(now, true);
        return seatsUsed(sql, now);
      };
      // The user with no seat does not count.
      expect(await count(T0)).toBe(3);
      app.account.seats = SIGNED_IN_SEATS;
      // One count a minute at most.
      expect(await count(T0 + 1)).toBe(3);
      expect(await count(T0 + MINUTE)).toBe(SIGNED_IN_SEATS);

      // An outage keeps the last count for a while. A refusal of the token ends it at once.
      app.account.fail = "/access/users";
      expect(await count(T0 + 2 * MINUTE)).toBe(SIGNED_IN_SEATS);
      expect(seatsUsed(sql, T0 + MINUTE + SEATS_STALE_MS)).toBeNull();
      app.account.failStatus = 403;
      expect(await count(T0 + 3 * MINUTE)).toBeNull();
      expect(getMeta(sql, SEATS_META_KEY)).toContain("Access: Users Read");
    });
  });

  it("shows the owner why new people cannot sign in, only while a Site lets them", async () => {
    const object = await seed();
    await stub(object).stopReconciler();
    const count = (seats: number, status: number | null = null) =>
      runInDurableObject(stub(object), async (app, state) => {
        state.storage.sql.exec("DELETE FROM meta WHERE key = ?", SEATS_META_KEY);
        Object.assign(app.account, { seats, failStatus: status, fail: status && "/access/users" });
        await app.usageTickNow(Date.now(), true);
      });
    expect(await signIn(object)).toBeUndefined();
    expect((await op(object, ana, "wire.set", { ...grant, wireId: null, who: ANYONE })).ok).toBe(true);
    await count(SIGNED_IN_SEATS);
    expect(await signIn(object)).toMatchObject({
      open: false,
      reason: expect.stringContaining("40 sign-in"),
    });
    await count(SIGNED_IN_SEATS - 1);
    expect(await signIn(object)).toEqual({ open: true, reason: null });
    await count(1, 403);
    expect(await signIn(object)).toMatchObject({
      open: false,
      reason: expect.stringContaining("Users Read"),
    });
  });

  it("counts again after a login with no Member, and not after one of a person here", async () => {
    const object = await seed();
    await stub(object).stopReconciler();
    await op(object, ana, "wire.set", { ...grant, wireId: null, who: ANYONE });
    const calls = await runInDurableObject(stub(object), async (app, state) => {
      const { sql } = state.storage;
      const seen: number[] = [];
      const login = async (email: string) => {
        sql.exec("DELETE FROM meta WHERE key = ?", SEATS_META_KEY);
        app.account.calls.length = 0;
        app["noteSignIn"]({
          email,
          passkey: false,
          token: "token",
          issuedAt: Math.floor(Date.now() / 1000),
          expiresAt: Math.floor(Date.now() / 1000) + 60,
        });
        await app.backgroundDone();
        seen.push(app.account.calls.filter((call) => call.includes("/access/users")).length);
      };
      await login("Eve@elsewhere.example");
      await login("Ana@example.com");
      // Parallel requests of one arrival share one count.
      sql.exec("DELETE FROM meta WHERE key = ?", SEATS_META_KEY);
      app.account.calls.length = 0;
      await Promise.all(Array.from({ length: 5 }, () => app["countSeatsNow"](Date.now(), true)));
      seen.push(app.account.calls.filter((call) => call.includes("/access/users")).length);
      return seen;
    });
    expect(calls).toEqual([1, 0, 1]);
  });
});
