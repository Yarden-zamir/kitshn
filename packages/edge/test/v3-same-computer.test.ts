// People approve a command, and all that opens for an hour, for the computer that the machine is, although the page says only its
// name. After a new join code nobody knows whether it is the same computer.
import { describe, expect, it, vi } from "vitest";
import { canonicalJson } from "@kitshn/core/client";
import { TERMINALS, lastsAnHour, type MemberId } from "@kitshn/core";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { getCard, putCard, putJob, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { type Fixture, REPO, TWO, both, machineOf, scenario } from "./two-approvals.ts";

const SAYS = "box was connected again since. Send it again.";
const LS = { cardId: "box", argv: ["ls"], detach: true };
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
const starts = () => vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
/** Somebody connects this machine again, with a new join code: the same computer or another one. */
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
      "The machine of tool was connected again since. Send it again.",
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

describe("what opens for an hour", () => {
  // Only a person opens a port for an address.
  const DOOR = "ports.open_door";
  const plugin = (name: string, capability: object, ...ops: string[]) => ({
    plugin: name,
    version: "3.0.0",
    external: false,
    capability,
    ops: ops.map((op) => ({ name: op, mode: "call", level: op === DOOR ? "use" : "control" })),
  });
  const PLUGINS = [
    plugin("ports", { workload: ["port"] }, DOOR),
    plugin("ssh-agent", { targets: ["place"] }, "ssh-agent.identities", "ssh-agent.sign"),
    plugin("localhost", { workload: ["local-port"] }, "localhost.share"),
  ];
  const app = (f: Fixture, id: string, workload: object) =>
    putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
  const world = (f: Fixture, who: string) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    f.sites.keys = [{ keyBlob: "a2V5", comment: "dana", fingerprint: "SHA256:" + "A".repeat(43) }];
    f.sites.plugins = PLUGINS as never;
    f.sites.protocol = V3_PROTOCOL;
    f.restart();
    setUp(f, who);
    app(f, "db", { driver: "port", hostname: "db.example.com", port: 5432, protocol: "tcp" });
    app(f, "dev", { driver: "local-port", hostname: "dev.example.com" });
    putJob(f.sql, {
      id: "import",
      placeId: "box",
      cardId: "tool",
      kind: "exec.run",
      caller: "kim",
      state: "running",
      progress: {},
      summary: "npm run import",
      createdAt: Date.now(),
      endedAt: null,
    });
    f.changed();
  };
  /** Each operation of `lastsAnHour`. A look opens with the first read. */
  const OPENS: Readonly<Record<string, object>> = {
    "card.look": { cardId: "tool" },
    "exec.ssh": { cardId: "box", sshPublicKey: KEY },
    "exec.forward": { cardId: "box", port: 5432 },
    "ports.connect": { cardId: "db" },
    "jobs.attach": { cardId: "tool", jobId: "import" },
    [DOOR]: { cardId: "db", ip: "203.0.113.7" },
    "localhost.share": { cardId: "dev", hostname: "dev.example.com", port: 5173 },
    "exec.ssh_key": { cardId: "box", purpose: "ssh-auth" },
  };
  it("is all that has a test here", () => {
    expect(Object.keys(OPENS).toSorted()).toEqual(["card.look", ...TERMINALS].toSorted());
    for (const op of Object.keys(OPENS)) expect(lastsAnHour(op), op).toBe(true);
  });
  for (const [op, input] of Object.entries(OPENS))
    scenario(`${op}: on the computer that people approved, and on no other`, async (f) => {
      const who = op === DOOR ? "kim" : "bot";
      world(f, who);
      const key = ["exec.ssh", "exec.forward", "ports.connect", "jobs.attach"].includes(op)
        ? { key: f.thumbprint }
        : {};
      const open = () => f.op(who, op === "card.look" ? "jobs.list" : op, { ...input, ...key });
      // Before it opened.
      const first = await open();
      expect(first, JSON.stringify(first)).toMatchObject({ ok: false, askId: expect.any(String) });
      await both(f, first.askId);
      replace(f);
      const second = await open();
      expect(second, JSON.stringify(second)).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(second.askId).not.toBe(first.askId);
      const why =
        Object(input).cardId === "box"
          ? SAYS
          : `The machine of ${Object(input).cardId} was connected again since. Send it again.`;
      expect(await f.view("owner", first.askId!)).toMatchObject({ state: "stale", why });
      await both(f, second.askId);
      for (let times = 0; times < 2; times++) {
        const opened = await open();
        expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
      }
      expect(f.sessionHolds(second.askId!, Date.now())).toBe(true);
      // Within its hour.
      machineOf(f, "third.access");
      expect(f.sessionHolds(second.askId!, Date.now())).toBe(false);
      const third = await open();
      expect(third, JSON.stringify(third)).toMatchObject({ ok: false, askId: expect.any(String) });
      expect([first.askId, second.askId]).not.toContain(third.askId);
    });
});

describe("the reason on the page stays", () => {
  const ends: Record<string, (f: Fixture) => unknown> = {
    "a Pause": async (f) => {
      await f.op("owner", "pause.set", { paused: true });
      await f.op("owner", "pause.set", { paused: false });
    },
    "a lost approver": (f) => {
      f.sql.exec("DELETE FROM wires WHERE id IN ('jo','kitshn-jo')");
      f.changed();
    },
    "a new join code": replace,
  };
  for (const [what, end] of Object.entries(ends))
    scenario(`when ${what} ended the request, and the machine is connected again later`, async (f) => {
      setUp(f, "bot");
      const { askId } = await sendAs(f, "bot");
      await f.approve("owner", askId);
      await end(f);
      const page = async () => {
        const { state, ran, why, endedByPause } = (await f.view("owner", askId!))!;
        return { state, ran, why, endedByPause };
      };
      const before = await page();
      expect(before).toMatchObject({
        state: "stale",
        ...(what === "a Pause" ? { endedByPause: true } : {}),
        why: what === "a new join code" ? SAYS : undefined,
      });
      f.advance(60_000);
      putCard(f.sql, { ...getCard(f.sql, "box")!, name: "Attic" });
      machineOf(f, "third.access");
      f.changed();
      expect(await page()).toEqual(before);
    });
  scenario("for one person, also after the same call asked again", async (f) => {
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    machineOf(f);
    f.grant("garden", "kim", { id: "kims", asks: "jo" });
    f.changed();
    const { askId } = await sendAs(f, "kim");
    const page = async () => (await f.page("jo", askId!)).json<{ state: string; why: string | null }>();
    replace(f);
    expect(await page()).toMatchObject({ state: "expired", why: SAYS });
    expect((await sendAs(f, "kim")).askId).not.toBe(askId);
    f.sql.exec("DELETE FROM wires WHERE id='kims'");
    f.changed();
    expect(await page()).toMatchObject({ state: "expired", why: SAYS });
    // One that ended for another reason does not get this one.
    f.grant("garden", "kim", { id: "kims", asks: "jo" });
    f.changed();
    const next = await sendAs(f, "kim", { ...LS, argv: ["pwd"] });
    f.sql.exec("DELETE FROM wires WHERE id='kims'");
    machineOf(f, "third.access");
    f.changed();
    expect(await (await f.page("jo", next.askId!)).json()).toMatchObject({ state: "expired", why: null });
  });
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
    const why = "box was connected again since. Press the button again.";
    const page = several
      ? await f.view("jo", progress.askId)
      : await (await f.page("jo", progress.askId)).json();
    expect(page).toMatchObject({ why });
  });
