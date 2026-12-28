import { expect, it, vi } from "vitest";
import { CfApiError } from "./engine.ts";
import { closeLeftovers, LEFTOVERS_PER_RUN } from "./leftovers.ts";
import type { AccessAppListing } from "./plan.ts";
import { FakeCloudflare } from "./testkit.ts";

const app = (domain: string, more: Partial<AccessAppListing> = {}): AccessAppListing => ({
  id: `id-${domain}`,
  name: `kitshn ${domain}`,
  domain,
  aud: "aud",
  policies: [{ id: "p", decision: "allow" }],
  ...more,
});
const run = (cf: FakeCloudflare, more: Partial<Parameters<typeof closeLeftovers>[0]> = {}) =>
  closeLeftovers({
    client: cf,
    owned: new Set(["id-shop.example.com"]),
    wanted: new Set(["wiki.example.com"]),
    reservedHosts: new Set(["kitshn.example.com", "pages.example.com"]),
    closed: [],
    ...more,
  });

it("takes the policies and sessions of each application that nobody knows, and leaves every other one", async () => {
  const cf = new FakeCloudflare();
  cf.accessApps = [
    app("Later.example.com"),
    app("open.example.com", { policies: [{ id: "p", decision: "bypass" }] }),
    // A card or a row owns these, the installer made these, and a person made the last one.
    app("shop.example.com"),
    app("wiki.example.com"),
    app("kitshn.example.com"),
    app("kitshn.example.com/op/passkey"),
    app("pages.example.com/login"),
    app("corp.example.com", { name: "Corp" }),
  ];
  expect(await run(cf)).toEqual({
    closed: ["later.example.com", "open.example.com"],
    failed: [],
    done: true,
    error: null,
    open: [],
  });
  expect(cf.take()).toEqual(["put access_app", "revoke", "put access_app", "revoke"]);
});

it("never deletes one, because its address would open", async () => {
  const cf = new FakeCloudflare();
  cf.accessApps = [app("later.example.com")];
  await run(cf);
  expect(cf.calls[0]).toMatchObject({ id: "id-later.example.com", body: { policies: [] } });
  expect(cf.calls.some(({ op }) => op === "remove")).toBe(false);
});

it("goes on where a run stopped, and ends the sessions also when that failed the first time", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const cf = new FakeCloudflare();
  const names = Array.from({ length: LEFTOVERS_PER_RUN + 1 }, (_, i) => `a${i}.example.com`);
  cf.accessApps = names.map((name) => app(name));
  cf.fail((call) => call.op === "revoke" && call.id === "id-a0.example.com", 500);
  const first = await run(cf);
  // It closed others, so the next run comes soon. It begins with the one that nobody tried.
  expect(first).toEqual({
    closed: names.slice(1, LEFTOVERS_PER_RUN),
    failed: ["a0.example.com"],
    done: false,
    error: null,
    open: ["a0.example.com", "a4.example.com"],
  });
  cf.heal();
  cf.take();
  // What Cloudflare holds since the first run.
  cf.accessApps = names.map((name, i) => app(name, i < LEFTOVERS_PER_RUN ? { policies: [] } : {}));
  const second = await run(cf, first);
  expect(second.done).toBe(true);
  expect([...second.closed].sort()).toEqual(names);
  expect(cf.take()).toEqual(["put access_app", "revoke", "revoke"]);
});

it("is not done while Cloudflare does not answer", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const cf = new FakeCloudflare();
  vi.spyOn(cf, "listAccessApps").mockRejectedValue(new CfApiError(500, "down"));
  expect(await run(cf)).toEqual({
    closed: [],
    failed: [],
    done: false,
    error: expect.any(CfApiError),
    open: null,
  });
});

it("names the hosts of the ones that Cloudflare does not let it close, and does not go on for them alone", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const cf = new FakeCloudflare();
  cf.accessApps = [
    app("A.example.com/login", { self_hosted_domains: ["a.example.com/login", "b.example.com"] }),
    app("c.example.com"),
  ];
  cf.fail((call) => call.op === "put" && call.id === "id-A.example.com/login", 403);
  const refused = expect.objectContaining({ status: 403 }) as unknown;
  expect(await run(cf)).toEqual({
    closed: ["c.example.com"],
    failed: ["a.example.com/login"],
    done: false,
    error: refused,
    open: ["a.example.com", "b.example.com"],
  });
  // A `*` can stand for any host.
  cf.accessApps = [app("c.example.com/path"), app("*.example.com")];
  cf.fail((call) => call.op === "put", 403);
  expect(await run(cf)).toMatchObject({ done: false, error: refused, open: null });
});

it("tries each of many before it waits, and then the one that failed longest ago first", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const cf = new FakeCloudflare();
  const names = Array.from({ length: 2 * LEFTOVERS_PER_RUN + 1 }, (_, i) => `a${i}.example.com`);
  cf.accessApps = names.map((name) => app(name));
  cf.fail((call) => call.op === "put", 403);
  const tried = () =>
    cf.calls
      .splice(0)
      .flatMap((call) => ("id" in call && call.op === "put" ? [call.id!.replace("id-", "")] : []));
  let last = await run(cf);
  const waits = [last.error !== null];
  const order = [tried()];
  for (let more = 0; more < 3; more++) {
    last = await run(cf, last);
    waits.push(last.error !== null);
    order.push(tried());
    // Every host of them can still be open, and no other one.
    expect([...last.open!].sort()).toEqual(names);
  }
  // Soon until each had its turn. From then on the failure counts, and the run after it takes others.
  expect(waits).toEqual([false, false, true, true]);
  expect(order).toEqual([
    names.slice(0, 4),
    names.slice(4, 8),
    [names[8], ...names.slice(0, 3)],
    names.slice(3, 7),
  ]);
  // Cloudflare takes them now: each run goes on soon, until all are closed.
  cf.heal();
  const runs: boolean[] = [];
  while (!last.done) {
    last = await run(cf, last);
    runs.push(last.error === null);
    expect(tried().length).toBeLessThanOrEqual(LEFTOVERS_PER_RUN);
  }
  expect(runs).toEqual([true, true, true]);
  expect([...last.closed].sort()).toEqual(names);
  expect(last.failed).toEqual([]);
});
