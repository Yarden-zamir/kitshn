import { expect, it, vi } from "vitest";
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
  expect(await run(cf)).toEqual({ closed: ["later.example.com", "open.example.com"], done: true });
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
  expect(first).toEqual({ closed: names.slice(1, LEFTOVERS_PER_RUN), done: false });
  cf.heal();
  cf.take();
  // What Cloudflare holds since the first run.
  cf.accessApps = names.map((name, i) => app(name, i < LEFTOVERS_PER_RUN ? { policies: [] } : {}));
  const second = await run(cf, { closed: first.closed });
  expect(second.done).toBe(true);
  expect([...second.closed].sort()).toEqual(names);
  expect(cf.take()).toEqual(["revoke", "put access_app", "revoke"]);
});

it("is not done while Cloudflare does not answer", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const cf = new FakeCloudflare();
  const { CfApiError } = await import("./engine.ts");
  vi.spyOn(cf, "listAccessApps").mockRejectedValue(new CfApiError(500, "down"));
  expect(await run(cf)).toEqual({ closed: [], done: false });
});
