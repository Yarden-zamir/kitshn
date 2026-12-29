// The publishing domains and the Site storage as ordinary operations, with one person who approves.
// `v3-domains-asked.test.ts` has the same with combined approvals, and the domain of a new app.
import { KITSHN_ROOM_ID, PLACE_EDGE_ID, type NextStep } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import {
  addMemberEdge,
  deleteWire,
  getCard,
  getCfObject,
  putCfObject,
  putMember,
  putMeta,
  putWire,
} from "../src/v3/db/store.ts";
import { tunnelHostProblem } from "../src/v3/kernel/connect.ts";
import { DOMAIN_USE_MS, runtimeZones } from "../src/v3/kernel/infrastructure.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { routeKernel } from "../src/v3/kernel/router.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import type { DomainList, StorageCheck } from "../src/v3/shared/reads.ts";
import { ProductionKitshnV3, v3Verifier, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { ACCOUNT, GARDEN, fakeAccount } from "./cloudflare-account.ts";

const host = "kitshn.sample-team.workers.dev";
const NAME = GARDEN.name;
const ZONE = { name: GARDEN.name, id: GARDEN.id };
const CARD = "zone-garden_example";
const settings: V3Env = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: host,
  KITSHN_ZONE: "",
  CLOUDFLARE_ZONE_ID: "",
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  ACCESS_PASSKEY_AUD: "passkey-aud",
  OWNER_EMAILS: "owner@example.com",
};
class MapObject extends ProductionKitshnV3 {
  readonly fake = new FakeCloudflare();
  override createCloudflare() {
    const config = super.createCloudflare();
    return config && { ...config, client: this.fake };
  }
  override accountApi() {
    return null;
  }
  validate(name: string) {
    this.validateDeployHostnames(PLACE_EDGE_ID, [name]);
  }
}
interface Answer {
  ok: boolean;
  // oxlint-disable-next-line typescript/no-explicit-any
  data?: any;
  askId?: string;
  error?: { code: string; message: string; needs?: NextStep };
}
type Who = "owner" | "bot" | "guest" | "jo";
const CLAIMS = {
  owner: { email: "owner@example.com" },
  jo: { email: "jo@example.com" },
  guest: { email: "guest@example.com" },
  bot: { common_name: "bot-client" },
} as const;

const fixture = (scenario: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<void>) =>
  runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    vi.setSystemTime(Date.now());
    await scenario(await setup(state));
  });
async function setup(state: DurableObjectState) {
  const { sql } = state.storage;
  sql.exec("DELETE FROM cards WHERE id='zone-example_com'");
  const { BUCKET, ...noBucket } = settings;
  let map = new MapObject(state, noBucket);
  stubAccessCerts();
  const { status, deployed } = fakeAccount(host, settings.KITSHN_VERSION);
  const send = async (who: Who, path: string, body?: unknown, aud = "admin-aud", headers = {}) =>
    (await routeKernel(
      new Request("https://" + host + path, {
        headers: {
          "cf-access-jwt-assertion": await accessToken(aud, CLAIMS[who], {
            issuedAt: Math.floor(Date.now() / 1000),
            expiresAt: Math.floor(Date.now() / 1000) + 300,
          }),
          "content-type": "application/json",
          "x-kitshn-request-id": crypto.randomUUID(),
          ...headers,
        },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
      map,
      v3Verifier(settings),
    ))!;
  const op = async (who: Who, name: string, input: object = {}, headers = {}) =>
    (await send(who, "/op/" + name, input, "admin-aud", headers)).json<Answer>();
  await send("owner", "/api/state");
  putMember(sql, {
    kind: "leaf",
    id: "bot",
    verifier: "token",
    externalId: "bot-client",
    body: { name: "bot" },
  });
  for (const [id, body] of [
    ["jo", { name: "jo" }],
    ["guest", { name: "guest", guest: true }],
  ] as const)
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body });
  const wire = (id: string, more: object) =>
    putWire(sql, {
      id,
      who: "bot",
      targetKind: "room",
      targetId: KITSHN_ROOM_ID,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
      ...more,
    });
  return {
    status,
    deployed,
    sql,
    op,
    send,
    wire,
    BUCKET,
    get map() {
      return map;
    },
    /** Another minute, so no answer of Cloudflare is kept from before. */
    later: () => vi.setSystemTime(Date.now() + 61_000),
    page: async (who: Who, id: string) => (await send(who, "/api/asks/" + id)).text(),
    approve: async (id: string, who: Who = "owner") => {
      const { review } = await (await send(who, "/api/asks/" + id)).json<{ review?: string }>();
      return op(who, "ask.answer", {
        askId: id,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
        ...(review ? { review } : {}),
      });
    },
    asks: () => sql.exec<{ n: number }>("SELECT count(*) AS n FROM asks").one().n,
    restart(overrides: Partial<V3Env> = {}) {
      map = new MapObject(state, { ...(status.bound ? settings : noBucket), ...overrides });
    },
  };
}
const domains = async (ctx: Awaited<ReturnType<typeof setup>>) => {
  ctx.later();
  return (await ctx.op("owner", "domains.list")).data as DomainList;
};
const storage = async (ctx: Awaited<ReturnType<typeof setup>>) =>
  (await ctx.op("owner", "storage.check")).data as StorageCheck;

