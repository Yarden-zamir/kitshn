import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { getCard, putCard, putCfObject } from "../src/v3/db/store.ts";
import { withCapability } from "../src/v3/db/testkit.ts";
import { reconcile } from "../src/v3/reconcile/engine.ts";
import {
  FakeCloudflare,
  MemoryStore,
  T0,
  exposure,
  plan,
  wire as planWire,
  world,
} from "../src/v3/reconcile/testkit.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { asMachine, get, jwt, live, reach, route, settle, site, sql } from "./machine-site.ts";
import { dev, kernel, made, op, person, wire } from "./worker.ts";

beforeEach(() => stubAccessCerts());
const active = { live: true, kv: true, collections: { notes: {} } } as const;

async function ready(name: string) {
  const box = await machine(`${name}-box`);
  const host = `${name}.example.com`;
  const cardId = await site(host, active);
  const share = await wire(cardId, box.id, "use");
  const call = asMachine(host, box.id);
  const socket = await live(host, call);
  const state = async () => ({
    page: (await call("/")).status,
    data: (await call("/_kitshn/data/notes")).status,
    mesh: (await reach(box)).some((p) => p.cardId === cardId),
    socketClosed: socket.closed,
  });
  expect(await state()).toEqual({ page: 404, data: 200, mesh: true, socketClosed: false });
  return { box, host, cardId, share, call, state };
}
const gone = { page: 403, data: 403, mesh: false, socketClosed: true };

describe("the access of a machine to a Site ends", () => {
  it("removal of the share", async () => {
    const t = await ready("end-remove");
    await made("wire.delete", { wireId: t.share }, "changeId");
    await settle();
    expect(await t.state()).toEqual(gone);
  });
  it("end time of the share", async () => {
    const t = await ready("end-time");
    const endsAt = Date.now() + 2500;
    const set = await op("wire.set", {
      wireId: t.share,
      targetKind: "card",
      targetId: t.cardId,
      who: t.box.id,
      level: "use",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt,
    });
    expect(set.ok, JSON.stringify(set)).toBe(true);
    await settle(300);
    const socket = await live(t.host, t.call);
    await settle(Math.max(0, endsAt - Date.now()) + 60);
    expect(await t.state()).toMatchObject({ page: 403, data: 403, mesh: false });
    await runInDurableObject(kernel(), (instance) =>
      (instance as unknown as { alarm(): Promise<void> }).alarm(),
    );
    await settle();
    expect(socket.closed).toBe(true);
  });
  for (const lockdown of [false, true])
    it(lockdown ? "lockdown" : "Pause", async () => {
      const t = await ready(lockdown ? "end-lock" : "end-pause");
      expect((await op("pause.set", { paused: true, lockdown })).ok).toBe(true);
      try {
        await settle();
        expect(await t.state()).toEqual(gone);
      } finally {
        expect((await op("pause.set", { paused: false })).ok).toBe(true);
      }
      expect((await t.state()).data).toBe(200);
    });
  it("removal of the machine", async () => {
    const t = await ready("end-machine");
    const old = await jwt(t.host, `${t.box.id}.access`);
    const open = await live(t.host, t.call);
    const removed = await op("card.delete", { cardId: t.box.id });
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    await settle();
    const socket = (await get(t.host, "/_kitshn/data/notes", { "cf-access-jwt-assertion": old })).status;
    const page = (await t.call("/")).status;
    // 401: the Site knows nobody behind the token any more, as for every visitor without a login.
    expect([page, socket, open.closed]).toEqual([403, 401, true]);
  });
  it("Sign out everywhere ends the login of a person and keeps the machine", async () => {
    const t = await ready("end-out");
    const ana = await person("end-out-ana@example.com");
    await wire(t.cardId, ana, "use");
    const cookie = `__Host-kitshn-login-token=${await accessToken(`aud-${t.host}`, { email: "end-out-ana@example.com" }, { issuedAt: Math.floor(Date.now() / 1000) - 60 })}`;
    const asAna = (path: string, init: RequestInit = {}) =>
      get(t.host, path, { ...Object.fromEntries(new Headers(init.headers)), cookie }, init);
    const oldToken = await jwt(t.host, `${t.box.id}.access`, {
      issuedAt: Math.floor(Date.now() / 1000) - 60,
    });
    expect((await dev("/api/sessions/sign-out-all", { method: "POST" })).status).toBe(200);
    await settle();
    expect((await asAna("/_kitshn/data/notes")).status).toBe(401);
    expect(await t.state()).toMatchObject({ page: 404, data: 200, mesh: true });
    expect((await get(t.host, "/_kitshn/data/notes", { "cf-access-jwt-assertion": oldToken })).status).toBe(
      200,
    );
  });
});

