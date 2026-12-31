// What a share by a call may not do (v3-share-by-call.test.ts): give more than each approver has, run on other approvals
// than its own, or tell of a share that the caller does not see.
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import type { MemberId } from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { addMemberEdge, putMember } from "../src/v3/db/store.ts";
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
const NEW = { create: { verifier: "person", externalId: "new@example.com" } };
const person = (f: Fixture, id: string, address = id + "@example.com") =>
  putMember(f.sql, { id, kind: "leaf", verifier: "person", externalId: address, body: {} } as never);
const setUp = (f: Fixture, jo: object = {}, requirements: readonly object[] = TWO) => {
  f.grant("garden", "jo", { id: "jo", ...jo });
  f.shareAll([{ id: "bots", targetId: "garden", targetKind: "room", who: "bot", requirements }]);
  f.changed();
};
const wires = (f: Fixture, who = "kim") =>
  f.sql.exec("SELECT level, ops FROM wires WHERE who=? AND target_id='app' ORDER BY id", who).toArray();
const all = async (f: Fixture, id: string | undefined) => {
  for (const who of ["jo", "owner"]) expect(await f.approve(who, id)).toEqual({ accepted: true });
  await f.settle();
};
const refused = (answer: Answer, words: string) => {
  expect(answer.askId, JSON.stringify(answer)).toBeUndefined();
  expect(answer.error!.message).toContain(words);
};
/** Everybody approves, and `change` happens before kitshn starts the call. */
const between = async (f: Fixture, id: string, change: () => unknown) => {
  const map = f.site() as unknown as { restartRuns(): void };
  const starts = vi.spyOn(map, "restartRuns").mockImplementation(() => {});
  for (const who of ["jo", "owner"]) await f.approve(who, id);
  await f.done();
  await change();
  f.changed();
  starts.mockRestore();
  map.restartRuns();
  await f.settle();
};
const LESS = "do not have all of the access";

describe("each approver holds all of it", () => {
  const room = { targetKind: "room", targetId: "garden" };
  for (const [name, jo, more, words] of [
    ["under a condition", { asks: "kim" }, {}, "approvals that nobody can give"],
    ["for a shorter time", { endsAt: Date.now() + HOUR }, {}, LESS],
    ["for a time, and the share has no end", { endsAt: Date.now() + HOUR }, { endsAt: null }, LESS],
    ["for sharing only", { ops: ["wire.*"] }, {}, LESS],
    [
      "on the Card, and the share is for the Room",
      { targetKind: "card", targetId: "app" },
      room,
      "approvals that nobody can give",
    ],
  ] as const)
    scenario(`asks nobody when jo holds it ${name}`, async (f) => {
      setUp(f, jo);
      refused(await f.op("bot", "wire.share", SHARE(undefined, more)), words);
      refused(await f.op("bot", "wire.set", SET(more)), words);
    });
  scenario("two halves are not a whole", async (f) => {
    f.grant("garden", "kim", { ops: ["wire.*", "exec.*"] });
    setUp(f, { ops: ["wire.*", "card.*"] }, [approval("jo"), approval("kim")]);
    const both = { level: "control", ops: ["card.set_data", "exec.run"] };
    refused(await f.op("bot", "wire.share", SHARE({ memberId: "owner" }, both)), LESS);
  });
  for (const wireId of [null, "kims"])
    scenario(
      `also when the caller holds it, ${wireId ? "in place of a share" : "as a new share"}`,
      async (f) => {
        f.grant("garden", "bot", { ops: ["exec.run"] });
        f.shareWith("kim", { id: "kims", targetId: "app" });
        setUp(f, { ops: ["wire.*"] });
        const input = { ...SET({ level: "control", ops: ["exec.run"], endsAt: null }), wireId };
        const answer = await f.op("bot", "wire.set", input);
        if (answer.askId) await all(f, answer.askId);
        // jo may run no commands here, and nobody asked them to give that away.
        expect(wires(f).filter(({ ops }) => ops !== null)).toEqual([]);
        refused(answer, LESS);
      },
    );
});