it("lets an owner add a domain on the plain login, and an address in it then works", () =>
  fixture(async (ctx) => {
    const { op, sql, status } = ctx;
    expect(() => ctx.map.validate("app.garden.example")).toThrow("does not publish at the domain");
    expect(await domains(ctx)).toMatchObject({ available: [{ name: NAME, active: true }], needs: null });
    expect((await op("owner", "domains.check", { hostname: "app.garden.example" })).data).toEqual({
      name: NAME,
      state: "ready",
      needs: null,
    });
    const stale = {
      kind: "dns",
      key: "keep.other.example",
      applied: { id: "record", aud: "", body: { name: "keep.other.example" } },
      desired: null,
      error: null,
      retryAt: null,
    };
    putCfObject(sql, stale);
    const added = await op("owner", "domains.add", { name: NAME });
    expect(added).toEqual({ ok: true, data: { name: NAME, state: "added", until: null } });
    expect(getCard(sql, CARD)?.roomId).toBe("private");
    expect(runtimeZones(sql)).toEqual([ZONE]);
    expect(() => ctx.map.validate("app.garden.example")).not.toThrow();
    expect(() => ctx.map.validate("app.other.example")).toThrow();
    expect(tunnelHostProblem("app.garden.example", null, new Set(), [NAME])).toBeNull();
    ctx.restart();
    const before = status.requests;
    expect((await op("owner", "domains.add", { name: NAME })).data).toMatchObject({ state: "already" });
    expect(status.requests).toBe(before);
    expect(() => ctx.map.validate("app.garden.example")).not.toThrow();
    await ctx.map.alarm();
    expect(getCfObject(sql, stale.kind, stale.key)).toEqual(stale);
  }));

it("asks one owner for an agent with no share, and the agent then has the address it needs", () =>
  fixture(async (ctx) => {
    const { op, sql, asks } = ctx;
    const input = { hostname: "app.garden.example" };
    const asked = await op("bot", "domains.add", input);
    expect(asked).toEqual({ ok: false, askId: expect.any(String) });
    expect(runtimeZones(sql)).toEqual([]);
    // The same call again is the same request.
    expect((await op("bot", "domains.add", input)).askId).toBe(asked.askId);
    expect(asks()).toBe(1);
    const page = await ctx.page("owner", asked.askId!);
    for (const text of [
      "no share lets whoever asks do this",
      "Add the domain garden.example",
      "Until now, nothing here publishes at garden.example",
      "changes nothing at Cloudflare",
      "app.garden.example",
      "any address in garden.example",
      "one day after the domain is added",
    ])
      expect(page).toContain(text);
    // Nobody but an owner answers it.
    expect((await ctx.approve(asked.askId!, "jo")).ok).toBe(false);
    expect((await ctx.approve(asked.askId!)).ok).toBe(true);
    const added = await op("bot", "domains.add", input);
    expect(added.data).toEqual({ name: NAME, state: "added", until: Date.now() + DOMAIN_USE_MS });
    const wires = [...loadGraph(sql).wires.values()].filter(({ targetId }) => targetId === CARD);
    expect(wires).toMatchObject([
      { who: "bot", level: "use", asks: null, needsPasskey: false, endsAt: Date.now() + DOMAIN_USE_MS },
    ]);
    // One yes, one call.
    deleteWire(sql, wires[0]!.id);
    expect((await op("owner", "domains.remove", { name: NAME })).ok).toBe(true);
    ctx.later();
    expect((await op("bot", "domains.add", input)).askId).not.toBe(asked.askId);
  }));

