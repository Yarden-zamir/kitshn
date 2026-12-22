import { describe, expect, it } from "vitest";
import {
  deleteCard,
  deleteCfObject,
  deleteMeta,
  getCfObject,
  putCard,
  putPluginKv,
} from "../src/v3/db/store.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/connect.ts";
import { exposureScopeKey } from "../src/v3/kernel/hosts.ts";
import type { CloudflaredRule } from "../src/v3/reconcile/plan.ts";
import type { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { HOST, onMachine, START } from "./tunnel-machine.ts";

/** #783: an app that never started beside apps that run on the same machine. Each `run` is a whole reconciler run. */

/** The rows that the ordinary run of the counting test read before #783. */
const ORDINARY_ROWS = 21;

/** The writes to tunnels since the last call. */
const tunnelWrites = (cf: FakeCloudflare) => cf.take().filter((call) => call.endsWith("tunnel_ingress"));

describe("an app that never started (#783)", () => {
  it("lets the other apps change a port, get an address and go away, and only its own card waits", async () => {
    await onMachine(async ({ sql, card, report, run, port, live }) => {
      card("app");
      card("old");
      report({ app: 8080, old: 8081 });
      await run();
      card("never");
      report({ app: 9090, "app.second": 9091, old: 8081 });
      const result = await run();
      expect([port("app"), port("second")]).toEqual(["http://localhost:9090", "http://localhost:9091"]);
      expect(getCfObject(sql, "dns", HOST("second"))?.applied).toMatchObject({
        body: { content: "tun-mac.cfargotunnel.com" },
      });
      expect([...result.heldCards]).toEqual([["never", "Waiting for the machine to report the hostname."]]);
      expect(result).toMatchObject({ settled: true, nextRetryAt: null });

      // One app goes, and the other one gives an address up.
      deleteCard(sql, "old");
      report({ app: 9090 });
      await run();
      expect(live().map((rule) => rule.hostname)).toEqual([HOST("app")]);
      for (const gone of ["old", "second"]) expect(getCfObject(sql, "dns", HOST(gone))).toBeNull();

      report({ app: 9090, never: 7000 });
      expect((await run()).heldCards.size).toBe(0);
      expect(port("never")).toBe("http://localhost:7000");
    });
  });

  it("reads each tunnel with such an address once in a run, and no tunnel in any other run", async () => {
    await onMachine(async ({ cf, card, report, run }) => {
      card("app");
      card("late");
      report({ app: 8080, late: 8081 });
      await run();
      await run();
      // kitshn knows the rule of `late`, so nothing is unknown while nobody reports it.
      report({ app: 9090 });
      await run();
      const { rowsRead } = await run();
      expect(cf.tunnelReads).toEqual([]);
      // As many as before #783, measured on the commit before it.
      expect(rowsRead).toBeLessThanOrEqual(ORDINARY_ROWS);
      card("never");
      card("never-too");
      await run();
      expect(cf.tunnelReads).toEqual(["tun-mac"]);
      cf.take();
      await run();
      expect(cf.tunnelReads).toEqual(["tun-mac", "tun-mac"]);
      expect(cf.take()).toEqual([]);
    });
  });

  it("keeps the live rules of an app that kitshn forgot, with their paths, checks and settings", async () => {
    await onMachine(async ({ cf, card, report, run, edit, forget, live, port }) => {
      card("app");
      card("late");
      report({ app: 8080, late: 8443 });
      await run();
      edit((rules) => [
        {
          hostname: HOST("late"),
          path: "^/api",
          service: "http://localhost:1",
          originRequest: { access: { required: true, teamName: "team", audTag: ["aud-api", "aud-two"] } },
        },
        ...rules.map((rule) =>
          rule.hostname === HOST("late")
            ? { ...rule, originRequest: { ...rule.originRequest, noTLSVerify: true, httpHostHeader: "late" } }
            : rule,
        ),
      ]);
      const before = live().filter((rule) => rule.hostname === HOST("late"));
      expect(before).toHaveLength(2);
      expect(before[1]?.originRequest?.access?.audTag).toHaveLength(1);
      forget("late");
      // Two runs: the second one knows the rules from what the first one stored.
      for (const next of [9090, 9091]) {
        report({ app: next });
        await run();
        expect(port("app")).toBe(`http://localhost:${next}`);
        expect(live().filter((rule) => rule.hostname === HOST("late"))).toEqual(before);
      }
      expect(cf.tunnelReads).toEqual(["tun-mac"]);
    });
  });

  it("keeps the check of a live rule while Cloudflare refuses the Access application of its app", async () => {
    await onMachine(async ({ sql, cf, card, report, run, forget, live, port }) => {
      card("app");
      card("late");
      report({ app: 8080, late: 8081 });
      await run();
      const before = live().find((rule) => rule.hostname === HOST("late"));
      expect(before?.originRequest?.access?.required).toBe(true);
      forget("late");
      deleteCfObject(sql, "access_app", `late:${HOST("late")}`);
      cf.fail((call) => call.op === "put" && call.kind === "access_app", 500);
      report({ app: 9090 });
      await run();
      expect(port("app")).toBe("http://localhost:9090");
      expect(live()).toContainEqual(before);
    });
  });

  it("keeps an address that a person added to the tunnel, also in the later runs", async () => {
    await onMachine(async ({ cf, card, report, run, edit, live, port }) => {
      card("app");
      card("never");
      report({ app: 8080 });
      await run();
      const byHand: CloudflaredRule[] = [
        { hostname: "*.example.com", service: "http://localhost:3" },
        { hostname: HOST("app"), path: "^/hand", service: "http://localhost:4" },
        { hostname: HOST("hand"), service: "https://localhost:5", originRequest: { noTLSVerify: true } },
      ];
      edit((rules) => [...byHand, ...rules]);
      const kept = [
        [HOST("app"), "^/hand"],
        [HOST("app"), undefined],
        [HOST("hand"), undefined],
        ["*.example.com", undefined],
      ];
      report({ app: 9090 });
      await run();
      // The wildcard comes last: in front it would take the requests of every app.
      expect(live().map((rule) => [rule.hostname, rule.path])).toEqual(kept);
      for (const rule of byHand) expect(live()).toContainEqual(rule);
      report({ app: 9191, never: 7000 });
      cf.tunnelReads.length = 0;
      await run();
      expect(cf.tunnelReads).toEqual([]);
      expect([port("app"), port("never")]).toEqual(["http://localhost:9191", "http://localhost:7000"]);
      for (const rule of byHand) expect(live()).toContainEqual(rule);
    });
  });

  it("still writes a tunnel with an address of another domain that a person added", async () => {
    await onMachine(
      async ({ card, report, run, edit, live, port }) => {
        card("app");
        card("never");
        report({ app: 8080 });
        await run();
        const other = { hostname: "app.elsewhere.org", service: "http://localhost:5" };
        edit((rules) => [other, ...rules]);
        for (const next of [9090, 9191]) {
          report({ app: next });
          await run();
          expect(port("app")).toBe(`http://localhost:${next}`);
          expect(live()).toContainEqual(other);
        }
      },
      { zoneId: "", zone: null, extraZones: [{ id: "zone-1", name: "example.com" }] },
    );
  });

  it("keeps the rules of a plugin that did not connect yet, also of an address that no card names", async () => {
    await onMachine(async ({ card, report, run, port }) => {
      card("app");
      card("t3", {}, "t3-app");
      card("two", undefined, "t3-app");
      report({ app: 8080 });
      report({ t3: 3773, two: 3774, "two.more": 3775 }, "t3");
      const ports = () => ["t3", "two", "more"].map(port);
      await run();
      const before = ports();
      expect(before).toEqual(["http://localhost:3773", "http://localhost:3774", "http://localhost:3775"]);
      card("never");
      report({}, "t3");
      report({ app: 9090 });
      await run();
      expect(port("app")).toBe("http://localhost:9090");
      expect(ports()).toEqual(before);
    });
  });

  it("gives a new tunnel the rules of the old one, and does not read it, for nothing is in it", async () => {
    await onMachine(async ({ sql, cf, card, report, run, edit, live, connectAgain }) => {
      card("app");
      card("old");
      card("two", {}, "t3-app");
      card("never");
      report({ app: 8080, old: 8081 });
      report({ "two.more": 3775 }, "t3");
      await run();
      edit((rules) => [{ hostname: HOST("hand"), service: "http://localhost:5" }, ...rules]);
      await run();
      cf.tunnelReads.length = 0;
      // The new computer runs only `app`, on another port, and `old` is gone from the map.
      connectAgain("tun-new");
      deleteCard(sql, "old");
      report({ app: 9090 });
      report({}, "t3");
      cf.readStatus = 404;
      await run();
      expect(cf.tunnelReads).toEqual([]);
      expect(live("tun-new").map((rule) => [rule.hostname, rule.service])).toEqual([
        [HOST("app"), "http://localhost:9090"],
        [HOST("hand"), "http://localhost:5"],
        [HOST("more"), "http://localhost:3775"],
      ]);
    });
  });

  it("writes nothing for a tunnel that it cannot read, goes on with the others, and tries again", async () => {
    await onMachine(async ({ sql, cf, card, report, run, port, live }) => {
      card("app");
      report({ app: 8080 });
      await run();
      card("never");
      putCard(
        sql,
        legacyCard({
          id: "box",
          kind: "place",
          placeId: null,
          roomId: "team",
          body: { name: "box", machine: { clientId: "box.access", tunnelId: "tun-box" } },
        }),
      );
      putCard(
        sql,
        legacyCard({
          id: "far",
          kind: "compose-app",
          placeId: "box",
          roomId: "team",
          body: { hostname: HOST("far") },
        }),
      );
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        exposureScopeKey("box" as never, "compose"),
        new TextEncoder().encode(
          JSON.stringify([{ cardId: "far", hostname: HOST("far"), service: { kind: "port", port: 6000 } }]),
        ).buffer as ArrayBuffer,
      );
      report({ app: 9090 });
      cf.take();
      cf.readStatus = 500;
      const failed = await run();
      expect(port("app")).toBe("http://localhost:8080");
      expect(live("tun-box").map((rule) => rule.hostname)).toEqual([HOST("far")]);
      expect(tunnelWrites(cf)).toHaveLength(1);
      expect([...failed.heldCards.keys()].sort()).toEqual(["app", "never"]);
      expect(failed.nextRetryAt).toBe(START + 60_000);

      // A refusal, or an answer of another shape, comes again until a person changes something.
      cf.readStatus = 403;
      expect((await run()).nextRetryAt).toBe(START + 60 * 60_000);
      cf.readStatus = null;
      const good = cf.liveTunnels.get("tun-mac");
      cf.liveTunnels.set("tun-mac", { config: { ingress: [{ hostname: HOST("app") }] } });
      expect((await run()).nextRetryAt).toBe(START + 60 * 60_000);
      expect(tunnelWrites(cf)).toEqual([]);

      cf.liveTunnels.set("tun-mac", good);
      expect(await run(START + 60_000)).toMatchObject({ settled: true, nextRetryAt: null });
      expect(port("app")).toBe("http://localhost:9090");
    });
  });

  it.each([
    ["has an empty configuration", null],
    ["is not known to have one", 404],
  ])("gives the second app of a new machine its address when the tunnel %s", async (_, status) => {
    await onMachine(async ({ cf, card, report, run, live }) => {
      card("never");
      card("app");
      report({ app: 8080 });
      cf.readStatus = status;
      expect(await run()).toMatchObject({ settled: true, nextRetryAt: null });
      expect(live().map((rule) => [rule.hostname, rule.service])).toEqual([
        [HOST("app"), "http://localhost:8080"],
      ]);
    });
  });

  it("never empties the tunnel of a machine that holds cards, nor writes without the Access applications", async () => {
    await onMachine(async ({ sql, cf, card, run, report, port }) => {
      card("never");
      const alone = await run();
      expect(tunnelWrites(cf)).toEqual([]);
      expect([...alone.heldCards]).toEqual([["never", "Waiting for the machine to report the hostname."]]);
      card("app");
      report({ app: 8080 });
      cf.tunnelReads.length = 0;
      const list = cf.listAccessApps.bind(cf);
      cf.listAccessApps = () => Promise.reject(new Error("down"));
      deleteMeta(sql, "v3_cf_access_apps");
      await run();
      expect([cf.tunnelReads, tunnelWrites(cf)]).toEqual([[], []]);
      cf.listAccessApps = list;
      await run();
      expect(port("app")).toBe("http://localhost:8080");
    });
  });
});
