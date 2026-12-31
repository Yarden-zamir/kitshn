// What waited in the way of sharing that ended with 3.1, and what an older page or command line reads that still uses it.
import { KITSHN_ROOM_ID, parseWireRequirements, requestEnd } from "@kitshn/core";
import type { HistoryResponse } from "@kitshn/core/history";
import { expect } from "vitest";
import { type Fixture, both, scenario, TWO } from "./two-approvals.ts";

const share = { who: "kim", targetKind: "card", targetId: "app", level: "use", ops: null, endsAt: null };
const kimAsksTwo = (f: Fixture) =>
  f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);

for (const approved of [false, true])
  scenario(
    `the update ends a share that waited ${approved ? "for its sender, after all approvals" : "for approvals"}`,
    async (f) => {
      kimAsksTwo(f);
      const { askId } = await f.own("kim", "wire.set", { wireId: null, ...share, requirements: TWO });
      // As the older kitshn kept it: the sender carries it out, and its share stands in a table of its own.
      f.sql.exec("UPDATE request_operation_refs SET projection=json_remove(projection,'$.start')");
      if (approved) await both(f, askId);
      expect((await f.view("kim", askId!))!.state).toBe(approved ? "ready" : "pending");
      f.sql.exec("DELETE FROM request_operation_refs WHERE parent=?", askId!);
      const receipt = [crypto.randomUUID(), askId!, Date.now() + 86_400_000];
      f.sql.exec("INSERT INTO sharing_receipts VALUES('kim',?,'b',?,'s','{}',?)", ...receipt);
      const others = await f.op("bot", "room.rename", { roomId: "garden", name: "Orchard" });
      f.update();
      // Whoever answered nothing has no page of it any more.
      for (const who of approved ? ["kim", "jo"] : ["kim"]) {
        const view = (await f.view(who, askId!))!;
        expect([view.state, requestEnd(view, Date.now())]).toEqual([
          "stale",
          "kitshn was updated while this waited, so nothing changed. Share it again.",
        ]);
      }
      // Activity says the same, to whoever may open its page.
      const history = await (
        await (
          await f.browser(approved ? "owner" : "kim")
        )("/api/history")
      ).json<HistoryResponse>();
      const row = history.items.find((item) => item.kind === "ask" && item.askId === askId);
      expect(row, JSON.stringify(history.items)).toMatchObject({
        state: "expired",
        changed: true,
        why: "kitshn was updated while this waited, so nothing changed. Share it again.",
      });
      expect(f.sql.exec("SELECT 1 FROM wires WHERE target_id='app'").toArray()).toEqual([]);
      expect(f.sql.exec("SELECT 1 FROM sharing_receipts").toArray()).toEqual([]);
      // Every other request goes on.
      if (others.askId) expect((await f.view("jo", others.askId))!.state).toBe("pending");
    },
  );

scenario("a change of the settings that waited at the update says so", async (f) => {
  kimAsksTwo(f);
  const { askId } = await f.own("kim", "wire.set", { wireId: null, ...share, requirements: TWO });
  f.sql.exec("DELETE FROM request_operation_refs WHERE parent=?", askId!);
  f.sql.exec("UPDATE request_parents SET frozen=json_set(frozen,'$.op','identity.trust') WHERE id=?", askId!);
  const receipt = [crypto.randomUUID(), askId!, Date.now() + 86_400_000];
  f.sql.exec("INSERT INTO sharing_receipts VALUES('kim',?,'b',?,'s','{}',?)", ...receipt);
  f.update();
  const row = f.sql.exec("SELECT closed, frozen FROM request_parents WHERE id=?", askId!).one();
  expect(JSON.parse(row["frozen"] as string)).toMatchObject({
    why: "kitshn was updated while this waited, so nothing changed. Change the settings again.",
  });
});