it("asks an owner for each of the other operations too, and says what each one does", () =>
  fixture(async (ctx) => {
    for (const [name, input, text] of [
      ["domains.list", {}, "with every address in them"],
      ["domains.check", { name: NAME }, NAME],
      ["storage.check", {}, "with the names of the apps"],
      ["storage.create_bucket", {}, "can cost money. Free each month: 10 GB"],
      ["storage.test", {}, "deletes one small object"],
    ] as const) {
      const { askId } = await ctx.op("bot", name, input);
      expect(await ctx.page("owner", askId!), name).toContain(text);
      expect((await ctx.approve(askId!)).ok, name).toBe(true);
    }
    expect((await ctx.op("bot", "domains.list")).data).toMatchObject({ available: [{ name: NAME }] });
    expect((await ctx.op("bot", "storage.create_bucket")).data).toMatchObject({ state: "created" });
    expect(ctx.status.creates).toBe(1);
  }));

it("refuses a guest, a visitor and a denied agent, and asks nobody", () =>
  fixture(async (ctx) => {
    const { op, asks, status } = ctx;
    const refused = await op("guest", "domains.add", { name: NAME });
    expect(refused.error).toMatchObject({
      code: "refused",
      message: expect.stringContaining("Ask whoever shared with you, or an owner"),
    });
    const visitor = await routeKernel(
      new Request(`https://${host}/public/op/domains.add`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: NAME }),
      }),
      ctx.map,
      v3Verifier(settings),
    );
    expect((await visitor!.json<Answer>()).ok).toBe(false);
    expect((await op("bot", "domains.add", { name: NAME }, { "x-kitshn-no-ask": "1" })).error?.code).toBe(
      "approval",
    );
    expect(asks()).toBe(0);
    // Neither the guest nor the visitor cost a call to Cloudflare.
    const before = status.requests;
    await op("guest", "domains.add", { name: "other.example" });
    expect(status.requests).toBe(before);
  }));

it("follows the shares: outright, with an approval, and with a passkey", () =>
  fixture(async (ctx) => {
    const { op, wire, sql } = ctx;
    wire("w", { ops: ["domains.add"], asks: "jo" });
    // The share names who is asked, and jo holds nothing of it.
    const { askId } = await op("bot", "domains.add", { name: NAME });
    expect((await ctx.approve(askId!, "owner")).ok).toBe(false);
    wire("w", { ops: ["domains.add"], needsPasskey: true, who: "jo" });
    expect((await op("jo", "domains.add", { name: NAME })).error?.code).toBe("passkey");
    const proved = await ctx.send("jo", "/op/passkey/domains.add", { name: NAME }, "passkey-aud");
    expect((await proved.json<Answer>()).data).toMatchObject({ state: "added" });
    expect((await op("owner", "domains.remove", { name: NAME })).ok).toBe(true);
    wire("w", { ops: ["domains.add"] });
    expect((await op("bot", "domains.add", { hostname: "app.garden.example" })).data).toMatchObject({
      state: "added",
      until: expect.any(Number),
    });
    expect(runtimeZones(sql)).toEqual([ZONE]);
  }));

