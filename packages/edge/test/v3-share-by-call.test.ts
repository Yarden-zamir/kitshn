// An agent or a program shares by a call, under a share that needs several approvals. The last approval makes the share,
// exactly as its approvers read it.
import { approvalDecision, KITSHN_ROOM_ID, type MemberId, REQUEST_HEADER, requestEnd } from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { deleteMeta, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { type Answer, type Fixture, HOUR, TWO, approval, scenario } from "./two-approvals.ts";

const access = (more: object = {}) => ({
  targetKind: "card",
  targetId: "app",
  level: "view",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: Date.now() + 2 * HOUR,
  ...more,
});
const SHARE = (who: object = { memberId: "kim" }, more?: object) => ({ ...access(more), who: [who] });
const SET = (more?: object) => ({ wireId: null, who: "kim", ...access(more) });
const setUp = (f: Fixture) => {
  f.grant("garden", "jo");
  f.shareAll([{ id: "bots", targetId: "garden", targetKind: "room", who: "bot", requirements: TWO }]);
  f.changed();
};
const wiresOf = (f: Fixture, who = "kim") =>
  f.sql
    .exec(
      "SELECT target_id, level, ops, asks, needs_passkey, ends_at FROM wires WHERE who=? ORDER BY id",
      who,
    )
    .toArray();
const asked = (answer: Answer) => {
  expect(answer, JSON.stringify(answer)).toMatchObject({ identityRequest: true });
  // For a command line, that means a Job to follow.
  expect(answer).not.toHaveProperty("startsItself");
  return answer.askId!;
};
const bothSay = async (f: Fixture, id: string) => {
  for (const who of ["jo", "owner"]) expect(await f.approve(who, id)).toEqual({ accepted: true });
  await f.settle();
};
const changes = (f: Fixture) =>
  f.sql
    .exec<{ summary: string }>("SELECT summary FROM changes ORDER BY id")
    .toArray()
    .map(({ summary }) => summary);
const status = async (f: Fixture, askId: string, who = "bot") =>
  (await f.op(who, "ask.read", { askId })).data as { state: string; next: string; used: boolean };

describe("a share by a call", () => {
  for (const [op, input] of [
    ["wire.share", SHARE],
    ["wire.set", SET],
  ] as const)
    scenario(`${op}: the last approval makes it, once, and the same call reads what it made`, async (f) => {
      setUp(f);
      const call = input();
      const id = asked(await f.op("bot", op, call));
      expect(asked(await f.op("bot", op, call))).toBe(id);
      await f.approve("jo", id);
      await f.settle();
      expect(wiresOf(f)).toEqual([]);
      await f.approve("owner", id);
      await f.settle();
      // Nobody sent the call again.
      const made = {
        target_id: "app",
        level: "view",
        ops: null,
        asks: null,
        needs_passkey: 0,
        ends_at: call.endsAt,
      };
      expect(wiresOf(f)).toEqual([made]);
      // Its page says the same.
      const page = (await f.view("owner", id))!;
      expect(requestEnd(page, Date.now())).toBe("Everybody approved, and it went ahead.");
      // A command line that waits sends the call again then, also one from before.
      expect(approvalDecision(await status(f, id), id, op)).toBe("done");
      const again = await f.op("bot", op, call);
      expect(again).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
      expect(await f.op("bot", op, call)).toEqual(again);
      expect(wiresOf(f)).toEqual([made]);
      expect(changes(f).filter((each) => each.startsWith(op))).toHaveLength(1);
      // Another caller, and another share, learn nothing of it.
      expect((await f.op("bot", op, { ...call, level: "use" })).askId).not.toBe(id);
      // An owner takes it back like any other.
      const undone = await f.op("owner", "change.undo", { changeId: again.data.changeId });
      expect(undone, JSON.stringify(undone)).toMatchObject({ ok: true });
      expect(wiresOf(f)).toEqual([]);
      // Then the same call is a new question.
      expect(asked(await f.op("bot", op, call))).not.toBe(id);
    });

  for (const [op, input, who] of [
    ["wire.share", SHARE({ create: { verifier: "person", externalId: "aunt@example.com" } }), "aunt"],
    ["wire.set", SET(), "kim"],
  ] as const)
    scenario(`${op}: a page that sends its own request again gets what the approval made`, async (f) => {
      setUp(f);
      f.shareAll([
        { id: "bots", targetId: KITSHN_ROOM_ID, targetKind: "room", who: "bot", requirements: TWO },
      ]);
      f.grant("kitshn", "jo", { id: "jos" });
      f.changed();
      const send = async () =>
        (
          await f.post("bot", `/op/${op}`, JSON.stringify(input), { [REQUEST_HEADER]: "own-request" })
        ).json<Answer>();
      const id = asked(await send());
      await bothSay(f, id);
      const made = await send();
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
      if (op === "wire.share")
        expect(made.data.wires).toMatchObject([{ created: true, invitation: expect.stringContaining(who) }]);
      // Once more, and nothing is made twice.
      expect(await send()).toEqual(made);
      expect(changes(f).filter((each) => each.startsWith(op))).toHaveLength(1);
      // Somebody took it away since. The same request brings nothing back.
      await f.op("owner", "change.undo", { changeId: made.data.changeId });
      f.changed();
      const before = changes(f).length;
      await send();
      expect(changes(f)).toHaveLength(before);
    });

  scenario("wire.delete: the last approval takes the share away", async (f) => {
    setUp(f);
    f.shareWith("kim", { id: "kims", targetId: "app" });
    f.changed();
    const id = asked(await f.op("bot", "wire.delete", { wireId: "kims" }));
    await bothSay(f, id);
    expect(wiresOf(f)).toEqual([]);
    expect(changes(f).at(-1)).toContain("wire.delete kims");
    const again = await f.op("bot", "wire.delete", { wireId: "kims" });
    expect(again).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
    // An owner gives it back, so to take it away again is a new question.
    await f.op("owner", "change.undo", { changeId: again.data.changeId });
    expect(wiresOf(f)).toHaveLength(1);
    expect(asked(await f.op("bot", "wire.delete", { wireId: "kims" }))).not.toBe(id);
  });

  scenario("one denial ends it, and nothing is made", async (f) => {
    setUp(f);
    const id = asked(await f.op("bot", "wire.share", SHARE()));
    await f.approve("jo", id);
    const row = (await f.view("owner", id))!.rows.find(({ actions }) => actions.includes("deny"))!;
    await f.identity("owner", "respond", {
      response: { requestId: id, rowId: row.id, nonce: row.nonce, action: "deny" },
    });
    await f.settle();
    expect(wiresOf(f)).toEqual([]);
    expect(await status(f, id)).toMatchObject({ state: "denied" });
  });
});

describe("a share by a call that something changed", () => {
  scenario("never lasts longer because the approval came late", async (f) => {
    setUp(f);
    const call = SHARE();
    const id = asked(await f.op("bot", "wire.share", call));
    await f.approve("jo", id);
    f.advance(HOUR);
    f.newLogin("owner");
    await f.approve("owner", id);
    await f.settle();
    expect(wiresOf(f)).toMatchObject([{ ends_at: call.endsAt }]);
    const other = SHARE({ memberId: "kim" }, { level: "use" });
    const late = asked(await f.op("bot", "wire.share", other));
    f.newLogin("jo");
    await f.approve("jo", late);
    f.advance(2 * HOUR);
    f.newLogin("owner");
    expect(await f.approve("owner", late).catch(() => null)).not.toEqual({ accepted: true });
    await f.settle();
    expect(wiresOf(f).filter(({ level }) => level === "use")).toEqual([]);
  });

  const BETWEEN: Record<string, (f: Fixture) => unknown> = {
    "the caller lost the share that let it ask": (f) => f.sql.exec("DELETE FROM wires WHERE id='bots'"),
    "an approver lost what they give": (f) => f.sql.exec("DELETE FROM wires WHERE who='jo'"),
    "an approver may only view now": (f) => f.sql.exec("UPDATE wires SET level='view' WHERE who='jo'"),
    "the person who gets it is gone": (f) => f.sql.exec("DELETE FROM members WHERE id='kim'"),
    "the app is gone": (f) => f.sql.exec("DELETE FROM cards WHERE id='app'"),
  };
  for (const [name, change] of Object.entries(BETWEEN))
    for (const when of ["before the last approval", "between the last approval and the start"])
      scenario(`makes nothing when ${name}, ${when}`, async (f) => {
        setUp(f);
        const id = asked(await f.op("bot", "wire.share", SHARE()));
        await f.approve("jo", id);
        // kitshn starts it right after the last approval. The test holds that moment.
        const map = f.site() as unknown as { restartRuns(): void };
        const starts = vi.spyOn(map, "restartRuns").mockImplementation(() => {});
        const after = when !== "before the last approval";
        if (after) expect(await f.approve("owner", id)).toEqual({ accepted: true });
        change(f);
        f.changed();
        if (!after) await f.approve("owner", id).catch(() => null);
        await f.done();
        starts.mockRestore();
        map.restartRuns();
        await f.settle();
        expect(wiresOf(f)).toEqual([]);
        expect(changes(f).filter((each) => each.startsWith("wire."))).toEqual([]);
      });
  scenario("makes it when nothing changed in that moment", async (f) => {
    setUp(f);
    const id = asked(await f.op("bot", "wire.share", SHARE()));
    const map = f.site() as unknown as { restartRuns(): void };
    const starts = vi.spyOn(map, "restartRuns").mockImplementation(() => {});
    for (const who of ["jo", "owner"]) await f.approve(who, id);
    await f.done();
    expect(wiresOf(f)).toEqual([]);
    starts.mockRestore();
    map.restartRuns();
    await f.settle();
    expect(wiresOf(f)).toHaveLength(1);
  });

  scenario("makes nothing during a Pause, and what was approved ends with it", async (f) => {
    setUp(f);
    const id = asked(await f.op("bot", "wire.share", SHARE()));
    await f.approve("jo", id);
    putMeta(f.sql, PAUSE_MODE_KEY, "pause");
    await f.approve("owner", id).catch(() => null);
    await f.settle();
    expect(wiresOf(f)).toEqual([]);
    deleteMeta(f.sql, PAUSE_MODE_KEY);
  });

  scenario("a share that somebody changed meanwhile is not taken away", async (f) => {
    setUp(f);
    f.shareWith("kim", { id: "kims", targetId: "app" });
    f.changed();
    const id = asked(await f.op("bot", "wire.delete", { wireId: "kims" }));
    await f.approve("jo", id);
    f.sql.exec("UPDATE wires SET level='control' WHERE id='kims'");
    f.changed();
    await f.approve("owner", id).catch(() => null);
    await f.settle();
    expect(wiresOf(f)).toMatchObject([{ level: "control" }]);
    expect(await status(f, id)).toMatchObject({ state: "expired" });
  });
});

describe("who may give it", () => {
  scenario("asks nobody when an approver has less than the share gives", async (f) => {
    f.shareAll([{ id: "bots", targetId: "garden", targetKind: "room", who: "bot", requirements: TWO }]);
    // jo may share here, and may not run commands.
    f.shareWith("jo", {
      // In place of their full control.
      id: "jo",
      targetKind: "room",
      targetId: "garden",
      level: "control",
      ops: ["wire.*", "card.*"],
    });
    f.changed();
    for (const [op, input] of [
      ["wire.share", SHARE({ memberId: "kim" }, { level: "control" })],
      ["wire.set", SET({ level: "control" })],
    ] as const) {
      const refused = await f.op("bot", op, input);
      expect(refused.askId, JSON.stringify(refused)).toBeUndefined();
      expect(refused.error!.message).toContain("do not have all of the access that you want to give");
    }
    // What jo has too can be given.
    const less = SHARE({ memberId: "kim" }, { level: "control", ops: ["card.set_data"] });
    await bothSay(f, asked(await f.op("bot", "wire.share", less)));
    expect(wiresOf(f)).toMatchObject([{ ops: '["card.set_data"]' }]);
  });

  scenario("a new address needs an owner among the approvers", async (f) => {
    setUp(f);
    const NEW = { create: { verifier: "person", externalId: "new@example.com" } };
    const id = asked(await f.op("bot", "wire.share", SHARE(NEW)));
    expect((await f.view("jo", id))!.rows.map(({ label }) => label).sort()).toEqual(["jo", "owner"]);
    await bothSay(f, id);
    const [guest] = f.sql
      .exec<{ id: string }>("SELECT id FROM members WHERE external_id='new@example.com'")
      .toArray();
    expect(wiresOf(f, guest!.id)).toHaveLength(1);

    putMember(f.sql, {
      id: "lee",
      kind: "leaf",
      verifier: "person",
      externalId: "lee@example.com",
      body: {},
    } as never);
    f.grant("garden", "lee");
    f.shareAll([
      {
        id: "bots",
        targetId: "garden",
        targetKind: "room",
        who: "bot",
        requirements: [approval("jo"), approval("lee" as MemberId)],
      },
    ]);
    f.changed();
    const other = { create: { verifier: "person", externalId: "other@example.com" } };
    const refused = await f.op("bot", "wire.share", SHARE(other));
    expect(refused.askId, JSON.stringify(refused)).toBeUndefined();
    expect(f.sql.exec("SELECT 1 FROM members WHERE external_id='other@example.com'").toArray()).toEqual([]);
  });

  scenario("a person asks with their login, as an agent does", async (f) => {
    setUp(f);
    f.shareAll([{ id: "kims", targetId: "garden", targetKind: "room", who: "kim", requirements: TWO }]);
    putWire(f.sql, { ...access(), id: "x", who: "bot", targetId: "api" } as never);
    f.changed();
    const id = asked(await f.op("kim", "wire.share", SHARE({ memberId: "bot" })));
    await bothSay(f, id);
    expect(wiresOf(f, "bot").filter(({ target_id }) => target_id === "app")).toHaveLength(1);
  });
});

scenario("a connected app asks both people of its share, and reads the receipt", async (f) => {
  putMember(f.sql, {
    kind: "leaf",
    id: "app1",
    verifier: "oauth",
    externalId: "client-1",
    body: {},
  } as never);
  f.unshare();
  f.shareAll([{ id: "apps", targetId: "garden", targetKind: "room", who: "app1", requirements: TWO }]);
  f.changed();
  const app = { memberId: "app1", verifier: "oauth", externalId: "client-1" };
  const access = { targetKind: "card", targetId: "app", level: "view", ops: null, needsPasskey: false };
  const share = { ...access, who: [{ memberId: "kim" }], asks: null, endsAt: null };
  const send = () => f.as(app, "wire.share", share);
  const asked = await send();
  expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
  await f.approve("owner", asked.askId);
  await f.settle();
  expect(f.sql.exec("SELECT id FROM wires WHERE who='kim'").toArray()).toEqual([]);
  await f.approve("jo", asked.askId);
  await f.settle();
  expect(f.sql.exec("SELECT level FROM wires WHERE who='kim'").toArray()).toEqual([{ level: "view" }]);
  const receipt = (await f.as(app, "ask.read", { askId: asked.askId })).data;
  expect(receipt).toMatchObject({
    state: "approved",
    nextAction: { kind: "done" },
    changeId: expect.any(String),
  });
  expect(await send()).toMatchObject({ ok: true, data: { changeId: receipt.changeId } });
});

/** `kitshn access` sends its change with what its caller saw, so it never writes over the change of somebody else. */
describe("a share that its caller reviewed", () => {
  const reviewed = (input: object, expectedWire: object | null) => ({
    reviewedWire: { viewerId: "bot", expectedWire },
    input,
  });
  const requests = (f: Fixture) => f.sql.exec("SELECT 1 FROM request_parents").toArray().length;
  scenario("asks once, and the last approval makes it", async (f) => {
    setUp(f);
    const call = reviewed(SET(), null);
    const id = asked(await f.op("bot", "wire.set", call));
    await bothSay(f, id);
    expect(wiresOf(f)).toMatchObject([{ target_id: "app", level: "view" }]);
    expect([requests(f), f.requests()]).toEqual([1, ["consumed"]]);
  });
  const change = async (f: Fixture) =>
    expect(await f.op("owner", "wire.set", { ...SET({ level: "control" }), wireId: "old" })).toMatchObject({
      ok: true,
    });
  // Whoever asks passes on a share only with the condition of their own.
  const NEXT = {
    "wire.set": () => ({ ...SET({ level: "use", endsAt: null, asks: "owner" }), wireId: "old" }),
    "wire.delete": () => ({ wireId: "old" }),
  };
  for (const op of ["wire.set", "wire.delete"] as const)
    for (const when of ["never", "before the yes", "between the yes and the write"])
      scenario(`${op} changes a share only as its caller saw it, with another change ${when}`, async (f) => {
        f.unshare();
        f.grant("garden", "bot", { id: "bots", asks: "owner" });
        // Whoever only asks sees no shares. This one may also read the whole map.
        f.grant("kitshn", "bot", { id: "looks", ops: ["state.read"] });
        putWire(f.sql, { ...access({ endsAt: null }), id: "old", who: "kim" } as never);
        f.changed();
        const seen = loadGraph(f.sql).wires.get("old" as never)!;
        const id = asked(await f.op("bot", op, reviewed(NEXT[op](), seen)));
        const stop = when === "between the yes and the write";
        if (stop)
          for (const event of ["UPDATE", "DELETE"])
            f.sql.exec(
              `CREATE TRIGGER stop${event} BEFORE ${event} ON wires BEGIN SELECT RAISE(ABORT,'stop'); END`,
            );
        if (when === "before the yes") await change(f);
        const yes = await f.approve("owner", id).catch(() => null);
        await f.settle();
        if (stop) {
          for (const event of ["UPDATE", "DELETE"]) f.sql.exec("DROP TRIGGER stop" + event);
          await change(f);
          f.advance(HOUR / 30);
          await f.settle();
        }
        const now = f.sql.exec<{ level: string }>("SELECT level FROM wires WHERE id='old'").toArray();
        const { next } = await status(f, id);
        if (when === "never") {
          expect([yes, f.requests()]).toEqual([{ accepted: true }, ["consumed"]]);
          expect(now).toEqual(op === "wire.set" ? [{ level: "use" }] : []);
          expect(next).toContain("do not send the call again");
        } else {
          expect(now).toEqual([{ level: "control" }]);
          expect(next).toContain("Something that this request decides on changed");
        }
        expect(requests(f)).toBe(1);
      });
});
