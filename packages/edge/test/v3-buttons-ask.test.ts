// A button of a Site whose press needs approvals: the last approval presses a prepared one again, once, whether its page
// is still open or not. A plain one waits for its page.
import type { MemberId } from "@kitshn/core";
import type { ButtonProgress } from "@kitshn/core/active-site";
import { canonicalJson } from "@kitshn/core/client";
import { describe, expect, vi } from "vitest";
import { getAsk, getCard, putCard, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { SIGNED_OUT_KEY } from "../src/v3/kernel/content.ts";
import { type Fixture, HOUR, TWO, both, machineOf, scenario } from "./two-approvals.ts";

const LAMP = {
  cardId: "panel",
  op: "site.kv_set",
  fixedInput: { key: "lamp" },
  allowInputKeys: ["value"],
  grantedBy: "owner",
};
const WAYS = ["one approver", "several"] as const;
type Way = (typeof WAYS)[number];

const setButton = (f: Fixture, button: object = LAMP) => {
  const { capabilities } = getCard(f.sql, "site")!;
  const site = { workload: capabilities["workload"]!.config, data: { ops: { lamp: button } } } as never;
  putCard(f.sql, card("site", { roomId: "garden", capabilities: site }));
  f.changed();
};
/** kim may open the Site, and needs approvals for what its button does. */
const setUp = async (f: Fixture, way: Way, target = "panel") => {
  const data = { workload: { driver: "site" }, data: { kv: true } } as never;
  putCard(f.sql, card("panel", { roomId: "garden", capabilities: data }));
  f.grant("kitshn", "jo");
  f.shareWith("kim", { id: "opens" });
  if (way === "several")
    f.shareAll([{ id: "kims", targetKind: "card", targetId: target, who: "kim", requirements: TWO }]);
  else f.shareWith("kim", { id: "kims", targetId: target, level: "control", asks: "jo" });
  setButton(f);
  before.set(f, await versionOf(f));
};
const caller = { leafId: "kim" as MemberId, passkey: false };
/** One press, with the ID that its page prepared. */
const prepared = (
  f: Fixture,
  id: string = crypto.randomUUID(),
  button: object = LAMP,
  input: object = { value: "on" },
) => ({
  submit: async () => {
    const answer = await f.site().siteOpWithReceipt("site", "lamp", caller, input as never, {
      id,
      config: canonicalJson(button as never),
    });
    return (answer as { progress: ButtonProgress }).progress;
  },
  check: () => f.site().siteOpProgress("site", "lamp", caller.leafId, id) as ButtonProgress,
});
const approve = async (f: Fixture, way: Way, askId: string | undefined, duration = "once") => {
  if (way === "several") return both(f, askId);
  const yes = { answer: "approve", duration, targetScope: "card", opScope: "op" };
  expect(await f.op("jo", "ask.answer", { askId, ...yes })).toMatchObject({ ok: true });
};
const versionOf = async (f: Fixture) =>
  (await f.op("owner", "site.kv_get", { cardId: "panel", key: "lamp" })).data.version as number;
/** The Sites of all tests share their data. */
const before = new WeakMap<Fixture, number>();
/** How often the button wrote its value. */
const runs = async (f: Fixture) => (await versionOf(f)) - before.get(f)!;
const pageOf = async (f: Fixture, askId: string) => {
  if (f.flags.enabled) return (await f.view("jo", askId))!;
  const response = await f.page("jo", askId);
  return response.json<{ ran?: string; why?: string }>();
};

for (const way of WAYS)
  describe(way, () => {
    scenario("the last approval presses it, once, and nobody has to come back", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const asked = await press.submit();
      expect(asked).toMatchObject({ status: "pending", askId: expect.any(String), url: expect.any(String) });
      expect(await runs(f)).toBe(0);
      await approve(f, way, asked.askId);
      await f.settle();
      expect(await runs(f)).toBe(1);
      const done = { status: "completed", askId: asked.askId, approved: true };
      expect(press.check()).toEqual(done);
      // A page that was open all the time presses again, as it did before.
      expect(await press.submit()).toEqual(done);
      await f.settle();
      expect(await runs(f)).toBe(1);
      expect(await pageOf(f, asked.askId!)).toMatchObject({ ran: "well" });
    });
    scenario("a page that presses again at that moment does not make it two", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      await approve(f, way, askId);
      expect(press.check().status).not.toBe("approved");
      await Promise.all([press.submit(), f.settle(), press.submit(), f.settle()]);
      expect(await runs(f)).toBe(1);
      expect(press.check()).toMatchObject({ status: "completed" });
    });
    scenario("a stop of kitshn in the middle does not make it two, and loses nothing", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      vi.spyOn(f.site() as unknown as { restartRuns(): void }, "restartRuns").mockImplementation(() => {});
      await approve(f, way, askId);
      expect(await runs(f)).toBe(0);
      f.restart();
      await f.settle();
      await f.settle();
      expect(await runs(f)).toBe(1);
    });
    const gone: Record<string, (f: Fixture) => unknown> = {
      "the share of the person": (f) => void f.sql.exec("DELETE FROM wires WHERE id='kims'").toArray(),
      "the right to use the page": (f) => void f.sql.exec("DELETE FROM wires WHERE id='opens'").toArray(),
      "the login that pressed it": (f) =>
        putMember(f.sql, {
          kind: "leaf",
          id: "kim",
          verifier: "person",
          externalId: "another@example.com",
          body: {},
        }),
      "the button as it was": (f) => setButton(f, { ...LAMP, fixedInput: { key: "door" } }),
      "the right of whoever set it up": (f) => setButton(f, { ...LAMP, grantedBy: "bot" }),
    };
    const leaves: Record<string, (f: Fixture) => unknown> = {
      nothing: () => {},
      "the right to use the page": gone["the right to use the page"]!,
      "the login that pressed it": (f) =>
        putMeta(f.sql, SIGNED_OUT_KEY, String(Math.floor(Date.now() / 1000) * 1000)),
    };
    for (const [what, change] of Object.entries(leaves))
      scenario(`looks again right before it starts, when ${what} is gone`, async (f) => {
        await setUp(f, way);
        const { askId } = await prepared(f).submit();
        const map = f.site() as unknown as { lookUpNames(...of: unknown[]): Promise<void> };
        const plain = map.lookUpNames.bind(map);
        // The first wait of the call that kitshn sends itself.
        vi.spyOn(map, "lookUpNames").mockImplementation(async (...of) => {
          await plain(...of);
          if (of[1] !== LAMP.op) return;
          change(f);
          f.changed();
        });
        await approve(f, way, askId);
        await f.settle();
        await f.done();
        expect(await runs(f)).toBe(what === "nothing" ? 1 : 0);
        const why = {
          "the right to use the page": "Whoever pressed the button may not use its page any more.",
          "the login that pressed it": "The login that pressed the button has ended.",
        }[what];
        if (why) expect(await pageOf(f, askId!)).toMatchObject({ ran: "refused", why });
      });
    for (const [what, change] of Object.entries(gone))
      scenario(`starts nothing without ${what}, and says so`, async (f) => {
        await setUp(f, way);
        const press = prepared(f);
        const { askId } = await press.submit();
        vi.spyOn(f.site() as unknown as { restartRuns(): void }, "restartRuns").mockImplementation(() => {});
        await approve(f, way, askId);
        change(f);
        f.changed();
        f.restart();
        await f.settle();
        expect(await runs(f)).toBe(0);
        expect(press.check().status).not.toMatch(/checking|started|completed|approved/);
      });
    scenario("a Pause ends the approval of a press, and Resume starts nothing", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      vi.spyOn(f.site() as unknown as { restartRuns(): void }, "restartRuns").mockImplementation(() => {});
      await approve(f, way, askId);
      const over = async () => {
        await f.settle();
        expect(await runs(f)).toBe(0);
        expect(press.check()).toEqual({ status: "expired", askId });
      };
      const page = async () => (await pageOf(f, askId!)).ran ?? null;
      await f.op("jo", "pause.set", { paused: true });
      f.restart();
      await over();
      // It does not say that kitshn starts it.
      expect(await page()).toBeNull();
      await f.op("jo", "pause.set", { paused: false });
      await over();
      expect(await page()).toBeNull();
      f.advance(HOUR);
      await over();
      // The page presses with a new ID, and that asks anew.
      const again = await prepared(f).submit();
      expect(again).toMatchObject({ status: "pending" });
      expect(again.askId).not.toBe(askId);
    });
    scenario("a denied one starts nothing, and its page says so", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      if (way === "several") {
        const row = (await f.view("jo", askId!))!.rows.find(({ actions }) => actions.includes("deny"))!;
        await f.identity("jo", "respond", {
          response: { requestId: askId, rowId: row.id, nonce: row.nonce, action: "deny" },
        });
      } else await f.op("jo", "ask.answer", { askId, answer: "deny" });
      await f.settle();
      expect(press.check()).toEqual({ status: "denied", askId });
      expect(await runs(f)).toBe(0);
    });
    scenario("the page of the request says who pressed what, and where", async (f) => {
      await setUp(f, way);
      const { askId } = await prepared(f).submit();
      const page = JSON.stringify(await pageOf(f, askId!));
      expect(page).toContain("The page site asks for this as kim, with the button lamp. owner set it up.");
      expect(page).not.toContain("The op button");
    });
    scenario("a plain one waits for its page, which sends it again", async (f) => {
      await setUp(f, way);
      const press = () => f.site().siteOp("site", "lamp", caller, { value: "on" } as never);
      const asked = (await press()) as { status: string; askId: string };
      expect(asked).toMatchObject({ status: "ask", askId: expect.any(String), url: expect.any(String) });
      await approve(f, way, asked.askId);
      await f.settle();
      expect(await runs(f)).toBe(0);
      expect(f.site().siteAskState(asked.askId, caller.leafId)).toBe("approved");
      expect(await press()).toMatchObject({ status: "ok" });
      expect(await runs(f)).toBe(1);
    });
    scenario("starts one Job, and says how it ended", async (f) => {
      const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
      const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
      machineOf(f);
      await setUp(f, way, "tool");
      const button = {
        cardId: "tool",
        op: "action.restart",
        fixedInput: { detach: true },
        grantedBy: "owner",
      };
      const run = { title: "X", level: "control", run: ["x"], grantedBy: "owner" };
      putCard(
        f.sql,
        card("tool", {
          roomId: "garden",
          placeId: "box",
          capabilities: {
            workload: { driver: "compose", hostname: "x.example.com" },
            actions: { restart: run },
          } as never,
        }),
      );
      setButton(f, button);
      const press = prepared(f, undefined, button, {});
      const { askId, status } = await press.submit();
      expect(status).toBe("pending");
      // One approver starts a Job directly, and hears that its machine is offline. Several cannot wait for it.
      if (way === "several") {
        f.sites.offline = true;
        await approve(f, way, askId);
        await f.settle();
        expect(sent).not.toHaveBeenCalled();
        expect(press.check()).toMatchObject({ status: "checking" });
        expect(await pageOf(f, askId!)).toMatchObject({ ran: "starts" });
        f.sites.offline = false;
        f.advance(60_000);
      } else await approve(f, way, askId);
      await f.settle();
      await f.done();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(press.check()).toMatchObject({ status: "started" });
      f.sql.exec("UPDATE jobs SET state='succeeded'");
      expect(press.check()).toMatchObject({ status: "completed" });
      if (way === "several") expect(await pageOf(f, askId!)).toMatchObject({ ran: "well" });
    });
  });