it("says what a person has to do, always in the same fields", () =>
  fixture(async (ctx) => {
    const { op, status, asks } = ctx;
    const why = async (what: string, input: object = { hostname: "app.garden.example" }) => {
      ctx.later();
      const { error } = await op("bot", "domains.add", input);
      expect(error?.needs).toEqual({
        what: expect.stringContaining(what),
        where: expect.stringMatching(/^https:\/\//),
        next: expect.stringMatching(/\.$/),
      });
      expect(error!.message).toBe(error!.needs!.what);
      // Whoever needs no approval reads the same.
      expect((await op("owner", "domains.add", input)).error).toEqual(error);
      const checked = await op("owner", "domains.check", input);
      expect(checked.data).toMatchObject({ state: "blocked", needs: error!.needs });
    };
    await why("has no domain for app.other.example. Buy one", { hostname: "app.other.example" });
    status.zones = [{ ...GARDEN, status: "pending" }];
    await why("waits for the name servers of garden.example");
    status.zones = [GARDEN];
    status.routes = ["*.garden.example/*"];
    await why("a Worker already has a route or an address");
    status.routes = [];
    status.zoneError = 403;
    status.error = 403;
    ctx.later();
    // What the token lacks is for an owner. Anybody else reads whom to ask, in the same fields.
    const input = { hostname: "app.garden.example" };
    const hidden = (await op("bot", "domains.add", input)).error!;
    expect(hidden.needs).toEqual({
      what: expect.stringContaining("An owner has to look at the Cloudflare connection"),
      where: `https://${host}/`,
      next: expect.stringContaining("Infrastructure"),
    });
    const bucket = (await op("bot", "storage.create_bucket")).error!;
    for (const { message, needs } of [hidden, bucket])
      expect(message + JSON.stringify(needs)).not.toMatch(/token|permission/);
    for (const name of ["domains.add", "domains.check"]) {
      const { error, data } = await op("owner", name, input);
      expect((error?.needs ?? data.needs).what).toContain("lacks a permission");
    }
    status.error = 0;
    status.zoneError = 503;
    await why("gave no clear answer");
    expect(asks()).toBe(0);
    expect(runtimeZones(ctx.sql)).toEqual([]);
  }));

it("finds a domain that the first page of the account does not name", () =>
  fixture(async (ctx) => {
    ctx.status.partial = true;
    expect(await domains(ctx)).toMatchObject({ problem: "partial", available: [] });
    expect((await ctx.op("owner", "domains.add", { hostname: "a.b.garden.example" })).data).toMatchObject({
      name: NAME,
    });
  }));

it("asks Cloudflare once a minute, whoever calls and however many names they try", () =>
  fixture(async (ctx) => {
    for (const partial of [false, true]) {
      ctx.later();
      ctx.status.partial = partial;
      const before = ctx.status.requests;
      for (let index = 0; index < 30; index++)
        for (const who of ["bot", "jo"] as const)
          expect(
            (await ctx.op(who, "domains.add", { hostname: `a${index}.nothing.example` })).error?.needs,
          ).toBeDefined();
      // The first page, and both pages where it does not name every domain.
      expect(ctx.status.requests - before).toBe(partial ? 3 : 1);
      // Nobody was held up.
      expect((await ctx.op("jo", "domains.add", { name: NAME })).askId).toEqual(expect.any(String));
    }
  }));

it("keeps what it found about a domain for a minute, and looks anew before it adds one", () =>
  fixture(async (ctx) => {
    const { status, op } = ctx;
    const { askId } = await op("bot", "domains.add", { name: NAME });
    const { requests } = status;
    expect((await op("jo", "domains.add", { name: NAME })).askId).toEqual(expect.any(String));
    expect(status.requests).toBe(requests);
    expect((await ctx.approve(askId!)).ok).toBe(true);
    // A Worker took a route there since.
    status.routes = ["*.garden.example/*"];
    expect((await op("bot", "domains.add", { name: NAME })).error?.message).toContain(
      "a Worker already has a route",
    );
    expect(runtimeZones(ctx.sql)).toEqual([]);
    status.routes = [];
    ctx.later();
    expect((await op("owner", "domains.add", { name: NAME })).ok).toBe(true);
  }));

it("keeps a domain that something uses, and names it only to whoever reads the map", () =>
  fixture(async (ctx) => {
    const { op, sql } = ctx;
    await op("owner", "domains.add", { name: NAME });
    const row = {
      kind: "dns",
      key: "app.garden.example",
      applied: { id: "record", aud: "", body: { name: "app.garden.example" } },
      desired: null,
      error: null,
      retryAt: null,
    };
    putCfObject(sql, row);
    expect((await op("owner", "domains.remove", { name: NAME })).error?.message).toContain(
      "Cloudflare records",
    );
    const hidden = await op("bot", "domains.remove", { name: NAME });
    expect(hidden.error?.message).toMatch(/^Something still uses garden\.example, so it stays\. /);
    sql.exec("DELETE FROM cf_objects WHERE key='app.garden.example'");
    sql.exec(
      "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan) VALUES ('draft',?,'owner','request','digest','staging',?)",
      PLACE_EDGE_ID,
      JSON.stringify({ hostnames: ["app.garden.example"] }),
    );
    expect((await op("owner", "domains.remove", { name: NAME })).ok).toBe(false);
    sql.exec("UPDATE site_releases SET plan=json_set(plan,'$.cancelled',1) WHERE revision='draft'");
    const { askId } = await op("bot", "domains.remove", { name: NAME });
    expect(await ctx.page("owner", askId!)).toContain("so no app loses an address");
    expect((await op("owner", "domains.remove", { name: NAME })).ok).toBe(true);
    expect(getCard(sql, CARD)).toBeNull();
    expect(() => ctx.map.validate("app.garden.example")).toThrow();
    const installed = await op("owner", "domains.remove", { name: "sample-team.workers.dev" });
    expect(installed.error?.message).toContain("came with the installer");
  }));

it("recovers a lost bucket reply, and tests the storage with a real local R2 round trip", () =>
  fixture(async (ctx) => {
    const { status, op, deployed, BUCKET } = ctx;
    expect(await storage(ctx)).toMatchObject({
      storage: "missing",
      needs: { what: expect.stringContaining("storage.create_bucket") },
    });
    status.loss = true;
    const lost = await op("owner", "storage.create_bucket");
    expect(lost.error).toMatchObject({ code: "internal", unconfirmed: true });
    ctx.restart();
    status.loss = false;
    expect((await op("owner", "storage.create_bucket")).data).toMatchObject({
      state: "already",
      costs: expect.stringContaining("Free each month: 10 GB"),
      needs: { what: expect.stringContaining("BUCKET"), where: expect.stringContaining("/bindings") },
    });
    expect(status.creates).toBe(1);
    expect(await storage(ctx)).toMatchObject({ storage: "unbound", bindingVersion: deployed });
    expect((await op("owner", "storage.test")).error?.needs?.what).toContain("not connected");
    status.pending = true;
    expect((await storage(ctx)).bindingVersion).toBeNull();
    status.pending = false;
    status.bound = true;
    expect((await storage(ctx)).storage).toBe("pending");
    ctx.restart();
    expect(await storage(ctx)).toMatchObject({ storage: "readable", needs: null });
    expect((await op("owner", "storage.test")).data).toEqual({ verifiedAt: Date.now() });
    expect((await storage(ctx)).storage).toBe("verified");
    expect((await BUCKET!.list({ prefix: "kitshn-check/" })).objects).toHaveLength(0);
    status.error = 503;
    expect((await op("owner", "storage.test")).ok).toBe(false);
    status.error = 0;
    // A test that never began keeps the last one.
    expect((await storage(ctx)).storage).toBe("verified");
  }));

it("makes one bucket for two calls at once", () =>
  fixture(async ({ op, status }) => {
    const both = await Promise.all([
      op("owner", "storage.create_bucket"),
      op("owner", "storage.create_bucket"),
    ]);
    expect(both.filter(({ data }) => data?.state === "created")).toHaveLength(1);
    expect(status.creates).toBe(1);
  }));

it("adds nothing after a Pause that comes while Cloudflare answers", () =>
  fixture(async (ctx) => {
    ctx.status.on = (url) => void (url.includes("/dns_records?") && putMeta(ctx.sql, "pause_mode", "pause"));
    expect((await ctx.op("owner", "domains.add", { name: NAME })).ok).toBe(false);
    expect(runtimeZones(ctx.sql)).toEqual([]);
    expect(getCard(ctx.sql, CARD)).toBeNull();
    // Reads go on, and no change starts.
    ctx.status.on = undefined;
    expect(await storage(ctx)).toMatchObject({ storage: "missing" });
    for (const name of ["domains.add", "domains.remove"])
      expect((await ctx.op("owner", name, { name: NAME })).error?.code).toBe("paused");
    expect((await ctx.op("bot", "storage.create_bucket")).error?.code).toBe("paused");
  }));

it("follows no redirect of Cloudflare, and passes on no answer of it", () =>
  fixture(async (ctx) => {
    ctx.status.redirect = true;
    const both = [await domains(ctx), await storage(ctx)];
    expect(both).toMatchObject([
      { problem: "unavailable", available: [] },
      { worker: "unavailable", bucket: "unavailable" },
    ]);
    ctx.status.redirect = false;
    for (const [error, state] of [
      [403, "permission"],
      [503, "unavailable"],
      [400, "opt-in"],
    ] as const) {
      ctx.status.error = error;
      const answer = await storage(ctx);
      expect(answer).toMatchObject({ storage: state, needs: { where: expect.any(String) } });
      expect(JSON.stringify(answer)).not.toContain("synthetic");
    }
  }));

it("retires managed ingress and retries a failed policy deletion after losing the app", () =>
  fixture(async (ctx) => {
    const { sql, op } = ctx;
    expect((await op("owner", "domains.add", { name: NAME })).ok).toBe(true);
    const app = "app.garden.example";
    const row = (kind: string, key: string, body: Record<string, string | { hostname: string }[]>) =>
      putCfObject(sql, {
        kind,
        key,
        desired: body,
        applied: { id: key, aud: "", body },
        retryAt: null,
        error: null,
      });
    row("tunnel_ingress", "old", { ingress: [{ hostname: "other.example" }] });
    row("tunnel_ingress", "mixed", {
      ingress: [{ hostname: "kept.garden.example" }, { hostname: "other.example" }],
    });
    row("tunnel_ingress", "managed", { ingress: [{ hostname: app }] });
    row("access_app", "kept:kept.garden.example", {
      name: "kitshn kept.garden.example",
      domain: "kept.garden.example",
    });
    row("access_app", "app:" + app, { name: "kitshn " + app, domain: app });
    row("access_policy", "app:allow", { name: "kitshn app allow" });
    row("access_policy", "legacy:allow", { name: "kitshn legacy allow" });
    ctx.map.fake.fail((c) => c.op === "remove" && c.kind === "access_policy", 503);
    await ctx.map.alarm();
    expect(getCfObject(sql, "tunnel_ingress", "managed")).toBeNull();
    for (const key of ["old", "mixed"]) expect(getCfObject(sql, "tunnel_ingress", key)).not.toBeNull();
    expect(getCfObject(sql, "access_app", "app:" + app)).toBeNull();
    expect(getCfObject(sql, "access_app", "kept:kept.garden.example")).not.toBeNull();
    expect(getCfObject(sql, "access_policy", "app:allow")?.error).toBeTruthy();
    sql.exec("DELETE FROM cf_objects WHERE key IN ('mixed','kept:kept.garden.example')");
    expect((await op("owner", "domains.remove", { name: NAME })).ok).toBe(false);
    sql.exec("UPDATE cf_objects SET retry_at=0 WHERE key='app:allow'");
    ctx.restart();
    await ctx.map.alarm();
    expect(getCfObject(sql, "access_policy", "app:allow")).toBeNull();
    expect(getCfObject(sql, "access_policy", "legacy:allow")).not.toBeNull();
    expect((await op("owner", "domains.remove", { name: NAME })).ok).toBe(true);
  }));

it("tells an unconfirmed domain from an inactive one, and adds none without the reconciler", () =>
  fixture(async (ctx) => {
    ctx.restart({ KITSHN_OLD_HOST: "old.example" });
    expect(await domains(ctx)).toMatchObject({ problem: "unsupported", available: [] });
    expect((await ctx.op("owner", "domains.add", { name: NAME })).ok).toBe(false);
    ctx.restart();
    expect((await ctx.op("owner", "domains.add", { name: NAME })).ok).toBe(true);
    ctx.status.partial = true;
    expect(await domains(ctx)).toMatchObject({
      domains: [{ installed: true, observed: true }, { observed: null }],
      problem: "partial",
    });
    ctx.status.zoneError = 503;
    expect(await domains(ctx)).toMatchObject({
      domains: [{ installed: true, observed: true }, { observed: null }],
      problem: "unavailable",
    });
    ctx.status.zoneError = 0;
    ctx.status.partial = false;
    expect(await domains(ctx)).toMatchObject({
      domains: [{ installed: true, observed: true }, { observed: true }],
    });
  }));

it("lets a visitor and a guest cost no call to Cloudflare by a new app, and hold up nobody", () =>
  fixture(async (ctx) => {
    const app = { cardId: "shop", key: "shop", driver: "cf-worker", hostnames: ["shop.garden.example"] };
    const visitor = () =>
      routeKernel(
        new Request(`https://${host}/public/op/deploy.ensure_card`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(app),
        }),
        ctx.map,
        v3Verifier(settings),
      );
    const before = ctx.status.requests;
    for (let index = 0; index < 12; index++) {
      expect((await (await visitor())!.json<Answer>()).ok).toBe(false);
      expect((await ctx.op("guest", "deploy.ensure_card", app)).ok).toBe(false);
    }
    expect(ctx.status.requests).toBe(before);
    expect((await ctx.op("bot", "domains.add", { name: NAME })).askId).toEqual(expect.any(String));
  }));

