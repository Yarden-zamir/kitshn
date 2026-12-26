// Who may press a button of a Site when its last approval comes: the same people as on its page, with the login of the press.
import { KERNEL_SETS, type MemberId } from "@kitshn/core";
import type { ButtonProgress } from "@kitshn/core/active-site";
import { canonicalJson } from "@kitshn/core/client";
import { describe, expect, vi } from "vitest";
import { getCard, putCard, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { SIGNED_OUT_KEY, siteVisit } from "../src/v3/kernel/content.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { type Fixture, TWO, both, kept, machineOf, scenario } from "./two-approvals.ts";

const LAMP = {
  cardId: "panel",
  op: "site.kv_set",
  fixedInput: { key: "lamp" },
  allowInputKeys: ["value"],
  grantedBy: "owner",
};
type Way = "one approver" | "several";
const setButton = (f: Fixture, button: object) => {
  const { capabilities } = getCard(f.sql, "site")!;
  const site = { workload: capabilities["workload"]!.config, data: { ops: { lamp: button } } } as never;
  putCard(f.sql, card("site", { roomId: "garden", capabilities: site }));
  f.changed();
};
const before = new WeakMap<Fixture, number>();
const versionOf = async (f: Fixture) =>
  (await f.op("owner", "site.kv_get", { cardId: "panel", key: "lamp" })).data.version as number;
const runs = async (f: Fixture) => (await versionOf(f)) - before.get(f)!;
const setUp = async (f: Fixture, way: Way, button: { cardId: string } & object = LAMP) => {
  const data = { workload: { driver: "site" }, data: { kv: true } } as never;
  putCard(f.sql, card("panel", { roomId: "garden", capabilities: data }));
  if (button.cardId === "box") machineOf(f);
  f.grant("kitshn", "jo");
  f.shareWith("kim", { id: "opens" });
  if (way === "several")
    f.shareAll([{ id: "kims", targetKind: "card", targetId: button.cardId, who: "kim", requirements: TWO }]);
  else f.shareWith("kim", { id: "kims", targetId: button.cardId, level: "control", asks: "jo" });
  setButton(f, button);
  before.set(f, await versionOf(f));
};
const prepared = (f: Fixture, button: object = LAMP, input: object = { value: "on" }) => {
  const id = crypto.randomUUID();
  const who = { leafId: "kim" as MemberId, passkey: false };
  return {
    submit: async () =>
      (
        (await f.site().siteOpWithReceipt("site", "lamp", who, input as never, {
          id,
          config: canonicalJson(button as never),
        })) as { progress: ButtonProgress }
      ).progress,
    check: () => f.site().siteOpProgress("site", "lamp", who.leafId, id) as ButtonProgress,
  };
};
const approve = async (f: Fixture, way: Way, askId: string | undefined) => {
  if (way === "several") return both(f, askId);
  const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("jo", "ask.answer", { askId, ...yes })).toMatchObject({ ok: true });
};
const signOut = (f: Fixture) => putMeta(f.sql, SIGNED_OUT_KEY, String(Math.floor(Date.now() / 1000) * 1000));

