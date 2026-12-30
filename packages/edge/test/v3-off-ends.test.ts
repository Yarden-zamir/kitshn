// Turning combined approvals off ends what people approved together, for good. It names that first, and nothing of it
// comes back when somebody turns them on again.
import { noRequest } from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { addMemberEdge, getMeta, putCard, putMember, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { pruneAsks } from "../src/v3/kernel/ask-prune.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import {
  type Answer,
  type Fixture,
  HOUR,
  TWO,
  both,
  machineOf,
  origin,
  REPO,
  scenario,
} from "./two-approvals.ts";

const KEY = "identity-switch";
/** What an owner reads before they turn it off. */
const confirm = async (f: Fixture) =>
  (
    await (
      await f.post("owner", "/op/identity.status", "{}", { origin })
    ).json<{ data: { offConfirm: string | null } }>()
  ).data.offConfirm ?? undefined;
const turnOff = async (f: Fixture, headers: Record<string, string>) =>
  (
    await f.post(
      "owner",
      "/op/identity.set",
      JSON.stringify({ enabled: false, confirm: await confirm(f) }),
      headers,
    )
  ).json<Answer>();
const off = async (f: Fixture) => {
  expect(await turnOff(f, { origin })).toMatchObject({ ok: true });
  expect(JSON.parse(getMeta(f.sql, KEY)!)).toMatchObject({ state: "off" });
  f.flags.enabled = false;
  f.changed();
  await f.settle();
};
const on = async (f: Fixture) => {
  putMeta(f.sql, KEY, JSON.stringify({ state: "on", since: Date.now() }));
  f.flags.enabled = true;
  f.changed();
  await f.settle();
};
const rename = (f: Fixture, name = "Diary") => f.op("bot", "card.set_data", { cardId: "app", name });
const shared = (f: Fixture) => {
  f.share(TWO);
  f.changed();
};
const OVER = "Somebody turned combined approvals off";

