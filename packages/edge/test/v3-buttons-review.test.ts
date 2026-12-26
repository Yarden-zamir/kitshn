// What a press of a button keeps, says and leaves behind: Jobs, lost answers, machines that go away, and signing out.
import type { MemberId } from "@kitshn/core";
import type { ButtonProgress } from "@kitshn/core/active-site";
import { canonicalJson } from "@kitshn/core/client";
import { describe, expect, vi } from "vitest";
import { getCard, putCard, putMember, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { SIGNED_OUT_KEY } from "../src/v3/kernel/content.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { PluginError, UnconfirmedCall } from "../src/v3/plugins/contract.ts";
import { type Fixture, DAY, HOUR, TWO, both, kept, machineOf, scenario } from "./two-approvals.ts";

const LAMP = {
  cardId: "panel",
  op: "site.kv_set",
  fixedInput: { key: "lamp" },
  allowInputKeys: ["value"],
  grantedBy: "owner",
};
const RESTART = { cardId: "tool", op: "action.restart", fixedInput: { detach: true }, grantedBy: "owner" };
const COMPOSE = { cardId: "shop", op: "compose.restart", grantedBy: "owner" };
type Way = "one approver" | "several";
const WAYS = ["one approver", "several"] as const;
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
  if (button.cardId === "tool" || button.cardId === "box") {
    machineOf(f);
    const run = { title: "X", level: "control", run: ["x"], grantedBy: "owner" };
    const capabilities = {
      workload: { driver: "compose", hostname: "x.example.com" },
      actions: { restart: run },
    } as never;
    putCard(f.sql, card("tool", { roomId: "garden", placeId: "box", capabilities }));
  }
  if (button.cardId === "shop") {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "box" } } }));
    const workload = { driver: "compose", hostname: "shop.example.com" };
    putCard(f.sql, card("shop", { roomId: "garden", placeId: "box", capabilities: { workload } }));
    f.sites.plugins = [
      {
        plugin: "compose",
        version: "3.0.0",
        external: false,
        capability: { workload: ["compose"] },
        ops: [{ name: "compose.restart", mode: "call", level: "control" }],
      },
    ];
  }
  f.grant("kitshn", "jo");
  f.shareWith("kim", { id: "opens" });
  if (way === "several")
    f.shareAll([{ id: "kims", targetKind: "card", targetId: button.cardId, who: "kim", requirements: TWO }]);
  else f.shareWith("kim", { id: "kims", targetId: button.cardId, level: "control", asks: "jo" });
  setButton(f, button);
  before.set(f, await versionOf(f));
};
const prepared = (
  f: Fixture,
  {
    button = LAMP as object,
    input = { value: "on" } as object,
    id = crypto.randomUUID() as string,
    who = "kim",
  } = {},
) => ({
  id,
  submit: async (sent = input) =>
    (
      (await f
        .site()
        .siteOpWithReceipt("site", "lamp", { leafId: who as MemberId, passkey: false }, sent as never, {
          id,
          config: canonicalJson(button as never),
        })) as { progress: ButtonProgress }
    ).progress,
  check: () => f.site().siteOpProgress("site", "lamp", who as MemberId, id) as ButtonProgress,
});
const approve = async (f: Fixture, way: Way, askId: string | undefined, duration = "once") => {
  if (way === "several") return both(f, askId);
  const yes = { answer: "approve", duration, targetScope: "card", opScope: "op" };
  expect(await f.op("jo", "ask.answer", { askId, ...yes })).toMatchObject({ ok: true });
};
const pageOf = async (f: Fixture, way: Way, askId: string) => {
  if (way === "several") return (await f.view("jo", askId))!;
  return (await f.page("jo", askId)).json<{ ran?: string; why?: string }>();
};
/** The approval is there, and kitshn stopped before it started anything. */
const approvedOnly = async (f: Fixture, way: Way, askId: string | undefined) => {
  vi.spyOn(f.site() as unknown as { restartRuns(): void }, "restartRuns").mockImplementation(() => {});
  await approve(f, way, askId);
};
const plan = (f: Fixture) =>
  f.sql
    .exec("SELECT restart, due FROM run_restarts")
    .toArray()
    .map((row) => JSON.stringify(row));