for (const way of ["one approver", "several"] as const)
  describe(way, () => {
    scenario("whoever opens the page as anybody who signs in still gets their press", async (f) => {
      await setUp(f, way);
      f.sql.exec("DELETE FROM wires WHERE id='opens'");
      f.shareWith(KERNEL_SETS.signedIn.id, { id: "signed-in" });
      f.changed();
      // What the page itself says about this person.
      const login = { email: "kim@example.com", issuedAt: Math.floor(Date.now() / 1000), passkey: false };
      const visit = siteVisit(f.sql, getCard(f.sql, "site") as never, "site.example.com", {
        login: login as never,
        now: Date.now(),
      });
      expect(visit).toMatchObject({ caller: { leafId: "kim", level: "use" } });
      const press = prepared(f);
      const { askId } = await press.submit();
      await approve(f, way, askId);
      await f.settle();
      expect(await runs(f)).toBe(1);
    });
    scenario(
      "keeps no input that the operation of a machine calls secret, and its page sends it",
      async (f) => {
        const button = {
          cardId: "shop",
          op: "compose.restart",
          allowInputKeys: ["note"],
          grantedBy: "owner",
        };
        putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "box" } } }));
        const workload = { driver: "compose", hostname: "shop.example.com" };
        putCard(f.sql, card("shop", { roomId: "garden", placeId: "box", capabilities: { workload } }));
        const ask = { text: "restart {card}", secret: ["note"] };
        f.sites.plugins = [
          {
            plugin: "compose",
            version: "3.0.0",
            external: false,
            capability: { workload: ["compose"] },
            ops: [{ name: "compose.restart", mode: "call", level: "control", ask }],
          },
        ];
        await setUp(f, way, button);
        const press = prepared(f, button, { note: "hunter2-hunter2" });
        const { askId, status } = await press.submit();
        expect(status).toBe("pending");
        expect(kept(f)).not.toContain("hunter2");
        await approve(f, way, askId);
        await f.settle();
        expect(f.sites.calls).toEqual([]);
        expect(press.check().status).toBe("approved");
        await press.submit();
        expect(f.sites.calls).toHaveLength(1);
        expect(kept(f)).not.toContain("hunter2");
      },
    );
    scenario("a person who is deleted and comes back with the same address starts nothing", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      expect(askId).toBeDefined();
      vi.spyOn(f.site() as unknown as { restartRuns(): void }, "restartRuns").mockImplementation(() => {});
      await approve(f, way, askId);
      const { data } = await f.op("owner", "member.delete", { memberId: "kim" });
      const back = await f.op("owner", "change.undo", { changeId: data.changeId });
      expect(back, JSON.stringify(back)).toMatchObject({ ok: true });
      f.restart();
      await f.settle();
      expect(await runs(f)).toBe(0);
    });
    scenario("a press in the second of the sign-out, and one after it", async (f) => {
      await setUp(f, way);
      const old = prepared(f);
      const { askId } = await old.submit();
      signOut(f);
      await approve(f, way, askId);
      await f.settle();
      expect(await runs(f)).toBe(0);
      expect(old.check().status).toBe("failed");
      f.advance(1000);
      const next = prepared(f);
      const again = await next.submit();
      expect(again.askId).not.toBe(askId);
      await approve(f, way, again.askId);
      await f.settle();
      expect(await runs(f)).toBe(1);
    });
    scenario("whoever signs in again and sends the same open request gets it", async (f) => {
      await setUp(f, way);
      const { askId } = await prepared(f).submit();
      f.advance(1000);
      signOut(f);
      f.advance(1000);
      expect((await prepared(f).submit()).askId).toBe(askId);
      await approve(f, way, askId);
      await f.settle();
      expect(await runs(f)).toBe(1);
    });
  });
scenario("a detached command of several, sent again after signing out everywhere", async (f) => {
  const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
  machineOf(f);
  await setUp(f, "several", { ...LAMP, cardId: "box" });
  const send = () => f.op("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
  await send();
  f.advance(1000);
  signOut(f);
  f.advance(1000);
  const { askId } = await send();
  await both(f, askId);
  await f.settle();
  await f.done();
  expect(sent).toHaveBeenCalledTimes(1);
});
scenario("a plain button that starts a Job starts none by the approval alone", async (f) => {
  const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
  const button = {
    cardId: "box",
    op: "exec.run",
    fixedInput: { argv: ["ls"], detach: true },
    grantedBy: "owner",
  };
  await setUp(f, "one approver", button);
  const who = { leafId: "kim" as MemberId, passkey: false };
  const press = () =>
    f.site().siteOp("site", "lamp", who, {} as never) as Promise<{ status: string; askId: string }>;
  const { askId } = await press();
  await approve(f, "one approver", askId);
  await f.settle();
  await f.done();
  expect(sent).not.toHaveBeenCalled();
  expect((await press()).status).toBe("ok");
  await f.done();
  expect(sent).toHaveBeenCalledTimes(1);
});
scenario("a detached command of several starts nothing for a person who was deleted meanwhile", async (f) => {
  const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
  machineOf(f);
  await setUp(f, "several", { ...LAMP, cardId: "box" });
  const { askId } = await f.op("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
  f.sites.offline = true;
  await both(f, askId);
  await f.settle();
  const { data } = await f.op("owner", "member.delete", { memberId: "kim" });
  await f.op("owner", "change.undo", { changeId: data.changeId });
  f.sites.offline = false;
  f.advance(60_000);
  await f.settle();
  await f.done();
  expect(sent).not.toHaveBeenCalled();
});
scenario("a variable of a button is nowhere in the database, also after it ran", async (f) => {
  const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
  vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
  const button = {
    cardId: "box",
    op: "exec.run",
    fixedInput: { argv: ["ls"], detach: true },
    allowInputKeys: ["env"],
    grantedBy: "owner",
  };
  await setUp(f, "several", button);
  const press = prepared(f, button, { env: { TOKEN: "hunter2-hunter2" } });
  const { askId } = await press.submit();
  await both(f, askId);
  await press.submit();
  await f.done();
  expect(press.check().status).toMatch(/started|completed/);
  expect(kept(f)).not.toContain("hunter2");
});