scenario(
  "an older page and an older command line read that they are older, and nothing changes",
  async (f) => {
    kimAsksTwo(f);
    f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
    const { viewer, revision } = await f.identity<Record<string, string>>("kim", "sharing/snapshot", {});
    const requestId = crypto.randomUUID();
    const wires = [{ id: crypto.randomUUID(), ...share, requirements: parseWireRequirements(TWO) }];
    const review = await f.identity<object>("kim", "sharing/review", { viewer, revision, requestId, wires });
    // An older one goes on only with this.
    expect(review, JSON.stringify(review)).toMatchObject({
      revisionProof: expect.any(String),
      reviewKey: expect.any(String),
    });
    const before = f.sql.exec("SELECT count(*) AS n FROM request_parents").one();
    expect(await f.identity("kim", "sharing/commit", review)).toMatchObject({
      error: {
        code: "refused",
        message: "This command or page is older than your kitshn. Nothing changed.",
        next: "Update the command and run it again, or reload the page.",
      },
    });
    const page = await (
      await f.browser("kim")
    )("/api/identity/sharing/commit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(review),
    });
    expect(await page.json()).toMatchObject({
      error: {
        message: "This command or page is older than your kitshn. Nothing changed.",
        next: "Update the command and run it again, or reload the page.",
      },
    });
    expect(f.sql.exec("SELECT count(*) AS n FROM request_parents").one()).toEqual(before);
  },
);

const OLDER = {
  ok: false,
  error: {
    code: "refused",
    message:
      "This command or page is older than your kitshn. Nothing changed. Update the command and run it again, or reload the page.",
  },
};
// Recorded from the command of 3.1 (build edge-9773de82be56), with only the IDs changed to those of this map.
const NEW_SHARE =
  '{"op":"wire.set","input":{"wireId":null,"targetKind":"card","targetId":"app","who":"jo","level":"use","ops":null,"endsAt":null,"asks":null,"needsPasskey":false}}';
const EDITED =
  '{"op":"wire.set","input":{"wireId":"kims","targetKind":"card","targetId":"app","who":"kim","level":"use","ops":null,"asks":null,"needsPasskey":false,"endsAt":null}}';
const REVOKED = '{"op":"wire.delete","input":{"wireId":"kims"}}';
const WAS =
  '{"id":"kims","targetKind":"card","targetId":"app","who":"kim","level":"view","ops":null,"needsPasskey":false,"asks":null,"endsAt":null}';
scenario("the command of 3.1 reads that it is older when it checks a share before the call", async (f) => {
  const { who, targetId, level } = { who: "kim", targetId: "app", level: "view" } as const;
  f.shareAll([{ id: "kims", targetKind: "card", targetId, who, level, requirements: [] }]);
  const before = f.sql.exec("SELECT * FROM wires ORDER BY id").toArray();
  for (const [op, body] of [
    ["state.access", `{"_passive":true,"call":${NEW_SHARE}}`],
    ["state.access", `{"_passive":true,"call":${EDITED},"expectedWire":${WAS}}`],
    ["state.access", `{"_passive":true,"call":${REVOKED},"expectedWire":${WAS}}`],
    ["state.readiness", `{"_passive":true,"call":${NEW_SHARE}}`],
    ["state.readiness", `{"_passive":true,"call":${REVOKED}}`],
  ] as const) {
    // An agent, and a person with their login.
    expect(await f.op("bot", op, JSON.parse(body)), body).toMatchObject(OLDER);
    expect(await f.own("owner", op, JSON.parse(body)), body).toMatchObject(OLDER);
  }
  // What the command of now asks still has its answer.
  expect(await f.own("owner", "state.access", { _passive: true, cardId: "app" })).toMatchObject({ ok: true });
  const check = { op: "card.delete", input: { cardId: "app" } };
  expect(await f.own("owner", "state.readiness", { _passive: true, call: check })).toMatchObject({
    ok: true,
  });
  expect(f.sql.exec("SELECT * FROM wires ORDER BY id").toArray()).toEqual(before);
});

scenario("a page that was open during the update shares nothing by the review of before", async (f) => {
  const count = () => f.sql.exec("SELECT count(*) AS n FROM wires").one()["n"];
  const before = count();
  const { input } = JSON.parse(NEW_SHARE) as { input: object };
  const reviewedWire = { viewerId: "owner", expectedWire: null };
  expect(
    await f.own("owner", "wire.set", { input, reviewedWire: { ...reviewedWire, impactId: "a".repeat(64) } }),
  ).toMatchObject(OLDER);
  expect(count()).toBe(before);
  // The same call of a page of now goes through.
  expect(await f.own("owner", "wire.set", { input, reviewedWire })).toMatchObject({ ok: true });
});
