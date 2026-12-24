// What a failed Cloudflare object does to people. The engine states it at the end of a run, so these tests fail one
// call and read the effect that the row keeps.
import { describe, expect, it } from "vitest";
import { KERNEL_SETS, type Wire } from "@kitshn/core/client";
import {
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  CfApiError,
  decodeError,
  quietUntil,
  reconcile,
  type CfApiClient,
  type CfRequest,
} from "./engine.ts";
import { exposure, FakeCloudflare, MemoryStore, plan, T0, wire, world, type Call } from "./testkit.ts";

const HOST = "site.example.com";
const r2 = exposure({ kind: "r2" }, HOST);
const isPut = (kind: string) => (call: Call) => call.op === "put" && call.kind === kind;

function setup() {
  const store = new MemoryStore();
  const cloudflare = new FakeCloudflare();
  let now = T0;
  const errorOf = (kind: string) =>
    store.list(kind).flatMap((row) => decodeError(row.error) ?? [])[0] ?? null;
  return {
    store,
    cloudflare,
    errorOf,
    effectOf: (kind: string) => errorOf(kind)?.effect,
    run: (desired: ReturnType<typeof plan>["objects"], client: CfApiClient = cloudflare, later = 0) => {
      now += later;
      return reconcile({ desired, store, client, now });
    },
  };
}
const publicSite = plan(world([], { publicSite: true }), [r2]).objects;
const shared = (...members: string[]) =>
  plan(world(members.map((id) => wire(id, { card: "site" }, id))), [r2]).objects;

describe("addresses", () => {
  it.each(["dns", "worker_route"])("is down while the %s of a new page is missing", async (kind) => {
    const { cloudflare, effectOf, run } = setup();
    cloudflare.fail(isPut(kind), 403);
    await run(publicSite);
    expect(effectOf(kind)).toBe("down");
  });

  it("keeps the last working state when a page that works changes its Worker", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(
      plan(world([], { publicSite: true }), [exposure({ kind: "worker", script: "old" }, HOST)]).objects,
    );
    cloudflare.fail(isPut("worker_route"), 403);
    await run(publicSite);
    expect(effectOf("worker_route")).toBe("stale");
  });

  it("is down when a tunnel never got the rule of the page", async () => {
    const { cloudflare, effectOf, run } = setup();
    cloudflare.fail(isPut("tunnel_ingress"), 403);
    await run(plan(world([], { publicSite: true }), [exposure()]).objects);
    expect(effectOf("tunnel_ingress")).toBe("down");
  });

  it("is exposed while an address that must go still answers", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(publicSite);
    cloudflare.fail((call) => call.op === "remove", 403);
    await run([]);
    expect(effectOf("dns")).toBe("exposed");
    expect(effectOf("worker_route")).toBe("exposed");
  });
});

describe("access", () => {
  it.each([
    ["public", true],
    ["private", false],
  ])("tells the seats of a %s Site from the end of its Wire to Anyone who signs in", async (_, isPublic) => {
    const { cloudflare, effectOf, run } = setup();
    const named = wire("bob", { card: "site" }, "bob", { level: "use" });
    const anyone = wire("anyone", { card: "site" }, KERNEL_SETS.signedIn.id, { level: "use" });
    const site = { workload: { driver: "site", hostname: HOST }, data: { state: true } };
    const objects = (wires: readonly Wire[], signedInOpen: boolean) =>
      plan(world(wires, { publicSite: isPublic, site }), [r2], T0, "off", {
        signedInOpen,
      }).objects;
    for (const open of [true, false]) {
      await run(objects([named, anyone], open));
      cloudflare.fail(isPut("access_policy"), 500);
      await run(objects([named, anyone], !open));
      expect(effectOf("access_policy")).toBe("stale");
      cloudflare.heal();
      await run(objects([named, anyone], open));
    }
    cloudflare.fail(isPut("access_app"), 500);
    await run(objects([named], false));
    expect(effectOf("access_app")).toBe("exposed");
  });

  it("lets nobody in more while the reason of a closed sign-in is missing", async () => {
    const anyone = wire("anyone", { card: "site" }, KERNEL_SETS.signedIn.id);
    const site = { workload: { driver: "site", hostname: HOST }, data: { state: true } };
    const { cloudflare, effectOf, run } = setup();
    const objects = (signedInOpen: boolean) =>
      plan(world([anyone], { site }), [r2], T0, "off", { signedInOpen }).objects;
    await run(objects(true));
    cloudflare.fail(isPut("access_app"), 500);
    await run(objects(false));
    expect(effectOf("access_app")).toBe("stale");
  });

  it("is exposed while a person who lost access can still get in", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(shared("alice", "bob"));
    cloudflare.fail(isPut("access_policy"), 500);
    await run(shared("alice"));
    expect(effectOf("access_policy")).toBe("exposed");
  });

  it("keeps the last working state while a new person waits for access", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(shared("alice"));
    cloudflare.fail(isPut("access_policy"), 500);
    await run(shared("alice", "bob"));
    expect(effectOf("access_policy")).toBe("stale");
  });

  it("is exposed while a page that became private is still public", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(publicSite);
    cloudflare.fail(isPut("access_policy"), 403);
    await run(shared("alice"));
    expect(effectOf("access_policy")).toBe("exposed");
  });

  it("is exposed while old sessions stay open", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(shared("alice", "bob"));
    cloudflare.fail((call) => call.op === "revoke", 500);
    await run(shared("alice"));
    expect(effectOf("access_app")).toBe("exposed");
  });

  it("is down when a new page never got its guard, and exposed when the guard of a live page is gone", async () => {
    const fresh = setup();
    fresh.cloudflare.fail(isPut("access_app"), 403);
    await fresh.run(publicSite);
    expect(fresh.effectOf("access_app")).toBe("down");

    const live = setup();
    await live.run(shared("alice"));
    // Somebody deleted the application in Cloudflare, and the new one is refused.
    live.cloudflare.fail((call) => isPut("access_app")(call) && call.op === "put" && call.id !== null, 404);
    live.cloudflare.fail(isPut("access_app"), 403);
    const longer = shared("alice").map((object) =>
      object.kind === "access_app" ? { ...object, body: { ...object.body, session_duration: "1h" } } : object,
    );
    await live.run(longer);
    expect(live.effectOf("access_app")).toBe("exposed");
  });
});