describe("a new address", () => {
  scenario("is lent once, for this one", async (f) => {
    setUp(f);
    const call = SHARE(NEW);
    await all(f, (await f.op("bot", "wire.share", call)).askId);
    expect(await f.op("bot", "wire.share", call)).toMatchObject({ ok: true });
    const other = { create: { ...NEW.create, externalId: "other@example.com" } };
    for (const input of [SHARE(other), SHARE(NEW, { level: "use" })])
      expect(await f.op("bot", "wire.share", input)).toMatchObject({ ok: false, askId: expect.any(String) });
    const add = { memberId: null, kind: "leaf", verifier: "person", externalId: "x@example.com", name: "X" };
    refused(await f.op("bot", "member.set", add), "needs control on the whole map");
  });
  scenario("is not lent by a group in which somebody may not add people", async (f) => {
    person(f, "lee");
    f.grant("garden", "lee");
    putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
    for (const id of ["owner", "lee"]) addMemberEdge(f.sql, "team", id);
    setUp(f, {}, [approval("team"), approval("jo")]);
    refused(await f.op("bot", "wire.share", SHARE(NEW)), "cannot add a person");
  });
});

describe("between the last approval and the share", () => {
  const CHANGES: Record<string, [object, (f: Fixture) => unknown]> = {
    "somebody else got the new address": [NEW, (f) => person(f, "eve", "new@example.com")],
    "the Member is another person now": [{ memberId: "kim" }, (f) => person(f, "kim", "mallory@example.com")],
    "the group got another person": [
      { memberId: "team" },
      (f) => {
        person(f, "eve");
        addMemberEdge(f.sql, "team", "eve");
      },
    ],
    "a Pause came": [{ memberId: "kim" }, (f) => f.op("owner", "pause.set", { paused: true })],
    "a Pause came and went": [
      { memberId: "kim" },
      async (f) => {
        for (const paused of [true, false]) await f.op("owner", "pause.set", { paused });
      },
    ],
    "the caller got the whole Room": [{ memberId: "kim" }, (f) => f.grant("garden", "bot")],
  };
  for (const [name, [who, change]] of Object.entries(CHANGES))
    scenario(name, async (f) => {
      putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
      addMemberEdge(f.sql, "team", "kim");
      setUp(f);
      const { askId } = await f.op("bot", "wire.share", SHARE(who));
      const before = f.sql.exec("SELECT count(*) AS n FROM wires").one()["n"] as number;
      await between(f, askId!, () => change(f));
      const own = name.includes("whole Room") ? 1 : 0;
      // Its page says that nothing happened.
      if (name !== "a Pause came") expect(f.requests()[0]).toBe("stale");
      expect(f.sql.exec("SELECT count(*) AS n FROM wires").one()["n"]).toBe(before + own);
      if (name === "a Pause came") await f.op("owner", "pause.set", { paused: false });
      await f.settle();
      expect(f.sql.exec("SELECT count(*) AS n FROM wires").one()["n"]).toBe(before + own);
      expect((await f.op("bot", "ask.read", { askId })).data).toMatchObject({ state: "expired" });
    });
  scenario("the caller sends it twice in that moment, and kitshn starts anew: once", async (f) => {
    setUp(f);
    const call = SHARE();
    const { askId } = await f.op("bot", "wire.share", call);
    await between(f, askId!, async () => {
      const both = await Promise.all([f.op("bot", "wire.share", call), f.op("bot", "wire.share", call)]);
      expect(both[0]).toMatchObject({ ok: true });
      expect(both[1]).toEqual(both[0]);
      f.restart();
    });
    expect(wires(f)).toHaveLength(1);
  });
});

