import { KITSHN_ROOM_ID, PLACE_EDGE_ID } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { deleteCard, deleteWire, getCfObject, putCfObject, putWire } from "../src/v3/db/store.ts";
import { endCfWaits } from "../src/v3/kernel/cloudflare.ts";
import { findLeaf, loadGraph } from "../src/v3/kernel/graph.ts";
import { ADMIN_PEOPLE_NAME } from "../src/v3/reconcile/admin.ts";
import { FRESH_PASSKEY_NAME, PUBLIC_OP_KEY } from "../src/v3/reconcile/plan.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { routeKernel } from "../src/v3/kernel/router.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { ProductionKitshnV3, v3Verifier, type V3Env } from "../src/v3/worker.ts";

const settings: V3Env = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "kitshn.sample-team.workers.dev",
  KITSHN_ZONE: "",
  CLOUDFLARE_ZONE_ID: "",
  CLOUDFLARE_ACCOUNT_ID: "account",
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  OWNER_EMAILS: "owner@example.com,second@example.com",
};

class MapObject extends ProductionKitshnV3 {
  readonly cf = new FakeCloudflare();
  override createCloudflare() {
    const config = super.createCloudflare();
    return config && { ...config, client: this.cf };
  }
  override accountApi() {
    return null;
  }

  publishHost() {
    this.validateDeployHostnames(PLACE_EDGE_ID, ["app.example.com"]);
  }
}

describe("workers.dev map", () => {
  it("requires an enabled reconciler and the exact account-only configuration", () => {
    const config = (overrides: Partial<V3Env>) =>
      MapObject.prototype.createCloudflare.call({
        env: { ...settings, ...overrides },
      } as unknown as MapObject);
    for (const invalid of [
      { KITSHN_V3_RECONCILE: "0" },
      { CLOUDFLARE_API_TOKEN: "" },
      { CLOUDFLARE_ACCOUNT_ID: "" },
      { KITSHN_HOST: "kitshn.example.com" },
      { KITSHN_HOST: "kitshn.bad.name.workers.dev" },
      { KITSHN_OLD_HOST: "old.example.com" },
      { KITSHN_ZONES: '{"example.org":"zone"}' },
      { CLOUDFLARE_ZONE_ID: "zone" },
      { KITSHN_ZONE: "workers.dev" },
    ])
      expect(config(invalid)).toBeNull();
    expect(config({ KITSHN_ZONE: "example.com", CLOUDFLARE_ZONE_ID: "zone" })).toMatchObject({
      zoneId: "zone",
      adminHost: settings.KITSHN_HOST,
    });
    expect(
      config({ KITSHN_HOST: "kitshn.example.com", KITSHN_ZONE: "example.com", CLOUDFLARE_ZONE_ID: "zone" }),
    ).toMatchObject({ zoneId: "zone" });
  });

  it("seeds owners, updates Access on removal and leaves existing domain objects alone", async () => {
    await runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
      const sql = state.storage.sql;
      // Remove the zone seeded by the test project's default bindings before starting with workers.dev.
      deleteCard(sql, "zone-example_com");
      const map = new MapObject(state, settings);
      stubAccessCerts();
      const call = async (email: string, memberId?: string) => {
        const path = memberId ? "/op/member.delete" : "/api/state";
        const request = new Request("https://" + settings.KITSHN_HOST + path, {
          headers: { "cf-access-jwt-assertion": await accessToken("admin-aud", { email }) },
          ...(memberId ? { method: "POST", body: JSON.stringify({ memberId }) } : {}),
        });
        return (await routeKernel(request, map, v3Verifier(settings)))?.status;
      };
      expect(await call("owner@example.com")).toBe(200);
      expect(await call("second@example.com")).toBe(200);
      const cards = [...loadGraph(sql).cards.keys()].filter((id) => !id.startsWith("screen-"));
      expect(cards).toEqual([PLACE_EDGE_ID, "zone-sample-team_workers_dev"]);
      expect(map.createCloudflare()?.reservedHosts).toEqual(new Set([settings.KITSHN_HOST]));
      // The included domain takes pages, and no address of another domain.
      expect(() => map.publishHost()).toThrow(/^You may not use the domain of/);
      for (const overrides of [{ KITSHN_V3_RECONCILE: "0" }, { CLOUDFLARE_API_TOKEN: "" }]) {
        const disabled = new MapObject(state, { ...settings, ...overrides });
        expect(() => disabled.publishHost()).toThrow(/^You may not use the domain of/);
      }
      const cf = map.cf;
      cf.accessApps = [
        {
          id: "admin",
          domain: settings.KITSHN_HOST,
          name: "kitshn admin",
          aud: "admin-aud",
          policies: [{ id: "people", decision: "allow" }],
        },
      ];
      cf.accessPolicies = [
        { id: "fresh", name: FRESH_PASSKEY_NAME, include: [] },
        { id: "people", name: ADMIN_PEOPLE_NAME, include: [] },
      ];
      const stale = {
        kind: "dns",
        key: "app.example.com",
        applied: { id: "record", aud: "", body: { name: "app.example.com" } },
        desired: null,
        error: null,
        retryAt: null,
      };
      putCfObject(sql, stale);
      await map.alarm();
      // The last two let people register a passkey.
      expect(cf.take()).toEqual([
        "put access_policy",
        "put access_policy",
        "put access_policy",
        "put access_app",
      ]);
      const second = findLeaf(loadGraph(sql), "person", "second@example.com")!;
      expect(await call("owner@example.com", second)).toBe(200);
      expect(await call("second@example.com")).toBe(403);
      cf.fail((call) => call.op === "put" && call.id === "people", 503);
      await map.alarm();
      expect(cf.calls).toEqual(
        ["fresh", "people", expect.stringContaining("access_policy")].map((id) =>
          expect.objectContaining({
            op: "put",
            id,
            body: expect.objectContaining({ include: [{ email: { email: "owner@example.com" } }] }),
          }),
        ),
      );
      cf.take();
      cf.heal();
      const wake = async () => {
        await map["scheduleAlarm"](Date.now());
        await map.alarm();
      };
      // The failure waits, also in a run that comes for something else (`waits.ts`).
      await wake();
      expect(cf.take()).toEqual([]);
      expect(endCfWaits(sql, Date.now())).toBe(true);
      await wake();
      expect(cf.calls).toEqual([expect.objectContaining({ op: "put", id: "people" })]);
      cf.take();
      putWire(sql, {
        id: "public",
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        who: "everyone",
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
      await map.alarm();
      expect(cf.calls).toContainEqual(
        expect.objectContaining({
          op: "put",
          key: PUBLIC_OP_KEY,
          body: expect.objectContaining({ domain: settings.KITSHN_HOST + "/public/op" }),
        }),
      );
      cf.take();
      deleteWire(sql, "public");
      await map.alarm();
      expect(cf.take()).toEqual(["remove access_app", "remove access_policy"]);
      expect(getCfObject(sql, stale.kind, stale.key)).toEqual(stale);
    });
  });
});
