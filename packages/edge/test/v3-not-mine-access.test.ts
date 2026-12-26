// "This wasn't me" and "Manage access" sign a login out. These tests say what that login had started or opened, and what
// becomes of it.
import { deployOperations } from "@kitshn/core";
import { afterEach, describe, expect, vi } from "vitest";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { manifestOf } from "./site.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { currentProjection } from "../src/v3/kernel/external-projection.ts";
import { openLooks } from "../src/v3/kernel/looks.ts";
import { revokedJobs } from "../src/v3/kernel/passes.ts";
import { asks, both, FILES, scenario, TWO, type Answer, type Fixture } from "./two-approvals.ts";

afterEach(() => void vi.restoreAllMocks());

const box = (f: Fixture) => putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
/** kim signs in on another device, later than the first login. */
const elsewhere = (f: Fixture) => {
  f.newLogin("kim");
  f.advance(2000);
};
const disown = async (f: Fixture, requestId: string | undefined) =>
  (await f.identity<{ message: string }>("kim", "disown", { requestId })).message;
/** The Jobs whose Session the machine closes now, or when it connects again. */
const closes = (f: Fixture) =>
  currentProjection(f.sql)!.compileOffline(
    (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).get("box" as never) ?? [],
  );
/** A terminal of kim on a share that asks nobody. */
async function terminal(f: Fixture) {
  const opened = await f.own("kim", "exec.run", { cardId: "box", argv: ["sh"], key: f.thumbprint });
  expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true, data: { kind: "session" } });
  return opened.data as { pass: string; jobId: string };
}
function shed(f: Fixture) {
  putCard(f.sql, card("box", { roomId: "shed", capabilities: { place: {} } }));
  f.grant("shed", "kim");
}

const start = (f: Fixture) =>
  f.own("kim", "deploy.start", {
    cardId: "app",
    key: f.thumbprint,
    hostnames: ["app.example.com"],
    bundle: {
      file: "compose.yaml",
      port: null,
      environment: "production",
      recipeKey: "app",
      dump: null,
      files: { count: 1, digest: "a".repeat(64) },
      envNames: ["TOKEN"],
    },
  });
const deploys: Record<(typeof deployOperations)[number], (f: Fixture) => Promise<Answer>> = {
  "release.deploy": async (f) =>
    f.own("kim", "release.deploy", { cardId: "site", manifest: await manifestOf(FILES, { hostnames: [] }) }),
  "cf-app.deploy": async (f) => f.own("kim", "cf-app.deploy", await f.workerPlan()),
  "deploy.start": start,
  "deploy.ensure_card": (f) =>
    f.own("kim", "deploy.ensure_card", {
      cardId: "web",
      key: "app",
      driver: "site",
      hostnames: [],
      suggest: { room: "Garden" },
    }),
};
for (const [op, deploy] of Object.entries(deploys))
  scenario(`the request of ${op} names the login that sent it, and ends with it`, async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await deploy(f);
    elsewhere(f);
    expect(await f.view("kim", askId!)).toMatchObject({ op, login: { current: false } });
    expect(await disown(f, askId)).toContain("the request is closed");
    expect(f.requests()).toEqual(["cancelled"]);
  });

