import { describe, expect, it } from "vitest";
import { groceriesTarget, type StructuredEdit } from "./structured-target.ts";

const initial: StructuredEdit = {
  destination: "groceries",
  definitionRevision: "v1",
  expectedRevision: "0",
  requestId: "first",
  body: { item: "milk", quantity: 3 },
};

describe("opt-in Groceries conditional set", () => {
  it("adds two from a read and refuses the other writer at the same revision", async () => {
    const target = groceriesTarget();
    await target.edit(initial);
    const addTwo = (requestId: string) => {
      const { quantity, revision } = target.read("milk");
      return target.edit({
        ...initial,
        requestId,
        expectedRevision: revision,
        body: { item: "milk", quantity: quantity + 2 },
      });
    };
    const results = await Promise.all([addTwo("a"), addTwo("b")]);
    expect(results).toContainEqual({ ok: true, plan: "saved", revision: "2", cartSync: "synced" });
    expect(results).toContainEqual({ ok: false, error: "conflict" });
    expect(target.read("milk")).toEqual({ quantity: 5, revision: "2" });
    expect(target.cartQuantity("milk")).toBe(5);
    expect(target.effects).toEqual({ saves: 2, syncAttempts: 2 });
  });

  it("checks the deployed Action again at handoff even after a positive probe", async () => {
    const target = groceriesTarget();
    for (const input of [
      { ...initial, destination: "other" },
      { ...initial, definitionRevision: "v0" },
    ]) {
      expect(target.supports(input.destination, input.definitionRevision)).toBe(false);
      expect(await target.edit(input)).toEqual({ ok: false, error: "unsupported" });
    }
    expect(target.supports(initial.destination, initial.definitionRevision)).toBe(true);
    const pending = target.edit(initial);
    target.enabled = false;
    expect(await pending).toEqual({ ok: false, error: "unsupported" });
    expect(target.supports(initial.destination, initial.definitionRevision)).toBe(false);
    expect(target.effects).toEqual({ saves: 0, syncAttempts: 0 });
  });

  it("rejects malformed, extra and unbounded input without echoing private data", async () => {
    const target = groceriesTarget();
    for (const patch of [
      { stdin: true },
      { extra: true },
      { expectedRevision: "x".repeat(129) },
      { requestId: "" },
    ])
      expect(await target.edit({ ...initial, ...patch })).toEqual({ ok: false, error: "invalid" });
    for (const body of [
      null,
      [],
      "private",
      { item: "private" },
      { quantity: 1 },
      { item: "private", quantity: 1, replace: true },
      { item: "private", quantity: 1, delta: 2 },
      ...[" ", "x".repeat(81), 1].map((item) => ({ item, quantity: 1 })),
      ...[-1, 1.5, 1000, NaN, Infinity, "2"].map((quantity) => ({ item: "private", quantity })),
    ]) {
      expect(await target.edit({ ...initial, body })).toEqual({ ok: false, error: "invalid" });
    }
    expect(target.effects).toEqual({ saves: 0, syncAttempts: 0 });
  });

  it("commits concurrent copies of the same request once at the schema limits", async () => {
    const target = groceriesTarget();
    const item = "x".repeat(80);
    const request = { ...initial, body: { item, quantity: 999 } };
    const [first, second] = await Promise.all([target.edit(request), target.edit(request)]);
    expect(first).toEqual({ ok: true, plan: "saved", revision: "1", cartSync: "synced" });
    expect(second).toEqual(first);
    expect(target.cartQuantity(item)).toBe(999);
    expect(target.effects).toEqual({ saves: 1, syncAttempts: 1 });
  });

  it("recovers a lost reply after another save without repeating either effect or replacing the cart", async () => {
    const target = groceriesTarget();
    await target.edit(initial);
    await target.edit({
      ...initial,
      requestId: "next",
      expectedRevision: "1",
      body: { item: "tea", quantity: 1 },
    });
    const retries = await Promise.all([
      target.edit(initial),
      target.edit({ ...initial, body: { quantity: 3, item: "milk" } }),
    ]);
    for (const result of retries)
      expect(result).toEqual({ ok: true, plan: "saved", revision: "1", cartSync: "synced" });
    for (const change of [
      { expectedRevision: "2" },
      { body: { item: "milk", quantity: 4 } },
      { body: { item: "tea", quantity: 3 } },
    ]) {
      expect(await target.edit({ ...initial, ...change })).toEqual({ ok: false, error: "replay" });
    }
    expect(target.cartQuantity("milk")).toBe(3);
    expect(target.cartQuantity("tea")).toBe(1);
    expect(target.effects).toEqual({ saves: 2, syncAttempts: 2 });
  });

  it("preserves a saved plan and a failed automatic sync independently across retry", async () => {
    const target = groceriesTarget();
    await target.edit(initial);
    target.failSync = true;
    const clear = {
      ...initial,
      expectedRevision: "1",
      requestId: "clear",
      body: { item: "milk", quantity: 0 },
    };
    const outcome = { ok: true, plan: "saved", revision: "2", cartSync: "failed" };
    expect(await target.edit(clear)).toEqual(outcome);
    target.failSync = false;
    expect(await target.edit(clear)).toEqual(outcome);
    expect(target.read("milk")).toEqual({ quantity: 0, revision: "2" });
    expect(target.cartQuantity("milk")).toBe(3);
    expect(target.effects).toEqual({ saves: 2, syncAttempts: 2 });
  });
});
