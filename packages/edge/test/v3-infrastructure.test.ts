import { PLACE_EDGE_ID } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { deleteCard, getCard, putMeta, putCfObject, getCfObject } from "../src/v3/db/store.ts";
import { tunnelHostProblem } from "../src/v3/kernel/connect.ts";
import { routeKernel } from "../src/v3/kernel/router.ts";
import { runtimeZones } from "../src/v3/kernel/infrastructure.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { ProductionKitshnV3, v3Verifier, type V3Env } from "../src/v3/worker.ts";
import type { Infrastructure } from "../src/v3/shared/reads.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

const account = "a".repeat(32);
const zone = { name: "garden.example", id: "b".repeat(32) };
const host = "kitshn.sample-team.workers.dev";
const owner = "owner@example.com";
const settings: V3Env = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: host,
  KITSHN_ZONE: "",
  CLOUDFLARE_ZONE_ID: "",
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  ACCESS_PASSKEY_AUD: "passkey-aud",
  OWNER_EMAILS: owner,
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
  validate(host: string) {
    this.validateDeployHostnames(PLACE_EDGE_ID, [host]);
  }
}
function fixture(scenario: (ctx: ReturnType<typeof setup>) => Promise<void>) {
  return runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    deleteCard(state.storage.sql, "zone-example_com");
    const ctx = setup(state);
    await ctx.call(undefined, owner, "admin-aud", "/api/state");
    await scenario(ctx);
  });
}
function setup(state: DurableObjectState) {
  const sql = state.storage.sql;
  const { BUCKET, ...noBucket } = settings;
  let map = new MapObject(state, noBucket);
  const status = {
    account,
    exists: false,
    bound: false,
    error: 0,
    loss: false,
    creates: 0,
    requests: 0,
    routes: [] as string[],
  };
  const version = crypto.randomUUID();
  stubAccessCerts();
  const certs = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith("https://api.cloudflare.com/client/v4/")) return certs(input, init);
    status.requests++;
    const ok = (result: unknown) => Response.json({ success: true, result });
    const fail = (code: number, message: string) =>
      Response.json({ success: false, errors: [{ code: 0, message }] }, { status: code });
    if (url.endsWith("/settings"))
      return ok({
        bindings: [
          { name: "KITSHN_HOST", text: host },
          { name: "KITSHN_VERSION", text: settings.KITSHN_VERSION },
          { name: "CLOUDFLARE_ACCOUNT_ID", text: account },
          { name: "KITSHN", class_name: "Kitshn" },
          { name: "SITE_DO", class_name: "SiteDO" },
          { name: "ASSETS", type: "assets" },
          ...(status.bound ? [{ name: "BUCKET", type: "r2_bucket", bucket_name: "kitshn" }] : []),
        ],
      });
    if (url.endsWith("/deployments"))
      return ok({ deployments: [{ versions: [{ percentage: 100, version_id: version }] }] });
    if (url.endsWith("/r2/buckets/kitshn")) {
      if (status.error)
        return fail(status.error, status.error === 400 ? "Please enable R2" : "synthetic private diagnostic");
      return status.exists ? ok({ name: "kitshn" }) : fail(404, "bucket does not exist");
    }
    if (url.endsWith("/r2/buckets") && init?.method === "POST") {
      status.exists = true;
      status.creates++;
      if (status.loss) throw new Error("lost reply");
      return ok({});
    }
    const details = { ...zone, account: { id: status.account }, status: "active" };
    if (url.includes("/zones?")) return ok([details]);
    if (url.endsWith("/zones/" + zone.id)) return ok(details);
    if (url.endsWith("/workers/routes")) return ok(status.routes);
    if (url.includes("/workers/domains?") || url.includes("/dns_records?")) return ok([]);
    throw new Error("Unexpected provider call");
  });
  const call = async (
    body?: unknown,
    email = owner,
    aud = body ? "passkey-aud" : "admin-aud",
    path = body ? "/op/passkey/infrastructure" : "/op/infrastructure",
  ) => {
    const request = new Request("https://" + host + path, {
      headers: {
        "cf-access-jwt-assertion": await accessToken(aud, { email }),
        "Content-Type": "application/json",
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    return (await routeKernel(request, map, v3Verifier(settings)))!;
  };
  const read = async () => (await call()).json<Infrastructure>();
  const change = async (action: string) => ({
    action,
    create: true,
    ...zone,
    revision: (await read()).revision,
    operation: crypto.randomUUID(),
  });
  return {
    status,
    sql,
    call,
    read,
    change,
    version,
    BUCKET,
    get map() {
      return map;
    },
    restart() {
      map = new MapObject(state, status.bound ? settings : noBucket);
    },
  };
}

it("keeps the provider private and enforces owner, passkey, Pause and read-only inventory", () =>
  fixture(async ({ status, call, read, sql }) => {
    expect((await call(undefined, "guest@example.com")).status).toBe(403);
    expect((await call({ action: "prepare" }, owner, "admin-aud")).status).toBe(403);
    putMeta(sql, "pause_mode", "pause");
    expect((await call({ action: "prepare" })).status).toBe(403);
    expect(status.requests).toBe(0);
    for (const [error, storage] of [
      [403, "permission"],
      [503, "unavailable"],
      [400, "opt-in"],
      [0, "missing"],
    ] as const) {
      status.error = error;
      const result = await read();
      expect(result).toMatchObject({ storage, paused: true });
      expect(JSON.stringify(result)).not.toContain("synthetic");
    }
    expect(status.creates).toBe(0);
  }));

it("attaches a private Zone Card, refreshes cached validation, and keeps unrelated rows on workers.dev", () =>
  fixture(async (ctx) => {
    const { change, call, sql, status } = ctx;
    expect(() => ctx.map.validate("app.garden.example")).toThrow();
    status.account = "c".repeat(32);
    expect((await call(await change("attach"))).status).toBe(409);
    status.account = account;
    status.routes = ["*.garden.example/*"];
    expect((await call(await change("attach"))).status).toBe(409);
    status.routes = [];
    const intent = await change("attach");
    const stale = {
      kind: "dns",
      key: "keep.other.example",
      applied: { id: "record", aud: "", body: { name: "keep.other.example" } },
      desired: null,
      error: null,
      retryAt: null,
    };
    putCfObject(sql, stale);
    expect((await call(intent)).status).toBe(200);
    expect(getCard(sql, "zone-garden_example")?.roomId).toBe("private");
    expect(runtimeZones(sql)).toEqual([zone]);
    expect(() => ctx.map.validate("app.garden.example")).not.toThrow();
    expect(() => ctx.map.validate("app.other.example")).toThrow();
    expect(tunnelHostProblem("app.garden.example", null, new Set(), [zone.name])).toBeNull();
    ctx.restart();
    expect((await call(intent)).status).toBe(200);
    expect(() => ctx.map.validate("app.garden.example")).not.toThrow();
    await ctx.map.alarm();
    expect(getCfObject(sql, stale.kind, stale.key)).toEqual(stale);
    putCfObject(sql, { ...stale, key: "app.garden.example" });
    expect((await call(await change("detach"))).status).toBe(409);
    sql.exec("DELETE FROM cf_objects WHERE key='app.garden.example'");
    sql.exec(
      "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan) VALUES ('draft',?,'owner','request','digest','staging',?)",
      PLACE_EDGE_ID,
      JSON.stringify({ hostnames: ["app.garden.example"] }),
    );
    expect((await call(await change("detach"))).status).toBe(409);
    sql.exec("UPDATE site_releases SET plan=json_set(plan,'$.cancelled',1) WHERE revision='draft'");
    expect((await call(await change("detach"))).status).toBe(200);
    expect((await call(intent)).status).toBe(409);
    expect(getCard(sql, "zone-garden_example")).toBeNull();
    expect(() => ctx.map.validate("app.garden.example")).toThrow();
  }));

it("recovers a lost bucket reply across a restart and verifies a real local R2 round trip", () =>
  fixture(async (ctx) => {
    const { status, change, call, read, version, BUCKET } = ctx;
    const intent = await change("prepare");
    status.loss = true;
    expect((await call(intent)).status).toBe(409);
    ctx.restart();
    expect((await read()).storage).toBe("unbound");
    expect(await (await call(intent)).json()).toMatchObject({ plan: { previous: version, account, host } });
    expect(status.creates).toBe(1);
    status.bound = true;
    expect((await read()).storage).toBe("pending");
    ctx.restart();
    expect((await read()).storage).toBe("readable");
    const probe = await change("test");
    expect(await (await call(probe)).json()).toMatchObject({ storage: "verified" });
    expect((await BUCKET!.list({ prefix: "kitshn-check/" })).objects).toHaveLength(0);
    expect(await (await call(probe)).json()).toMatchObject({ storage: "verified" });
  }));

it("serializes two tabs and never turns binding-only consent into bucket creation", () =>
  fixture(async (ctx) => {
    const { change, call, status } = ctx;
    const first = await change("prepare");
    expect((await call({ ...first, create: false })).status).toBe(409);
    expect(status.creates).toBe(0);
    const current = await change("prepare");
    const both = await Promise.all([call(current), call({ ...current, operation: crypto.randomUUID() })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(status.creates).toBe(1);
  }));

it("rechecks Pause between the provider observation and commit", () =>
  fixture(async (ctx) => {
    const intent = await ctx.change("attach");
    const request = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const result = await request(input, init);
      if (String(input).includes("/dns_records?")) putMeta(ctx.sql, "pause_mode", "pause");
      return result;
    });
    expect((await ctx.call(intent)).status).toBe(409);
    expect(runtimeZones(ctx.sql)).toEqual([]);
    expect(getCard(ctx.sql, "zone-garden_example")).toBeNull();
  }));
