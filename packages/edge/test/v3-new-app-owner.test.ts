// The first deploy of a trusted repository that no share serves: one owner answers for all of it. Whether the repository
// then keeps control of its app is one value (`newApps`). Until somebody decides it, the old request goes on.
import { afterEach, describe, expect } from "vitest";
import { putMember, putWire } from "../src/v3/db/store.ts";
import { newApps } from "../src/v3/kernel/first-deploy.ts";
import { type Fixture, REPO, scenario } from "./two-approvals.ts";

afterEach(() => {
  newApps.keepsControl = null;
});
const run = (id: number, attempt = 1, event = "push") => ({
  ...REPO,
  oidcRunId: String(id),
  oidcRunAttempt: String(attempt),
  oidcEvent: event,
});
const deploy = (f: Fixture, who: object = run(1), extra = {}) =>
  f.as(who, "deploy.ensure_card", { key: "app", driver: "cf-worker", hostnames: [], ...extra });
const start = (f: Fixture, keeps: boolean | null) => {
  newApps.keepsControl = keeps;
  f.unshare();
  f.changed();
};
const made = (f: Fixture) => f.sql.exec("SELECT id FROM cards WHERE id LIKE 'app-shop%'").toArray().length;
const controls = (f: Fixture) =>
  f.sql.exec("SELECT 1 FROM wires WHERE who='shop' AND target_kind='card' AND level='control'").toArray()
    .length;
const old = (f: Fixture) => f.sql.exec("SELECT 1 FROM asks").toArray().length;
const NO = "the owner said no to this";

scenario("while nobody decided it, the old request goes on", async (f) => {
  start(f, null);
  expect(await deploy(f)).toMatchObject({ ok: false, askId: expect.any(String) });
  expect([old(f), f.requests()]).toEqual([1, []]);
});

for (const keeps of [true, false])
  describe(keeps ? "it keeps control" : "it does not keep control", () => {
    scenario("asks one owner once, and nobody else", async (f) => {
      start(f, keeps);
      const { askId } = await deploy(f);
      expect([old(f), f.requests()]).toEqual([0, [null]]);
      const page = (await f.view("owner", askId!))!;
      const text = page.effects.join("\n");
      expect(text).toContain("has no app here yet. Check that the name is yours.");
      expect(text.includes("gets control of this app: new versions, its keys")).toBe(keeps);
      expect((await f.view("jo", askId!))?.rows ?? []).toEqual([]);
      expect((await deploy(f)).askId).toBe(askId);
      expect(await f.approve("owner", askId)).toEqual({ accepted: true });
      expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true } });
      expect([made(f), controls(f)]).toEqual([1, keeps ? 1 : 0]);
    });
    scenario("a no holds for each push, until somebody starts a run by hand", async (f) => {
      start(f, keeps);
      const { askId } = await deploy(f);
      await f.op("owner", "ask.answer", { askId, answer: "deny" });
      for (const who of [run(1), run(2), run(3)]) expect((await deploy(f, who)).error?.message).toContain(NO);
      const again = await deploy(f, run(4, 1, "workflow_dispatch"));
      expect(again.askId).toEqual(expect.any(String));
      expect(again.askId).not.toBe(askId);
    });
    scenario(
      "a no holds until the recipe asks for something else, and for a run started again",
      async (f) => {
        start(f, keeps);
        const { askId } = await deploy(f);
        await f.op("owner", "ask.answer", { askId, answer: "deny" });
        // Somebody pressed "Re-run" at GitHub.
        const again = await deploy(f, run(1, 2));
        expect(again.askId).toEqual(expect.any(String));
        await f.op("owner", "ask.answer", { askId: again.askId, answer: "deny" });
        expect((await deploy(f, run(1, 2))).error?.message).toContain(NO);
        const other = await deploy(f, run(2), { hostnames: ["shop.example.com"] });
        expect(other.askId).toEqual(expect.any(String));
      },
    );
    scenario("ends once a share of the repository names somebody", async (f) => {
      start(f, keeps);
      const { askId } = await deploy(f);
      f.grant("garden", "shop", { id: "shops", asks: "jo" });
      f.changed();
      const room = { suggest: { room: "Garden" } };
      expect((await deploy(f, run(1), room)).askId).not.toBe(askId);
    });
    scenario("only an owner who is a person answers", async (f) => {
      start(f, keeps);
      const top = { targetKind: "room", targetId: "kitshn", level: "control", ops: null, asks: null };
      putMember(f.sql, {
        kind: "leaf",
        id: "aa",
        verifier: "token",
        externalId: "aa",
        body: { name: "aa" },
      } as never);
      putWire(f.sql, { ...top, id: "aa", who: "aa", needsPasskey: false, endsAt: null } as never);
      f.changed();
      const { askId } = await deploy(f);
      expect((await f.view("owner", askId!))!.rows.some(({ actions }) => actions.includes("approve"))).toBe(
        true,
      );
    });
  });

scenario('"Make it, without the shares" leaves its control out', async (f) => {
  start(f, true);
  const { askId } = await deploy(f);
  const row = (await f.view("owner", askId!))!.rows[0]!;
  const response = {
    requestId: askId,
    rowId: row.id,
    nonce: row.nonce,
    action: "approve",
    without: "shares",
  };
  expect(await f.identity("owner", "respond", { response })).toEqual({ accepted: true });
  expect(await deploy(f)).toMatchObject({ ok: true });
  expect([made(f), controls(f)]).toEqual([1, 0]);
});
