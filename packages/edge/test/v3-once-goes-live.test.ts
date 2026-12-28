// "Approve once" for a new app of each kind, the whole way: the app is made, one deploy of it goes live, and another
// version asks again.
import { describe, expect, vi } from "vitest";
import { addMemberEdge, putMember } from "../src/v3/db/store.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { type Fixture, machineOf, scenario } from "./two-approvals.ts";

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
    const send = (digest: string) => f.deployApp(digest, {}, { cardId: "new", hostnames: [HOST] });
    const first = await send("a");
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    // A build that fails uses nothing up.
    expect(await f.opens(first.data)).toMatchObject({ ok: true });
    f.report(first.data.jobId, { kind: "start" });
    f.report(first.data.jobId, { kind: "exit", code: 1, signal: null });
    await f.done();
    const second = await send("a");
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true });
    const deploy = { releaseTag: "r-1", previousReleaseTag: null, commit: null, imageDigest: null };
    await lives(f, second.data, { ...deploy, strategy: "recreate", slot: null, retainedReleases: ["r-1"] });
    // The command line reads how that went.
    expect(
      JSON.stringify(await f.op("bot", "jobs.get", { cardId: "new", jobId: second.data.jobId })),
    ).toContain("succeeded");
    expect(asked(f)).toBe(1);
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
      });
    const first = await send("a");
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    await lives(f, first.data);
    expect(
      JSON.stringify(await f.op("bot", "jobs.get", { cardId: "new", jobId: first.data.jobId })),
    ).toContain("succeeded");
    expect(asked(f)).toBe(1);
    expect((await send("b")).ok).toBe(false);
    expect(f.sql.exec("SELECT 1 FROM wires WHERE instr(ops,'app.run')>0").toArray()).toEqual([]);
  });
});
