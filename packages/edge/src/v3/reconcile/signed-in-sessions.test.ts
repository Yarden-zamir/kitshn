// `access/signed-in`: which changes end the Access sessions of the people who are in.
import { describe, expect, it } from "vitest";
import { KERNEL_SETS, type Wire } from "@kitshn/core/client";
import { reconcile } from "./engine.ts";
import { FakeCloudflare, MemoryStore, T0, exposure, plan, wire, world } from "./testkit.ts";

const site = {
  workload: { driver: "site", hostname: "site.example.com" },
  data: { state: true, contact: "ask@example.com" },
};
const r2 = exposure({ kind: "r2" });
const anyone = wire("anyone", { card: "site" }, KERNEL_SETS.signedIn.id, { level: "use" });
const bob = wire("bob", { card: "site" }, "bob", { level: "use" });
const alice = wire("alice", { card: "site" }, "alice", { level: "use" });

describe.each([
  ["public", true],
  ["private", false],
])("the sessions of a %s Site with a Wire to Anyone who signs in", (_, publicSite) => {
  function setup() {
    const store = new MemoryStore();
    const cf = new FakeCloudflare();
    /** Whether bringing Cloudflare to these Wires ends sessions. */
    return async (wires: readonly Wire[], signedInOpen: boolean) => {
      const { settled } = await reconcile({
        desired: plan(world(wires, { publicSite, site }), [r2], T0, "off", { signedInOpen }).objects,
        store,
        client: cf,
        now: T0,
      });
      expect(settled).toBe(true);
      return cf.take().includes("revoke");
    };
  }

  it.each([
    ["nobody named", []],
    ["a named person", [bob]],
  ])("stay when the seats run out and come back, with %s", async (_name, named) => {
    const revokes = setup();
    expect(await revokes([...named, anyone], true)).toBe(false);
    expect(await revokes([...named, anyone], false)).toBe(false);
    expect(await revokes([...named, anyone], true)).toBe(false);
  });

  it("stay when the owner adds the Wire, open or closed", async () => {
    for (const open of [true, false]) {
      const revokes = setup();
      await revokes([bob], open);
      expect(await revokes([bob, anyone], open)).toBe(false);
    }
  });

  it("end when the Wire goes, also while the seats keep the Site closed", async () => {
    for (const open of [true, false]) {
      const revokes = setup();
      await revokes([bob, anyone], true);
      await revokes([bob, anyone], open);
      expect(await revokes([bob], open), String(open)).toBe(true);
    }
  });

  it("end when a named person loses access", async () => {
    for (const open of [true, false]) {
      const revokes = setup();
      await revokes([alice, bob, anyone], open);
      expect(await revokes([alice, anyone], open), String(open)).toBe(true);
      expect(await revokes([anyone], open), String(open)).toBe(true);
    }
  });
});
