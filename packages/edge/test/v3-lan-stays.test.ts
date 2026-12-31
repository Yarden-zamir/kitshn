// An app that was only on the local network before 3.0 gets no address by itself, whatever happens to it after the update.
import { LAN_STAYS_ON_MACHINE } from "@kitshn/core";
import { expect } from "vitest";
import { putCard } from "../src/v3/db/store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { lanCardsOf } from "../src/v3/reconcile/plan.ts";
import { type Fixture, scenario } from "./two-approvals.ts";

const local = (f: Fixture) => [...lanCardsOf(loadGraph(f.sql))].sort();
const app = (f: Fixture, id: string, placeId: string, driver = "compose") => {
  const workload = { driver, hostnames: [`${id}.example.com`] };
  putCard(f.sql, card(id, { roomId: "garden", placeId, capabilities: { workload } as never }));
  f.changed();
};
const machine = (f: Fixture, id: string, ingress: string) =>
  putCard(
    f.sql,
    card(id, { roomId: "shed", capabilities: { place: { kind: "machine", name: id, ingress } } as never }),
  );
/** `nas` was only on its local network, with two apps. `mac` is an ordinary machine. */
const setUp = (f: Fixture) => {
  machine(f, "nas", "lan");
  machine(f, "mac", "tunnel");
  app(f, "old", "nas");
  app(f, "page", "nas", "site");
};
/** kitshn 3.0 to 3.1: the version that runs knows the mark already. */
const later = (f: Fixture) => {
  f.sql.exec("UPDATE meta SET value='3.0' WHERE key IN ('v3_additions','lan-marked')");
  migrateV3(f.storage);
  f.changed();
};
const run = (f: Fixture, op: string, input: object) => f.op("owner", op, input);

scenario("a new app is an ordinary one, also after a later update", async (f) => {
  setUp(f);
  f.update();
  app(f, "new", "nas");
  later(f);
  expect(local(f)).toEqual(["old", "page"]);
});

scenario("it stays without an address on another machine, and does not go to the edge", async (f) => {
  setUp(f);
  f.update();
  f.changed();
  const moved = await run(f, "card.set_place", { cardId: "old", placeId: "mac" });
  expect(moved).toMatchObject({ ok: true });
  expect(local(f)).toEqual(["old", "page"]);
  expect(await run(f, "change.undo", { changeId: moved.data.changeId })).toMatchObject({ ok: true });
  expect(local(f)).toEqual(["old", "page"]);
  expect(await run(f, "card.set_place", { cardId: "page", placeId: "place-edge" })).toMatchObject({
    error: { message: LAN_STAYS_ON_MACHINE },
  });
  expect(local(f)).toEqual(["old", "page"]);
});

scenario("one that somebody deleted before the update comes back without an address", async (f) => {
  setUp(f);
  const deleted = await run(f, "card.delete", { cardId: "old" });
  f.update();
  f.changed();
  expect(await run(f, "change.undo", { changeId: deleted.data.changeId })).toMatchObject({ ok: true });
  expect(local(f)).toEqual(["old", "page"]);
});

scenario("so does one that the version before made, after the update went back", async (f) => {
  setUp(f);
  f.update();
  // That version reads the setting of the machine, so this app is only on the local network too.
  app(f, "between", "nas");
  f.update();
  f.changed();
  expect(local(f)).toEqual(["between", "old", "page"]);
});
