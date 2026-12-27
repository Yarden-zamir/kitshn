// People approve a command for the computer that its machine is, although the page says only the name of the machine.
import { describe, expect, vi } from "vitest";
import { canonicalJson } from "@kitshn/core/client";
import type { MemberId } from "@kitshn/core";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { getCard, putCard, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { type Fixture, REPO, TWO, both, machineOf, scenario } from "./two-approvals.ts";

const SAYS = "box is another computer now. Send it again.";
const LS = { cardId: "box", argv: ["ls"], detach: true };
const starts = () => vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
/** Somebody connects another computer as this machine, with a new join code. */
const replace = (f: Fixture) => (machineOf(f, "other.access"), f.changed());
const setUp = (f: Fixture, who: string) => {
  machineOf(f);
  f.grant("kitshn", "jo");
  f.shareAll([{ id: "share", targetKind: "room", targetId: "garden", who, requirements: TWO }]);
  f.changed();
};
const sendAs = (f: Fixture, who: string, input: object = LS, op = "exec.run") =>
  who === "shop" ? f.as(REPO, op, input) : f.op(who, op, input);

describe("a command that waits for its machine", () => {
  for (const who of ["bot", "kim", "shop"])
    scenario(`of ${who} starts on the same computer, and not on another one`, async (f) => {
      const sent = starts();
      setUp(f, who);
      for (const other of [false, true]) {
        sent.mockClear();
        const { askId } = await sendAs(f, who);
        f.sites.offline = true;
        await both(f, askId);
        await f.settle();
        expect(sent).not.toHaveBeenCalled();
        if (other) replace(f);
        f.sites.offline = false;
        f.advance(10 * 60_000);
        for (const person of ["owner", "jo"]) f.newLogin(person);
        await f.settle();
        expect(sent).toHaveBeenCalledTimes(other ? 0 : 1);
        if (!other) continue;
        expect(await f.view("jo", askId!)).toMatchObject({ state: "stale", ran: "refused", why: SAYS });
        const { data } = await sendAs(f, who, { askId }, "ask.read");
        expect(data).toMatchObject({ state: "expired", next: SAYS });
        // The new computer gets a request of its own, and that one starts there.
        const again = await sendAs(f, who);
        expect(again.askId).not.toBe(askId);
        await both(f, again.askId);
        await f.settle();
        expect(sent).toHaveBeenCalledTimes(1);
      }
    });
  scenario("ends while people still have to approve it", async (f) => {
    const sent = starts();
    setUp(f, "bot");
    const { askId } = await sendAs(f, "bot");
    await f.approve("owner", askId);
    replace(f);
    expect(await f.view("owner", askId!)).toMatchObject({ state: "stale", why: SAYS });
    await f.settle();
    expect(sent).not.toHaveBeenCalled();
  });
  scenario("does not start when the computer changes right before", async (f) => {
    const sent = starts();
    setUp(f, "bot");
    const { askId } = await sendAs(f, "bot");
    const map = f.site() as unknown as { deployRequests(any?: "any"): unknown };
    const holds = map.deployRequests.bind(map);
    let used = false;
    // The Job exists, and kitshn waits for its keys.
    vi.spyOn(map, "deployRequests").mockImplementation((any) => {
      if (!used && f.sql.exec("SELECT 1 FROM jobs").toArray().length > 0) {
        used = true;
        machineOf(f, "other.access");
      }
      return holds(any);
    });
    await both(f, askId);
    await f.settle();
    expect(used).toBe(true);
    expect(sent).not.toHaveBeenCalled();
  });
  scenario("goes on after its machine was away or cut off, and for a request from before", async (f) => {
    const sent = starts();
    setUp(f, "bot");
    const { askId } = await sendAs(f, "bot");
    f.sql.exec(
      "UPDATE request_operation_refs SET projection=json_remove(projection,'$.review.spec.computer')",
    );
    replace(f);
    await both(f, askId);
    await f.settle();
    expect(sent).toHaveBeenCalledTimes(1);
  });
  scenario("says nothing about the machine of an app that its reader does not see", async (f) => {
    setUp(f, "bot");
    const { askId } = await sendAs(f, "bot", { cardId: "tool", action: "x", detach: true }, "action.run");
    await f.approve("owner", askId);
    replace(f);
    expect((await f.view("owner", askId!))!.why).toBe(
      "The machine of tool is another computer now. Send it again.",
    );
  });
  scenario(
    "does not start on the yes of one person, before the first start of combined approvals",
    async (f) => {
      const sent = starts();
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
      f.flags.enabled = false;
      machineOf(f);
      f.grant("garden", "kim", { id: "kims", asks: "jo" });
      f.changed();
      const { askId } = await sendAs(f, "kim");
      replace(f);
      const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await f.op("jo", "ask.answer", { askId, ...yes })).toMatchObject({ ok: false });
      expect(await (await f.page("jo", askId!)).json()).toMatchObject({ state: "expired", why: SAYS });
      const again = await sendAs(f, "kim");
      expect(again.askId).not.toBe(askId);
      expect(sent).not.toHaveBeenCalled();
      expect(await f.op("jo", "ask.answer", { askId: again.askId, ...yes })).toMatchObject({ ok: true });
      expect(sent).toHaveBeenCalledTimes(1);
    },
  );
});

for (const several of [true, false])
  scenario(`a button that needs ${several ? "several approvals" : "one"} starts nothing there`, async (f) => {
    const sent = starts();
    machineOf(f);
    f.grant("kitshn", "jo");
    f.shareWith("kim", { id: "opens" });
    if (several)
      f.shareAll([{ id: "kims", targetKind: "card", targetId: "box", who: "kim", requirements: TWO }]);
    else f.shareWith("kim", { id: "kims", targetId: "box", level: "control", asks: "jo" });
    const button = {
      cardId: "box",
      op: "exec.run",
      fixedInput: { argv: ["ls"], detach: true },
      grantedBy: "owner",
    };
    const workload = getCard(f.sql, "site")!.capabilities["workload"]!.config;
    const capabilities = { workload, data: { ops: { list: button } } } as never;
    putCard(f.sql, card("site", { roomId: "garden", capabilities }));
    f.changed();
    const press = { id: crypto.randomUUID(), config: canonicalJson(button as never) };
    const kim = { leafId: "kim" as MemberId, passkey: false };
    const { progress } = (await f.site().siteOpWithReceipt("site", "list", kim, {}, press)) as {
      progress: { askId: string };
    };
    f.sites.offline = true;
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    if (several) await both(f, progress.askId);
    else await f.op("jo", "ask.answer", { askId: progress.askId, ...yes });
    await f.settle();
    replace(f);
    f.sites.offline = false;
    f.advance(10 * 60_000);
    f.newLogin("jo");
    await f.settle();
    expect(sent).not.toHaveBeenCalled();
    const why = "box is another computer now. Press the button again.";
    const page = several
      ? await f.view("jo", progress.askId)
      : await (await f.page("jo", progress.askId)).json();
    expect(page).toMatchObject({ why });
  });