describe("the same call again says what is there now", () => {
  scenario("after an owner lowered the share", async (f) => {
    setUp(f);
    const call = SHARE(undefined, { level: "control" });
    await all(f, (await f.op("bot", "wire.share", call)).askId);
    const [wire] = f.sql.exec<{ id: string }>("SELECT id FROM wires WHERE who='kim'").toArray();
    expect(await f.op("owner", "wire.set", { ...SET(), wireId: wire!.id })).toMatchObject({ ok: true });
    expect(wires(f)).toMatchObject([{ level: "view" }]);
    expect(await f.op("bot", "wire.share", call)).toMatchObject({ ok: false, askId: expect.any(String) });
  });
  scenario("after an Undo of a share that it replaced", async (f) => {
    f.grant("garden", "bot", { ops: ["exec.run"] });
    f.shareWith("kim", { id: "kims", targetId: "app" });
    setUp(f);
    const call = { ...SET({ level: "control", ops: ["exec.run"] }), wireId: "kims" };
    await all(f, (await f.op("bot", "wire.set", call)).askId);
    const { data } = await f.op("bot", "wire.set", call);
    expect(await f.op("owner", "change.undo", { changeId: data.changeId })).toMatchObject({ ok: true });
    expect(wires(f)).toMatchObject([{ level: "use" }]);
    expect(await f.op("bot", "wire.set", call)).toMatchObject({ ok: false, askId: expect.any(String) });
  });
});

describe("a share that asks one person, while another share needs several", () => {
  for (const way of ["own", "op"] as const)
    scenario(`still finds an owner when jo holds less (${way})`, async (f) => {
      f.grant("garden", "jo", { id: "jo", ops: ["wire.*"] });
      f.grant("garden", "kim", { asks: "jo" });
      f.changed();
      const answer = await f[way]("kim", "wire.share", SHARE({ memberId: "bot" }, { level: "control" }));
      expect(answer.askId, JSON.stringify(answer)).toEqual(expect.any(String));
      expect(answer.identityRequest).toBe(true);
      expect(await f.approve("owner", answer.askId)).toEqual({ accepted: true });
    });
});

describe("wire.set and wire.delete", () => {
  scenario("their page names the condition and the end that go", async (f) => {
    f.grant("garden", "bot", { ops: ["exec.run"] });
    f.shareWith("kim", {
      id: "kims",
      targetId: "app",
      level: "control",
      asks: "jo",
      endsAt: Date.now() + HOUR,
    });
    f.shareAll([{ id: "strict", targetId: "app", targetKind: "card", who: "shop", requirements: TWO }]);
    setUp(f);
    const input = { ...SET({ level: "control", ops: ["exec.run"], endsAt: null }), wireId: "kims" };
    for (const [op, call] of [
      ["wire.delete", { wireId: "kims" }],
      ["wire.set", input],
    ] as const) {
      const { askId } = await f.op("bot", op, call);
      expect((await f.view("owner", askId!))!.effects.join(" ")).toMatch(
        /can control app, with approval from jo, until/,
      );
    }
    // Nobody gets rid of several approvals and keeps the share.
    refused(await f.op("bot", "wire.set", { ...input, wireId: "strict" }), "strict");
    // Its end takes all of it away. That asks as for any other share, and the page names what goes.
    const { askId } = await f.op("bot", "wire.delete", { wireId: "strict" });
    expect((await f.view("owner", askId!))!.effects.join(" ")).toContain(
      "shop: can control app, with approval from jo and owner",
    );
    const there = () => identitySnapshot(f.sql).wires.some(({ id }) => id === "strict");
    await f.approve("jo", askId);
    expect(there()).toBe(true);
    await f.approve("owner", askId);
    await f.settle();
    expect(there()).toBe(false);
  });
  scenario("the last owner stays", async (f) => {
    f.grant("kitshn", "jo");
    f.shareAll([{ id: "top", targetId: "kitshn", targetKind: "room", who: "bot", requirements: TWO }]);
    f.changed();
    const ids = [];
    for (const wireId of ["admin", "kitshn-jo"])
      ids.push((await f.op("bot", "wire.delete", { wireId })).askId);
    await all(f, ids[0]);
    await f.approve("jo", ids[1]).catch(() => null);
    await f.settle();
    expect(f.sql.exec("SELECT id FROM wires WHERE target_id='kitshn' ORDER BY id").toArray()).toEqual([
      { id: "kitshn-jo" },
      { id: "top" },
      // A view is no owner, with whatever it may do.
      { id: "view:list" },
      { id: "view:map" },
    ]);
  });
  scenario("one that the caller does not see answers as one that is not there", async (f) => {
    person(f, "hidden");
    f.shareWith("hidden", { id: "secret", targetId: "box", level: "control" });
    setUp(f);
    const say = async (wireId: string) => (await f.op("bot", "wire.set", { ...SET(), wireId })).error;
    expect(await say("secret")).toEqual(await say("nothing"));
    const drop = async (wireId: string) => (await f.op("bot", "wire.delete", { wireId })).error;
    expect(await drop("secret")).toEqual({ code: "not-found", message: "No wire secret" });
    expect(await drop("nothing")).toEqual({ code: "not-found", message: "No wire nothing" });
    // Whoever sees it, and may not take it away, still reads why.
    f.shareWith("kim", { id: "views", targetId: "box", level: "view" });
    f.changed();
    expect((await f.op("kim", "wire.delete", { wireId: "views" })).error?.message).toContain("needs control");
  });
});

