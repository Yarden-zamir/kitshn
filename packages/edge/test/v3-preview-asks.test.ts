// The preview of a pull request whose app needs approvals, with combined approvals on. One yes covers the pull request, and
// "once" covers one push.
import { describe, expect } from "vitest";
import { evaluateRule, type CardId, type MemberId } from "@kitshn/core";
import { putWire } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Answer, type Fixture, REPO, TWO, approval, scenario } from "./two-approvals.ts";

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
const start = (f: Fixture, requirements = TWO) => {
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

for (const requirements of [TWO, [approval("jo")]])
  describe(`${requirements.length} approvers`, () => {
    const all = async (f: Fixture, id: string | undefined) => {
      if (requirements.length === 2) await f.approve("owner", id);
      await f.approve("jo", id);
    };
    scenario("later pushes of the same pull request run, and no other caller", async (f) => {
      start(f, requirements);
      const asked = await ensure(f);
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(old(f)).toBe(0);
      const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
      expect(page).toContain("the branch feat/a of acme/shop. Everyone who can push to acme/shop can change");
      expect(page).toContain("Later pushes to this pull request go live without asking");
      await all(f, asked.askId);
      expect(await ensure(f)).toMatchObject({ ok: true });
      // Also days later.
      f.advance(48 * HOUR);
      expect(await ensure(f, push(2))).toMatchObject({ ok: true });
      expect((await inspects(f, push(2))).ok).toBe(true);
      f.advance(48 * HOUR);
      expect(await ensure(f, push(3))).toMatchObject({ ok: true });
      expect((await inspects(f, push(3))).ok).toBe(true);
      expect(f.requests()).toEqual(["consumed"]);
      // Another address is another preview.
      expect((await ensure(f, push(3), { hostname: "other-pr-5.example.com" })).ok).toBe(false);
      // Another pull request, and a run of the main branch.
      expect((await ensure(f, push(4, 6), { pr: 6, hostname: "site-pr-6.example.com" })).ok).toBe(false);
      expect((await inspects(f, { ...REPO, oidcRunId: "9" })).ok).toBe(false);
      expect((await inspects(f, push(5, 6))).ok).toBe(false);
    });
    scenario("once: the next push asks again, also when only one of them says once", async (f) => {
      start(f, requirements);
      const asked = await ensure(f);
      if (requirements.length === 2) await f.approve("owner", asked.askId);
      await f.approveOnce("jo", asked.askId!);
      expect(await ensure(f)).toMatchObject({ ok: true });
      expect((await inspects(f, push(1))).ok).toBe(true);
      const next = await ensure(f, push(2));
      expect(next).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(next.askId).not.toBe(asked.askId);
      expect((await inspects(f, push(2))).ok).toBe(false);
    });
    for (const [what, end] of [
      ["a Pause", (f) => (f.pause(true), f.op("owner", "pause.set", { paused: false }))],
      ["a share that goes", async (f) => (f.shareAll([{ id: "shops", delete: true } as never]), f.changed())],
    ] as [string, (f: Fixture) => Promise<unknown>][])
      scenario(`it ends with ${what}`, async (f) => {
        start(f, requirements);
        await all(f, (await ensure(f)).askId);
        expect(await ensure(f)).toMatchObject({ ok: true });
        await end(f);
        expect((await ensure(f, push(2))).ok).toBe(false);
        expect((await inspects(f, push(2))).ok).toBe(false);
      });
    scenario("a newer push takes the place of an open request", async (f) => {
      start(f, requirements);
      const first = await ensure(f);
      const next = await ensure(f, push(2));
      expect(next.askId).not.toBe(first.askId);
      expect(f.requests().filter((state) => state === null)).toHaveLength(1);
    });
    scenario("it ends with the preview, and a new one asks", async (f) => {
      start(f, requirements);
      await all(f, (await ensure(f)).askId);
      expect(await ensure(f)).toMatchObject({ ok: true });
      expect(await f.as(push(2), "deploy.preview_remove", { cardId: "site", pr: 5 })).toMatchObject({
        ok: true,
      });
      expect((await ensure(f, push(3))).ok).toBe(false);
    });
  });

/** The owner shares the app with the repository as the guide says, for its previews and nothing else. */
const only = (f: Fixture, endsAt: number | null) => {
  f.grant("site", "shop", {
    id: "previews",
    targetKind: "card",
    ops: ["deploy.preview_ensure"],
    asks: null,
    endsAt,
  });
  f.changed();
};
const may = (f: Fixture, op: string) => {
  const need = { targetKind: "card", targetId: "site" as CardId, level: "control", op } as const;
  const call = { caller: "shop" as MemberId, passkey: false, requirements: [need] };
  return evaluateRule(loadGraph(f.sql), call, Date.now()).verdict === "run";
};
describe("other terms, by a share for this one operation", () => {
  for (const [what, ends] of [
    ["for a while", true],
    ["for good", false],
  ] as const)
    scenario(`all pull requests, ${what}`, async (f) => {
      start(f);
      only(f, ends ? Date.now() + 24 * HOUR : null);
      expect(await ensure(f)).toMatchObject({ ok: true });
      expect(await ensure(f, push(2))).toMatchObject({ ok: true });
      const six = { pr: 6, hostname: "site-pr-6.example.com" };
      expect(await ensure(f, push(3, 6), six)).toMatchObject({ ok: true });
      expect((await inspects(f, push(2))).ok).toBe(true);
      expect(f.requests()).toEqual([]);
      expect(["release.deploy", "secrets.read.KEY", "wire.set"].filter((op) => may(f, op))).toEqual([]);
      f.advance(25 * HOUR);
      expect((await ensure(f, push(4))).ok).toBe(!ends);
    });
  scenario("the third request of a week offers it, and it gives nothing but previews", async (f) => {
    start(f, [approval("jo")]);
    const offer = async (request: string | undefined) =>
      (
        await f.identity<{ offer: null | { scope: { ops: string[]; targetId: string } } }>("jo", "offer", {
          installation: "home",
          viewer: "jo",
          request,
        })
      ).offer;
    for (const pr of [5, 6]) {
      const at = { pr, hostname: `site-pr-${pr}.example.com` };
      const { askId } = await ensure(f, push(pr, pr), at);
      expect(await offer(askId)).toBeNull();
      await f.approve("jo", askId);
      expect(await ensure(f, push(pr, pr), at)).toMatchObject({ ok: true });
    }
    const { askId } = await ensure(f, push(7, 7), { pr: 7, hostname: "site-pr-7.example.com" });
    expect((await offer(askId))?.scope).toMatchObject({
      who: "shop",
      targetKind: "card",
      targetId: "site",
      ops: ["deploy.preview_ensure"],
    });
  });
});