scenario("two last approvals at the same moment press it once", async (f) => {
  await setUp(f, "several");
  const press = prepared(f);
  const { askId } = await press.submit();
  await Promise.all([f.approve("owner", askId), f.approve("jo", askId)]);
  await Promise.all([f.settle(), f.settle()]);
  expect(await runs(f)).toBe(1);
  expect(press.check()).toMatchObject({ status: "completed" });
});
// Only where combined approvals are off, an approval lasts longer than one press.
scenario("a longer approval gives its share, and presses it once", async (f) => {
  f.flags.enabled = false;
  await setUp(f, "one approver");
  const press = prepared(f);
  const { askId } = await press.submit();
  await approve(f, "one approver", askId, "1h");
  await f.settle();
  expect(await runs(f)).toBe(1);
  expect(press.check()).toMatchObject({ status: "completed", askId });
  f.advance(HOUR / 2);
  await f.settle();
  expect(await runs(f)).toBe(1);
  expect(getAsk(f.sql, askId as never)?.state).toBe("approved");
});
scenario("somebody without a share asks nobody", async (f) => {
  await setUp(f, "several");
  putWire(f.sql, {
    id: "opens-bot",
    targetKind: "card",
    targetId: "site",
    who: "bot",
    level: "use",
    ops: null,
    endsAt: null,
    asks: null,
    needsPasskey: false,
  } as never);
  f.sql.exec("DELETE FROM wires WHERE id='share'");
  f.changed();
  const answer = await f
    .site()
    .siteOp("site", "lamp", { leafId: "bot" as MemberId, passkey: false }, { value: "x" } as never);
  expect(answer).toMatchObject({ status: "error", code: "refused" });
  expect(f.requests()).toEqual([]);
});
// Only where combined approvals are off, an approval lasts longer than one press.
for (const on of [true, false])
  scenario(
    `${on ? "a yes" : "a yes for an hour"} starts nothing for another login of the same name`,
    async (f) => {
      f.flags.enabled = on;
      await setUp(f, "one approver");
      const { askId } = await prepared(f).submit();
      vi.spyOn(f.site() as unknown as { restartRuns(): void }, "restartRuns").mockImplementation(() => {});
      await approve(f, "one approver", askId, on ? "once" : "1h");
      const another = { verifier: "person", externalId: "another@example.com", body: {} } as const;
      putMember(f.sql, { kind: "leaf", id: "kim", ...another });
      f.changed();
      f.restart();
      await f.settle();
      expect(await runs(f)).toBe(0);
      expect(await pageOf(f, askId!)).toMatchObject({
        ran: "refused",
        why: "The login that pressed the button has ended.",
      });
    },
  );