describe("where the token of a machine goes", () => {
  const ZONE = "zone";
  /** The rows of the real reconciler for one address, step by step. */
  async function addressOf(host: string) {
    const box = await machine(host.split(".")[0] + "-box");
    // Straight into the card, because this kitshn has no other zone that an op would accept.
    const cardId = await site("first-" + host.split(".")[0] + ".example.com", active);
    await wire(cardId, box.id, "use");
    await sql((sql) => {
      const before = getCard(sql, cardId)!;
      putCard(sql, withCapability(before, "workload", { driver: "site", hostname: host }));
    });
    const cf = new FakeCloudflare();
    const store = new MemoryStore();
    const graph = world([planWire("a", { card: "site" }, "alice")]);
    /** One run for a Site at Cloudflare, or on a machine, and whether the machine then finds the Site on its list. */
    const run = async ({ onMachine = false, zoneId = ZONE, at = T0 } = {}) => {
      const target = onMachine ? undefined : ({ kind: "r2" } as const);
      const desired = plan(graph, [{ ...exposure(target, host), zoneId }], at).objects;
      await reconcile({ desired, store, client: cf, now: at });
      await sql((sql) => {
        sql.exec("DELETE FROM cf_objects WHERE key=? OR key LIKE '%:' || ?", host, host);
        for (const row of store.rows.values()) putCfObject(sql, row);
      });
      return (await reach(box)).some((peer) => peer.cardId === cardId && peer.address === host);
    };
    const row = (kind: string) => store.get(kind, host);
    const listed = async () => (await reach(box)).some((peer) => peer.cardId === cardId);
    return { cf, run, row, listed };
  }
  const LATER = T0 + 2 * 60 * 60_000;

  it("lists no address whose DNS record belongs to somebody else, until kitshn took the address over", async () => {
    const { cf, run, row } = await addressOf("old-blog.example.com");
    // The owner has a record there, such as a blog at another company, with the proxy of Cloudflare off.
    cf.fail((call) => call.op === "put" && call.kind === "dns", 400);
    expect(await run()).toBe(false);
    expect([row("worker_route")?.applied != null, row("dns")?.applied ?? null]).toEqual([true, null]);
    cf.heal();
    expect(await run({ at: LATER })).toBe(true);
  });

  it("lists an address in another zone and one of two levels", async () => {
    const own = await addressOf("custom.example.org");
    expect(await own.run({ zoneId: "other-zone" })).toBe(true);
    expect(own.row("dns")?.applied).toMatchObject({ body: { zoneId: "other-zone", proxied: true } });
    // A route works only for a record of its own zone.
    await sql((sql) =>
      sql.exec(
        "UPDATE cf_objects SET applied=json_set(applied, '$.body.zoneId', 'old-zone') WHERE kind='dns' AND key='custom.example.org'",
      ),
    );
    expect(await own.listed()).toBe(false);
    expect(await (await addressOf("two.levels.example.com")).run()).toBe(true);
  });

  it("lists a Site that came back from a machine, and not with a record that somebody else made since", async () => {
    const back = await addressOf("came-back.example.com");
    expect(await back.run({ onMachine: true })).toBe(false);
    expect(await back.run()).toBe(true);
    const lost = await addressOf("lost-record.example.com");
    expect(await lost.run({ onMachine: true })).toBe(false);
    // The record of kitshn is gone from Cloudflare, and there is another one with this name.
    lost.cf.fail((call) => call.op === "put" && call.kind === "dns" && call.id !== null, 404);
    lost.cf.fail((call) => call.op === "put" && call.kind === "dns", 400);
    expect(await lost.run()).toBe(false);
    expect(lost.row("dns")?.applied).toMatchObject({ body: { proxied: true } });
  });

  it("drops an address with its card, its name and its confirmed Worker", async () => {
    const box = await machine("addr-box");
    const [one, two] = ["addr-one.example.com", "addr-two.example.com"];
    const listed = async () =>
      (await reach(box)).map((peer) => peer.address).filter((address) => address.startsWith("addr-"));
    const cardId = await site(one, active);
    await wire(cardId, box.id, "use");
    expect(await listed()).toEqual([one]);
    // The name in the card changes. The old route is still there, and the new one is not confirmed.
    await sql((sql) => {
      const card = getCard(sql, cardId)!;
      putCard(sql, withCapability(card, "workload", { driver: "site", hostname: two }));
    });
    expect(await listed()).toEqual([]);
    await route(two);
    expect(await listed()).toEqual([two]);
    // Another card without a share takes the old name, whose route still leads here.
    await site(one, active);
    expect(await listed()).toEqual([two]);
    await route(two, "my-own-worker");
    expect(await listed()).toEqual([]);
    await route(two);
    expect(await listed()).toEqual([two]);
    expect((await op("card.delete", { cardId })).ok).toBe(true);
    expect(await listed()).toEqual([]);
  });
});