it("looks for the bucket once a minute, whoever asks", () =>
  fixture(async (ctx) => {
    await ctx.op("bot", "storage.create_bucket");
    const { requests } = ctx.status;
    for (let index = 0; index < 20; index++)
      expect((await ctx.op("jo", "storage.create_bucket")).askId).toEqual(expect.any(String));
    expect(ctx.status.requests).toBe(requests);
    expect((await ctx.op("owner", "storage.create_bucket")).data).toMatchObject({ state: "created" });
  }));

it("counts a share that a guest has, like that of anybody else", () =>
  fixture(async (ctx) => {
    const { op, wire } = ctx;
    expect((await op("guest", "domains.add", { name: NAME })).askId).toBeUndefined();
    wire("g", { who: "guest", ops: ["domains.add", "storage.create_bucket"], asks: "owners" });
    const { askId } = await op("guest", "domains.add", { name: NAME });
    expect(await ctx.page("owner", askId!)).toContain("garden.example");
    expect((await op("guest", "storage.create_bucket")).askId).toEqual(expect.any(String));
    wire("g", { who: "guest", ops: ["domains.add"] });
    expect((await op("guest", "domains.add", { name: NAME })).data).toMatchObject({
      state: "added",
      name: NAME,
    });
    expect(runtimeZones(ctx.sql)).toEqual([ZONE]);
  }));

it("lends the domain no longer than the share of its caller", () =>
  fixture(async (ctx) => {
    const endsAt = Date.now() + 3_600_000;
    ctx.wire("w", { ops: ["domains.add"], endsAt });
    const added = await ctx.op("bot", "domains.add", { hostname: "app.garden.example" });
    expect(added.data).toMatchObject({ state: "added", until: endsAt });
    const lent = [...loadGraph(ctx.sql).wires.values()].filter(({ targetId }) => targetId === CARD);
    expect(lent).toMatchObject([{ who: "bot", endsAt }]);
  }));

it("lets an agent say yes that is one of the owners, as for any other request", () =>
  fixture(async (ctx) => {
    addMemberEdge(ctx.sql, "owners", "bot");
    const { askId } = await ctx.op("jo", "domains.add", { name: NAME });
    const { review } = (await ctx.op("bot", "ask.read", { askId })).data;
    const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await ctx.op("bot", "ask.answer", { ...answer, ...(review ? { review } : {}) })).toMatchObject({
      ok: true,
    });
    expect((await ctx.op("jo", "domains.add", { name: NAME })).data).toMatchObject({ state: "added" });
  }));