describe("off", () => {
  scenario("ends an open request, says so to whoever asked or was asked, and to nobody else", async (f) => {
    shared(f);
    f.grant("garden", "kim", { level: "view" });
    f.changed();
    const { askId } = await rename(f);
    await f.approve("owner", askId);
    await off(f);
    for (const who of ["bot", "jo"]) {
      const read = await f.op(who, "ask.read", { askId });
      expect(read.error?.message, who).toContain(OVER);
    }
    expect((await f.op("bot", "ask.cancel", { askId })).error?.message).toContain(OVER);
    expect((await f.op("kim", "ask.read", { askId })).error?.message).toBe(
      `No Ask ${askId}. ${noRequest(90)}`,
    );
    await on(f);
    expect(f.requests()).toEqual(["stale"]);
    expect(JSON.stringify(await f.view("jo", askId!))).toContain(OVER);
    const again = await rename(f);
    expect(again.askId).toEqual(expect.any(String));
    expect(again.askId).not.toBe(askId);
  });
  scenario("keeps its requests for 90 days, as while it is on", async (f) => {
    shared(f);
    const { askId } = await rename(f);
    await off(f);
    const left = () =>
      ["request_parents", "request_rows", "request_history", "request_audiences"].map(
        (table) => f.sql.exec(`SELECT 1 FROM ${table}`).toArray().length > 0,
      );
    const all = left();
    expect(all).toContain(true);
    expect(pruneAsks(f.sql, Date.now() + 89 * 24 * HOUR)).toBe(false);
    expect(left()).toEqual(all);
    expect((await f.op("bot", "ask.read", { askId })).error?.message).toContain(OVER);
    pruneAsks(f.sql, Date.now() + 91 * 24 * HOUR);
    expect(left()).toEqual([false, false, false, false]);
    expect((await f.op("bot", "ask.read", { askId })).error?.message).toContain(noRequest(90));
  });
  scenario("ends one that everybody approved and that nobody used yet", async (f) => {
    shared(f);
    const { askId } = await rename(f);
    await both(f, askId);
    await off(f);
    await on(f);
    const again = await rename(f);
    expect(again).toMatchObject({ ok: false });
    expect(again.askId).not.toBe(askId);
  });
  scenario("ends an unused code that rests on approvals, and no other", async (f) => {
    const codes = () => f.sql.exec("SELECT 1 FROM plugin_kv WHERE plugin_kind='join'").toArray().length;
    f.shareAll([{ id: "share", targetKind: "room", targetId: "garden", who: "bot", requirements: TWO }]);
    f.changed();
    const join = () => f.op("bot", "machine.join", { name: "Attic", roomId: "garden" });
    await both(f, (await join()).askId);
    expect(await join()).toMatchObject({ ok: true });
    await f.op("owner", "machine.join", { name: "Cellar", roomId: "garden" });
    expect(codes()).toBe(2);
    await off(f);
    expect(codes()).toBe(1);
  });
  scenario("ends an Action that runs by itself on approvals, also after it is on again", async (f) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    const service = { workload: { driver: "service" } } as never;
    putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities: service }));
    const capability = { workload: ["service"] };
    f.sites.plugins = [
      { plugin: "service", version: "3.0.0", external: false, capability, ops: [] },
    ] as never;
    f.restart();
    f.changed();
    const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
    const run = ["restic", "backup"];
    const backup = { title: "Nightly backup", level: "control", run, schedule: "0 3 * * *" };
    const set = () => f.op("bot", "actions.configure", { cardId: "nas", actions: { backup } });
    await both(f, (await set()).askId);
    expect(await set()).toMatchObject({ ok: true });
    await off(f);
    await on(f);
    f.advance(24 * HOUR);
    await f.ticks();
    expect(start).not.toHaveBeenCalled();
    const why = "SELECT json_extract(projection,'$.standsUntil.why') AS why FROM request_operation_refs";
    expect(f.sql.exec(why).toArray()).toEqual([{ why: "off" }]);
  });
  scenario("leaves a request to one person from before, and its answer counts", async (f) => {
    await off(f);
    f.unshare();
    f.grant("garden", "bot", { id: "one", asks: "jo" });
    f.changed();
    const { askId } = await rename(f);
    expect(askId).toEqual(expect.any(String));
    await on(f);
    await off(f);
    expect(await f.op("bot", "ask.read", { askId })).toMatchObject({ ok: true, data: { state: "pending" } });
  });
  scenario(
    "says to everybody what ends before it does, and takes the confirmation from anywhere",
    async (f) => {
      shared(f);
      await rename(f);
      f.grant("kitshn", "bot", { id: "bots" });
      f.changed();
      const calls = [
        (input: object) => f.op("bot", "identity.set", input),
        async (input: object, headers = {}) =>
          (await f.post("owner", "/op/identity.set", JSON.stringify(input), headers)).json<Answer>(),
      ];
      for (const call of calls) {
        const { error } = await call({ enabled: false });
        expect(error?.message).toContain("Nothing changed. Read what turning it off ends:");
        expect(error?.message).toContain(`"confirm":"${await confirm(f)}"`);
        expect(JSON.parse(getMeta(f.sql, KEY)!)).toMatchObject({ state: "on" });
      }
      expect(f.requests()).toEqual([null]);
      // From a terminal, where nobody sends an origin.
      expect(await calls[1]!({ enabled: false, confirm: await confirm(f) })).toMatchObject({ ok: true });
    },
  );
  scenario("works during a Pause", async (f) => {
    shared(f);
    await rename(f);
    f.pause(true);
    await off(f);
    expect(f.requests()).toEqual(["stale"]);
  });
  scenario("says before what ends, and names the shares", async (f) => {
    shared(f);
    const { data } = await f.op("owner", "identity.status", {});
    expect(data.offEnds[0]).toMatch(/^These shares give no access until this is on again: .+ in .+\.$/);
    expect(data.offEnds.join(" ")).toContain("Every open request ends");
    await off(f);
    expect((await f.op("owner", "identity.status", {})).data).toMatchObject({
      offEnds: [],
      suspendedWires: 1,
    });
  });
  scenario(
    "a request that ran or was denied before keeps its end, and nobody hears to send it again",
    async (f) => {
      shared(f);
      const ran = await rename(f);
      await both(f, ran.askId);
      expect(await rename(f)).toMatchObject({ ok: true });
      const denied = await rename(f, "Other");
      await f.op("jo", "ask.answer", { askId: denied.askId, answer: "deny" });
      const open = await rename(f, "Third");
      await off(f);
      const read = async ({ askId }: Answer) => (await f.op("bot", "ask.read", { askId })).error?.message;
      expect(await read(ran)).toBe("This request already ran.");
      expect(await read(denied)).toBe("Somebody denied this request.");
      expect(await read(open)).toContain(OVER);
    },
  );
  for (const [what, end] of [
    ["off and on", async (f: Fixture) => off(f).then(() => on(f))],
    [
      "a Pause",
      async (f: Fixture) => {
        for (const paused of [true, false]) await f.op("owner", "pause.set", { paused });
      },
    ],
  ] as const)
    scenario(`a stored value is asked for again after ${what}`, async (f) => {
      shared(f);
      await f.op("owner", "secrets.set", { cardId: "api", key: "TOKEN", value: "v1", preview: false });
      const read = () => f.op("bot", "secrets.read", { cardId: "api", key: "TOKEN" });
      const { askId } = await read();
      await both(f, askId);
      expect(await read()).toMatchObject({ ok: true });
      expect(await read()).toMatchObject({ ok: true });
      await end(f);
      const again = await read();
      expect(again.ok).toBe(false);
      expect(again.askId).not.toBe(askId);
    });
  scenario("the list shows no address to somebody who may not read it", async (f) => {
    shared(f);
    f.grant("kitshn", "jo", { id: "sees", level: "view" });
    f.changed();
    // `f.post` throws where an address shows.
    const { data } = await f.op("jo", "identity.status", {});
    expect(data.offEnds[0]).toContain("bot in Garden");
  });
  scenario("the list does not say that a request from before ends", async (f) => {
    f.unshare();
    f.grant("garden", "bot", { id: "one", asks: "jo" });
    f.flags.enabled = false;
    f.changed();
    const { askId } = await rename(f);
    await on(f);
    const { data } = await f.op("owner", "identity.status", {});
    expect(data.offEnds).not.toContain("Every open request ends. Whoever asked can ask again.");
    await off(f);
    expect((await f.op("bot", "ask.read", { askId })).data.state).toBe("pending");
  });
  scenario("stops a deploy that runs on several approvals, until it is on again", async (f) => {
    f.share(TWO);
    f.changed();
    await f.approved();
    const { revision } = (await f.deploy()).data;
    await off(f);
    expect((await f.activate(revision)).ok).toBe(false);
    expect(f.live()).not.toBe(revision);
    await on(f);
    await f.upload(revision);
    expect(await f.activate(revision)).toMatchObject({ ok: true });
  });
});

