import { describe, expect, it } from "vitest";
import { deleteCard, deleteCfObject, getCfObject } from "../src/v3/db/store.ts";
import { CfApiError } from "../src/v3/reconcile/engine.ts";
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

  it("changes nothing about another app when it reads the tunnel, also when the answer is an old one", async () => {
    await onMachine(async ({ cf, card, report, run, port, live }) => {
      card("app");
      card("late");
      report({ app: 8080, late: 8081 });
      await run();
      const old = cf.liveTunnels.get("tun-mac")!;
      report({ app: 8080, late: 8082 });
      await run();
      card("never");
      report({ app: 9090 });
      const part = { ...live().find((rule) => rule.hostname === HOST("late"))!, path: "^/api" };
      for (const answer of [old, { config: { ingress: [part, { service: "http_status:404" }] } }]) {
        cf.readTunnel = async () => answer;
        await run();
        expect([port("app"), port("late")]).toEqual(["http://localhost:9090", "http://localhost:8082"]);
      }
    });
  });

  it("keeps the address of an instance on another machine, which its own card names", async () => {
    await onMachine(async ({ place, card, report, run, edit, live, port }) => {
      place("box");
      const v2 = {
        addresses: [HOST("money"), HOST("money-eu")],
        instances: [{ machine: "box", address: HOST("money-eu") }],
      };
      card("money", { capabilities: { workload: { driver: "compose", address: HOST("money"), v2 } } });
      report({ money: 8000 });
      card("never", { on: "box" });
      edit(() => [{ hostname: HOST("money-eu"), service: "http://localhost:8100" }], "tun-box");
      await run();
      expect([port("money"), port("money-eu")]).toEqual(["http://localhost:8000", undefined]);
      expect(live("tun-box").map((rule) => rule.service)).toEqual(["http://localhost:8100"]);
    });
  });

  it("serves the port of an app that went back to its last release after a write with no answer", async () => {
    await onMachine(async ({ cf, card, report, run, port }) => {
      card("app");
      card("never");
      report({ app: 8080 });
      await run();
      const put = cf.put.bind(cf);
      cf.put = async (request, id) => {
        const answer = await put(request, id);
        if (request.kind === "tunnel_ingress") throw new CfApiError(0, "no answer");
        return answer;
      };
      report({ app: 9090 });
      expect(await run()).toMatchObject({ settled: false, nextRetryAt: START + 60_000 });
      cf.put = put;
      report({ app: 8080 });
      expect(await run(START + 1000)).toMatchObject({ settled: true, nextRetryAt: null });
      expect(port("app")).toBe("http://localhost:8080");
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

  it("drops every rule that no card names and no machine reports, whoever made it", async () => {
    await onMachine(async ({ sql, card, report, run, edit, forget, live }) => {
      card("app");
      card("old");
      card("t3", { capabilities: { "external:t3": { type: "t3-app" } } });
      report({ app: 8080, old: 8081 });
      report({ t3: 3773 }, { plugin: "t3" });
      await run();
      expect(live()).toHaveLength(3);
      card("never");
      // An app that kitshn forgot and then removed, an address of kitshn 2, two of a person, and one that its plugin
      // gives up.
      forget("old");
      deleteCard(sql, "old");
      const v2 = { hostname: HOST("v2"), service: "http://localhost:1" };
      sql.exec("CREATE TABLE tunnel_objects (machine_id TEXT PRIMARY KEY, applied TEXT)");
      sql.exec("INSERT INTO tunnel_objects VALUES ('mac', ?)", JSON.stringify({ config: { ingress: [v2] } }));
      edit((rules) => [
        { hostname: "*.example.com", service: "http://localhost:2" },
        { hostname: HOST("app"), path: "^/hand", service: "http://localhost:3" },
        v2,
        ...rules,
      ]);
      report({}, { plugin: "t3" });
      await run();
      expect(live().map((rule) => [rule.hostname, rule.path])).toEqual([[HOST("app"), undefined]]);
      for (const gone of ["old", "t3"]) expect(getCfObject(sql, "dns", HOST(gone))).toBeNull();
    });
  });

  it("closes the address of the last running app when its card goes", async () => {
    await onMachine(async ({ sql, card, report, run, live }) => {
      card("app");
      card("never");
      report({ app: 8080 });
      await run();
      deleteCard(sql, "app");
      report({});
      const result = await run();
      expect(live()).toEqual([]);
      expect(getCfObject(sql, "dns", HOST("app"))).toBeNull();
      expect([...result.heldCards]).toEqual([["never", "Waiting for the machine to report the hostname."]]);
      expect(result).toMatchObject({ settled: true, nextRetryAt: null });
    });
  });

  it("writes a tunnel again after its last address went, also with attached domains only", async () => {
    await onMachine(
      async ({ card, report, run, port }) => {
        card("never");
        await run();
        card("app");
        for (const next of [8080, 9090]) {
          report({ app: next });
          expect([...(await run()).heldCards.keys()]).toEqual(["never"]);
          expect(port("app")).toBe(`http://localhost:${next}`);
        }
      },
      { zoneId: "", zone: null, extraZones: [{ id: "zone-1", name: "example.com" }] },
    );
  });

  it("writes nothing for a tunnel that it cannot read, goes on with the others, and tries again", async () => {
    await onMachine(async ({ cf, place, card, report, run, port, live }) => {
      card("app");
      report({ app: 8080 });
      await run();
      card("never");
      place("box");
      card("far", { on: "box" });
      report({ far: 6000 }, { on: "box" });
      report({ app: 9090 });
      cf.take();
      cf.readStatus = 500;
      const failed = await run();
      expect(port("app")).toBe("http://localhost:8080");
      expect(live("tun-box").map((rule) => rule.hostname)).toEqual([HOST("far")]);
      expect(tunnelWrites(cf)).toHaveLength(1);
      expect([...failed.heldCards.keys()].sort()).toEqual(["app", "never"]);
      expect(failed.nextRetryAt).toBe(START + 60_000);

      // A refusal comes again until a person changes something, and so does an answer that is cut off.
      cf.readStatus = 403;
      expect((await run()).nextRetryAt).toBe(START + 60 * 60_000);
      cf.readStatus = null;
      const good = cf.liveTunnels.get("tun-mac");
      cf.liveTunnels.set("tun-mac", { source: "cloudflare", config: { ingress: live() } });
      expect((await run()).nextRetryAt).toBe(START + 60 * 60_000);
      expect(tunnelWrites(cf)).toEqual([]);

      cf.liveTunnels.set("tun-mac", good);
      expect(await run(START + 60_000)).toMatchObject({ settled: true, nextRetryAt: null });
      expect(port("app")).toBe("http://localhost:9090");
    });
  });

  it("tries a held tunnel again when its read says so, not when an earlier write failed", async () => {
    await onMachine(async ({ cf, card, report, run, port }) => {
      card("app");
      card("never");
      report({ app: 8080 });
      await run();
      cf.fail((call) => call.op === "put" && call.kind === "tunnel_ingress", 500);
      report({ app: 9090 });
      expect((await run()).nextRetryAt).toBe(START + 60_000);
      cf.heal();
      cf.readStatus = 403;
      for (const at of [START + 60_000, START + 61_000])
        expect((await run(at)).nextRetryAt).toBe(at + 60 * 60_000);
      cf.readStatus = null;
      await run(START + 62_000);
      expect(port("app")).toBe("http://localhost:9090");
    });
  });

  it("reads at most ten tunnels in a run, and the others a minute later", async () => {
    await onMachine(async ({ cf, place, card, report, run, live }) => {
      const machines = Array.from({ length: 12 }, (_, n) => `m${n}`);
      for (const on of machines) {
        place(on);
        card(`app-${on}`, { on });
        card(`never-${on}`, { on });
        report({ [`app-${on}`]: 8080 }, { on });
      }
      const waiting = () => machines.filter((on) => live(`tun-${on}`).length === 0).length;
      /** Runs again for as long as the calls of one run are not enough for the writes. */
      const minute = async (at: number) => {
        for (let next: number | null = at; next === at;) {
          cf.tunnelReads.length = 0;
          next = (await run(at)).nextRetryAt;
          expect(cf.tunnelReads).toHaveLength(10);
          if (next !== at) return next;
        }
      };
      expect(await minute(START)).toBe(START + 60_000);
      expect(waiting()).toBe(2);
      await minute(START + 60_000);
      expect(waiting()).toBe(0);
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

  it("neither reads nor writes a tunnel without the Access applications", async () => {
    await onMachine(async ({ cf, card, run, report, port }) => {
      card("never");
      card("app");
      report({ app: 8080 });
      const list = cf.listAccessApps.bind(cf);
      cf.listAccessApps = () => Promise.reject(new Error("down"));
      expect((await run()).nextRetryAt).toBe(START + 60_000);
      expect([cf.tunnelReads, tunnelWrites(cf)]).toEqual([[], []]);
      cf.listAccessApps = list;
      await run();
      expect(port("app")).toBe("http://localhost:8080");
    });
  });
});