for (const way of WAYS)
  describe(way, () => {
    scenario("starts nothing after the person signed out everywhere", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      f.advance(1000);
      putMeta(f.sql, SIGNED_OUT_KEY, String(Date.now()));
      f.advance(1000);
      await approve(f, way, askId);
      await f.settle();
      expect(await runs(f)).toBe(0);
    });
    for (const [what, change] of Object.entries({
      "the right to use the page": (f: Fixture) => void f.sql.exec("DELETE FROM wires WHERE id='opens'"),
      "the button as it was": (f: Fixture) => setButton(f, { ...RESTART, op: "compose.stop" }),
      "any button": (f: Fixture) => setButton(f, { ...LAMP }),
      "the right of whoever set it up": (f: Fixture) => setButton(f, { ...RESTART, grantedBy: "bot" }),
    }))
      scenario(`a button that starts a Job starts none without ${what}`, async (f) => {
        const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
        const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
        await setUp(f, way, RESTART);
        const press = prepared(f, { button: RESTART, input: {} });
        const { askId, status } = await press.submit();
        expect(status).toBe("pending");
        change(f);
        f.changed();
        const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
        if (way === "several") await both(f, askId);
        else await f.op("jo", "ask.answer", { askId, ...yes });
        await f.settle();
        await f.done();
        expect(sent).not.toHaveBeenCalled();
      });
    for (const when of ["before the start", "at the start"])
      scenario(`an op of a machine that goes away ${when} is no run with an error`, async (f) => {
        await setUp(f, way, COMPOSE);
        const press = prepared(f, { button: COMPOSE, input: {} });
        const asked = await press.submit();
        expect(asked, JSON.stringify(asked)).toMatchObject({ status: "pending" });
        if (when === "before the start") f.sites.gone = f.sites.offline = true;
        else {
          f.sites.wait = Promise.reject(new PluginError("offline", "The machine box is not connected."));
          f.sites.wait.catch(() => {});
        }
        await approve(f, way, asked.askId);
        await f.settle();
        const page = await pageOf(f, way, asked.askId!);
        f.sites.wait = null;
        f.sites.gone = f.sites.offline = false;
        f.advance(60_000);
        await f.settle();
        if (when === "before the start") expect(press.check()).toMatchObject({ status: "completed" });
        // It never ran, so it did not end with an error.
        else expect(page).toMatchObject({ ran: "refused", why: expect.stringContaining("Nothing ran.") });
      });
    scenario("a lost answer is never a run with an error", async (f) => {
      await setUp(f, way, COMPOSE);
      const press = prepared(f, { button: COMPOSE, input: {} });
      const { askId } = await press.submit();
      f.sites.wait = Promise.reject(new UnconfirmedCall("The machine did not answer. It may have done it."));
      f.sites.wait.catch(() => {});
      await approve(f, way, askId);
      await f.settle();
      const lost = await pageOf(f, way, askId!);
      f.advance(HOUR);
      await f.settle();
      expect(f.sites.calls).toHaveLength(1);
      expect(lost.ran).toBe("unsure");
    });
    scenario("keeps no value of a variable", async (f) => {
      const button = {
        cardId: "box",
        op: "exec.run",
        fixedInput: { argv: ["ls"], detach: true },
        allowInputKeys: ["env"],
        grantedBy: "owner",
      };
      await setUp(f, way, button);
      const press = prepared(f, { button, input: { env: { TOKEN: "hunter2-hunter2" } } });
      const asked = await press.submit();
      expect(asked, JSON.stringify(asked)).toMatchObject({ status: "pending" });
      expect(
        kept(f)
          .split("\n")
          .filter((row) => row.includes("hunter2"))
          .map((row) => row.slice(0, 14)),
      ).toEqual([]);
    });
    scenario("the page of the request says who set the button up", async (f) => {
      await setUp(f, way);
      putMember(f.sql, {
        kind: "leaf",
        id: "owner",
        verifier: "person",
        externalId: "owner@example.com",
        body: { name: "Olga" },
      });
      f.changed();
      const { askId } = await prepared(f).submit();
      const page = JSON.stringify(await pageOf(f, way, askId!));
      expect(page.replace(/"rows":.*/, "")).toMatch(/Olga (set|made)|set up by Olga/);
    });
    scenario("somebody else who knows the ID reads, starts and ends nothing", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      const other = prepared(f, { id: press.id, who: "bot" });
      expect(other.check()).toEqual({ status: "saved" });
      expect(f.site().siteAskState(askId!, "bot" as MemberId)).toBeNull();
      await approvedOnly(f, way, askId);
      expect((await other.submit()).status).not.toMatch(/completed|started/);
      expect(await runs(f)).toBe(0);
      f.restart();
      await f.settle();
      expect(await runs(f)).toBe(1);
    });
    scenario("another input with the same ID changes nothing", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      expect(await press.submit({ value: "off" })).toMatchObject({ status: "pending", askId });
      await approve(f, way, askId);
      await press.submit({ value: "off" });
      await f.settle();
      expect(await runs(f)).toBe(1);
      const { data } = await f.op("owner", "site.kv_get", { cardId: "panel", key: "lamp" });
      expect(data.value).toBe("on");
    });
    if (way === "several")
      scenario("a machine that stays away: an hour of tries, then the page starts it once", async (f) => {
        const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
        const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
        await setUp(f, way, RESTART);
        const press = prepared(f, { button: RESTART, input: {} });
        const { askId } = await press.submit();
        f.sites.offline = true;
        await approve(f, way, askId);
        for (let n = 0; n < 40; n++) {
          await f.settle();
          f.advance(5 * 60_000);
        }
        expect(press.check()).toMatchObject({ status: "approved" });
        f.sites.offline = false;
        await Promise.all([press.submit(), press.submit()]);
        await f.settle();
        await f.done();
        expect(sent).toHaveBeenCalledTimes(1);
      });
    scenario("whoever may do it alone by now is not worse off", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      await approvedOnly(f, way, askId);
      f.shareWith("kim", { id: "alone", targetId: "panel", level: "control" });
      f.changed();
      f.restart();
      await f.settle();
      expect(await runs(f)).toBe(1);
    });
    scenario("two presses of one request: one run, and the second one is told", async (f) => {
      await setUp(f, way);
      const [one, two] = [prepared(f), prepared(f)];
      const { askId } = await one.submit();
      expect((await two.submit()).askId).toBe(askId);
      await approve(f, way, askId);
      await f.settle();
      expect(await runs(f)).toBe(1);
    });
    scenario("a press that failed for good leaves no approval behind", async (f) => {
      await setUp(f, way);
      const press = prepared(f);
      const { askId } = await press.submit();
      await approvedOnly(f, way, askId);
      f.sql.exec("DELETE FROM wires WHERE id='opens'");
      f.changed();
      f.restart();
      await f.settle();
      expect(press.check().status).toBe("failed");
      f.shareWith("kim", { id: "opens" });
      f.changed();
      const next = await prepared(f).submit();
      expect(next).toMatchObject({ status: "pending" });
    });
    scenario("requests that nobody approves leave no input for ever", async (f) => {
      await setUp(f, way);
      for (let n = 0; n < 3; n++) await prepared(f, { input: { value: "v" + n } }).submit();
      f.advance(60 * DAY);
      await f.settle();
      const press = prepared(f, { input: { value: "new" } });
      await approve(f, way, (await press.submit()).askId);
      await f.settle();
      expect(plan(f)).toHaveLength(1);
    });
  });