it("opens no address while its application is gone and Cloudflare refuses a new one", async () => {
  const { cloudflare, run, store } = setup();
  const guard = shared("alice").filter(({ kind }) => kind.startsWith("access_"));
  await run(guard);
  // Somebody deleted the application in Cloudflare. kitshn learns it in the run that also opens the address.
  cloudflare.fail((call) => isPut("access_app")(call) && call.op === "put" && call.id !== null, 404);
  cloudflare.fail(isPut("access_app"), 403);
  const page = shared("alice").map((object) =>
    object.kind === "access_app" ? { ...object, body: { ...object.body, session_duration: "1h" } } : object,
  );
  await run(page);
  const opened = () => [...store.list("dns"), ...store.list("worker_route")].filter(({ applied }) => applied);
  expect(opened()).toEqual([]);
  // Nor in a run before the next try.
  await run(page);
  expect(opened()).toEqual([]);
  cloudflare.heal();
  await run(page, cloudflare, BACKOFF_MAX_MS);
  expect(opened()).toHaveLength(2);
});

describe("access to a page that everyone may see", () => {
  const longer = publicSite.map((object) =>
    object.kind === "access_app" ? { ...object, body: { ...object.body, session_duration: "1h" } } : object,
  );

  it("works on when its application is gone and Cloudflare refuses a new one", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(publicSite);
    cloudflare.fail((call) => isPut("access_app")(call) && call.op === "put" && call.id !== null, 404);
    cloudflare.fail(isPut("access_app"), 403);
    await run(longer);
    expect(effectOf("access_app")).toBe("stale");
  });

  it("works on when another setting of its application is refused", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(publicSite);
    cloudflare.fail(isPut("access_app"), 500);
    await run(longer);
    expect(effectOf("access_app")).toBe("stale");
  });

  it("keeps people out, never in, while a private page waits to become public", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(shared("alice"));
    cloudflare.fail(isPut("access_policy"), 500);
    await run(publicSite);
    expect(effectOf("access_policy")).toBe("stale");
  });
});

describe("the time of a failure", () => {
  it("keeps its start over retries, stays quiet while they may help, and ends with the cause", async () => {
    const { cloudflare, errorOf, run, store } = setup();
    cloudflare.fail(isPut("dns"), 500);
    await run(publicSite);
    const first = errorOf("dns")!;
    expect(first.since).toBe(T0);
    expect(quietUntil(first, T0 + BACKOFF_BASE_MS)).toBe(T0 + 5 * 60_000);
    await run(publicSite, cloudflare, BACKOFF_BASE_MS);
    expect(errorOf("dns")).toMatchObject({ since: T0, attempts: 2 });
    cloudflare.heal();
    await run(publicSite, cloudflare, BACKOFF_MAX_MS);
    expect(errorOf("dns")).toBeNull();
    // Nothing changed, so another run writes nothing.
    const { writes } = store;
    await run(publicSite);
    expect(store.writes).toBe(writes);
  });

  it("speaks at once about a refusal and about access", async () => {
    const { cloudflare, errorOf, run } = setup();
    cloudflare.fail(isPut("dns"), 403);
    await run(publicSite);
    expect(quietUntil(errorOf("dns")!, T0 + 1)).toBeNull();
    expect(quietUntil({ message: "", attempts: 1, since: T0, effect: "exposed" }, T0 + 1)).toBeNull();
  });
});