scenario("a request of the map's editor stays with the editor, beside one of a call", async (f) => {
  f.grant("garden", "jo", { id: "jo" });
  // On the map, a person names only approvers whom they see.
  const kims = { targetId: "garden", targetKind: "room", who: "kim" };
  f.shareAll([
    { ...kims, id: "kims", requirements: [approval("jo")] },
    { ...kims, id: "more", ops: ["wire.set"], level: "control", requirements: TWO },
  ]);
  f.changed();
  type Snap = { revision: string; wires: { id: string; requirements?: object[] }[] };
  const { revision, wires: seen } = await f.identity<Snap>("kim", "sharing/snapshot", {});
  const requestId = crypto.randomUUID();
  const { requirements } = seen.find(({ id }) => id === "kims")!;
  const more = { who: "jo" as MemberId, level: "view", ops: null, endsAt: null, requirements };
  const wire = { id: requestId, targetKind: "card", targetId: "app", ...more };
  const body = { viewer: "kim", revision, requestId, wires: [wire] };
  const review = await f.identity<object>("kim", "sharing/review", body);
  const { parent } = await f.identity<{ parent?: string }>("kim", "sharing/commit", review);
  expect(parent, JSON.stringify(review)).toEqual(expect.any(String));
  const state = async () => (await f.view("jo", parent!))?.state;
  // Reading it by its ID and a call of an agent beside it leave it alone.
  for (const who of ["jo", "kim"]) refused(await f.op(who, "ask.read", { askId: parent }), "No Ask");
  expect(await f.op("bot", "wire.set", SET())).toMatchObject({ askId: expect.not.stringMatching(parent!) });
  expect(await state()).toBe("pending");
  expect(await f.approve("jo", parent)).toEqual({ accepted: true });
  await f.settle();
  // Only its own login goes on with it.
  expect(await state()).toBe("ready");
  expect(await f.identity("kim", "sharing/status", { requestId })).toEqual({ state: "pending", parent });
  expect(wires(f, "jo")).toEqual([]);
});

