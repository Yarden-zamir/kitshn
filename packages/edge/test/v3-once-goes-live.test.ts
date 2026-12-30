// "Approve once" for a new app of each kind, the whole way: the app is made, one deploy of it goes live, and another
// version asks again.
import { describe, expect } from "vitest";
import { addMemberEdge, getCard, putMember } from "../src/v3/db/store.ts";
import { type Fixture, machineOf, scenario } from "./two-approvals.ts";

const HOST = "new.example.com";
const start = (f: Fixture) => {
  f.unshare();
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  machineOf(f);
  addMemberEdge(f.sql, "label:deploy", "studio");
  f.awake.add("box");
  f.grant("garden", "bot", { id: "asks", asks: "owner" });
  f.grant("zone-example_com", "bot", { id: "zone", targetKind: "card", level: "use" });
  f.changed();
};
const make = (f: Fixture, driver: string) =>
  f.op("bot", "deploy.ensure_card", {
    cardId: "new",
    key: "new",
    driver,
    hostnames: [HOST],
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
  start(f);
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
  const ends = (f: Fixture, jobId: string, code: number) => {
    f.report(jobId, { kind: "exit", code, signal: null });
    return f.done();
  };
  const jobs = (f: Fixture) => f.sql.exec("SELECT 1 FROM jobs WHERE card_id='new'").toArray().length;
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
});