describe("an address that another Worker holds", () => {
  const held = (takeover: boolean): CfApiClient =>
    Object.assign(new FakeCloudflare(), {
      put: async (request: CfRequest, id: string | null) => {
        if (request.kind === "dns")
          throw new CfApiError(409, "Worker old holds it.", "normal", { worker: "old", takeover });
        return new FakeCloudflare().put(request, id);
      },
    });

  it("works through the route of the page", async () => {
    const { errorOf, run } = setup();
    await run(publicSite, held(false));
    expect(errorOf("dns")).toMatchObject({ effect: "stale", holder: { worker: "old" } });
    expect(quietUntil(errorOf("dns")!, T0 + BACKOFF_MAX_MS)).toBeNull();
  });

  it("stays quiet while kitshn takes the address over by itself", async () => {
    const { errorOf, run } = setup();
    await run(publicSite, held(true));
    expect(quietUntil(errorOf("dns")!, T0 + BACKOFF_MAX_MS)).toBeGreaterThan(T0 + BACKOFF_MAX_MS);
  });

  it("is not checked when no route of kitshn serves it", async () => {
    const { effectOf, run } = setup();
    await run(plan(world([], { publicSite: true }), [exposure()]).objects, held(false));
    expect(effectOf("dns")).toBe("unknown");
  });
});

describe("what a visitor gets behind a tunnel", () => {
  const tunnel = (open: boolean) =>
    plan(world(open ? [] : [wire("alice", { card: "site" }, "alice")], { publicSite: open }), [exposure()])
      .objects;
  const longer = (desired: ReturnType<typeof tunnel>) =>
    desired.map((object) =>
      object.kind === "access_app" ? { ...object, body: { ...object.body, session_duration: "1h" } } : object,
    );
  const update = (kind: string) => (call: Call) =>
    call.op === "put" && call.kind === kind && call.id !== null;

  it("is down when the page became public and its tunnel still asks for a token that nobody gets", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(tunnel(false));
    cloudflare.fail(isPut("tunnel_ingress"), 403);
    await run(tunnel(true));
    expect(effectOf("tunnel_ingress")).toBe("down");
  });

  it("works on when the tunnel of a page that stays private refuses a change", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(tunnel(false));
    cloudflare.fail(isPut("tunnel_ingress"), 403);
    await run(
      tunnel(false).map((object) =>
        object.kind === "tunnel_ingress"
          ? {
              ...object,
              body: {
                ...object.body,
                ingress: object.body.ingress.map((rule) =>
                  rule.hostname === HOST ? { ...rule, service: "http://localhost:9090" } : rule,
                ),
              },
            }
          : object,
      ),
    );
    expect(effectOf("tunnel_ingress")).toBe("stale");
  });

  it("is down, not open, when the application that gives the token is gone", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(tunnel(false));
    cloudflare.fail(update("access_app"), 404);
    cloudflare.fail(isPut("access_app"), 403);
    await run(longer(tunnel(false)));
    expect(effectOf("access_app")).toBe("down");
  });

  it("keeps the check of the tunnel when the application is gone and a new one is refused", async () => {
    const { cloudflare, run } = setup();
    await run(tunnel(false));
    const { calls } = cloudflare;
    calls.length = 0;
    cloudflare.fail(update("access_app"), 404);
    cloudflare.fail(isPut("access_app"), 403);
    await run(longer(tunnel(false)));
    // The tunnel is not written again, and the next try still names the application that kitshn knows.
    await run(longer(tunnel(false)), cloudflare, BACKOFF_MAX_MS + 1);
    const ids = calls.map((call) => (call.op === "put" ? [call.kind, call.id === null] : [call.op]));
    expect(ids).toEqual([
      ["access_app", false],
      ["access_app", true],
      ["access_app", false],
      ["access_app", true],
    ]);
  });
});

describe("a write whose answer got lost", () => {
  /** Cloudflare does the write, and the answer never arrives. */
  const lost = (cloudflare: FakeCloudflare, kind: string): CfApiClient =>
    Object.assign(cloudflare, {
      put: async (request: CfRequest, id: string | null) => {
        const done = await FakeCloudflare.prototype.put.call(cloudflare, request, id);
        if (request.kind === kind) throw new CfApiError(0, "The answer got lost.");
        return done;
      },
    });

  it.each(["dns", "worker_route"])("is unknown, not down, for the %s of a new page", async (kind) => {
    const { cloudflare, effectOf, run } = setup();
    await run(publicSite, lost(cloudflare, kind));
    expect(effectOf(kind)).toBe("unknown");
  });

  it("still counts as exposed when it takes access away", async () => {
    const { cloudflare, effectOf, run } = setup();
    await run(shared("alice", "bob"));
    await run(shared("alice"), lost(cloudflare, "access_policy"));
    expect(effectOf("access_policy")).toBe("exposed");
  });
});