describe("the installer turns it off, for an owner whose map does not open", () => {
  const state = (f: Fixture) => JSON.parse(getMeta(f.sql, KEY)!).state;
  const installs = async (f: Fixture, value: string) => {
    f.restart({ KITSHN_APPROVALS_OFF: value });
    await f.settle();
  };
  const history = (f: Fixture) =>
    f.sql.exec("SELECT member, summary FROM changes WHERE summary LIKE '%combined approvals%'").toArray();
  scenario("at the next start, once for each value, with the same end for everything", async (f) => {
    shared(f);
    const { askId } = await rename(f);
    await both(f, askId);
    await installs(f, "first");
    expect(state(f)).toBe("off");
    expect(f.requests()).toEqual(["stale"]);
    expect(history(f)).toEqual([
      { member: "installer", summary: "Turned off combined approvals and trusted devices" },
    ]);
    // The value stays on the Worker, and an owner turns it on again.
    await on(f);
    await installs(f, "first");
    expect(state(f)).toBe("on");
    await installs(f, "second");
    expect(state(f)).toBe("off");
  });
  scenario("not without a value, and also during a Pause", async (f) => {
    f.restart();
    await f.settle();
    expect(state(f)).toBe("on");
    f.pause(true);
    await installs(f, "first");
    expect(state(f)).toBe("off");
  });
  scenario(
    "a write that fails does not keep kitshn from starting, and the next start tries again",
    async (f) => {
      f.sql.exec(
        "CREATE TRIGGER full BEFORE UPDATE ON meta WHEN NEW.key='identity-switch' BEGIN SELECT RAISE(ABORT, 'full'); END",
      );
      await installs(f, "first");
      expect(state(f)).toBe("on");
      f.sql.exec("DROP TRIGGER full");
      await installs(f, "first");
      expect(state(f)).toBe("off");
    },
  );
});

