// "Approve once" for a new app of each kind, the whole way: the app is made, one deploy of it goes live, and another
// version asks again.
import { describe, expect, vi } from "vitest";
import type { CardId, MemberId } from "@kitshn/core";
import { addMemberEdge, getCard, putMember, putWire } from "../src/v3/db/store.ts";
import { startNeed } from "../src/v3/kernel/app-rights.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { type Answer, type Fixture, REPO, approval, machineOf, scenario } from "./two-approvals.ts";

const HOST = "new.example.com";
const start = (f: Fixture, kind: string) => {
  f.unshare();
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  machineOf(f);
  addMemberEdge(f.sql, "label:deploy", "studio");
  f.awake.add("box");
  f.grant("garden", "bot", { id: "asks", asks: "owner" });
  f.grant("zone-example_com", "bot", { id: "zone", targetKind: "card", level: "use" });
  if (kind === "service") {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [{ name: "service.publish", mode: "session", level: "control" }],
      },
    ];
    f.restart();
  }
  f.changed();
};
const make = (f: Fixture, driver: string) =>
  f.op("bot", "deploy.ensure_card", {
    cardId: "new",
    key: "new",
    driver,
    hostnames: driver === "service" ? [] : [HOST],
    suggest: { room: "Garden" },
  });
const asked = (f: Fixture) => f.requests().length;
/** A machine says that this deploy works, and then that it is live. */
const lives = async (f: Fixture, data: any, deploy?: object) => {
  expect(await f.opens(data)).toMatchObject({ ok: true });
  f.report(data.jobId, { kind: "start" });
  f.report(data.jobId, { kind: "exit", code: 0, signal: null, ...(deploy ? { deploy } : {}) });
  await f.done();
};
const begin = async (f: Fixture, kind: string) => {
  start(f, kind);
  const { askId } = await make(f, kind);
  await f.approveOnce("owner", askId!);
  const made = await make(f, kind);
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true, data: { cardId: "new", created: true } });
};

describe("once", () => {
  scenario("a Site", async (f) => {
    await begin(f, "site");
    const release = (text: string) =>
      f.releaseOf("new", { key: "new", hostnames: [HOST] }, { "index.html": text });
    const [one, two] = [release("one"), release("two")];
    const { revision } = (await one.deploy()).data;
    const other = (await two.deploy()).data.revision;
    await one.upload(revision);
    await two.upload(other);
    expect(await one.activate(revision)).toMatchObject({ ok: true });
    one.route();
    expect(await one.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect((await two.activate(other)).ok).toBe(false);
    expect(asked(f)).toBe(1);
    expect((await release("three").deploy()).askId).toEqual(expect.any(String));
    // Its last steps have a quarter of an hour.
    f.advance(16 * 60_000);
    expect((await one.activate(revision)).ok).toBe(false);
  });
  scenario("a Worker", async (f) => {
    await begin(f, "cf-worker");
    const send = (module: string) =>
      f.op("bot", "cf-app.deploy", { cardId: "new", module, hostnames: [HOST] });
    expect(await send("export default 1")).toMatchObject({ ok: true });
    await f.done();
    expect(asked(f)).toBe(1);
    expect((await send("export default 2")).askId).toEqual(expect.any(String));
  });
  scenario("a Compose app", async (f) => {
    await begin(f, "compose");
    const actions = { hello: { title: "Hello", level: "use", run: ["echo", "hi"], service: "web" } };
    const send = (digest: string) => f.deployApp(digest, {}, { cardId: "new", hostnames: [HOST], actions });
    const first = await send("a");
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    // A build that fails uses nothing up.
    expect(await f.opens(first.data)).toMatchObject({ ok: true });
    f.report(first.data.jobId, { kind: "start" });
    f.report(first.data.jobId, { kind: "exit", code: 1, signal: null });
    await f.done();
    const second = await send("a");
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true, data: { leftOut: "once" } });
    const deploy = { releaseTag: "r-1", previousReleaseTag: null, commit: null, imageDigest: null };
    await lives(f, second.data, { ...deploy, strategy: "recreate", slot: null, retainedReleases: ["r-1"] });
    // The command line reads how that went.
    expect(
      JSON.stringify(await f.op("bot", "jobs.get", { cardId: "new", jobId: second.data.jobId })),
    ).toContain("succeeded");
    expect(asked(f)).toBe(1);
    expect(getCard(f.sql, "new")!.capabilities.actions).toBeUndefined();
    expect((await send("b")).askId).toEqual(expect.any(String));
  });
  scenario("a service", async (f) => {
    await begin(f, "service");
    const send = (digest: string) =>
      f.op("bot", "service.publish", {
        cardId: "new",
        key: f.thumbprint,
        command: ["./run"],
        files: { count: 2, digest: digest.repeat(64) },
        envNames: [],
        actions: { hello: { title: "Hello", level: "use", run: ["echo", "hi"] } },
      });
    const first = await send("a");
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true, data: { leftOut: "once" } });
    await lives(f, first.data);
    expect(
      JSON.stringify(await f.op("bot", "jobs.get", { cardId: "new", jobId: first.data.jobId })),
    ).toContain("succeeded");
    expect(asked(f)).toBe(1);
    expect(getCard(f.sql, "new")!.capabilities.actions).toBeUndefined();
    expect((await send("b")).ok).toBe(false);
    expect(f.sql.exec("SELECT 1 FROM wires WHERE instr(ops,'app.run')>0").toArray()).toEqual([]);
  });
});

