// The preview of a pull request whose app needs approvals, with combined approvals on. How often it asks is one value
// (`previews`). Until somebody decides it, the old request goes on.
import { afterEach, describe, expect } from "vitest";
import { putWire } from "../src/v3/db/store.ts";
import { previews } from "../src/v3/kernel/preview-access.ts";
import { type Answer, type Fixture, REPO, TWO, approval, scenario } from "./two-approvals.ts";

afterEach(() => {
  previews.asks = null;
});
const HOUR = 3_600_000;
const push = (id: number, pr = 5, more: object = {}) => ({
  ...REPO,
  preview: true,
  oidcEvent: "pull_request",
  oidcRef: `refs/pull/${pr}/merge`,
  oidcRunId: String(id),
  oidcPr: pr,
  oidcHeadRef: "feat/a",
  ...more,
});
const ensure = (f: Fixture, who: object = push(1), more: object = {}): Promise<Answer> =>
  f.as(who, "deploy.preview_ensure", {
    cardId: "site",
    pr: 5,
    hostname: "site-pr-5.example.com",
    ...more,
  });
/** What a run may do with its preview: a deploy step that needs control of that card. */
const inspects = (f: Fixture, who: object) =>
  f.as(who, "release.inspect", { cardId: "site-pr-5", requestId: "x" });
const start = (f: Fixture, asks: typeof previews.asks, requirements = TWO) => {
  previews.asks = asks;
  f.unshare();
  f.shareAll([{ id: "shops", targetKind: "room", targetId: "garden", who: "shop", requirements }]);
  putWire(f.sql, {
    id: "zone",
    targetKind: "card",
    targetId: "zone-example_com",
    who: "shop",
    level: "use",
    ops: null,
    asks: null,
    needsPasskey: false,
    endsAt: null,
  });
  f.changed();
};
const old = (f: Fixture) => f.sql.exec("SELECT 1 FROM asks").toArray().length;
const yes = async (f: Fixture, id: string | undefined) => {
  for (const who of ["owner", "jo"]) await f.approve(who, id);
};

scenario("while nobody decided it, several approvers are refused as before", async (f) => {
  start(f, null);
  expect((await ensure(f)).error?.message).toContain("previews");
  expect([old(f), f.requests()]).toEqual([0, []]);
});
scenario("never: one approver is asked neither in the old way nor in the new one", async (f) => {
  start(f, "never", [approval("jo")]);
  expect((await ensure(f)).error?.message).toContain("Nobody can be asked for a preview");
  expect([old(f), f.requests()]).toEqual([0, []]);
});

for (const requirements of [TWO, [approval("jo")]])
  describe(`${requirements.length} approvers`, () => {
    const all = (f: Fixture, id: string | undefined) =>
      requirements.length === 2 ? yes(f, id) : f.approve("jo", id);
    scenario("once: later pushes of the same pull request run, and no other caller", async (f) => {
      start(f, "once", requirements);
      const asked = await ensure(f);
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(old(f)).toBe(0);
      const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
      expect(page).toContain("Whoever can push to its branch decides what runs.");
      await all(f, asked.askId);
      expect(await ensure(f)).toMatchObject({ ok: true });
      // Also days later.
      f.advance(48 * HOUR);
      expect(await ensure(f, push(2))).toMatchObject({ ok: true });
      expect((await inspects(f, push(2))).ok).toBe(true);
      expect(f.requests()).toEqual(["consumed"]);
      // Another address is another preview.
      expect((await ensure(f, push(3), { hostname: "other-pr-5.example.com" })).ok).toBe(false);
      // Another pull request, and a run of the main branch.
      expect((await ensure(f, push(4, 6), { pr: 6, hostname: "site-pr-6.example.com" })).ok).toBe(false);
      expect((await inspects(f, { ...REPO, oidcRunId: "9" })).ok).toBe(false);
      expect((await inspects(f, push(5, 6))).ok).toBe(false);
    });
    scenario("push: the next push asks again", async (f) => {
      start(f, "push", requirements);
      const asked = await ensure(f);
      expect((await f.view("jo", asked.askId!))!.effects.join("\n")).toContain("The next push asks again.");
      await all(f, asked.askId);
      expect(await ensure(f)).toMatchObject({ ok: true });
      expect((await inspects(f, push(1))).ok).toBe(true);
      const next = await ensure(f, push(2));
      expect(next).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(next.askId).not.toBe(asked.askId);
      expect((await inspects(f, push(2))).ok).toBe(false);
    });
    scenario("a newer push takes the place of an open request", async (f) => {
      start(f, "once", requirements);
      const first = await ensure(f);
      const next = await ensure(f, push(2));
      expect(next.askId).not.toBe(first.askId);
      expect(f.requests().filter((state) => state === null)).toHaveLength(1);
    });
    scenario("once: it ends with the preview, and a new one asks", async (f) => {
      start(f, "once", requirements);
      await all(f, (await ensure(f)).askId);
      expect(await ensure(f)).toMatchObject({ ok: true });
      expect(await f.as(push(2), "deploy.preview_remove", { cardId: "site", pr: 5 })).toMatchObject({
        ok: true,
      });
      expect((await ensure(f, push(3))).ok).toBe(false);
    });
  });
