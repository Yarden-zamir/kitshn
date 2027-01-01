// The publishing domains and the Site storage as ordinary operations, with one person who approves.
// `v3-domains-asked.test.ts` has the same with combined approvals, and the domain of a new app.
import { KITSHN_ROOM_ID, KERNEL_SETS, PLACE_EDGE_ID, type NextStep } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import {
  addMemberEdge,
  putCard,
  deleteWire,
  getCard,
  getCfObject,
  putCfObject,
  putMember,
  putMeta,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { tunnelHostProblem } from "../src/v3/kernel/connect.ts";
import { DOMAIN_USE_MS, runtimeZones } from "../src/v3/kernel/infrastructure.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { routeKernel } from "../src/v3/kernel/router.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import type { DomainList, StorageCheck } from "../src/v3/shared/reads.ts";
import { turnOn } from "./changed-over.ts";
import { answersNew } from "./new-answers.ts";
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
  turnOn(state.storage);
  sql.exec("DELETE FROM cards WHERE id='zone-example_com'");
  const { BUCKET, ...noBucket } = settings;
  let map = new MapObject(state, noBucket);
  stubAccessCerts();
  const { status, deployed } = fakeAccount(host, settings.KITSHN_VERSION);
  const send = async (who: Who, path: string, body?: unknown, aud = "admin-aud", headers = {}) => {
    const request = new Request("https://" + host + path, {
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
    });
    const forward = async (each: Request) => (await routeKernel(each, map, v3Verifier(settings)))!;
    const answered = await answersNew(request, CLAIMS[who], (look) => look(sql), forward);
    return answered ?? forward(request);
  };
  const op = async (who: Who, name: string, input: object = {}, headers = {}) =>
    (
      await send(who, "/op/" + name, input, "admin-aud", { "x-kitshn-no-ask": "0", ...headers })
    ).json<Answer>();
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
    asks: () => sql.exec<{ n: number }>("SELECT count(*) AS n FROM request_parents").one().n,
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
    expect(() => ctx.map.validate("app.garden.example")).toThrow(
      "You may not use the domain of app.garden.example",
    );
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

it("asks the owners by the default share, and whoever asked then has the address they need", () =>
  fixture(async (ctx) => {
    const { op, sql, asks } = ctx;
    const input = { hostname: "app.garden.example" };
    const asked = await op("bot", "domains.add", input);
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(runtimeZones(sql)).toEqual([]);
    // The same call again is the same request.
    expect((await op("bot", "domains.add", input)).askId).toBe(asked.askId);
    expect(asks()).toBe(1);
    const page = await ctx.page("owner", asked.askId!);
    for (const text of [
      "Until now, nothing here publishes at garden.example",
      "changes nothing at Cloudflare",
      "Use of the domain of app.garden.example for a day",
      "They may use every free address of this domain, not only the one they named. An address that they take stays.",
      "This makes a share on the card of the domain",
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

it("the default share asks for a domain, the list and the storage, and an owner can let it ask for more", () =>
  fixture(async (ctx) => {
    const share = () =>
      [...loadGraph(ctx.sql).wires.values()].filter(({ who }) => who === KERNEL_SETS.members.id);
    expect(share()).toMatchObject([
      {
        targetId: PLACE_EDGE_ID,
        level: "control",
        ops: ["domains.add", "domains.list", "storage.check", "storage.create_bucket", "storage.test"],
        asks: "owners",
        endsAt: null,
        needsPasskey: false,
      },
    ]);
    const list = await ctx.op("bot", "domains.list");
    expect(await ctx.page("owner", list.askId!)).toContain("with every address in them");
    expect((await ctx.approve(list.askId!)).ok).toBe(true);
    expect((await ctx.op("bot", "domains.list")).data).toMatchObject({ available: [{ name: NAME }] });
    expect((await ctx.op("bot", "domains.check", { name: NAME })).error?.code).toBe("refused");
    for (const [name, input, text] of [
      ["storage.check", {}, "with the names of the apps"],
      ["storage.create_bucket", {}, "can cost money. Free each month: 10 GB"],
      ["storage.test", {}, "deletes one small object"],
    ] as const) {
      const { askId } = await ctx.op("bot", name, input);
      expect(await ctx.page("owner", askId!), name).toContain(text);
      expect((await ctx.approve(askId!)).ok, name).toBe(true);
    }
    expect((await ctx.op("bot", "storage.create_bucket")).data).toMatchObject({ state: "created" });
    expect(ctx.status.creates).toBe(1);
    putWire(ctx.sql, { ...share()[0]!, ops: ["domains.*"] });
    const { askId } = await ctx.op("bot", "domains.check", { name: NAME });
    expect(await ctx.page("owner", askId!)).toContain(NAME);
  }));

it("makes the default share once, also for an older kitshn, and never again after somebody removed it", () =>
  fixture(async (ctx) => {
    const { sql } = ctx;
    const ids = () =>
      [...loadGraph(sql).wires.values()]
        .filter(({ who }) => who === KERNEL_SETS.members.id)
        .map(({ id }) => id);
    const start = async () => {
      ctx.restart();
      await ctx.op("owner", "domains.check", { name: NAME });
    };
    deleteWire(sql, ids()[0]!);
    await start();
    expect(ids()).toEqual([]);
    expect((await ctx.op("bot", "domains.add", { name: NAME })).error?.code).toBe("refused");
    // As an update finds a kitshn from before.
    const older = () => sql.exec("UPDATE meta SET value='due' WHERE key='default_shares'");
    older();
    await start();
    expect(ids()).toHaveLength(1);
    await start();
    expect(ids()).toHaveLength(1);
    // Beside a share that asks for more, it would be the easier way.
    deleteWire(sql, ids()[0]!);
    ctx.wire("strict", { who: "jo", asks: "owners", needsPasskey: true });
    older();
    await start();
    expect(ids()).toEqual([]);
  }));

it("shows nobody the name of a domain by the default share", () =>
  fixture(async (ctx) => {
    expect((await ctx.op("owner", "domains.add", { name: NAME })).ok).toBe(true);
    const seen = await (await ctx.send("jo", "/api/state")).text();
    expect(seen).toContain("Cloudflare edge");
    expect(seen).not.toContain("garden");
    expect((await ctx.op("jo", "deploy.context")).data.zones).not.toContain(NAME);
  }));

it("answers the same for a name that kitshn has, can add, cannot add, or that is no domain at all", () =>
  fixture(async (ctx) => {
    const { op, status, sql } = ctx;
    status.zones = [
      GARDEN,
      { name: "here.example", id: "e".repeat(32), status: "active" },
      { name: "waits.example", id: "d".repeat(32), status: "pending" },
    ];
    expect((await op("owner", "domains.add", { name: "here.example" })).ok).toBe(true);
    const names = ["here.example", "garden.example", "waits.example", "nothing.example"];
    const told = [];
    for (const name of names)
      for (const input of [{ hostname: "app." + name }, { name }]) {
        const asked = await op("bot", "domains.add", input);
        const read = (await op("bot", "ask.read", { askId: asked.askId })).data;
        const own = await ctx.page("bot", asked.askId!);
        const plain = JSON.stringify([asked, read, own])
          .replaceAll(asked.askId!, "ID")
          .replaceAll(name, "NAME")
          .replaceAll(/"review\\*":\\*"[^"]*"/g, "")
          .replaceAll(/\d{13}/g, "TIME");
        told.push([Object.keys(input)[0], plain]);
      }
    for (const [kind, plain] of told) expect(plain).toBe(told.find(([each]) => each === kind)![1]);
    // Whoever decides reads the difference.
    const page = async (hostname: string) =>
      ctx.page("owner", (await op("bot", "domains.add", { hostname })).askId!);
    expect(await page("app.here.example")).toContain("kitshn has this domain already: here.example.");
    expect(await page("app.garden.example")).toContain("nothing here publishes at garden.example");
    expect(await page("app.waits.example")).toContain(
      "Set the two that it names where the domain was bought",
    );
    expect(await page("app.nothing.example")).toContain("has no domain for app.nothing.example. Buy one");
    // The same for an address, whose domain the caller may not use.
    putCard(sql, card("site", { roomId: "private", capabilities: { workload: { driver: "site" } } }));
    ctx.wire("site", { who: "bot", targetKind: "card", targetId: "site" });
    const refused = [];
    for (const name of names) {
      const { error } = await op("bot", "card.set_capability", {
        cardId: "site",
        capability: "workload",
        config: { driver: "site", hostname: "app." + name },
      });
      expect(error?.needs?.call).toEqual({ op: "domains.add", input: { hostname: "app." + name } });
      refused.push(JSON.stringify(error).replaceAll(name, "NAME"));
    }
    expect(new Set(refused).size).toBe(1);
  }));

it("lends a domain that kitshn has already for a day, after a yes", () =>
  fixture(async (ctx) => {
    const { op, sql } = ctx;
    expect((await op("owner", "domains.add", { name: NAME })).ok).toBe(true);
    const input = { hostname: "app.garden.example" };
    const { askId } = await op("bot", "domains.add", input);
    expect((await ctx.approve(askId!)).ok).toBe(true);
    const until = Date.now() + DOMAIN_USE_MS;
    expect((await op("bot", "domains.add", input)).data).toEqual({ name: NAME, state: "already", until });
    const lent = [...loadGraph(sql).wires.values()].filter(({ targetId }) => targetId === CARD);
    expect(lent).toMatchObject([{ who: "bot", level: "use", asks: null, endsAt: until }]);
    // They may use it now, so nobody is asked again.
    expect((await op("bot", "domains.add", input)).data).toEqual({
      name: NAME,
      state: "already",
      until: null,
    });
  }));

it("counts a yes that came after the owner added the domain at Cloudflare", () =>
  fixture(async (ctx) => {
    ctx.status.zones = [];
    const input = { hostname: "app.garden.example" };
    const { askId } = await ctx.op("bot", "domains.add", input);
    expect(await ctx.page("owner", askId!)).toContain("Do it here, and approve after that");
    ctx.status.zones = [GARDEN];
    ctx.later();
    expect((await ctx.approve(askId!)).ok).toBe(true);
    expect((await ctx.op("bot", "domains.add", input)).data).toMatchObject({ name: NAME, state: "added" });
  }));

it("refuses whoever has no share, and asks nobody", () =>
  fixture(async (ctx) => {
    const { op, asks, status } = ctx;
    const before = status.requests;
    expect((await op("guest", "domains.add", { name: NAME })).error?.code).toBe("refused");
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
    // Neither of them cost a call to Cloudflare.
    expect(status.requests).toBe(before);
    expect((await op("bot", "domains.add", { name: NAME }, { "x-kitshn-no-ask": "1" })).error?.code).toBe(
      "approval",
    );
    expect(asks()).toBe(0);
  }));

it("follows the shares: outright, with an approval, and with a passkey", () =>
  fixture(async (ctx) => {
    const { op, wire, sql } = ctx;
    for (const { id, who } of loadGraph(sql).wires.values())
      if (who === KERNEL_SETS.members.id) deleteWire(sql, id);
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
      const { error } = await op("owner", "domains.add", input);
      expect(error?.needs).toEqual({
        what: expect.stringContaining(what),
        where: expect.stringMatching(/^https:\/\//),
        next: expect.stringMatching(/\.$/),
      });
      expect(error!.message).toBe(error!.needs!.what);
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
    await why("lacks a permission");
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
          await ctx.op(who, "domains.add", { hostname: `a${index}.nothing.example` });
      // The first page, and both pages where it does not name every domain.
      expect(ctx.status.requests - before).toBe(partial ? 3 : 1);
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
    ctx.wire("w", { ops: ["domains.remove"], asks: "owners" });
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
      needs: { what: expect.stringContaining("can create an empty one") },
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
    for (const who of ["bot", "jo"])
      ctx.wire("w-" + who, { who, ops: ["storage.create_bucket"], asks: "owners" });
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

it("counts no yes of an agent that is one of the owners", () =>
  fixture(async (ctx) => {
    addMemberEdge(ctx.sql, "owners", "bot");
    const { askId } = await ctx.op("jo", "domains.add", { name: NAME });
    const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await ctx.op("bot", "ask.answer", answer)).toMatchObject({ ok: false });
    expect((await ctx.op("jo", "domains.add", { name: NAME })).askId).toBe(askId);
    expect((await ctx.approve(askId!)).ok).toBe(true);
    expect((await ctx.op("jo", "domains.add", { name: NAME })).data).toMatchObject({ state: "added" });
  }));