describe("a machine that was connected again", () => {
  const run = (id: number) => ({ ...REPO, oidcRunId: String(id) });
  for (const who of ["an agent", "a repository"] as const)
    for (const several of [false, true])
      scenario(
        `${who}, ${several ? "two approvers" : "one approver"}: the next deploy asks once`,
        async (f) => {
          start(f, "service");
          const repo = who === "a repository";
          if (several) {
            f.sql.exec("DELETE FROM wires WHERE id='asks'");
            f.grant("kitshn", "jo", { id: "jo-all" });
            const requirements = [approval("jo"), approval("owner")];
            const to = { who: repo ? "shop" : "bot", requirements };
            f.shareAll([
              { id: "both", targetKind: "room", targetId: "garden", ...to },
              { id: "both2", targetKind: "card", targetId: "box", ...to },
            ] as never);
          }
          f.changed();
          let push = 1;
          const call = (name: string, input: object): Promise<Answer> =>
            repo ? f.as(run(push), name, input) : f.op("bot", name, input);
          const ensure = () =>
            call("deploy.ensure_card", {
              ...(repo ? {} : { cardId: "new" }),
              key: "new",
              driver: "service",
              hostnames: [],
              suggest: { room: "Garden" },
            });
          const yes = async (askId: string | undefined, once = false) => {
            if (several) await f.approve("jo", askId);
            if (once) await f.approveOnce("owner", askId!);
            else await f.approve("owner", askId);
          };
          await yes((await ensure()).askId);
          const made = await ensure();
          expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
          const cardId = made.data.cardId as string;
          const publish = (digest: string, fresh = true) => {
            if (fresh) push += 1;
            return call("service.publish", {
              cardId,
              key: f.thumbprint,
              command: ["./run"],
              files: { count: 2, digest: digest.repeat(64) },
              envNames: [],
            });
          };
          /** `fresh`: another push. Else kitshn started the run that asked again. */
          const goes = async (digest: string, fresh = true) => {
            const done = await publish(digest, fresh);
            expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
            await lives(f, done.data);
          };
          await goes("a");
          const before = asked(f);
          const again = (client: string) => {
            machineOf(f, client);
            f.changed();
            f.restart();
          };
          again("second.access");
          await f.settle();
          const first = await publish("b");
          expect(first.askId, JSON.stringify(first)).toEqual(expect.any(String));
          const page = (await f.view("owner", first.askId!))!;
          const text = page.effects.join("\n");
          expect(text).toContain("The machine box was connected again since somebody approved this.");
          expect(text).toContain(
            "runs on the machine box as the user of kitshn, and can do what that user can.",
          );
          expect(
            text.includes("Everyone who can push to main of acme/shop can change what runs there."),
          ).toBe(repo);
          expect(text.includes("without asking any of you")).toBe(several);
          await yes(first.askId);
          await goes("b", false);
          await goes("c");
          expect(asked(f)).toBe(before + 1);
          // Once: this deploy goes, and the next one asks.
          again("third.access");
          await yes((await publish("d")).askId, true);
          await goes("d", false);
          const next = await publish("e");
          expect(next.askId, JSON.stringify(next)).toEqual(expect.any(String));
          // A no holds for the next push of the repository.
          await f.op("owner", "ask.answer", { askId: next.askId, answer: "deny" });
          if (repo)
            expect((await publish("e")).error?.message).toContain("somebody who may decide said no to this");
          // Whoever lost the app asks nobody.
          f.sql.exec("DELETE FROM wires WHERE id=?", `w:${cardId}:deploy:${repo ? "shop" : "bot"}`);
          f.sql.exec("DELETE FROM wires WHERE id LIKE 'both%' OR id='asks'");
          f.changed();
          expect((await publish("f")).askId).toBeUndefined();
        },
      );
});