describe("what a login that somebody signs out had started", () => {
  scenario("a command that waits for its client never starts, also of another request", async (f) => {
    f.share(TWO, { who: "kim" });
    box(f);
    const grants: Answer[] = [];
    const ids: string[] = [];
    for (const argv of [["ls"], ["pwd"]]) {
      const input = { cardId: "box", argv, key: f.thumbprint };
      const { askId } = await f.own("kim", "exec.run", input);
      await both(f, askId);
      grants.push(await f.own("kim", "exec.run", input, { parent: askId! }));
      ids.push(askId!);
    }
    elsewhere(f);
    expect(await f.view("kim", ids[0]!)).toMatchObject({ state: "consumed", ran: "waits" });
    const said = await disown(f, ids[0]);
    expect(said).toContain("What it asked for did not start, and cannot start any more.");
    expect(said).not.toContain("What the request did stays");
    for (const grant of grants) expect(await f.opens(grant.data)).toMatchObject({ ok: false });
    for (const id of ids) expect(await f.view("kim", id)).toMatchObject({ ran: "unused" });
  });

  scenario(
    "a command that runs without a client goes on, and the person reads where to stop it",
    async (f) => {
      const running = new Promise<never>(() => {});
      vi.spyOn(ConnectBridge.prototype, "startJob").mockReturnValue(running);
      f.share(TWO, { who: "kim" });
      box(f);
      const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
      await both(f, askId);
      await expect.poll(async () => (await f.view("kim", askId!))?.ran).toMatch(/^(runs|starts)$/);
      elsewhere(f);
      expect(await disown(f, askId)).toContain(
        "The command still goes on. You can stop it in the Jobs of its card.",
      );
      expect(f.sql.exec("SELECT state FROM jobs WHERE state IN ('queued','running')").toArray()).toHaveLength(
        1,
      );
    },
  );

  scenario("the request that kitshn made anew for the same command ends too", async (f) => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    box(f);
    f.share(TWO, { who: "kim" });
    const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
    f.sites.offline = true;
    await both(f, askId);
    await expect.poll(() => f.view("owner", askId!)).toMatchObject({ state: "ready" });
    // Something changed before the start, so kitshn asks again.
    putCard(f.sql, { ...card("box", { roomId: "garden", capabilities: { place: {} } }), name: "Other name" });
    f.sites.offline = false;
    f.advance(60_000);
    await f.settle();
    await expect.poll(() => f.requests().length).toBe(2);
    elsewhere(f);
    await disown(f, askId);
    f.advance(60_000);
    await f.settle();
    expect(f.requests()).toEqual(["cancelled", "cancelled"]);
    expect(sent).not.toHaveBeenCalled();
  });

  for (const order of ["start first", "press first"])
    for (const wait of [0, 5, 20, 60])
      scenario(`a press while kitshn starts the command (${order}, ${wait} ms)`, async (f) => {
        const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
        const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
        box(f);
        f.share(TWO, { who: "kim" });
        const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
        f.sites.offline = true;
        await both(f, askId);
        await expect.poll(() => f.view("owner", askId!)).toMatchObject({ state: "ready" });
        elsewhere(f);
        f.advance(60_000);
        await f.view("kim", askId!);
        f.sites.offline = false;
        const press = async () => {
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
          return disown(f, askId);
        };
        const work: (() => Promise<unknown>)[] = [() => f.settle(), press];
        if (order === "press first") work.reverse();
        await Promise.all(work.map((each) => each()));
        f.advance(60_000);
        await f.settle();
        expect(f.requests()).toEqual([sent.mock.calls.length ? "consumed" : "cancelled"]);
      });
});

describe("what a login that somebody signs out had open", () => {
  /** Each way to sign the other login out. */
  const ways: Record<string, (f: Fixture, askId: string) => Promise<unknown>> = {
    "This wasn't me": disown,
    "Manage access": async (f) => {
      const { sessions } = await f.identity<{ sessions: { id: string }[] }>("kim", "inbox", {});
      expect(sessions).toHaveLength(1);
      return f.identity("kim", "revoke", { kind: "sessions", target: sessions[0]!.id });
    },
  };
  for (const [way, signOut] of Object.entries(ways)) {
    scenario(`${way}: a terminal closes, one that waits never opens, and the others stay`, async (f) => {
      f.share(TWO, { who: "kim" });
      shed(f);
      const { askId } = await f.own("kim", "room.rename", { roomId: "garden", name: "Orchard" });
      const [open, waits] = [await terminal(f), await terminal(f)];
      expect(await f.opens(open)).toMatchObject({ ok: true });
      f.report(open.jobId, { kind: "start" });
      elsewhere(f);
      const mine = await terminal(f);
      expect(await f.opens(mine)).toMatchObject({ ok: true });
      f.report(mine.jobId, { kind: "start" });
      expect(closes(f)).toEqual([]);
      const said = await signOut(f, askId!);
      if (way === "This wasn't me")
        expect(said).toContain("kitshn closed what it had open, such as a terminal or a port.");
      expect(closes(f)).toEqual([open.jobId]);
      expect(await f.opens(waits)).toMatchObject({ ok: false });
      expect(f.sql.exec("SELECT state FROM jobs WHERE id=?", waits.jobId).one()).toEqual({
        state: "canceled",
      });
      // A daemon that lost the answer asks once more.
      expect(await f.opens(open)).toMatchObject({ ok: false });
      f.restart();
      expect(closes(f)).toEqual([open.jobId]);
    });

    scenario(`${way}: the hour of a look is over`, async (f) => {
      f.share(TWO, { who: "kim" });
      const look = () => f.own("kim", "card.look", { cardId: "app", ops: ["jobs.list"] });
      const { askId } = await look();
      await both(f, askId);
      expect(
        await f.own("kim", "card.look", { cardId: "app", ops: ["jobs.list"] }, { parent: askId! }),
      ).toMatchObject({
        ok: true,
      });
      expect(openLooks(f.sql, Date.now())).toHaveLength(1);
      elsewhere(f);
      await signOut(f, askId!);
      expect(openLooks(f.sql, Date.now())).toEqual([]);
      expect(await look()).toMatchObject(asks);
    });
  }

  scenario("a deploy that started goes on, because a stop could leave the app half replaced", async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await start(f);
    await both(f, askId);
    const started = await start(f);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    expect(await f.opens(started.data)).toMatchObject({ ok: true });
    f.report(started.data.jobId, { kind: "start" });
    elsewhere(f);
    expect(await disown(f, askId)).toContain("The deploy that it started still goes on.");
    expect(closes(f)).toEqual([]);
  });
});