/** What somebody has open at the moment when combined approvals come on. */
describe("from before the start", () => {
  const before = async (f: Fixture) => {
    await off(f);
    f.unshare();
    f.grant("garden", "bot", { id: "one", asks: "jo" });
    f.changed();
  };
  const yes = (f: Fixture, askId: string | undefined) =>
    f.op("jo", "ask.answer", {
      askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
  scenario("a request to one person waits, takes its answer and runs once", async (f) => {
    await before(f);
    const { askId } = await rename(f);
    await on(f);
    expect((await rename(f)).askId).toBe(askId);
    expect(await yes(f, askId)).toMatchObject({ ok: true });
    expect(await rename(f)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual([]);
    // The next one is a new request.
    expect(await rename(f, "Other")).toMatchObject({ ok: false, askId: expect.any(String) });
  });
  scenario("an approval that nobody used yet counts", async (f) => {
    await before(f);
    const { askId } = await rename(f);
    expect(await yes(f, askId)).toMatchObject({ ok: true });
    await on(f);
    expect(await rename(f)).toMatchObject({ ok: true });
  });
  scenario("a deploy that started goes live", async (f) => {
    await before(f);
    const { askId } = await f.deploy();
    expect(await yes(f, askId)).toMatchObject({ ok: true });
    const { revision } = (await f.deploy()).data;
    await on(f);
    await f.upload(revision);
    expect(await f.activate(revision)).toMatchObject({ ok: true });
    expect(f.live()).toBe(revision);
  });
});

describe("a new service of a repository, asked for before the start", () => {
  for (const [what, approved] of [
    ["still open", false],
    ["approved and not used yet", true],
  ] as const)
    scenario(`${what}: it asks once more, and then its deploys need nobody`, async (f) => {
      f.unshare();
      putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
      machineOf(f);
      addMemberEdge(f.sql, "label:deploy", "studio");
      f.awake.add("box");
      vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
      const capability = { workload: ["service"] };
      const ops = [{ name: "service.publish", mode: "session", level: "control" }];
      f.sites.plugins = [{ plugin: "service", version: "3.0.0", external: false, capability, ops }] as never;
      f.restart();
      f.changed();
      await off(f);
      const run = { ...REPO, oidcRunId: "1", oidcRunAttempt: "1", oidcEvent: "push" };
      const app = () => f.as(run, "deploy.ensure_card", { key: "app", driver: "service", hostnames: [] });
      const before = await app();
      const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      if (approved) await f.op("owner", "ask.answer", { askId: before.askId, ...yes });
      f.advance(1000);
      await on(f);
      const { askId } = await app();
      expect(askId).not.toBe(before.askId);
      await f.approve("owner", askId);
      const made = await app();
      expect(made).toMatchObject({ ok: true });
      const files = { count: 1, digest: "a".repeat(64) };
      const version = {
        cardId: made.data.cardId,
        key: f.thumbprint,
        command: ["./run"],
        files,
        envNames: [],
      };
      expect(await f.as(run, "service.publish", version)).toMatchObject({ ok: true });
    });
});