describe("around the right of a service on its machine", () => {
  const ensure = (f: Fixture, id: string) =>
    f.op("bot", "deploy.ensure_card", {
      cardId: id,
      key: id,
      driver: "service",
      hostnames: [],
      suggest: { room: "Garden" },
    });
  const publish = (f: Fixture, id: string, more: object = {}) =>
    f.op("bot", "service.publish", {
      cardId: id,
      key: f.thumbprint,
      command: ["./run"],
      files: { count: 2, digest: "a".repeat(64) },
      envNames: [],
      ...more,
    });
  const good = async (f: Fixture, id: string) => {
    await f.approve("owner", (await ensure(f, id)).askId);
    expect(await ensure(f, id)).toMatchObject({ ok: true });
  };
  const again = async (f: Fixture) => {
    machineOf(f, "second.access");
    f.changed();
    f.restart();
    await f.settle();
  };
  const share = (f: Fixture, id: string, targetId: string, ops: string[] | null = null) => {
    const plain = { asks: null, needsPasskey: false, endsAt: null };
    putWire(f.sql, { id, targetKind: "card", targetId, who: "bot", level: "control", ops, ...plain });
    f.changed();
  };
  scenario("two services on a machine that was connected again wait side by side", async (f) => {
    start(f, "service");
    await good(f, "one");
    await good(f, "two");
    await again(f);
    const first = await publish(f, "one");
    const second = await publish(f, "two");
    expect((await publish(f, "one")).askId).toBe(first.askId);
    expect((await publish(f, "two")).askId).toBe(second.askId);
    await f.approve("owner", first.askId);
    expect(await publish(f, "one")).toMatchObject({ ok: true });
    // The caller has another share on this machine now, so the second one asks once more, and then it goes too.
    const { askId } = await publish(f, "two");
    await f.approve("owner", askId);
    expect(await publish(f, "two")).toMatchObject({ ok: true });
    expect(await publish(f, "one")).toMatchObject({ ok: true });
  });
  scenario("a share for app.* starts nothing on a machine", async (f) => {
    start(f, "service");
    share(f, "deploys", "box", ["app.*"]);
    share(f, "own", "tool");
    const need = startNeed(
      loadGraph(f.sql),
      "bot" as MemberId,
      "box" as CardId,
      "tool" as CardId,
      Date.now(),
    );
    expect(need.op).toBe("exec.run");
  });
  scenario("an owner who makes something else of that share ends the question too", async (f) => {
    start(f, "service");
    await good(f, "one");
    await again(f);
    f.sql.exec("DELETE FROM wires WHERE id='asks'");
    expect((await publish(f, "one")).askId).toEqual(expect.any(String));
    share(f, "w:box:app.run.one", "box", ["jobs.list"]);
    expect((await publish(f, "one")).askId).toBeUndefined();
  });
  scenario("buttons come along once an owner shares the app, also within the time of once", async (f) => {
    await begin(f, "service");
    await lives(f, (await publish(f, "new")).data);
    share(f, "own", "new");
    share(f, "machine", "box");
    const actions = { hello: { title: "Hello", level: "use", run: ["echo", "hi"] } };
    const { data } = await publish(f, "new", { actions });
    expect(data).toMatchObject({ bringsActions: true });
    expect(data.leftOut).toBeUndefined();
  });
});

describe("two versions at the same moment, on one yes for once: one goes live", () => {
  scenario("a Worker", async (f) => {
    await begin(f, "cf-worker");
    const send = (n: number) =>
      f.op("bot", "cf-app.deploy", { cardId: "new", module: `export default ${n}`, hostnames: [HOST] });
    const sent = await Promise.all([send(1), send(2)]);
    await f.done();
    expect(sent.filter(({ ok }) => ok)).toHaveLength(1);
    expect(f.workers.uploads).toHaveLength(1);
    // The other one asks, as any later version does.
    expect(sent.find(({ ok }) => !ok)!.askId).toEqual(expect.any(String));
  });
  scenario("a Compose app", async (f) => {
    await begin(f, "compose");
    const send = (digest: string) => f.deployApp(digest, {}, { cardId: "new", hostnames: [HOST] });
    const [first, second] = await Promise.all([send("a"), send("b")]);
    // The newer one takes the place of the older one, whose Session opens no more.
    expect((await f.opens(first.data)).ok).toBe(false);
    const deploy = { releaseTag: "r-1", previousReleaseTag: null, commit: null, imageDigest: null };
    await lives(f, second.data, { ...deploy, strategy: "recreate", slot: null, retainedReleases: ["r-1"] });
    expect(asked(f)).toBe(1);
    expect((await send("a")).askId).toEqual(expect.any(String));
  });
  scenario("a Site", async (f) => {
    await begin(f, "site");
    const all = ["one", "two"].map((text) =>
      f.releaseOf("new", { key: "new", hostnames: [HOST] }, { "index.html": text }),
    );
    const made = (await Promise.all(all.map((each) => each.deploy()))).map(({ data }) => data.revision);
    await Promise.all(all.map((each, n) => each.upload(made[n])));
    const live = await Promise.all(all.map((each, n) => each.activate(made[n])));
    expect(live.filter(({ ok }) => ok)).toHaveLength(1);
    const won = live.findIndex(({ ok }) => ok);
    all[won]!.route();
    expect((await all[won]!.activate(made[won])).data.state).toBe("confirmed");
    expect((await all[1 - won]!.activate(made[1 - won])).ok).toBe(false);
    expect(asked(f)).toBe(1);
  });
});