scenario("the caller takes it back while the machine is away", async (f) => {
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob");
  await setUp(f, "several", RESTART);
  const press = prepared(f, { button: RESTART, input: {} });
  const { askId } = await press.submit();
  f.sites.offline = true;
  await both(f, askId);
  await f.settle();
  expect(press.check()).toMatchObject({ status: "checking" });
  expect(await f.op("kim", "ask.cancel", { askId })).toMatchObject({ ok: true });
  f.sites.offline = false;
  f.advance(HOUR / 4);
  await f.settle();
  expect(sent).not.toHaveBeenCalled();
  expect(press.check().status).toBe("expired");
});
for (const way of WAYS) {
  scenario(`${way}: a detached command starts nothing after its person signed out everywhere`, async (f) => {
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob");
    machineOf(f);
    await setUp(f, way, { ...RESTART, cardId: "box" });
    const { askId } = await f.op("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
    f.advance(1000);
    putMeta(f.sql, SIGNED_OUT_KEY, String(Date.now()));
    f.advance(1000);
    // The request ended, so nobody approves it in vain.
    if (way === "several") expect(await f.view("jo", askId!)).toBeUndefined();
    else {
      const row = (await f.view("jo", askId!))?.rows.find(({ actions }) => actions.includes("approve"));
      if (row) await f.approve("jo", askId);
      else
        await f.op("jo", "ask.answer", {
          askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        });
    }
    await f.settle();
    await f.done();
    expect(sent).not.toHaveBeenCalled();
  });
  scenario(`${way}: what a page sent goes once its press is over`, async (f) => {
    await setUp(f, way);
    const press = prepared(f, { input: { value: "only-for-this-press" } });
    const { askId } = await press.submit();
    const stored = () => JSON.stringify(f.sql.exec("SELECT run FROM run_restarts").toArray());
    expect(stored()).toContain("only-for-this-press");
    await approve(f, way, askId);
    await f.settle();
    expect(stored()).not.toContain("only-for-this-press");
    expect(await pageOf(f, way, askId!)).toMatchObject({ ran: "well" });
  });
  scenario(`${way}: a press with a variable starts from its page, once`, async (f) => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    const button = {
      cardId: "box",
      op: "exec.run",
      fixedInput: { argv: ["ls"], detach: true },
      allowInputKeys: ["env"],
      grantedBy: "owner",
    };
    await setUp(f, way, button);
    const press = prepared(f, { button, input: { env: { TOKEN: "hunter2-hunter2" } } });
    const { askId } = await press.submit();
    await approve(f, way, askId);
    await f.settle();
    expect(sent).not.toHaveBeenCalled();
    expect(press.check()).toMatchObject({ status: "approved" });
    await Promise.all([press.submit(), press.submit()]);
    await f.done();
    expect(sent).toHaveBeenCalledTimes(1);
  });
}
scenario(
  "without combined approvals: a detached command starts nothing after signing out everywhere",
  async (f) => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    machineOf(f);
    await setUp(f, "one approver", { ...RESTART, cardId: "box" });
    f.flags.enabled = false;
    f.changed();
    const send = () => f.op("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    const { askId } = await send();
    f.advance(1000);
    putMeta(f.sql, SIGNED_OUT_KEY, String(Date.now()));
    f.advance(1000);
    const late = await f.op("jo", "ask.answer", { askId, ...yes });
    await f.done();
    expect(late.ok, JSON.stringify(late)).toBe(false);
    expect(sent).not.toHaveBeenCalled();
    // They sign in again and ask anew.
    f.advance(1000);
    const { askId: next } = await send();
    expect(next).not.toBe(askId);
    expect(await f.op("jo", "ask.answer", { askId: next, ...yes })).toMatchObject({ ok: true });
    await f.done();
    expect(sent).toHaveBeenCalledTimes(1);
  },
);