for (const [who, name] of [
  ["bot", "an agent"],
  ["app1", "a connected app"],
] as const)
  scenario(`a share that ${name} asks for is one new request of the 60 in an hour`, async (f) => {
    putMember(f.sql, {
      kind: "leaf",
      id: "app1",
      verifier: "oauth",
      externalId: "client-1",
      body: {},
    } as never);
    f.unshare();
    f.shareAll([{ id: "own", targetId: "garden", targetKind: "room", who, requirements: TWO }]);
    f.changed();
    const send = (op: string, input: object) =>
      who === "bot"
        ? f.op(who, op, input)
        : f.as({ memberId: who, verifier: "oauth", externalId: "client-1" }, op, input);
    const share = (n: number) =>
      send("wire.share", SHARE({ memberId: "kim" }, { endsAt: Date.now() + n * HOUR }));
    const refused = {
      ok: false,
      error: { message: expect.stringContaining("60 new requests in the last hour") },
    };
    for (let n = 1; n < 60; n++) {
      const { askId } = await share(n);
      expect(askId, String(n)).toEqual(expect.any(String));
      expect(await send("ask.cancel", { askId })).toMatchObject({ ok: true });
    }
    const last = SHARE({ memberId: "kim" });
    const { askId } = await send("wire.share", last);
    expect(askId).toEqual(expect.any(String));
    // Sent again, it is the same request. Another one is one too many.
    expect((await send("wire.share", last)).askId).toBe(askId);
    expect(await share(61)).toMatchObject(refused);
    // Its approvals still make the share, and the same call reads it.
    for (const by of ["owner", "jo"]) await f.approve(by, askId);
    await f.settle();
    expect(f.sql.exec("SELECT id FROM wires WHERE who='kim'").toArray()).toHaveLength(1);
    expect(await send("wire.share", last)).toMatchObject({ ok: true });
  });

describe("a share that needs a passkey", () => {
  const ops = ["room.*", "card.*", "wire.*"];
  const grant = { ops: null, needsPasskey: false, asks: null, endsAt: null, who: "jo" };
  const target = { targetKind: "card", targetId: "site" };
  const calls = (level: string): Record<string, object> => ({
    "wire.set": { ...grant, ...target, level, wireId: null },
    "wire.share": { ...grant, ...target, level, who: [{ memberId: "jo" }] },
    "organize.createRoomAndMove": {
      requestId: "lab",
      name: "Lab",
      parentRoomId: null,
      promoteWireIds: [],
      cards: [],
      wires: [{ ...grant, level }],
    },
  });
  for (const name of Object.keys(calls("view")))
    scenario(`${name}: nobody gives a passkey just to hear that they give too much`, async (f) => {
      f.unshare();
      f.grant("kitshn", "kim", { id: "kims", level: "control", ops, needsPasskey: true });
      f.grant("kitshn", "kim", { id: "sees", level: "view" });
      f.changed();
      const send = (level: string, passkey: boolean) =>
        f.onPage("kim", null, "/op/" + name, calls(level)[name], { passkey });
      const tooMuch = { ok: false, error: { message: expect.stringContaining("more access than you have") } };
      expect(await send("control", false)).toMatchObject(tooMuch);
      expect(await send("control", true)).toMatchObject(tooMuch);
      // What they hold still asks for the passkey, and works with it.
      expect(await send("view", false)).toMatchObject({ ok: false, error: { code: "passkey" } });
      expect(await send("view", true)).toMatchObject({ ok: true });
    });
  for (const [what, more] of [
    ["one person", { asks: "owner" }],
    ["several people", { requirements: [approval("owner")] }],
  ] as const)
    for (const name of Object.keys(calls("view")))
      scenario(`${name}: whoever may ask ${what} for more still asks, without a passkey`, async (f) => {
        f.unshare();
        f.grant("kitshn", "kim", { id: "kims", level: "control", ops, needsPasskey: true });
        f.grant("kitshn", "kim", { id: "sees", level: "view" });
        const whole = { id: "whole", level: "control", who: "kim", targetId: "kitshn", targetKind: "room" };
        if ("asks" in more) f.grant("kitshn", "kim", { ...whole, ...more });
        else f.shareAll([{ ...whole, ...more }]);
        f.changed();
        expect(await f.onPage("kim", null, "/op/" + name, calls("control")[name])).toMatchObject({
          ok: false,
          askId: expect.any(String),
        });
      });
  scenario("somebody without a right to share reads only that", async (f) => {
    f.unshare();
    f.grant("garden", "kim", { id: "sees", level: "view" });
    f.changed();
    const { error } = await f.onPage("kim", null, "/op/wire.set", calls("control")["wire.set"]);
    expect(error?.message).not.toContain("more access than you have");
  });
});