describe("a second version while the first works, on one yes for once: it starts nothing", () => {
  const WORKS = "Another deploy of this service works right now, so this one did not start.";
  const ends = (f: Fixture, jobId: string, code: number) => {
    f.report(jobId, { kind: "exit", code, signal: null });
    return f.done();
  };
  const jobs = (f: Fixture) => f.sql.exec("SELECT 1 FROM jobs WHERE card_id='new'").toArray().length;
  const publish = (f: Fixture, digest: string) =>
    f.op("bot", "service.publish", {
      cardId: "new",
      key: f.thumbprint,
      command: ["./run"],
      files: { count: 2, digest: digest.repeat(64) },
      envNames: [],
    });

  scenario("a Compose app", async (f) => {
    await begin(f, "compose");
    const send = (digest: string) => f.deployApp(digest, {}, { cardId: "new", hostnames: [HOST] });
    const first = await send("a");
    expect((await f.opens(first.data)).ok).toBe(true);
    f.report(first.data.jobId, { kind: "start" });
    const before = jobs(f);
    const second = await send("b");
    expect(second.data).toEqual({ running: { since: expect.any(Number) } });
    expect(jobs(f)).toBe(before);
    // It failed, so the yes still counts.
    await ends(f, first.data.jobId, 1);
    expect((await send("b")).data).toMatchObject({ kind: "session" });
    expect(asked(f)).toBe(1);
  });

  for (const [when, starts] of [
    ["its Session opened", false],
    ["its files came", true],
  ] as const)
    scenario(`a service, after ${when}`, async (f) => {
      await begin(f, "service");
      const first = await publish(f, "a");
      expect((await f.opens(first.data)).ok).toBe(true);
      if (starts) f.report(first.data.jobId, { kind: "start" });
      const before = jobs(f);
      const second = await publish(f, "b");
      expect(second.error?.message).toContain(WORKS);
      expect(second.error?.message).toContain(`kitshn jobs stop new ${first.data.jobId}`);
      expect(jobs(f)).toBe(before);
      // It failed, so the yes still counts, and only until one is live.
      await ends(f, first.data.jobId, 1);
      const third = await publish(f, "b");
      expect(third, JSON.stringify(third)).toMatchObject({ ok: true });
      await lives(f, third.data);
      expect(asked(f)).toBe(1);
      expect((await publish(f, "c")).ok).toBe(false);
    });

  scenario("a service, where neither opened its Session: the newer one goes on", async (f) => {
    await begin(f, "service");
    const [first, second] = await Promise.all([publish(f, "a"), publish(f, "b")]);
    expect((await f.opens(first.data)).ok).toBe(false);
    await lives(f, second.data);
    expect((await publish(f, "a")).ok).toBe(false);
  });

  scenario("a service that brings no files", async (f) => {
    await begin(f, "service");
    const [plugin] = f.sites.plugins as { ops: object[] }[];
    plugin!.ops.push({ name: "service.apply", mode: "call", level: "control" });
    f.restart();
    f.changed();
    const apply = (n: string) => f.op("bot", "service.apply", { cardId: "new", command: ["./run", n] });
    const published = await publish(f, "a");
    expect((await f.opens(published.data)).ok).toBe(true);
    expect((await apply("one")).error?.message).toContain(WORKS);
    await ends(f, published.data.jobId, 1);
    const { promise, resolve } = Promise.withResolvers<void>();
    f.sites.wait = promise;
    const first = apply("one");
    await vi.waitFor(() => expect(f.sites.calls).toEqual(["service.apply"]));
    for (const other of [await apply("two"), await publish(f, "b")])
      expect(other.error?.message).toContain(WORKS);
    resolve();
    expect(await first).toMatchObject({ ok: true });
    await f.done();
    expect(f.sites.calls).toEqual(["service.apply"]);
    expect((await apply("two")).ok).toBe(false);
  });

  scenario("a service whose deployer controls it for good starts as before", async (f) => {
    start(f, "service");
    const { askId } = await make(f, "service");
    await f.approve("owner", askId);
    expect(await make(f, "service")).toMatchObject({ ok: true });
    const first = await publish(f, "a");
    expect((await f.opens(first.data)).ok).toBe(true);
    expect(await publish(f, "b")).toMatchObject({ ok: true });
  });
});
