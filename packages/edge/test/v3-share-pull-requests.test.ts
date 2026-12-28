// The page of a share says when pull requests of a repository can read keys through it.
import { describe, expect } from "vitest";
import type { JsonObject } from "@kitshn/core";
import { putCard, putValue } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Fixture, scenario } from "./two-approvals.ts";

const LINE = "The code of pull requests of";
const vault = (f: Fixture, meta: JsonObject = {}, keys = ["A", "B"]) => {
  putCard(f.sql, {
    ...card("vault", { roomId: "shed", capabilities: { values_meta: meta } }),
    name: "Shop keys",
  });
  for (const key of keys) putValue(f.sql, { cardId: "vault", key, value: "x", encrypted: true });
  f.changed();
};
const wire = (more: object = {}) => ({
  targetKind: "card",
  targetId: "vault",
  who: "shop",
  level: "control",
  ops: null,
  requirements: [],
  endsAt: null,
  ...more,
});
/** What the owner reads on the map before they share. */
const says = async (f: Fixture, more: object = {}) => {
  const { revision } = await f.identity<{ revision: string }>("owner", "sharing/snapshot", {});
  const wires = [{ id: crypto.randomUUID(), ...wire(more) }];
  const proposal = { viewer: "owner", revision, requestId: crypto.randomUUID(), wires };
  const review = JSON.stringify(await f.identity("owner", "sharing/review", proposal));
  expect(review).not.toContain('"error"');
  return review.includes(LINE);
};

describe("a share of keys with a repository", () => {
  scenario("names its pull requests, by the card and by its Room", async (f) => {
    f.unshare();
    vault(f);
    expect(await says(f)).toBe(true);
    expect(await says(f, { ops: ["secrets.read.A"] })).toBe(true);
    expect(await says(f, { targetKind: "room", targetId: "shed" })).toBe(true);
  });
  scenario("counts a card whose keys come later", async (f) => {
    f.unshare();
    vault(f, {}, []);
    expect(await says(f)).toBe(true);
  });
  scenario("says nothing where they get none", async (f) => {
    f.unshare();
    vault(f, { allowInPreviews: false });
    expect(await says(f)).toBe(false);
    vault(f, { keys: { A: { allowInPreviews: false } } });
    expect(await says(f, { ops: ["secrets.read.A"] })).toBe(false);
    expect(await says(f, { level: "view" })).toBe(false);
    expect(await says(f, { who: "jo" })).toBe(false);
    // They read them already.
    f.grant("vault", "shop", { id: "had", targetKind: "card" });
    f.changed();
    expect(await says(f, { ops: ["secrets.read.B"] })).toBe(false);
  });
  scenario("the request of an agent says it too", async (f) => {
    f.unshare();
    vault(f);
    f.grant("vault", "bot", { id: "asks", targetKind: "card", asks: "owner" });
    f.changed();
    const { requirements: _, ...input } = wire();
    const { askId } = await f.op("bot", "wire.set", {
      wireId: null,
      ...input,
      needsPasskey: false,
      asks: null,
    });
    const { lines } = (await f.view("owner", askId!))!.decision!;
    expect(lines).toContainEqual({ kind: "power", text: expect.stringContaining(LINE) });
  });
});
