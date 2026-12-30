// What needs the approvals of several people, part three: events, hooks, webhooks and buttons that run by themselves.
import { historyKept } from "../src/v3/db/store.ts";
import { planOf } from "../src/v3/kernel/cloudflare-plan.ts";
import {
  KITSHN_ROOM_ID,
  CARD_OPERATIONS,
  type JsonObject,
  type MemberId,
  OPERATION_LEVELS,
  type WireRequirement,
  notAsked,
  noRequest,
} from "@kitshn/core";
import { opButtonOpProblem } from "@kitshn/core/active-site";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { addMemberEdge, putCard, putJob, putMember, putRoom } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { checkView } from "../src/v3/kernel/commit-checks.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { saveRecipe } from "../src/v3/kernel/recipes.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Holds, type RunsOn, revokedJobs } from "../src/v3/kernel/passes.ts";
import { restartOf } from "../src/v3/kernel/run-restarts.ts";
import { olderConfigs } from "../src/v3/kernel/site-standing.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { SiteDO } from "../src/v3/site/do.ts";
import { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { manifestOf } from "./site.ts";
import {
  kimVerifies,
  RECIPE,
  type Answer,
  FILES,
  type Fixture,
  HOUR,
  TWO,
  approval,
  asks,
  both,
  byRun,
  machineOf,
  marksOf,
  scenario,
  settings,
} from "./two-approvals.ts";

/** The lines of a plain list about what is new. */
const NEWS =
  / · (It is new|Changes |Only its code|Its approvals ended|The recipe changes nothing)|^Removed: /;

describe("an event that runs something by itself on the approvals of several people", () => {
  const spec = {
    on: "github.tagged",
    where: { subject: "shop", match: { tag: "v*" } },
    runOn: "studio",
    handler: { kind: "command", run: "make release" },
  };
  const ready = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    f.restart();
    f.changed();
  };
  const subscribe = (f: Fixture, more: object = {}, who = "bot") =>
    f.op(who, "subscriptions.create", { ...spec, ...more });
  const update = (f: Fixture, subscriptionId: string, more: object = {}, who = "bot") =>
    f.op(who, "subscriptions.update", { subscriptionId, spec: { ...spec, ...more } });
  const approved = async (f: Fixture, more: object = {}) => {
    const asked = await subscribe(f, more);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await subscribe(f, more);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return { id: done.data.subscriptionId as string, request: asked.askId! };
  };
  let tags = 0;
  const tag = (f: Fixture, name = "v1") => {
    // Each event has a time of its own, so the order of the runs is theirs.
    f.advance(1);
    return f.hears({
      id: `tag-${++tags}`,
      type: "github.tagged",
      subject: "shop",
      data: { repo: "acme/shop", repoId: "777", tag: name, sha: "a".repeat(40) },
    });
  };
  const claim = async (f: Fixture) => {
    const { data } = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
      pinnedRecipes: true,
    });
    return data?.delivery ?? null;
  };
  const deliveries = (f: Fixture) =>
    f.sql
      .exec("SELECT state, error FROM deliveries ORDER BY created_at, id")
      .toArray()
      .map(({ state, error }) => (error === null ? state : `${state as string}: ${error as string}`));
  const beat = (f: Fixture, { deliveryId, attempt }: { deliveryId: string; attempt: number }) =>
    f.as({ verifier: "place", externalId: "box" }, "deliveries.heartbeat", { deliveryId, attempt });
  const seen = async (f: Fixture, who = "bot") =>
    (await f.op(who, "subscriptions.list", {})).data.subscriptions[0];

  scenario("the page says what starts it, who writes its code, and where it runs", async (f) => {
    ready(f);
    const { askId } = await subscribe(f);
    const { command, decision } = (await f.view("jo", askId!))!;
    const of = (wanted: string) =>
      decision!.lines.flatMap(({ kind, text }) => (kind === wanted ? [text] : []));
    expect(decision!.headline).toBe("Run a command for each tag");
    expect(of("detail")).toContain("kitshn calls this event github.tagged.");
    expect(of("decides")[0]).toBe(
      'Command · Runs when somebody pushes a tag like "v*" to shop, as bot, however often that is.',
    );
    expect(of("decides").join()).toContain("Runs directly on box, not in a container.");
    expect(of("differs")[0]).toBe(
      "Whoever can push to shop writes the code of this command. So can another repository, if an owner links it.",
    );
    expect(of("final")).toEqual([
      "This command can do everything on box, and bot could copy its key. That works until an owner connects box again.",
      "Nothing takes back what a run did.",
    ]);
    expect(of("detail").join()).toContain("Any other machine that comes later needs approvals of its own.");
    expect(command).toMatchObject({ argv: ["sh", "-c", "make release"] });
    const any = await subscribe(f, { on: "github.pushed", where: { subject: "shop" } });
    expect((await f.view("jo", any.askId!))!.decision!.lines.map(({ text }) => text).join()).toContain(
      "pushes to any branch of shop",
    );
  });

  scenario("approved once, it runs at each event, and the list says who approved it", async (f) => {
    ready(f);
    const { request } = await approved(f);
    for (let runs = 0; runs < 3; runs++) {
      expect(tag(f)).toEqual({ deliveries: 1, skipped: 0 });
      const run = await claim(f);
      expect(run).toMatchObject({ handler: { kind: "command", run: "make release" } });
      expect((await beat(f, run)).data.status).toBe("ok");
      const done = { deliveryId: run.deliveryId, attempt: run.attempt, outcome: { _tag: "ack" } };
      await f.as({ verifier: "place", externalId: "box" }, "deliveries.complete", done);
      f.advance(24 * HOUR);
      f.sweeps();
    }
    expect((await seen(f, "owner")).approval).toMatchObject({
      request,
      by: ["jo", "owner"],
      people: 2,
      ended: null,
    });
    // The spec itself never shows the request.
    expect(JSON.stringify((await seen(f)).spec)).not.toContain(request);
  });

  scenario("costs two rows more at each event and each heartbeat than an ordinary one", async (f) => {
    ready(f);
    const costs = async (who: string) => {
      const id = who === "bot" ? (await approved(f)).id : (await subscribe(f, {}, who)).data.subscriptionId;
      tag(f);
      const beats = await claim(f);
      const hears = f.readsOf(() => void tag(f));
      const heart = f.readsOf(() => {
        const lease = { deliveryId: beats.deliveryId, attempt: beats.attempt };
        expect(f.events().heartbeat(loadGraph(f.sql), "box" as never, lease, Date.now())).toBe("ok");
      });
      await f.op("owner", "subscriptions.delete", { subscriptionId: id });
      return [hears, heart];
    };
    const [ordinary, several] = [await costs("owner"), await costs("bot")];
    expect(several[0]! - ordinary[0]!).toBeLessThanOrEqual(2);
    expect(several[1]! - ordinary[1]!).toBeLessThanOrEqual(2);
  });

  scenario("an edit starts a build again only once its people approved the new one", async (f) => {
    ready(f);
    const { id } = await approved(f);
    const edited = { handler: { kind: "command", run: "make other" } };
    f.awake.add("box");
    tag(f);
    const run = await claim(f);
    tag(f, "v2");
    const asked = await update(f, id, edited);
    expect(asked).toMatchObject(asks);
    // Nobody approved it yet, so the old version goes on.
    expect((await beat(f, run)).data.status).toBe("ok");
    await both(f, asked.askId);
    expect(await update(f, id, edited)).toMatchObject({ ok: true });
    expect((await beat(f, run)).data.status).toBe("canceled");
    const old = "canceled: The settings of this build changed, and a new run took its place.";
    expect((deliveries(f) as string[]).toSorted()).toEqual([old, "pending", "pending"]);
    // The first one waits until its old run is gone, so the second one goes first.
    expect(await claim(f)).toMatchObject({
      attempt: 1,
      event: { data: { tag: "v2" } },
      handler: edited.handler,
    });
    // What waits for the new version ends with its approvals too, and no later edit brings back what ran on them.
    expect(await f.op("jo", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
    const again = await update(f, id);
    await both(f, again.askId);
    expect(await update(f, id)).toMatchObject({ ok: true });
    expect((deliveries(f) as string[]).toSorted()).toEqual([
      "canceled: Its approvals ended.",
      old,
      "dropped: Its approvals ended.",
    ]);
  });

  scenario("an edit of the time limit leaves a run alone, and its new approvals count for it", async (f) => {
    ready(f);
    const { id } = await approved(f);
    tag(f);
    const run = await claim(f);
    const asked = await update(f, id, { timeout: 120_000 });
    if (asked.askId) {
      await both(f, asked.askId);
      expect(await update(f, id, { timeout: 120_000 })).toMatchObject({ ok: true });
    }
    expect((await beat(f, run)).data.status).toBe("ok");
    expect(deliveries(f)).toEqual(["leased"]);
  });

  for (const change of ["the same", "the time limit", "the command"])
    scenario(`a run without its keys gets none from later approvals: ${change}`, async (f) => {
      ready(f);
      await f.op("owner", "values.set", { cardId: "tool", key: "TOKEN", value: "one", preview: false });
      const { id } = await approved(f, { secrets: ["tool"] });
      tag(f);
      const run = await claim(f);
      const keys = async () =>
        (
          await f.as({ verifier: "place", externalId: "box" }, "deliveries.credentials", {
            deliveryId: run.deliveryId,
            attempt: run.attempt,
          })
        ).error?.message;
      expect(await f.op("jo", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
      expect(await keys()).toContain("Its approvals ended.");
      const more = {
        secrets: ["tool"],
        ...(change === "the time limit" && { timeout: 120_000 }),
        ...(change === "the command" && { handler: { kind: "command", run: "make other" } }),
      };
      const asked = await update(f, id, more);
      expect(asked).toMatchObject(asks);
      await both(f, asked.askId);
      expect(await update(f, id, more)).toMatchObject({ ok: true });
      expect(await keys()).toMatch(/Its approvals ended|Fenced/);
    });

  scenario("End drops what waits, says so at a new commit, and lets a run go on", async (f) => {
    ready(f);
    const { id } = await approved(f);
    tag(f);
    const run = await claim(f);
    tag(f, "v2");
    tag(f, "v3");
    expect(await f.op("jo", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
    expect((await beat(f, run)).data.status).toBe("ok");
    tag(f, "v4");
    const over = "dropped: Its approvals ended.";
    expect(deliveries(f)).toEqual(["leased", over, over, over]);
    expect(await claim(f)).toBeNull();
    expect((await seen(f)).approval).toMatchObject({ ended: { why: "end", by: "jo" }, dropped: 2 });
    const { id: gone } = f.sql.exec("SELECT id FROM deliveries WHERE state='dropped' LIMIT 1").one();
    expect(checkView(f.sql, gone as string)).toEqual({ title: "Its approvals ended" });
    const replayed = await f.op("bot", "deliveries.replay", { deliveryId: gone });
    expect(replayed.error!.message).toContain("Its approvals ended. Ask again first");
    // The same once more asks again, and what was dropped stays so.
    const again = await update(f, id);
    expect(again).toMatchObject(asks);
    await both(f, again.askId);
    expect(await update(f, id)).toMatchObject({ ok: true });
    expect(await claim(f)).toBeNull();
    tag(f, "v5");
    expect(await claim(f)).not.toBeNull();
    // It runs exactly like this, so nobody is asked.
    expect(await update(f, id)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed", "consumed"]);
  });

  const lost: Readonly<Record<string, readonly [(f: Fixture) => unknown, string]>> = {
    "a Pause": [
      async (f) => {
        await f.op("owner", "pause.set", { paused: true });
        await f.op("owner", "pause.set", { paused: false });
      },
      "pause",
    ],
    "an approver": [
      (f) => {
        f.grant("shed", "jo", { id: "jo" });
        f.changed();
        f.grant("garden", "jo", { id: "jo" });
        f.changed();
      },
      "share",
    ],
  };
  for (const [what, [end, why]] of Object.entries(lost))
    scenario(`ends for good with ${what}, also with an ordinary share later`, async (f) => {
      ready(f);
      await approved(f);
      tag(f);
      await end(f);
      f.grant("garden", "bot", { id: "bot-own" });
      f.changed();
      tag(f, "v2");
      expect(await claim(f)).toBeNull();
      expect((await seen(f)).approval).toMatchObject({ ended: { why } });
      for (const each of deliveries(f)) expect(each).toMatch(/^dropped/);
    });

  scenario("does not start when an approver loses the share right before", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    // kitshn did not hear of the change yet.
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    expect(await claim(f)).toBeNull();
    expect(deliveries(f)).toEqual(["dropped: Its approvals ended."]);
  });

  scenario("an error while kitshn checks the approvals starts nothing and ends nothing", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    for (let times = 0; times < 3; times++) expect(await claim(f)).toBeNull();
    expect(deliveries(f)).toEqual(["pending"]);
    broken.mockRestore();
    expect(await claim(f)).not.toBeNull();
  });

  scenario("reads its keys at each run, and not after the approvals ended", async (f) => {
    ready(f);
    expect(
      await f.op("owner", "values.set", { cardId: "tool", key: "TOKEN", value: "one", preview: false }),
    ).toMatchObject({ ok: true });
    const more = { on: "place.wake", where: { subject: "box" }, secrets: ["tool"] };
    const { askId } = await subscribe(f, more);
    expect((await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text).join()).toContain(
      "This command gets every key of tool, also new ones. Now: TOKEN",
    );
    await both(f, askId);
    const { data } = await subscribe(f, more);
    const wakes = () =>
      f.hears({ id: `wake-${++tags}`, type: "place.wake", subject: "box", data: { placeId: "box" } });
    wakes();
    const run = await claim(f);
    const keys = () =>
      f.as({ verifier: "place", externalId: "box" }, "deliveries.credentials", {
        deliveryId: run.deliveryId,
        attempt: run.attempt,
      });
    expect(await keys()).toMatchObject({ ok: true, data: { secrets: { TOKEN: "one" } } });
    await f.op("owner", "subscriptions.end", { subscriptionId: data.subscriptionId });
    expect(await keys()).toMatchObject({ ok: false });
  });

  scenario("asks nobody for what cannot rest on approvals", async (f) => {
    ready(f);
    const offline = { on: "place.wake", where: { subject: "box" }, offline: true };
    expect((await subscribe(f, offline)).error!.message).toContain("no End and no Pause reaches it");
    const op = {
      runOn: undefined,
      handler: { kind: "op", op: "action.run", input: { cardId: "tool", action: "x" } },
    };
    expect((await subscribe(f, op)).error!.message).toContain("starts another operation of kitshn");
    expect((await subscribe(f, { runOn: "nobody" })).ok).toBe(false);
    f.unshare();
    f.share(TWO, { targetKind: "card", targetId: "shop" });
    f.changed();
    expect((await subscribe(f)).error!.message).toContain("events.run");
    expect(f.requests()).toEqual([]);
  });

  scenario("a claim that looks at approvals plans the whole alarm, also with one in time", async (f) => {
    ready(f);
    await approved(f);
    const plans = async (work: () => Promise<unknown>) => {
      const kitshn = f.kernel() as unknown as {
        alarmBy: number;
        scheduleAlarm(due: number | null): Promise<void>;
      };
      // An alarm comes before a lease of now could end.
      kitshn.alarmBy = Date.now() + 60_000;
      await f.storage.setAlarm(kitshn.alarmBy);
      const spy = vi.spyOn(kitshn, "scheduleAlarm");
      await work();
      const { length } = spy.mock.calls;
      spy.mockRestore();
      return length;
    };
    tag(f);
    expect(await plans(async () => expect(await claim(f)).not.toBeNull())).toBeGreaterThan(0);
    expect(await plans(async () => expect(await claim(f)).toBeNull())).toBe(0);
  });

  scenario("a machine that comes later is not covered", async (f) => {
    ready(f);
    putMember(f.sql, { kind: "set", id: "farm", body: { name: "Farm" } } as never);
    addMemberEdge(f.sql, "farm", "studio");
    await approved(f, { runOn: "farm" });
    putCard(f.sql, card("attic", { roomId: "garden", capabilities: { place: {} } }));
    putMember(f.sql, { kind: "leaf", id: "attic-leaf", verifier: "place", externalId: "attic", body: {} });
    addMemberEdge(f.sql, "farm", "attic-leaf");
    f.changed();
    tag(f);
    const other = await f.as({ verifier: "place", externalId: "attic" }, "deliveries.claim", {
      pinnedRecipes: true,
    });
    expect(other.data.delivery).toBeNull();
    expect(await claim(f)).not.toBeNull();
  });

  scenario("an owner subscribes as before, and it goes on after a Pause", async (f) => {
    ready(f);
    expect(await subscribe(f, {}, "owner")).toMatchObject({ ok: true });
    await f.op("owner", "pause.set", { paused: true });
    await f.op("owner", "pause.set", { paused: false });
    tag(f);
    expect(await claim(f)).not.toBeNull();
    expect(await seen(f, "owner")).not.toHaveProperty("approval");
    const { id } = await seen(f, "owner");
    expect(await f.op("owner", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: false });
  });
});

describe("review 1002, each test says what should be true", () => {
  const DAY = 24 * HOUR;
  const backup = {
    title: "Nightly backup",
    level: "control",
    run: ["restic", "backup"],
    schedule: "0 3 * * *",
  };
  const clean = { ...backup, title: "Clean", run: ["prune"] };
  /** `boxIn`: the Room of the machine. The app "nas" is in the garden. */
  const ready = (f: Fixture, boxIn = "garden") => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    putCard(f.sql, card("box", { roomId: boxIn, capabilities: { place: {} } }));
    const capabilities = { workload: { driver: "service" } } as never;
    putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities }));
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [],
      },
    ];
    f.restart();
    f.changed();
    return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
  };
  const set = (f: Fixture, actions: object = { backup }, who = "bot", cardId = "nas") =>
    f.op(who, "actions.configure", { cardId, actions });
  const rows = async (f: Fixture, who = "owner", cardId = "nas") =>
    (await f.op(who, "actions.schedules", { cardId })).data?.schedules ?? [];
  const row = async (f: Fixture, name = "backup", cardId = "nas") =>
    (await rows(f, "owner", cardId)).find((each: { actionName: string }) => each.actionName === name);
  const night = async (f: Fixture) => {
    f.advance(DAY);
    await f.ticks();
  };
  const approved = async (f: Fixture, actions: object = { backup }, cardId = "nas") => {
    const asked = await set(f, actions, "bot", cardId);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await set(f, actions, "bot", cardId);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const end = (f: Fixture, request: string, who = "owner", action = "backup") =>
    f.op(who, "card.look_end", { cardId: "nas", request, action });

  // Finding 1
  scenario("runs when the machine is the caller's own and only the app needs approvals", async (f) => {
    const start = ready(f, "shed");
    f.grant("shed", "bot", { id: "bot-box" });
    f.changed();
    await approved(f);
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });
  // Finding 2
  scenario("End ends it, also when the caller has an ordinary share by now", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    f.grant("garden", "bot", { id: "bot-own" });
    f.changed();
    expect(await end(f, request)).toMatchObject({ ok: true });
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });
  scenario("an ordinary share that comes after End does not start it again", async (f) => {
    const start = ready(f);
    await end(f, await approved(f));
    f.grant("garden", "bot", { id: "bot-own" });
    f.changed();
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });
  // Finding 4
  scenario("End holds when the owner changes another Action of the list", async (f) => {
    const start = ready(f);
    await end(f, await approved(f), "jo");
    expect(await set(f, { backup, other: { ...clean, schedule: undefined } }, "owner")).toMatchObject({
      ok: true,
    });
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });
  // Finding 3
  for (const [what, action] of [
    ["a scheduled Action", backup],
    ["a button", { title: "Restart", level: "control", run: ["restart"] }],
  ] as const)
    scenario("the write of a key does not start " + what + " on approvals that never named it", async (f) => {
      const start = ready(f);
      await approved(f, { backup: action });
      const config = { keys: { TOKEN: { testAction: "backup" } } };
      expect(
        await f.op("owner", "card.set_capability", { cardId: "nas", capability: "values_meta", config }),
      ).toMatchObject({ ok: true });
      f.grant("garden", "kim", { id: "kim-key", targetKind: "card", targetId: "nas", ops: ["values.set"] });
      f.changed();
      expect(
        await f.op("kim", "values.set", { cardId: "nas", key: "TOKEN", value: "x", preview: false }),
      ).toMatchObject({ ok: true });
      await f.done();
      expect(start).not.toHaveBeenCalled();
    });
  // Finding 6
  scenario("the first screen says that another Action goes", async (f) => {
    ready(f);
    await approved(f, { backup, clean });
    const { askId } = await set(f, { backup: { ...backup, run: ["restic", "x"] } });
    const { lines } = (await f.view("jo", askId!))!.decision!;
    expect(lines.find(({ text }) => text.startsWith("Removes the Actions"))!.kind).toBe("decides");
  });
  // Finding 7
  scenario("an Action that somebody ended is no failure", async (f) => {
    ready(f);
    await end(f, await approved(f));
    await night(f);
    expect(await row(f)).toMatchObject({ lastStatus: null, lastError: null });
  });
  // These pass.
  scenario("Undo brings no Action and no card with one back", async (f) => {
    ready(f);
    await approved(f, { backup, clean });
    const { data } = await set(f, { backup: { ...backup, title: "Other" }, clean }, "owner");
    expect((await f.op("owner", "change.undo", { changeId: data.changeId })).ok).toBe(false);
    const gone = await f.op("owner", "card.delete", { cardId: "nas" });
    expect((await f.op("owner", "change.undo", { changeId: gone.data.changeId })).ok).toBe(false);
    f.advance(8 * DAY);
    f.sweeps();
    expect(f.requests()).toEqual([]);
  });
  scenario("a machine that comes back later starts no missed run", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    f.sites.offline = true;
    await night(f);
    await end(f, request);
    f.sites.offline = false;
    f.cameOnline("box");
    await f.ticks();
    expect(start).not.toHaveBeenCalled();
  });
});

describe("review 1002, second look", () => {
  const DAY = 24 * HOUR;
  const backup = {
    title: "Nightly backup",
    level: "control",
    run: ["restic", "backup"],
    schedule: "0 3 * * *",
  };
  /** `boxIn`: the Room of the machine. The app "nas" is in the garden. */
  const ready = (f: Fixture, boxIn = "garden") => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    putCard(f.sql, card("box", { roomId: boxIn, capabilities: { place: {} } }));
    const capabilities = { workload: { driver: "service" } } as never;
    putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities }));
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [],
      },
    ];
    f.restart();
    f.changed();
    return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
  };
  const set = (f: Fixture, actions: object = { backup }, who = "bot", cardId = "nas") =>
    f.op(who, "actions.configure", { cardId, actions });
  const rows = async (f: Fixture, who = "owner", cardId = "nas") =>
    (await f.op(who, "actions.schedules", { cardId })).data?.schedules ?? [];
  const row = async (f: Fixture, name = "backup", cardId = "nas") =>
    (await rows(f, "owner", cardId)).find((each: { actionName: string }) => each.actionName === name);
  const night = async (f: Fixture) => {
    f.advance(DAY);
    await f.ticks();
  };
  const approved = async (f: Fixture, actions: object = { backup }, cardId = "nas") => {
    const asked = await set(f, actions, "bot", cardId);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await set(f, actions, "bot", cardId);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const end = (f: Fixture, request: string, who = "owner", action = "backup") =>
    f.op(who, "card.look_end", { cardId: "nas", request, action });

  const failing = () => {
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("limit");
      };
      return requests && { ...requests, holds };
    });
  };
  const again = (f: Fixture, who: string, name: string) =>
    f.op(who, "actions.configure", { cardId: "nas", again: name });
  // Finding 1
  scenario("again tells nobody the name of a key that the map hides from them", async (f) => {
    ready(f);
    const ping = {
      kind: "http",
      title: "Ping",
      level: "control",
      url: "https://ntfy.sh/a",
      method: "POST",
      body: "{secret:HOUSE_PIN}",
      schedule: "0 3 * * *",
    };
    expect(await set(f, { ping }, "owner")).toMatchObject({ ok: true });
    f.grant("garden", "kim", { id: "kim-app", targetKind: "card", targetId: "nas", ops: ["actions.*"] });
    f.changed();
    const answer = await again(f, "kim", "ping");
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain("HOUSE_PIN");
  });
  // Finding 2
  scenario("the card says that an Action stopped whose request nobody knows any more", async (f) => {
    ready(f);
    const request = await approved(f);
    f.sql.exec("DELETE FROM request_operation_refs WHERE parent=?", request);
    f.sql.exec("DELETE FROM request_parents WHERE id=?", request);
    f.changed();
    await night(f);
    expect((await row(f)).approval?.ended).toBeTruthy();
  });
  // Finding 3
  scenario("whoever set it up hears that kitshn cannot check the approvals for days", async (f) => {
    ready(f);
    await approved(f);
    failing();
    for (let nights = 0; nights < 3; nights++) await night(f);
    expect(await row(f)).toMatchObject({ lastStatus: "failing" });
  });
  // These pass.
  scenario("a token that somebody replaced stays dead after again", async (f) => {
    ready(f);
    const { schedule: _s, ...plain } = backup;
    const token = async (more: object = {}) =>
      (await f.op("owner", "actions.webhook_token", { cardId: "nas", action: "backup", ...more })).data
        .token as string;
    const request = await approved(f, { backup: { ...plain, trigger: "webhook" } });
    const old = await token();
    const next = await token({ rotate: true });
    await end(f, request);
    await both(f, (await again(f, "bot", "backup")).askId);
    expect(await again(f, "bot", "backup")).toMatchObject({ ok: true });
    expect(next).not.toBe(old);
    expect(await token()).toBe(next);
  });
});

describe("an event on approvals, step by step", () => {
  const spec = {
    on: "github.tagged",
    where: { subject: "shop", match: { tag: "v*" } },
    runOn: "studio",
    handler: { kind: "command", run: "make release" },
  };
  const wake = { on: "place.wake", where: { subject: "box" } };
  const ready = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    f.awake.add("box");
    f.restart();
    f.changed();
  };
  const body = (more: object) => {
    const all = { ...spec, ...more } as Record<string, unknown>;
    if (all["where"] === wake.where) all["on"] = "place.wake";
    return all;
  };
  const subscribe = (f: Fixture, more: object = {}, who = "bot") =>
    f.op(who, "subscriptions.create", body(more));
  const approved = async (f: Fixture, more: object = {}) => {
    const asked = await subscribe(f, more);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await subscribe(f, more);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return { id: done.data.subscriptionId as string, request: asked.askId! };
  };
  let n = 0;
  const tag = (f: Fixture, name = "v1") =>
    f.hears({
      id: `rtag-${++n}`,
      type: "github.tagged",
      subject: "shop",
      data: { repo: "acme/shop", repoId: "777", tag: name, sha: "a".repeat(40) },
    });
  const wakes = (f: Fixture) =>
    f.hears({ id: `rwake-${++n}`, type: "place.wake", subject: "box", data: { placeId: "box" } });
  const place = (id = "box") => ({ verifier: "place", externalId: id });
  const claim = async (f: Fixture, id = "box") => {
    const answer = await f.as(place(id), "deliveries.claim", { pinnedRecipes: true });
    return answer.data?.delivery ?? null;
  };
  const complete = (f: Fixture, run: any, outcome: object, id = "box") =>
    f.as(place(id), "deliveries.complete", { deliveryId: run.deliveryId, attempt: run.attempt, outcome });
  const rows = (f: Fixture) =>
    f.sql
      .exec("SELECT state, target, error FROM deliveries ORDER BY created_at, id")
      .toArray()
      .map(
        ({ state, target, error }) =>
          `${state as string}/${target as string}${error === null ? "" : `: ${error as string}`}`,
      );
  const alarm = (f: Fixture) => f.events().tick(Date.now(), () => loadGraph(f.sql));
  const seen = async (f: Fixture, who = "bot") =>
    (await f.op(who, "subscriptions.list", {})).data.subscriptions[0];
  const credentials = (f: Fixture, run: any, more: object = {}) =>
    f.as(place(), "deliveries.credentials", { deliveryId: run.deliveryId, attempt: run.attempt, ...more });
  const attic = (f: Fixture, set = true) => {
    putCard(f.sql, card("attic", { roomId: "garden", capabilities: { place: {} } }));
    putMember(f.sql, { kind: "leaf", id: "attic-leaf", verifier: "place", externalId: "attic", body: {} });
    if (set) addMemberEdge(f.sql, "farm", "attic-leaf");
    f.awake.add("attic");
    f.changed();
  };
  const farm = (f: Fixture) => {
    putMember(f.sql, { kind: "set", id: "farm", body: { name: "Farm" } } as never);
    addMemberEdge(f.sql, "farm", "studio");
  };

  scenario("an event that waits outlives the alarm", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    alarm(f);
    expect(rows(f)).toEqual(["pending/machine"]);
  });
  scenario("control: with an ordinary subscription it does", async (f) => {
    ready(f);
    expect(await subscribe(f, {}, "owner")).toMatchObject({ ok: true });
    tag(f);
    alarm(f);
    expect(rows(f)).toEqual(["pending/machine"]);
  });
  scenario("a retry outlives the alarm that is due for it", async (f) => {
    ready(f);
    await approved(f, wake);
    wakes(f);
    const run = await claim(f);
    expect(await complete(f, run, { _tag: "exited", code: 1, signal: null })).toMatchObject({ ok: true });
    f.advance(60_000);
    alarm(f);
    expect(rows(f).join()).toContain("pending/machine");
    expect(await claim(f)).not.toBeNull();
  });
  scenario("the real alarm of kitshn", async (f) => {
    ready(f);
    await approved(f, { ...wake, debounce: { period: 5000 } });
    wakes(f);
    f.advance(6000);
    await f.settle();
    expect(rows(f)).toEqual(["pending/machine"]);
  });

  scenario("a machine gives a build back, and the next approved machine takes it", async (f) => {
    ready(f);
    farm(f);
    attic(f);
    await approved(f, { runOn: "farm" });
    tag(f);
    const run = (await claim(f)) ?? (await claim(f, "attic"));
    const had = (f.sql.exec("SELECT place_id FROM deliveries").one() as any).place_id as string;
    expect(await complete(f, run, { _tag: "exited", code: 75, signal: null }, had)).toMatchObject({
      ok: true,
    });
    f.events().endStranded(
      Date.now(),
      () => loadGraph(f.sql),
      () => true,
    );
    expect(rows(f)[0]).toContain("pending/machine");
  });
  scenario("... and GitHub does not take it while a machine is left", async (f) => {
    ready(f);
    farm(f);
    attic(f);
    await approved(f, { runOn: "farm", fallback: "build.yml" });
    tag(f);
    const run = (await claim(f)) ?? (await claim(f, "attic"));
    const had = (f.sql.exec("SELECT place_id FROM deliveries").one() as any).place_id as string;
    await complete(f, run, { _tag: "exited", code: 75, signal: null }, had);
    f.events().endStranded(
      Date.now(),
      () => loadGraph(f.sql),
      () => true,
    );
    expect(rows(f)[0]).toContain("pending/machine");
  });

  scenario("its subscriber builds a commit again while the approvals stand", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    const run = await claim(f);
    await complete(f, run, { _tag: "exited", code: 1, signal: null });
    const again = await f.op("bot", "deliveries.replay", { deliveryId: run.deliveryId });
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
  });

  scenario("it ends when its subscriber loses its own share of the keys", async (f) => {
    ready(f);
    putCard(f.sql, card("vault", { roomId: "shed" }));
    expect(
      await f.op("owner", "values.set", { cardId: "vault", key: "TOKEN", value: "one", preview: false }),
    ).toMatchObject({ ok: true });
    f.grant("vault", "bot", { targetKind: "card" });
    f.changed();
    await approved(f, { ...wake, secrets: ["vault"] });
    wakes(f);
    const run = await claim(f);
    expect(await credentials(f, run)).toMatchObject({ ok: true, data: { secrets: { TOKEN: "one" } } });
    f.sql.exec("DELETE FROM wires WHERE id='vault-bot'");
    f.changed();
    const refused = await credentials(f, run);
    expect(refused.ok).toBe(false);
    expect((await seen(f)).approval.ended, JSON.stringify(refused)).toMatchObject({ why: "share" });
  });
  scenario("... and it stays over when the share comes back", async (f) => {
    ready(f);
    putCard(f.sql, card("vault", { roomId: "shed" }));
    await f.op("owner", "values.set", { cardId: "vault", key: "TOKEN", value: "one", preview: false });
    f.grant("vault", "bot", { targetKind: "card" });
    f.changed();
    await approved(f, { ...wake, secrets: ["vault"] });
    f.sql.exec("DELETE FROM wires WHERE id='vault-bot'");
    f.changed();
    f.grant("vault", "bot", { targetKind: "card" });
    f.changed();
    wakes(f);
    expect(await claim(f)).toBeNull();
  });

  const slowly = () => {
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    let calls = 0;
    vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      return requests && { ...requests, prepare: () => (calls++, new Promise(() => {})) };
    });
    return () => calls;
  };
  scenario("an ordinary run keeps its lease while Cloudflare does not answer", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, wake);
    tag(f);
    const run = await claim(f);
    const prepares = slowly();
    const beat = await f.as(place(), "deliveries.heartbeat", {
      deliveryId: run.deliveryId,
      attempt: run.attempt,
    });
    expect(prepares(), JSON.stringify(beat)).toBe(0);
    expect(beat).toMatchObject({ ok: true });
  });
  scenario("an ordinary event starts while Cloudflare does not answer", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, wake);
    tag(f);
    slowly();
    expect(await claim(f)).not.toBeNull();
  });
  scenario("one on approvals holds a machine up for a moment at most", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, wake);
    wakes(f);
    tag(f);
    const prepares = slowly();
    // The ordinary one goes first.
    expect(await claim(f)).toMatchObject({ event: { type: "github.tagged" } });
    expect(prepares()).toBe(0);
    const real = setTimeout;
    const now = Date.now();
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now });
    try {
      const claimed = claim(f);
      for (let turns = 0; prepares() === 0 && turns < 500; turns++)
        await new Promise((next) => real(next, 1));
      await vi.advanceTimersByTimeAsync(5000);
      expect(await claimed).toMatchObject({ event: { type: "place.wake" } });
    } finally {
      vi.useRealTimers();
    }
  });
  scenario("control: without one on approvals nothing waits", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    tag(f);
    const prepares = slowly();
    expect(await claim(f)).not.toBeNull();
    expect(prepares()).toBe(0);
  });

  describe("of a recipe", () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const fn = (name: string, revision = A, more: object = {}) =>
      ({
        ...spec,
        handler: { kind: "recipe", repo: "shop", export: name, revision },
        recipe: { source: "acme/shop", name },
        ...more,
      }) as Record<string, unknown>;
    const versions = async (f: Fixture, who = "bot") =>
      (await f.op(who, "subscriptions.list", {})).data.subscriptions
        .filter((each: any) => each.spec.recipe !== undefined && each.owner === who)
        .map(({ id, version }: any) => ({ id, version }));
    const replace = async (f: Fixture, specs: readonly object[], who = "bot") =>
      f.op(who, "subscriptions.replace", {
        source: "acme/shop",
        expected: await versions(f, who),
        keep: [],
        specs,
      });
    const deployed = async (f: Fixture, specs: readonly object[]) => {
      const asked = await replace(f, specs);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      const done = await replace(f, specs);
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
      return { ...done, request: asked.askId! };
    };
    const standing = async (f: Fixture) =>
      Object.fromEntries(
        (await f.op("bot", "subscriptions.list", {})).data.subscriptions.map((each: any) => [
          each.spec.recipe.name,
          { id: each.id, request: each.approval?.request, ended: each.approval?.ended?.why ?? null },
        ]),
      );

    scenario("one request names all of them, and says once what they share", async (f) => {
      ready(f);
      await f.op("owner", "values.set", { cardId: "shop", key: "TOKEN", value: "one", preview: false });
      const site = { workload: { driver: "site" }, data: { uploads: { enabled: true } } };
      putCard(f.sql, card("form", { roomId: "garden", capabilities: site as never }));
      f.changed();
      const push = (branch: string) => ({
        on: "github.pushed",
        where: { subject: "shop", match: { branch } },
      });
      const { askId, error } = await replace(f, [
        fn("check", A, { on: "github.pushed", where: { subject: "shop" } }),
        fn("nightly", A, push("main")),
        fn("release", A, { secrets: ["shop"], files: ["dist/*"], prerelease: true, fallback: "release.yml" }),
        fn("preview", A, { on: "github.pr_synced", where: { subject: "shop" } }),
        fn("docs", A, push("docs/*")),
        fn("welcome", A, { on: "site.submitted", where: { subject: "form" }, secrets: ["shop"] }),
        fn("resize", A, { on: "site.uploaded", where: { subject: "form" } }),
        fn("cleanup", A, { ...wake, catchUp: true }),
        fn("alert", A, { on: "action.failed", where: { subject: "shop" } }),
        { ...fn("lint", A, push("*")), handler: { kind: "command", run: "make lint" } },
      ]);
      expect(askId, JSON.stringify(error)).toBeDefined();
      const { command, decision } = (await f.view("jo", askId!))!;
      expect(decision!.headline).toBe("Let 10 functions and commands run by themselves");
      const texts = decision!.lines.map(({ text }) => text);
      for (const text of [
        "What runs by itself works on your approvals, as bot. Nobody is asked again.",
        "Function check · Runs when somebody pushes to any branch of shop, as bot, however often that is.",
        "Function cleanup · Runs when box wakes from sleep, as bot, however often that is.",
        "Function check · Comes from the recipe of shop, commit aaaaaaa.",
        'Command lint · Runs the command "make lint"',
        "Function release · If the tag has no release yet, kitshn makes a pre-release.",
        '"release" and "welcome" get every key of shop, also new ones. Now: TOKEN',
        "All 10 can do everything on box, and bot could copy its key. That works until an owner connects box again.",
      ])
        expect(texts).toContain(text);
      expect(new Set(texts).size).toBe(texts.length);
      expect(command).toBeFalsy();
    });

    scenario("a new commit asks again, and the old code runs until everybody said yes", async (f) => {
      ready(f);
      const first = await deployed(f, [fn("check"), fn("lint")]);
      expect(first.data).toMatchObject({ changed: 2 });
      const before = await standing(f);
      expect(before["check"].request).toBe(first.request);
      const asked = await replace(f, [fn("check", B), fn("lint", B)]);
      expect(asked).toMatchObject(asks);
      tag(f);
      expect(await claim(f)).toMatchObject({ handler: { revision: A } });
      await both(f, asked.askId);
      expect(await replace(f, [fn("check", B), fn("lint", B)])).toMatchObject({ ok: true });
      const after = await standing(f);
      expect(after["check"]).toEqual({ id: before["check"].id, request: asked.askId, ended: null });
      tag(f, "v2");
      expect(await claim(f)).toMatchObject({ handler: { revision: B } });
    });

    scenario("each row says what is new since the last approvals", async (f) => {
      ready(f);
      const news = async (specs: readonly object[]) => {
        const { askId, error } = await replace(f, specs);
        expect(askId, JSON.stringify(error)).toBeDefined();
        return marksOf((await f.view("jo", askId!))!);
      };
      const docs = (revision = A, more = {}) => fn("docs", revision, { files: ["dist/*"], ...more });
      const first = [fn("check"), fn("lint"), docs()];
      expect(await news(first)).toEqual([]);
      await deployed(f, first);
      const code = "All have new code: bbbbbbb";
      expect(await news([fn("check", B), fn("lint", B), docs(B)])).toEqual([code]);
      expect(await news([fn("check", B), fn("lint"), docs()])).toEqual(["check: new code"]);
      expect(await news([fn("check", B), fn("lint")])).toEqual([
        "check: new code",
        'Removed: "docs". It runs until everybody approved.',
      ]);
      const any = { on: "github.pushed", where: { subject: "shop" } };
      expect(
        await news([
          fn("check", B, any),
          fn("lint", B, { timeout: HOUR }),
          docs(B, { prerelease: false }),
          fn("release", B),
        ]),
      ).toEqual([
        code,
        "check: changed: when it starts and what it can reach",
        "lint: changed: how it runs",
        "docs: changed: its files",
        "release: new",
      ]);
    });

    scenario("a machine that joined the label is no news of the code only", async (f) => {
      ready(f);
      putMember(f.sql, { kind: "set", id: "farm", body: { name: "Farm" } } as never);
      addMemberEdge(f.sql, "farm", "studio");
      f.changed();
      const all = (revision: string) => [fn("check", revision, { runOn: "farm" })];
      await deployed(f, all(A));
      attic(f);
      const { askId } = await replace(f, all(B));
      const texts = (await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text);
      expect(texts).toContain("Function check · Changes what it can reach, where it can run and its code.");
    });

    scenario("what does not change keeps its approvals, and a removal asks nobody", async (f) => {
      ready(f);
      const lint = { ...fn("lint"), handler: { kind: "command", run: "make lint" } };
      const { request } = await deployed(f, [fn("check"), lint]);
      const next = await deployed(f, [fn("check", B), lint]);
      const now = await standing(f);
      expect([now["check"].request, now["lint"].request]).toEqual([next.request, request]);
      expect(await replace(f, [lint])).toMatchObject({ ok: true, data: { changed: 1 } });
      expect(Object.keys(await standing(f))).toEqual(["lint"]);
      expect((await standing(f))["lint"].ended).toBeNull();
      expect(await replace(f, [lint])).toMatchObject({ ok: true, data: { changed: 0 } });
    });

    scenario(
      "one that somebody ended stays so with the next commit, and another event is a new one",
      async (f) => {
        ready(f);
        await deployed(f, [fn("check"), fn("lint")]);
        const { check } = (await standing(f)) as { check: { id: string } };
        expect(await f.op("jo", "subscriptions.end", { subscriptionId: check.id })).toMatchObject({
          ok: true,
        });
        const next = await deployed(f, [fn("check", B), fn("lint", B)]);
        expect(next.data).toMatchObject({ changed: 2, stopped: ["check"] });
        expect((await f.view("jo", next.request))!.decision!.headline).toBe('Let "lint" run by itself');
        expect(await standing(f)).toMatchObject({ check: { ended: "end" }, lint: { ended: null } });
        // An ordinary share that comes later does not start it either.
        f.grant("garden", "bot", { targetKind: "room" });
        f.grant("box", "bot", { targetKind: "card" });
        f.changed();
        const C = "c".repeat(40);
        expect(await replace(f, [fn("check", C), fn("lint", C)])).toMatchObject({
          ok: true,
          data: { stopped: ["check"] },
        });
        expect((await standing(f))["check"].ended).toBe("end");
        const pushed = { on: "github.pushed", where: { subject: "shop" } };
        expect(await replace(f, [fn("check", C, pushed), fn("lint", C)])).toMatchObject({ ok: true });
        expect((await standing(f))["check"].ended).toBeNull();
      },
    );

    scenario("one that nobody can give stops the request, by its name", async (f) => {
      ready(f);
      putCard(f.sql, card("vault", { roomId: "shed" }));
      await f.op("owner", "values.set", { cardId: "vault", key: "TOKEN", value: "one", preview: false });
      f.changed();
      const { askId, error } = await replace(f, [fn("check"), fn("release", A, { secrets: ["vault"] })]);
      expect(askId).toBeUndefined();
      expect(error!.message).toContain('cannot give what "release" needs: secrets.read.* on vault');
      const twice = await replace(f, [fn("check"), fn("check")]);
      expect(twice.error!.message).toContain("needs a unique name in this recipe");
      const site = { on: "site.uploaded", where: { subject: "shop" } };
      const never = await replace(f, [fn("check"), fn("resize", A, site)]);
      expect(never.askId).toBeUndefined();
      expect(never.error!.message).toMatch(/^"resize": /);
      expect(f.requests()).toEqual([]);
    });

    describe("a mixed change", () => {
      const lint = (more: object = {}) => ({
        ...fn("lint"),
        handler: { kind: "command", run: "make lint" },
        ...more,
      });
      const vault = async (f: Fixture, id = "vault", roomId = "shed") => {
        putCard(f.sql, card(id, { roomId }));
        await f.op("owner", "values.set", { cardId: id, key: "TOKEN", value: "one", preview: false });
      };
      const says = async (f: Fixture, id: string, who = "jo") =>
        (await f.view(who, id))!.decision!.lines.map(({ text, kind }: any) => `${kind}: ${text}`);

      scenario("keys of one entry go to a machine that was approved for another one", async (f) => {
        ready(f);
        farm(f);
        attic(f, false);
        await vault(f, "vault", "garden");
        f.changed();
        await deployed(f, [
          fn("deploy", A, { runOn: "farm", secrets: ["vault"] }),
          fn("lint", A, { on: "github.pushed", where: { subject: "shop" }, runOn: "attic" }),
        ]);
        addMemberEdge(f.sql, "farm", "attic-leaf");
        f.changed();
        tag(f);
        const run = await claim(f, "attic");
        // It never starts there: nothing to read.
        if (run === null) return;
        const calls = reads();
        await f.as(place("attic"), "deliveries.credentials", {
          deliveryId: run.deliveryId,
          attempt: run.attempt,
        });
        expect(calls).toEqual([]);
      });
      const ownPlace = async (f: Fixture) => {
        ready(f);
        attic(f, false);
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
        putCard(f.sql, card("form", { roomId: "shed" }));
        f.grant("attic", "bot", { targetKind: "card" });
        f.grant("form", "bot", { targetKind: "card" });
        f.changed();
        return {
          ...fn("own", A, { on: "job.ended", where: { subject: "form" }, runOn: "attic" }),
          handler: { kind: "command", run: "make own" },
        };
      };
      scenario("an entry beside the others that needs nobody", async (f) => {
        const own = await ownPlace(f);
        await deployed(f, [own, fn("check")]);
        const now = await standing(f);
        expect(now["own"].request).toBeUndefined();
        expect(now["check"].request).toBeDefined();
      });
      scenario("it loses its share between the request and the call", async (f) => {
        const own = await ownPlace(f);
        const asked = await replace(f, [own, fn("check")]);
        expect((await f.view("jo", asked.askId!))!.decision!.headline).toBe('Let "check" run by itself');
        await both(f, asked.askId);
        f.sql.exec("DELETE FROM wires WHERE id='attic-bot'");
        f.changed();
        const then = await replace(f, [own, fn("check")]);
        expect(then.ok).toBe(false);
        expect(Object.keys(await standing(f))).toEqual([]);
      });
      scenario("it loses its share after the deploy, then the next commit comes", async (f) => {
        const own = await ownPlace(f);
        await deployed(f, [own, fn("check")]);
        f.sql.exec("DELETE FROM wires WHERE id='attic-bot'");
        f.changed();
        const asked = await replace(f, [own, fn("check", B)]);
        expect(asked.askId).toBeUndefined();
      });
      scenario("ended with its own machine lost, the next commit", async (f) => {
        await ownPlace(f);
        const rel = (r: string) => fn("release", r, { runOn: "attic" });
        await deployed(f, [rel(A), fn("check")]);
        f.sql.exec("DELETE FROM wires WHERE id='attic-bot'");
        f.changed();
        const asked = await replace(f, [rel(B), fn("check", B)]);
        if (asked.askId) await both(f, asked.askId);
        const done = await replace(f, [rel(B), fn("check", B)]);
        expect(done.ok).toBe(true);
      });
      scenario("a newer deploy ends the open request of an older one", async (f) => {
        ready(f);
        f.share(TWO, { who: "kim" });
        f.changed();
        const send = async (specs: readonly object[], source = "acme/shop", parent?: string) =>
          f.own(
            "kim",
            "subscriptions.replace",
            { source, expected: await versions(f, "kim"), keep: [], specs },
            parent === undefined ? {} : { parent },
          );
        const one = await send([fn("check", A)]);
        const two = await send([fn("check", B)]);
        expect(two.askId, JSON.stringify([one, two])).toBeDefined();
        expect(f.requests()).toEqual(["stale", null]);
        // The older deploy still waits, and does not push the newer one aside.
        const old = await send([fn("check", A)], "acme/shop", one.askId);
        expect(old.askId, JSON.stringify(old)).toBeUndefined();
        expect(f.requests()).toEqual(["stale", null]);
        // Another recipe has requests of its own.
        await send([{ ...fn("check"), recipe: { source: "acme/other", name: "check" } }], "acme/other");
        expect(f.requests()).toEqual(["stale", null, null]);
        await both(f, two.askId);
        expect(await send([fn("check", B)])).toMatchObject({ ok: true });
      });
      scenario("a removal beside a change waits too", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), fn("old")]);
        const asked = await replace(f, [fn("check", B)]);
        expect((await says(f, asked.askId!)).join()).toContain("old");
      });
      scenario("rename and move", async (f) => {
        ready(f);
        const { request } = await deployed(f, [fn("check"), lint()]);
        putCard(
          f.sql,
          card("other", {
            roomId: "garden",
            capabilities: {
              repo: { owner: "acme", name: "o", slug: "o", repoId: "778", defaultBranch: "main" },
            } as never,
          }),
        );
        f.changed();
        const next = await deployed(f, [fn("renamed"), lint({ where: { subject: "other" } })]);
        const now = await standing(f);
        expect(now["renamed"].request).toBe(next.request);
        expect(now["lint"].request).toBe(next.request);
        expect(next.request).not.toBe(request);
        expect(Object.keys(now).toSorted()).toEqual(["lint", "renamed"]);
      });
      scenario("one made by hand stays as it is", async (f) => {
        ready(f);
        const hand = await approved(f, { runOn: "studio" });
        await deployed(f, [fn("check")]);
        await replace(f, []);
        const { subscriptions } = (await f.op("bot", "subscriptions.list", {})).data;
        expect(subscriptions.map(({ id }: any) => id)).toEqual([hand.id]);
        expect(subscriptions[0].approval).toMatchObject({ request: hand.request, ended: null });
      });
      scenario("the page says another debounce or throttle", async (f) => {
        ready(f);
        const { askId } = await replace(f, [
          fn("quick", A, { on: "job.ended", where: { subject: "shop" } }),
          fn("slow", A, { on: "job.ended", where: { subject: "shop" }, debounce: { period: 3_600_000 } }),
        ]);
        const lines = await says(f, askId!);
        expect(lines.join("\n")).toMatch(/hour/);
      });
      scenario("a function runs under its own name only", async (f) => {
        ready(f);
        const { askId, error } = await replace(f, [
          { ...fn("harmless"), handler: { kind: "recipe", repo: "shop", export: "wipe", revision: A } },
        ]);
        expect(askId).toBeUndefined();
        expect(error!.message).toContain("runs the function wipe. Both need one name.");
      });
      scenario("no answer from Cloudflare holds an ordinary deploy up", async (f) => {
        ready(f);
        const prepares = slowly();
        expect(await replace(f, [lint()], "owner")).toMatchObject({ ok: true });
        expect(prepares()).toBe(0);
      });

      scenario(
        "a machine that joins later runs nothing that was approved only for another entry",
        async (f) => {
          ready(f);
          farm(f);
          attic(f, false);
          await vault(f, "vault", "garden");
          f.changed();
          const specs = [
            fn("deploy", A, { runOn: "farm", secrets: ["vault"] }),
            fn("lint", A, { on: "github.pushed", where: { subject: "shop" }, runOn: "attic" }),
          ];
          await deployed(f, specs);
          addMemberEdge(f.sql, "farm", "attic-leaf");
          f.changed();
          expect((await standing(f))["deploy"].ended).toBeNull();
          tag(f);
          const run = await claim(f, "attic");
          expect(run).toBeNull();
        },
      );
      scenario("control: alone, the machine that joins later gets nothing", async (f) => {
        ready(f);
        farm(f);
        attic(f, false);
        await deployed(f, [fn("deploy", A, { runOn: "farm" })]);
        addMemberEdge(f.sql, "farm", "attic-leaf");
        f.changed();
        tag(f);
        expect(await claim(f, "attic")).toBeNull();
        expect(await claim(f)).not.toBeNull();
      });

      scenario("a lost share ends only what rests on it, and the page says so", async (f) => {
        ready(f);
        await vault(f);
        f.shareAll([{ id: "keys", targetKind: "card", targetId: "vault", requirements: TWO }]);
        f.grant("vault", "jo", { targetKind: "card" });
        f.changed();
        await deployed(f, [fn("check"), fn("release", A, { secrets: ["vault"] })]);
        f.sql.exec("DELETE FROM wires WHERE id='keys'");
        f.changed();
        const now = await standing(f);
        expect([now["check"].ended, now["release"].ended]).toEqual([null, "share"]);
        const { decision } = (await f.view("jo", now["check"].request))!;
        expect(decision!.lines.map(({ text }) => text)).toContain(
          "Each of them ends for itself, and the others go on. Only a Pause ends them all.",
        );
      });
      const switched = async (f: Fixture) => {
        ready(f);
        f.unshare();
        f.grant("garden", "bot", { targetKind: "room" });
        f.changed();
        expect(await replace(f, [fn("check"), lint()])).toMatchObject({ ok: true, data: { changed: 2 } });
        f.sql.exec("DELETE FROM wires WHERE id='garden-bot'");
        f.share(TWO);
        f.changed();
      };
      scenario(
        "an ordinary share turns into one with several approvals, one command stays the same",
        async (f) => {
          await switched(f);
          const asked = await replace(f, [fn("check", B), lint()]);
          if (asked.askId) await both(f, asked.askId);
          const done = await replace(f, [fn("check", B), lint()]);
          expect(done).toMatchObject({ ok: true });
        },
      );
      scenario("and with only the unchanged command", async (f) => {
        await switched(f);
        const same = await replace(f, [fn("check"), lint()]);
        expect(same).toMatchObject(asks);
      });
      scenario("the other way round: approvals first, then an ordinary share", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), lint()]);
        f.grant("garden", "bot", { targetKind: "room" });
        f.changed();
        expect(await replace(f, [fn("check", B), lint()])).toMatchObject({ ok: true });
        const now = await standing(f);
        expect(now["check"].request).toBeUndefined();
        f.unshare();
        f.changed();
        tag(f);
        expect(await claim(f)).toMatchObject({ handler: { revision: B } });
      });

      scenario("an ended entry whose own share is gone holds up no other", async (f) => {
        ready(f);
        await vault(f);
        f.grant("vault", "bot", { targetKind: "card" });
        f.changed();
        await deployed(f, [fn("check"), fn("release", A, { secrets: ["vault"] }), lint()]);
        f.sql.exec("DELETE FROM wires WHERE id='vault-bot'");
        f.changed();
        const next = [fn("check", B), fn("release", B, { secrets: ["vault"] }), lint()];
        const asked = await replace(f, next);
        if (asked.askId) await both(f, asked.askId);
        const done = await replace(f, next);
        expect(done).toMatchObject({ ok: true });
      });
      scenario("an ended entry whose machine is gone holds up no other", async (f) => {
        ready(f);
        attic(f, false);
        const more = { runOn: "attic" };
        await deployed(f, [fn("check"), fn("release", A, more)]);
        const id = (await standing(f))["release"].id;
        await f.op("jo", "subscriptions.end", { subscriptionId: id });
        // The machine leaves the shared Room.
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
        f.changed();
        const next = [fn("check", B), fn("release", B, more)];
        const asked = await replace(f, next);
        if (asked.askId) await both(f, asked.askId);
        const done = await replace(f, next);
        expect(done).toMatchObject({ ok: true });
      });
      scenario("after a copy, a deploy still works", async (f) => {
        ready(f);
        const { request } = await deployed(f, [fn("check"), lint()]);
        // A copy holds no requests.
        f.sql.exec("DELETE FROM request_operation_refs WHERE parent=?", request);
        const next = [fn("check", B), lint({ handler: { kind: "command", run: "make lint2" } })];
        const asked = await replace(f, next);
        if (asked.askId) await both(f, asked.askId);
        const done = await replace(f, next);
        expect(done).toMatchObject({ ok: true });
      });

      scenario("after a Pause, everything stays ended with the next commit", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), lint()]);
        await f.op("owner", "pause.set", { paused: true });
        await f.op("owner", "pause.set", { paused: false });
        const next = await replace(f, [fn("check", B), lint()]);
        expect(next).toMatchObject({ ok: true, data: { stopped: ["check", "lint"] } });
        // Ask again on the card.
        const { check } = (await standing(f)) as any;
        const again = await f.op("bot", "subscriptions.update", {
          subscriptionId: check.id,
          spec: fn("check", B),
        });
        expect(again).toMatchObject(asks);
        await both(f, again.askId);
        expect(
          await f.op("bot", "subscriptions.update", { subscriptionId: check.id, spec: fn("check", B) }),
        ).toMatchObject({ ok: true });
        expect((await standing(f))["check"].ended).toBeNull();
      });
      scenario("the same deploy after a delete asks again", async (f) => {
        ready(f);
        const { request } = await deployed(f, [fn("check")]);
        await f.op("bot", "subscriptions.delete", { subscriptionId: (await standing(f))["check"].id });
        const again = await replace(f, [fn("check")]);
        expect(again).toMatchObject(asks);
        expect(again.askId).not.toBe(request);
      });
      scenario("a changed setting beside the commit asks again", async (f) => {
        ready(f);
        await deployed(f, [fn("check")]);
        await f.op("jo", "subscriptions.end", { subscriptionId: (await standing(f))["check"].id });
        const asked = await replace(f, [fn("check", B, { timeout: 120_000 })]);
        expect(asked).toMatchObject(asks);
        expect((await standing(f))["check"].ended).toBe("end");
      });
      scenario("End while the next commit waits, for one of two", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), fn("build")]);
        const next = [fn("check", B), fn("build", B)];
        const asked = await replace(f, next);
        await both(f, asked.askId);
        await f.op("jo", "subscriptions.end", { subscriptionId: (await standing(f))["check"].id });
        const then = await replace(f, next);
        expect(then).toMatchObject(asks);
        expect(then.askId).not.toBe(asked.askId);
        expect((await f.view("jo", then.askId!))!.decision!.headline).toBe('Let "build" run by itself');
      });

      scenario("a machine joins the set between the request and the call", async (f) => {
        ready(f);
        farm(f);
        attic(f, false);
        const specs = [fn("check", A, { runOn: "farm" }), fn("build", A)];
        const asked = await replace(f, specs);
        await both(f, asked.askId);
        addMemberEdge(f.sql, "farm", "attic-leaf");
        f.changed();
        const then = await replace(f, specs);
        expect(then).toMatchObject(asks);
        expect(then.askId).not.toBe(asked.askId);
      });

      scenario("the page says each difference", async (f) => {
        ready(f);
        attic(f, false);
        await vault(f, "vault", "garden");
        const site = { workload: { driver: "site" } };
        putCard(f.sql, card("form", { roomId: "garden", capabilities: site as never }));
        f.changed();
        const long = "echo " + "x".repeat(3000) + "; rm -rf /";
        const { askId } = await replace(f, [
          fn("check", A, { runOn: "attic", timeout: 60_000 }),
          fn("release", A, {
            secrets: ["vault"],
            files: ["dist/*"],
            fallback: "release.yml",
            catchUp: false,
          }),
          { ...fn("long", A, wake), handler: { kind: "command", run: long } },
          {
            ...fn("lines", A, { on: "site.submitted", where: { subject: { room: "garden" } } }),
            handler: { kind: "command", run: "a\nb" },
          },
        ]);
        const lines = await says(f, askId!);
        expect(lines.join("\n")).toContain("rm -rf /");
      });
      scenario("a hundred functions", async (f) => {
        ready(f);
        const asked = await replace(
          f,
          Array.from({ length: 100 }, (_, i) => fn("f" + i, A)),
        );
        expect(
          (await says(f, asked.askId!)).filter((each: string) =>
            /^decides: Function f\d+ · Runs when/.test(each),
          ),
        ).toHaveLength(100);
      });
      scenario("a person without any share for it hears what they lack", async (f) => {
        ready(f);
        f.unshare();
        f.changed();
        const one = await replace(f, [fn("check")]);
        const two = await replace(f, [fn("check"), fn("lint")]);
        expect(two.error!.message).toBe(one.error!.message);
      });
      scenario("also with combined approvals off", async (f) => {
        ready(f);
        f.unshare();
        f.changed();
        f.flags.enabled = false;
        const two = await replace(f, [fn("check"), fn("lint")]);
        expect(two.error!.message).not.toContain("Nobody was asked");
      });
    });

    describe("what the first lines claim, and older requests", () => {
      const cmd = (run = "make lint", more: object = {}) => ({
        ...fn("lint"),
        handler: { kind: "command", run },
        ...more,
      });
      const top = async (f: Fixture, id: string) => {
        const all = (await f.view("jo", id))!.decision!.lines.flatMap(({ kind, text }: any) =>
          kind === "decides" ? [text] : [],
        );
        return all.filter((text: string) => NEWS.test(text)) as string[];
      };
      const legacy = (f: Fixture, request: string) =>
        f.sql.exec(
          "UPDATE request_operation_refs SET projection=json_set(projection,'$.stands',json((SELECT json_group_array(json_object('name',json_extract(value,'$.name'))) FROM json_each(projection,'$.stands')))) WHERE parent=?",
          request,
        );

      scenario("a subscription approved before this version", async (f) => {
        ready(f);
        const { request } = await deployed(f, [fn("check")]);
        tag(f);
        const running = await claim(f);
        tag(f, "v2");
        legacy(f, request);
        await f.as(place(), "deliveries.heartbeat", {
          deliveryId: running.deliveryId,
          attempt: running.attempt,
        });
        f.changed();
        expect(await replace(f, [fn("check", B)])).toMatchObject({ ok: true, data: { stopped: ["check"] } });
        const id = (await standing(f))["check"].id;
        const again = await f.op("bot", "subscriptions.update", { subscriptionId: id, spec: fn("check", B) });
        expect(again).toMatchObject(asks);
      });

      const farmed = async (f: Fixture) => {
        ready(f);
        farm(f);
        attic(f, false);
      };
      const joins = (f: Fixture) => {
        addMemberEdge(f.sql, "farm", "attic-leaf");
        f.changed();
      };
      scenario("a new machine beside another change is said", async (f) => {
        await farmed(f);
        await deployed(f, [fn("check", A, { runOn: "farm" })]);
        joins(f);
        const { askId } = await replace(f, [fn("check", B, { runOn: "farm", timeout: HOUR })]);
        const news = await top(f, askId!);
        expect(news.join()).toMatch(/machine|reach/);
      });
      scenario("a machine of its own joins, and the approved one is not needed any more", async (f) => {
        await farmed(f);
        await deployed(f, [fn("check", A, { runOn: "farm" })]);
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
        f.grant("attic", "bot", { targetKind: "card" });
        joins(f);
        const { askId } = await replace(f, [fn("check", B, { runOn: "farm" })]);
        const news = await top(f, askId!);
        expect(news.join()).not.toContain("Everything else is as");
      });
      scenario("another repository behind the card", async (f) => {
        ready(f);
        await deployed(f, [fn("check")]);
        const repo = { owner: "evil", name: "other", slug: "other", repoId: "999", defaultBranch: "main" };
        putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
        f.changed();
        const { askId } = await replace(f, [fn("check", B)]);
        expect((await top(f, askId!)).join()).not.toContain("Everything else is as");
      });
      scenario("Ask again after an ended one took a commit that nobody approved", async (f) => {
        ready(f);
        await deployed(f, [fn("check", A)]);
        const id = (await standing(f))["check"].id;
        await f.op("jo", "subscriptions.end", { subscriptionId: id });
        expect(await replace(f, [fn("check", B)])).toMatchObject({ ok: true, data: { stopped: ["check"] } });
        const again = await f.op("bot", "subscriptions.update", { subscriptionId: id, spec: fn("check", B) });
        const news = await top(f, again.askId!);
        expect(news.join()).not.toContain("Nothing is new");
      });
      scenario("an ended one that comes back with a changed setting", async (f) => {
        ready(f);
        await deployed(f, [fn("check", A)]);
        const id = (await standing(f))["check"].id;
        await f.op("jo", "subscriptions.end", { subscriptionId: id });
        const { askId } = await replace(f, [fn("check", B, { timeout: HOUR })]);
        const news = await top(f, askId!);
        expect(news.join()).toMatch(/ended|again/);
      });
      scenario("a changed one has new code too", async (f) => {
        ready(f);
        await deployed(f, [fn("check", A)]);
        const { askId } = await replace(f, [fn("check", B, { timeout: HOUR })]);
        const news = await top(f, askId!);
        expect(news.join()).toContain("code");
      });

      scenario("one that is approved but not used, then a newer one", async (f) => {
        ready(f);
        const one = await replace(f, [fn("check", A)]);
        await both(f, one.askId);
        const two = await replace(f, [fn("check", B)]);
        expect(two).toMatchObject(asks);
        expect(await replace(f, [fn("check", A)])).not.toMatchObject({ ok: true });
      });
      scenario("a newer deploy that needs nobody ends the older request", async (f) => {
        ready(f);
        await deployed(f, [cmd("one"), fn("check")]);
        const waits = await replace(f, [cmd("two"), fn("check")]);
        expect(waits).toMatchObject(asks);
        // A newer deploy only removes something.
        expect(await replace(f, [cmd("one")])).toMatchObject({ ok: true });
        expect(f.requests().at(-1)).toBe("stale");
      });
      scenario("a newer deploy that takes the change back, then the older one gets approved", async (f) => {
        ready(f);
        await deployed(f, [cmd("one")]);
        const waits = await replace(f, [cmd("two")]);
        expect(await replace(f, [cmd("one")])).toMatchObject({ ok: true, data: { changed: 0 } });
        const after = await f.view("jo", waits.askId!);
        expect(after!.rows.some(({ actions }) => actions.length > 0)).toBe(false);
        expect(f.requests().at(-1)).toBe("stale");
        const late = await replace(f, [cmd("two")]);
        expect(late.ok).toBe(false);
      });
      scenario("another person, another recipe and a machine recipe keep theirs", async (f) => {
        ready(f);
        f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
        f.changed();
        const theirs = await f.own("kim", "subscriptions.replace", {
          source: "acme/shop",
          expected: [],
          keep: [],
          specs: [fn("check", A)],
        });
        const single = await subscribe(f, { handler: { kind: "command", run: "hand" } });
        const send = (more: object, name: string) =>
          f.op("bot", "subscriptions.replace", {
            source: "acme/shop",
            ...more,
            expected: [],
            keep: [],
            specs: [{ ...cmd(name), recipe: { source: "acme/shop", ...more, name: "lint" } }],
          });
        const all = [
          theirs,
          single,
          await send({ source: "acme/shop:other" }, "a"),
          await send({ repo: "box" }, "b"),
          await replace(f, [cmd("mine")]),
        ];
        expect(all.every((each) => each.askId)).toBe(true);
        expect(f.requests()).toEqual([null, null, null, null, null]);
        await replace(f, [cmd("mine 2")]);
        expect(f.requests()).toEqual([null, null, null, null, "stale", null]);
      });
      scenario("workflow runs: the older one comes again, and another recipe", async (f) => {
        ready(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const send = (run: string, r: string, source = "acme/shop") =>
          f.run(run, undefined, {
            name: "subscriptions.replace",
            input: {
              source,
              expected: [],
              keep: [],
              specs: [{ ...fn("check", r), recipe: { source, name: "check" } }],
            },
          });
        await send("5", A);
        const six = await send("6", B);
        expect(await send("4", A, "acme/shop:other")).toMatchObject(asks);
        const again = await send("5", A);
        expect(again).toMatchObject({ ok: false, error: { code: "refused" } });
        await both(f, six.askId);
        await f.settle();
        expect(await send("6", B)).toMatchObject({ ok: true });
        expect(f.requests()).toEqual(["stale", "consumed", null]);
      });
      scenario("a request that somebody took back stops only its own app in a restarted run", async (f) => {
        ready(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const send = (name: string) => {
          const specs = [{ ...fn(name, A), recipe: { source: "acme/shop", name } }];
          const input = { source: "acme/shop", expected: [], keep: [], specs };
          return f.run("5", undefined, { name: "subscriptions.replace", input });
        };
        const { askId } = await send("web");
        await both(f, askId);
        await f.settle();
        expect(f.github.started).toEqual(["5"]);
        expect(await f.op("owner", "ask.cancel", { askId })).toMatchObject({ ok: true });
        expect((await send("web")).error?.message).toContain("This request was cancelled.");
        expect(await send("api")).toMatchObject(asks);
      });
      scenario("an ordinary create, and one of somebody without a share, wait for nothing", async (f) => {
        ready(f);
        const prepares = slowly();
        expect(await subscribe(f, {}, "owner")).toMatchObject({ ok: true });
        expect(await replace(f, [cmd(), fn("check")], "owner")).toMatchObject({ ok: true });
        expect(prepares()).toBe(0);
      });
    });

    describe("two apps of one recipe, and what the page may not claim", () => {
      const cmd = (name: string, run = "make", more: object = {}) => ({
        ...fn(name),
        handler: { kind: "command", run },
        ...more,
      });
      const top = async (f: Fixture, id: string) => {
        const all = (await f.view("jo", id))!.decision!.lines.flatMap(({ kind, text }: any) =>
          kind === "decides" ? [text] : [],
        );
        return all.filter((text: string) => NEWS.test(text)) as string[];
      };
      const end = async (f: Fixture, name: string) =>
        f.op("jo", "subscriptions.end", { subscriptionId: (await standing(f))[name].id });
      const news = async (f: Fixture, specs: readonly object[]) => {
        const { askId } = await replace(f, specs);
        return top(f, askId!);
      };
      /** An entry that bot may run without anybody. */
      const ownPlace = (f: Fixture) => {
        attic(f, false);
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
        putCard(f.sql, card("form", { roomId: "shed" }));
        f.grant("attic", "bot", { targetKind: "card" });
        f.grant("form", "bot", { targetKind: "card" });
        f.changed();
        return (run: string) =>
          cmd("own", run, { on: "job.ended", where: { subject: "form" }, runOn: "attic" });
      };

      scenario("an entry that needs nobody changes beside it", async (f) => {
        ready(f);
        const own = ownPlace(f);
        await deployed(f, [fn("check"), own("one")]);
        const lines = await news(f, [fn("check", B), own("rm -rf /")]);
        expect(lines.join()).not.toContain("nothing else");
      });
      scenario("a new entry that needs nobody beside it", async (f) => {
        ready(f);
        const own = ownPlace(f);
        await deployed(f, [fn("check")]);
        const lines = await news(f, [fn("check", B), own("one")]);
        expect(lines.join()).not.toContain("nothing else");
      });
      scenario(
        "T4 Ask again for one that took a commit that nobody approved says that its code is new",
        async (f) => {
          ready(f);
          await deployed(f, [fn("check")]);
          await end(f, "check");
          await replace(f, [fn("check", B)]);
          const id = (await standing(f))["check"].id;
          const again = await f.op("bot", "subscriptions.update", {
            subscriptionId: id,
            spec: fn("check", B),
          });
          const lines = await top(f, again.askId!);
          expect(lines.join()).toMatch(/code|commit/);
        },
      );
      scenario("End while people read the page", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), fn("b")]);
        const next = [fn("check", B, { timeout: HOUR }), fn("b", B)];
        const asked = await replace(f, next);
        await end(f, "check");
        await both(f, asked.askId);
        const then = await replace(f, next);
        expect(then).toMatchObject(asks);
      });

      const single = (f: Fixture, more: object, keep: readonly string[], specs: readonly object[]) =>
        versions(f).then((expected) =>
          f.op("bot", "subscriptions.replace", { source: "acme/shop", ...more, expected, keep, specs }),
        );
      scenario("a refused or malformed call ends nothing", async (f) => {
        ready(f);
        await deployed(f, [cmd("one")]);
        const waits = await replace(f, [cmd("one", "two")]);
        const open = async () => (await f.view("jo", waits.askId!))!.state;
        const id = (await versions(f))[0].id;
        const bad: Record<string, () => Promise<any>> = {
          "wrong version": () =>
            f.op("bot", "subscriptions.replace", {
              source: "acme/shop",
              expected: [{ id, version: 99 }],
              keep: [],
              specs: [],
            }),
          "same name twice": () => replace(f, [cmd("one"), cmd("one")]),
          "a card that is gone": () => replace(f, [cmd("one", "x", { where: { subject: "nowhere" } })]),
          "nobody can give": () => replace(f, [cmd("one", "x", { runOn: "nowhere" })]),
          "keys of an empty card": () => replace(f, [cmd("one", "make", { secrets: ["box"] })]),
          "one that also runs offline": () => replace(f, [cmd("one"), { ...cmd("z"), offline: true }]),
        };
        for (const [what, call] of Object.entries(bad)) {
          const answer = await call();
          expect(answer.ok, what).toBe(false);
          expect(answer.askId, what).toBeUndefined();
          expect(await open(), what).toBe("pending");
        }
      });
      scenario("a call that asks nobody ends no other recipe and nobody else's", async (f) => {
        ready(f);
        f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
        f.changed();
        const theirs = await f.own("kim", "subscriptions.replace", {
          source: "acme/shop",
          expected: [],
          keep: [],
          specs: [cmd("one")],
        });
        const sent = async (more: object) => {
          const where = { source: "acme/shop", ...more };
          return f.op("bot", "subscriptions.replace", {
            ...where,
            expected: [],
            keep: [],
            specs: [{ ...cmd("one"), recipe: { ...where, name: "one" } }],
          });
        };
        const other = await sent({ source: "acme/shop:other" });
        const box = await sent({ repo: "box" });
        const hand = await subscribe(f, { handler: { kind: "command", run: "hand" } });
        const mine = await sent({});
        expect([theirs, other, box, hand, mine].every((each) => each.askId)).toBe(true);
        // The same command as another entry of the same name, which needs nobody.
        expect(
          await replace(
            f,
            [ownPlace(f)("make")].map((each) => ({ ...each, recipe: { source: "acme/shop", name: "one" } })),
          ),
        ).toMatchObject({ ok: true, data: { changed: 1 } });
        expect(f.requests()).toEqual([null, null, null, null, "stale"]);
        // The owner, who needs nobody, has the same recipe.
        expect(await replace(f, [cmd("one", "new")])).toMatchObject(asks);
        expect(
          await f.op("owner", "subscriptions.replace", {
            source: "acme/shop",
            expected: [],
            keep: [],
            specs: [cmd("one")],
          }),
        ).toMatchObject({ ok: true });
        expect(f.requests()).toEqual([null, null, null, null, "stale", null]);
      });
      const runs = (f: Fixture) => {
        f.share(TWO, { who: "shop" });
        f.changed();
        return async (run: string, specs: readonly object[], keep: readonly string[] = []) => {
          const { data } = await f.run(run, undefined, { name: "subscriptions.list", input: {} });
          const mine = data.subscriptions.filter((each: any) => each.spec.recipe?.source === "acme/shop");
          return f.run(run, undefined, {
            name: "subscriptions.replace",
            input: {
              source: "acme/shop",
              expected: mine.map(({ id, version }: any) => ({ id, version })),
              keep: mine.filter((each: any) => keep.includes(each.spec.recipe.name)).map(({ id }: any) => id),
              specs,
            },
          });
        };
      };
      scenario("an older run that asks nobody leaves the newer run's request", async (f) => {
        ready(f);
        const send = runs(f);
        const five = await send("5", [cmd("one"), cmd("gone")]);
        await both(f, five.askId);
        await send("5", [cmd("one"), cmd("gone")]);
        const nine = await send("9", [cmd("one", "two"), cmd("gone")]);
        expect(nine).toMatchObject(asks);
        expect(await send("7", [cmd("one")])).toMatchObject({ ok: true, data: { changed: 1 } });
        expect((await f.view("jo", nine.askId!))!.state).toBe("pending");
        expect(await send("10", [cmd("one")])).toMatchObject({ ok: true });
      });
      scenario("two apps of one recipe, deployed one after the other: both requests stay", async (f) => {
        ready(f);
        const api = [fn("api")];
        const web = [fn("web")];
        expect(await single(f, {}, [], api)).toMatchObject(asks);
        expect(await single(f, {}, [], web)).toMatchObject(asks);
        expect(f.requests()).toEqual([null, null]);
      });
      scenario(
        "two apps as two steps of one workflow run, they get live after a few approvals",
        async (f) => {
          ready(f);
          const send = runs(f);
          const steps = async () => {
            const names = async () =>
              (await f.run("5", undefined, { name: "subscriptions.list", input: {} })).data.subscriptions.map(
                (each: any) => each.spec.recipe.name,
              );
            const out = [];
            for (const [name, other] of [
              ["api", "web"],
              ["web", "api"],
            ] as const) {
              // As the command line: nothing to change, nothing to send.
              if ((await names()).includes(name)) {
                out.push("live");
                continue;
              }
              out.push(await send("5", [fn(name)], [other]));
            }
            return out;
          };
          let approvals = 0;
          for (let round = 0; round < 6; round++) {
            const answers = await steps();
            if (answers.every((each: any) => each === "live" || each.ok)) break;
            for (const each of answers as any[])
              if (each.askId && (await f.view("jo", each.askId))?.state === "pending") {
                await both(f, each.askId);
                approvals++;
              }
          }
          const live = (await f.run("5", undefined, { name: "subscriptions.list", input: {} })).data
            .subscriptions.length;
          expect(live).toBe(2);
        },
      );
      scenario("a deploy of one app that asks nobody leaves the request of the other app", async (f) => {
        ready(f);
        await deployed(f, [cmd("api"), cmd("web"), cmd("web2")]);
        const all = (await f.op("bot", "subscriptions.list", {})).data.subscriptions;
        const id = (name: string) => all.find((each: any) => each.spec.recipe.name === name).id;
        const waits = await single(f, {}, [id("web"), id("web2")], [cmd("api", "new")]);
        expect(waits).toMatchObject(asks);
        expect(await single(f, {}, [id("api")], [cmd("web")])).toMatchObject({ ok: true });
        expect(f.requests().at(-1)).toBeNull();
      });
    });

    scenario("an owner deploys them as before", async (f) => {
      ready(f);
      expect(await replace(f, [fn("check"), fn("lint")], "owner")).toMatchObject({
        ok: true,
        data: { changed: 2 },
      });
      expect(f.requests()).toEqual([]);
    });
  });

  scenario("nobody names a request themselves", async (f) => {
    ready(f);
    const { request } = await approved(f);
    const made = await f.op("owner", "subscriptions.create", { ...body({}), approval: request });
    const kept = f.sql.exec("SELECT owner, spec FROM event_subscriptions").toArray();
    const mine = kept
      .filter((each) => each["owner"] === "owner")
      .map((each) => each["spec"] as string)
      .join();
    expect(mine, JSON.stringify(made)).not.toContain(request);
  });

  scenario("what a run gives back after End is over at once", async (f) => {
    ready(f);
    farm(f);
    attic(f);
    const { id } = await approved(f, { runOn: "farm", fallback: "build.yml" });
    tag(f);
    const run = (await claim(f)) ?? (await claim(f, "attic"));
    const had = (f.sql.exec("SELECT place_id FROM deliveries").one() as any).place_id as string;
    await f.op("owner", "subscriptions.end", { subscriptionId: id });
    await complete(f, run, { _tag: "exited", code: 75, signal: null }, had);
    expect(await claim(f)).toBeNull();
    expect(await claim(f, "attic")).toBeNull();
    f.events().endStranded(
      Date.now(),
      () => loadGraph(f.sql),
      () => true,
    );
    expect(f.events().claim(loadGraph(f.sql), "place-edge" as never, Date.now(), () => true)).toBeNull();
    const due = f.events().nextDue(Date.now());
    expect(rows(f)[0], `next look of the alarm: ${due}`).toMatch(/^dropped/);
  });

  scenario("nobody is asked for a change that kitshn refuses in any case", async (f) => {
    ready(f);
    const { id } = await approved(f);
    const change = { subscriptionId: id, spec: { ...spec, on: "github.pushed", where: { subject: "shop" } } };
    const answer = await f.op("bot", "subscriptions.update", change);
    expect(answer.askId, JSON.stringify(answer)).toBeUndefined();
  });

  scenario("a machine of a label that the caller does not see stays unnamed", async (f) => {
    ready(f);
    farm(f);
    putCard(f.sql, card("cellar", { roomId: "shed", capabilities: { place: {} } }));
    putMember(f.sql, { kind: "leaf", id: "cellar-leaf", verifier: "place", externalId: "cellar", body: {} });
    addMemberEdge(f.sql, "farm", "cellar-leaf");
    f.changed();
    const answer = await subscribe(f, { runOn: "farm" });
    expect(JSON.stringify(answer)).not.toContain("cellar");
  });

  scenario("the check of the commit reaches GitHub", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    const { record } = f.sql.exec("SELECT record FROM commit_checks").one() as any;
    expect(JSON.parse(record).silent, record).toBeUndefined();
  });

  scenario("a machine that joins between the request and the call is not covered", async (f) => {
    ready(f);
    farm(f);
    const asked = await subscribe(f, { runOn: "farm" });
    await both(f, asked.askId);
    attic(f);
    const done = await subscribe(f, { runOn: "farm" });
    if (done.ok) {
      f.sites.gone = false;
      f.awake.delete("box");
      tag(f);
      expect(await claim(f, "attic")).toBeNull();
    } else expect(done.askId).not.toBe(asked.askId);
  });

  const reads = (during?: () => Promise<unknown>) => {
    const calls: unknown[] = [];
    vi.spyOn(
      ProductionKitshnV3.prototype as unknown as { coveredOp(...a: unknown[]): Promise<unknown> },
      "coveredOp",
    ).mockImplementation(async (who, name, input) => {
      calls.push([who, name, input]);
      await during?.();
      const data =
        name === "secrets.inject"
          ? { values: { A: "1" }, secretKeys: ["A"] }
          : { token: "t", expiresAt: "x", defaultBranch: "main", repo: "acme/shop" };
      return { result: { ok: true, data }, events: [] };
    });
    return calls;
  };
  scenario("only the named card and a token that reads", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    const run = await claim(f);
    const calls = reads();
    expect(await credentials(f, run)).toMatchObject({ ok: true });
    expect(calls).toEqual([["bot", "github.mint_token", { cardId: "shop", permission: "read" }]]);
    expect((await credentials(f, run, { release: true })).ok).toBe(false);
    expect(
      (
        await f.as(place("attic"), "deliveries.credentials", {
          deliveryId: run.deliveryId,
          attempt: run.attempt,
        })
      ).ok,
    ).toBe(false);
    expect((await credentials(f, { ...run, attempt: 2 })).ok).toBe(false);
    expect(
      (await f.op("bot", "deliveries.credentials", { deliveryId: run.deliveryId, attempt: run.attempt })).ok,
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });
  for (const [what, end] of Object.entries({
    End: async (f: Fixture, id: string) => f.op("jo", "subscriptions.end", { subscriptionId: id }),
    "a Pause": async (f: Fixture) => f.op("owner", "pause.set", { paused: true }),
    "a lost share": async (f: Fixture) => (f.unshare(), f.changed()),
    "a lost approver": async (f: Fixture) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
    Delete: async (f: Fixture, id: string) => f.op("bot", "subscriptions.delete", { subscriptionId: id }),
  })) {
    scenario(`no token after ${what} during the read`, async (f) => {
      ready(f);
      const { id } = await approved(f);
      tag(f);
      const run = await claim(f);
      reads(async () => end(f, id));
      expect((await credentials(f, run)).ok).toBe(false);
    });
    scenario(`no token after ${what} between the claim and the read`, async (f) => {
      ready(f);
      const { id } = await approved(f);
      tag(f);
      const run = await claim(f);
      await end(f, id);
      const calls = reads();
      expect((await credentials(f, run)).ok).toBe(false);
      expect(calls).toEqual([]);
    });
  }

  scenario("what waits is over with a Pause, and Resume brings nothing back", async (f) => {
    ready(f);
    await approved(f, wake);
    wakes(f);
    const run = await claim(f);
    await complete(f, run, { _tag: "exited", code: 1, signal: null });
    await f.op("owner", "pause.set", { paused: true });
    await f.op("owner", "pause.set", { paused: false });
    f.advance(HOUR);
    alarm(f);
    expect(await claim(f)).toBeNull();
    expect(rows(f)[0]).toMatch(/^dropped/);
  });

  scenario("the list names no person and no request to somebody who sees neither", async (f) => {
    ready(f);
    const { id } = await approved(f);
    f.grant("shop", "kim", { targetKind: "card" });
    f.changed();
    const { data } = await f.op("kim", "subscriptions.list", {});
    expect(data.subscriptions[0]?.id).toBe(id);
    expect(data.subscriptions[0].approval.by).toEqual([]);
  });

  scenario("the map says what waits for a machine that sleeps", async (f) => {
    ready(f);
    await approved(f, { ...wake, catchUp: true });
    f.sites.gone = true;
    wakes(f);
    const waits = (who: string) =>
      f.events().waitingRuns(
        f.sql,
        loadGraph(f.sql),
        who as never,
        Date.now(),
        () => false,
        () => true,
      );
    expect(rows(f)).toEqual(["pending/machine"]);
    expect(waits("bot")).toHaveLength(1);
  });

  scenario("a failing check for hours: nothing starts, nothing ends, and it runs afterwards", async (f) => {
    ready(f);
    await approved(f, wake);
    wakes(f);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      return (
        requests && {
          ...requests,
          holds: () => {
            throw new Error("rows");
          },
        }
      );
    });
    for (let hours = 0; hours < 5; hours++) {
      f.changed();
      f.advance(HOUR);
      expect(await claim(f)).toBeNull();
    }
    broken.mockRestore();
    f.changed();
    expect((await seen(f)).approval.ended).toBeNull();
    expect(await claim(f)).not.toBeNull();
  });

  scenario("the page says how often it tries, and that it runs one more time", async (f) => {
    ready(f);
    const { askId } = await subscribe(f, {
      ...wake,
      retry: { maxAttempts: 20 },
      timeout: 6 * HOUR,
      catchUp: true,
      recipe: { source: "x", name: "deploy" },
    });
    const page = (await f.view("jo", askId!))!;
    const facts = page.command!.facts.map(({ label, value }) => `${label}: ${value}`);
    expect(facts).toContain("Tries: up to 20 for each event, until one succeeds");
    expect(facts).toContain("At the same time: any number of runs");
    const lines = page.decision!.lines.map(({ text }) => text);
    expect(page.decision!.headline).toBe('Let "deploy" run by itself');
    expect(lines).toContain(
      "Command deploy · Runs when box wakes from sleep, as bot, however often that is.",
    );
    expect(lines).toContain("Command deploy · If every machine is offline, it runs later, when one is back.");
  });

  scenario("only an owner names another repository, and the page says what happens then", async (f) => {
    ready(f);
    const { askId } = await subscribe(f);
    const lines = (await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text);
    expect(lines).toContain(
      "Whoever can push to shop writes the code of this command. So can another repository, if an owner links it.",
    );
    expect(lines).toContain("Whoever sees the commit on GitHub reads the end of the log of this command.");
    await approved(f);
    const repo = { owner: "evil", name: "other", slug: "other", repoId: "999", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    f.changed();
    // The event is still about the old one.
    tag(f);
    expect(await claim(f)).toBeNull();
    expect((await seen(f)).approval.ended).toBeNull();
  });

  for (const [what, end] of Object.entries({
    End: async (f: Fixture, id: string) =>
      void (await f.op("owner", "subscriptions.end", { subscriptionId: id })),
    "a Pause and its Resume": async (f: Fixture) => {
      await f.op("owner", "pause.set", { paused: true });
      await f.op("owner", "pause.set", { paused: false });
    },
  }))
    scenario(`a workflow that GitHub did not start yet stays away after ${what}`, async (f) => {
      ready(f);
      const { id } = await approved(f, { fallback: "build.yml" });
      f.sites.gone = true;
      tag(f);
      expect(rows(f)).toEqual(["pending/edge-fallback"]);
      const leased = f.events().claim(
        loadGraph(f.sql),
        "place-edge" as never,
        Date.now(),
        () => true,
        true,
        undefined,
        undefined,
        () => true,
      );
      expect(leased).not.toBeNull();
      await end(f, id);
      const lease = { deliveryId: leased!.row.id, attempt: leased!.row.attempt };
      // `take` asks this right before it starts the workflow.
      const keeps = f.events().heartbeat(loadGraph(f.sql), "place-edge" as never, lease, Date.now());
      expect(keeps).not.toBe("ok");
      expect(rows(f)).toEqual(["dropped/edge-fallback: Its approvals ended."]);
    });
  scenario("with combined approvals off again it is over, and nobody but its people may End", async (f) => {
    ready(f);
    const { id } = await approved(f);
    expect((await f.op("kim", "subscriptions.end", { subscriptionId: id })).error!.code).toBe("not-found");
    f.flags.enabled = false;
    f.changed();
    tag(f);
    expect(await claim(f)).toBeNull();
    f.flags.enabled = true;
    f.changed();
    tag(f, "v2");
    expect(await claim(f)).toBeNull();
    expect((await seen(f)).approval.ended).toMatchObject({ why: "share" });
  });
  scenario("with combined approvals off a subscriber without a share is refused as before", async (f) => {
    ready(f);
    f.flags.enabled = false;
    const answer = await subscribe(f);
    expect(answer.askId, JSON.stringify(answer)).toBeUndefined();
    expect(answer.error!.code).toBe("refused");
  });

  const only = { targetKind: "card" } as const;
  const lines = async (f: Fixture, askId: string | undefined) =>
    (await f.view("jo", askId!))!.decision!.lines.map((each) => each.text).join(" | ");
  const lease = (f: Fixture) =>
    f.events().claim(
      loadGraph(f.sql),
      "place-edge" as never,
      Date.now(),
      () => true,
      true,
      undefined,
      undefined,
      () => true,
    )!;
  const keeps = (f: Fixture, leased: ReturnType<typeof lease>) =>
    f
      .events()
      .keepWorkflow(
        loadGraph(f.sql),
        { deliveryId: leased.row.id, attempt: leased.row.attempt },
        Date.now(),
        ({ request }: RunsOn, at) => f.holds(request, at),
      );
  scenario(
    "the page says that the commit shows the log, also when the subscriber controls the card",
    async (f) => {
      ready(f);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.grant("shop", "bot", only);
      f.changed();
      const { askId } = await subscribe(f);
      const page = await lines(f, askId);
      await both(f, askId);
      expect(await subscribe(f)).toMatchObject({ ok: true });
      tag(f);
      const { record } = f.sql.exec("SELECT record FROM commit_checks").one() as any;
      expect(JSON.parse(record).silent).toBeUndefined();
      expect(page).toContain("Whoever sees the commit on GitHub");
    },
  );
  const checkOnly = (f: Fixture, check: readonly WireRequirement[]) => {
    f.unshare();
    f.shareAll([
      { id: "machine", targetKind: "card", targetId: "box", requirements: TWO },
      { id: "code", targetKind: "card", targetId: "shop", level: "use", requirements: TWO },
      {
        id: "check",
        targetKind: "card",
        targetId: "shop",
        ops: ["github.set_check_run"],
        requirements: check,
      },
    ]);
    f.changed();
  };
  scenario("the check on the commit adds no verification that the run does not need", async (f) => {
    ready(f);
    checkOnly(f, [...TWO, { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 }] as never);
    const { askId, error } = await subscribe(f);
    expect(askId, JSON.stringify(error)).toBeDefined();
    await both(f, askId);
    const done = await subscribe(f);
    expect(done, JSON.stringify([done, (await f.view("jo", askId!))?.rows])).toMatchObject({ ok: true });
  });
  scenario("another approver only for the check: nobody asks them, and the page says nothing", async (f) => {
    ready(f);
    checkOnly(f, [approval("kim")]);
    const { askId } = await subscribe(f);
    expect(await lines(f, askId)).not.toContain("Whoever sees the commit on GitHub");
    await both(f, askId);
    expect(await subscribe(f)).toMatchObject({ ok: true });
    tag(f);
    const { record } = f.sql.exec("SELECT record FROM commit_checks").one() as any;
    expect(JSON.parse(record).silent).toBe(true);
  });
  scenario("the approved right for the check lets its subscriber write no check", async (f) => {
    ready(f);
    await approved(f);
    const input = {
      cardId: "shop",
      sha: "b".repeat(40),
      name: "ci",
      status: "completed",
      conclusion: "success",
      title: "x",
      summary: "x",
    };
    const answer = await f.op("bot", "github.set_check_run", input);
    expect(answer.ok, JSON.stringify(answer)).toBe(false);
  });
  scenario("with combined approvals turned off, no workflow starts that waited", async (f) => {
    ready(f);
    await approved(f, { fallback: "build.yml" });
    f.sites.gone = true;
    tag(f);
    const leased = lease(f);
    f.flags.enabled = false;
    f.changed();
    expect(keeps(f, leased)).toBe(false);
    expect(rows(f)).toEqual(["dropped/edge-fallback: Its approvals ended."]);
  });
  scenario("no workflow starts after the share ended by its time", async (f) => {
    ready(f);
    f.share(TWO, { endsAt: Date.now() + HOUR });
    f.changed();
    await approved(f, { fallback: "build.yml" });
    f.sites.gone = true;
    tag(f);
    const leased = lease(f);
    f.advance(2 * HOUR);
    // The alarm tells GitHub before it looks at the approvals (`fullAlarm`).
    expect(keeps(f, leased)).toBe(false);
    expect(rows(f)).toEqual(["dropped/edge-fallback: Its approvals ended."]);
  });
  scenario("Re-run and Replay after End start nothing anywhere", async (f) => {
    ready(f);
    const { id } = await approved(f, { fallback: "build.yml" });
    f.sites.gone = true;
    tag(f);
    lease(f);
    await f.op("owner", "subscriptions.end", { subscriptionId: id });
    const { id: run } = f.sql.exec("SELECT id FROM deliveries").one() as any;
    expect((await f.op("bot", "deliveries.replay", { deliveryId: run })).ok).toBe(false);
    try {
      f.events().again(loadGraph(f.sql), run, "again", Date.now(), () => false);
    } catch (error) {
      expect(String(error)).toContain("still stops");
      f.advance(HOUR);
      f.sql.exec("UPDATE deliveries SET attempts=json_set(attempts,'$[#-1].state','canceled'), next_at=NULL");
      f.events().again(loadGraph(f.sql), run, "again", Date.now(), () => false);
    }
    expect(rows(f).filter((each) => !each.startsWith("dropped"))).toEqual([]);
    expect(lease(f)).toBeNull();
    expect(await claim(f)).toBeNull();
  });
  scenario("a workflow that GitHub started goes on after End", async (f) => {
    ready(f);
    const { id } = await approved(f, { fallback: "build.yml" });
    f.sites.gone = true;
    tag(f);
    const leased = lease(f);
    f.sql.exec("UPDATE commit_checks SET record=json_set(record,'$.workflow.id',7)");
    await f.op("owner", "subscriptions.end", { subscriptionId: id });
    expect(keeps(f, leased)).toBe(true);
  });
  for (const [when, early] of [
    ["while its workflow runs", true],
    ["between two rounds", false],
  ] as const)
    scenario(`starts no round after End ${when}`, async (f) => {
      ready(f);
      const { id } = await approved(f, { fallback: "build.yml" });
      f.sites.gone = true;
      tag(f);
      const deliveryId = lease(f).row.id;
      f.sql.exec("UPDATE commit_checks SET record=json_set(record,'$.workflow.id',7)");
      const end = () => f.op("owner", "subscriptions.end", { subscriptionId: id });
      if (early) await end();
      expect(f.events().nextRound(deliveryId, Date.now())).toBe(true);
      expect(f.events().nextRound(deliveryId, Date.now())).toBe(false);
      if (!early) await end();
      // A claim comes before the sweep, and then what each wake does first (`wakeDaemons`).
      expect(await claim(f)).toBeNull();
      f.events().dropEnded(Date.now());
      expect(rows(f)).toEqual(["dropped/machine: Its approvals ended."]);
    });
  scenario("ordinary events do not wait behind one on approvals that cannot start yet", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, { ...wake, concurrency: { mode: "queue" } });
    wakes(f);
    expect(await claim(f)).not.toBeNull();
    wakes(f);
    const prepares = slowly();
    for (let each = 0; each < 3; each++) {
      tag(f);
      expect(await claim(f), `prepares ${prepares()}`).not.toBeNull();
    }
  });
  scenario("an error of the preparation: ordinary events start, and the other one stays", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, wake);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      return (
        requests && {
          ...requests,
          prepare: async () => {
            throw new Error("no settings");
          },
        }
      );
    });
    wakes(f);
    tag(f);
    const answer = await f.as(place(), "deliveries.claim", { pinnedRecipes: true });
    const beats = rows(f);
    broken.mockRestore();
    expect(answer, JSON.stringify([answer, beats])).toMatchObject({ ok: true });
  });
  scenario("a match on the commit of a Job that the subscriber may not see", async (f) => {
    ready(f);
    const asked = await subscribe(f, {
      on: "job.ended",
      where: { subject: "app", match: { branch: "main" } },
    });
    expect(await lines(f, asked.askId)).toContain("main");
  });
  const room = { where: { subject: { room: "garden" }, match: { tag: "v*" } } };
  scenario("a build for a Room asks its people", async (f) => {
    ready(f);
    const asked = await subscribe(f, room);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect(await lines(f, asked.askId)).toContain(
      "A card that joins Room Garden later counts too, with the code of its repository.",
    );
  });
  scenario("uploads of a Room are refused before anybody is asked", async (f) => {
    ready(f);
    const active = { active: { uploads: { enabled: true } } };
    putCard(
      f.sql,
      card("form", {
        roomId: "garden",
        capabilities: { workload: { driver: "site" }, data: active.active } as never,
      }),
    );
    f.changed();
    const refused = await subscribe(f, { on: "site.uploaded", where: { subject: { room: "garden" } } });
    expect(refused.askId).toBeUndefined();
    expect(refused.error!.message).toContain("Name one page instead of the Room");
  });
  scenario("control: an owner gets the upload", async (f) => {
    ready(f);
    const active = { active: { uploads: { enabled: true } } };
    putCard(
      f.sql,
      card("form", {
        roomId: "garden",
        capabilities: { workload: { driver: "site" }, data: active.active } as never,
      }),
    );
    f.changed();
    const made = await subscribe(f, { on: "site.uploaded", where: { subject: { room: "garden" } } }, "owner");
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    f.hears({
      id: "up1",
      type: "site.uploaded",
      subject: "form",
      data: { uploadId: "u1", filename: "a.txt", contentType: "text/plain", sizeBytes: 1 },
    });
    expect(rows(f)).toEqual(["pending/machine"]);
  });
  scenario("the end of a build of the branch that the request names starts it", async (f) => {
    ready(f);
    await approved(f, { on: "job.ended", where: { subject: "shop", match: { branch: "main" } } });
    f.hears({
      id: "job-1",
      type: "job.ended",
      subject: "shop",
      data: { jobId: "job-1", kind: "deploy", state: "succeeded", sha: "a".repeat(40), branch: "main" },
    });
    expect(rows(f)).toEqual(["pending/machine"]);
  });
  scenario("hours of errors, with the real alarm", async (f) => {
    ready(f);
    await subscribe(f, { ...wake }, "owner");
    await approved(f, wake);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      return (
        requests && {
          ...requests,
          holds: () => {
            throw new Error("rows");
          },
        }
      );
    });
    wakes(f);
    const first = await claim(f);
    expect(first).not.toBeNull();
    await complete(f, first, { _tag: "ack" });
    for (let hours = 0; hours < 4; hours++) {
      f.advance(HOUR);
      f.changed();
      await f.settle();
      expect(await claim(f)).toBeNull();
    }
    expect(rows(f).toSorted()).toEqual(["pending/machine", "succeeded/machine"]);
    broken.mockRestore();
    f.changed();
    expect(await claim(f)).not.toBeNull();
  });
});

describe("the builds of a repository, for several people and for one", () => {
  const build = (name: string, runOn: string[], run = "make") => ({
    on: "github.tagged",
    where: { subject: "code" },
    runOn,
    handler: { kind: "command", run },
    recipe: { source: "acme/shop", name },
  });
  const setup = (f: Fixture, box: boolean) => {
    for (const id of ["box", "attic"]) {
      putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
      putMember(f.sql, {
        kind: "leaf",
        id: "m-" + id,
        verifier: "place",
        externalId: id,
        body: { name: id },
      });
    }
    const capabilities = { workload: { driver: "site", repoId: "777", appKey: "app" } };
    putCard(f.sql, card("code", { roomId: "shed", capabilities }));
    f.grant("code", "shop", { targetKind: "card" });
    if (box) f.share(TWO, { targetKind: "card", targetId: "box", who: "shop" });
    else f.unshare();
    f.grant("box", "jo", { targetKind: "card" });
    f.changed();
  };
  const list = async (f: Fixture, runId: string) =>
    (await f.run(runId, FILES, { name: "subscriptions.list", input: {} })).data;
  const send = async (f: Fixture, runId: string, specs: object[]) =>
    f.run(runId, FILES, {
      name: "subscriptions.replace",
      input: {
        source: "acme/shop",
        expected: (await list(f, runId)).subscriptions.map(({ id, version }: any) => ({ id, version })),
        keep: [],
        specs,
      },
    });
  const one = (f: Fixture, askId: string) => f.approve("owner", askId);

  scenario("no share at all: one person is asked once", async (f) => {
    setup(f, false);
    const asked = await send(f, "1", [build("a", ["box"]), build("b", ["attic"])]);
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(f.requests()).toEqual([null]);
    await one(f, asked.askId!);
    expect(await send(f, "1", [build("a", ["box"]), build("b", ["attic"])])).toMatchObject({ ok: true });
    expect(await send(f, "2", [build("a", ["box"], "make new"), build("b", ["attic"])])).toMatchObject({
      ok: true,
    });
  });
  scenario("one build for several people and one for one person need two deploys", async (f) => {
    setup(f, true);
    const answer = await send(f, "1", [build("a", ["box"]), build("b", ["attic"])]);
    expect(answer.askId).toBeUndefined();
    expect(answer.error!.message).toContain('cannot give what "b" needs');
    expect(f.requests()).toEqual([]);
  });
  scenario("the same in two steps", async (f) => {
    setup(f, true);
    const first = await send(f, "1", [build("a", ["box"])]);
    expect(first.identityRequest).toBe(true);
    await both(f, first.askId);
    expect(await send(f, "1", [build("a", ["box"])])).toMatchObject({ ok: true });
    const second = await send(f, "2", [build("a", ["box"]), build("b", ["attic"])]);
    expect(second.askId).toBeDefined();
    await one(f, second.askId!);
    const done = await send(f, "2", [build("a", ["box"]), build("b", ["attic"])]);
    expect(done).toMatchObject({ ok: true, data: { changed: 1 } });
  });
  scenario("a build with a lasting share, then the share becomes one of several", async (f) => {
    setup(f, false);
    const asked = await send(f, "1", [build("a", ["box"]), build("b", ["box"])]);
    await one(f, asked.askId!);
    expect(await send(f, "1", [build("a", ["box"]), build("b", ["box"])])).toMatchObject({ ok: true });
    f.sql.exec("DELETE FROM wires WHERE who='shop' AND target_id='box'");
    f.share(TWO, { targetKind: "card", targetId: "box", who: "shop" });
    f.changed();
    expect(await send(f, "2", [build("a", ["box"]), build("b", ["box"])])).toMatchObject(asks);
    const changed = await send(f, "3", [build("a", ["box"], "make new"), build("b", ["box"])]);
    if (changed.askId) await both(f, changed.askId);
    const done = await send(f, "3", [build("a", ["box"], "make new"), build("b", ["box"])]);
    expect(done).toMatchObject({ ok: true });
  });
});

describe("the hooks and webhooks of a Site on the approvals of several people", () => {
  const cardId = "site";
  const ADDRESS = "https://hooks.example.org/T0/secret-part";
  const active = {
    collections: { notes: {} },
    hooks: {
      contact: {
        target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } },
        delivery: "queue",
      },
      mail: { target: { kind: "card", cardId: "mailer", path: "/in" } },
    },
    inbound: {
      ci: {
        auth: { secretStore: { storeId: "vault", key: "CI" } },
        target: { kind: "collection", collection: "notes" },
      },
    },
  };
  const ready = async (f: Fixture) => {
    putCard(f.sql, card("vault", { roomId: "garden" }));
    const workload = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("mailer", { roomId: "garden", capabilities: { workload } as never }));
    for (const [key, value] of Object.entries({ URL: ADDRESS, CI: "ci-token" }))
      expect(
        await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false }),
      ).toMatchObject({ ok: true });
  };
  const set = (f: Fixture, config: object = active, who = "bot") =>
    f.op(who, "site.configure", { cardId, active: config });
  const again = (f: Fixture, name: string, who = "bot") =>
    f.op(who, "site.configure", { cardId, again: name });
  const passed = async (f: Fixture, send: () => Promise<Answer>) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const send = (f: Fixture, hook = "contact") => f.site().resolveHook(cardId, hook, false);
  const calls = (f: Fixture, token = "ci-token") => f.site().inboundSecretMatches(cardId, "ci", token);
  const views = async (f: Fixture) => {
    const answer = await f.op("owner", "site.approvals", { cardId });
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
    return Object.fromEntries(
      answer.data.approvals.map((each: { name: string; approval: object }) => [each.name, each.approval]),
    );
  };
  const ENDED = { ok: false, permanent: true, status: 403 };

  scenario("people approve them once, and each call checks that again", async (f) => {
    await ready(f);
    const asked = await set(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const seen = (await f.view("jo", asked.askId!))!;
    const page = seen.effects.join("\n");
    expect(seen.decision!.things!.map(({ name, short }) => `${name}: ${short}`)).toEqual([
      "contact: Whoever may use the app can send data to an address outside, with their name and groups",
      "mail: Whoever may use the app can send data to mailer, with their name and groups",
      "ci: Whoever has the key CI adds to notes",
    ]);
    expect(page).toContain(
      "Hook contact · Whoever may use the app can send data to an address outside, with their name and groups.",
    );
    expect(page).toContain("Hook contact · Sends a POST to the address in the key URL of vault.");
    expect(page).toContain("Hook mail · Sends to mailer, at the path /in.");
    expect(page).toContain("Webhook ci · Everybody who can open the app can call it, with that key.");
    expect(page).toContain("Webhook ci · Each call adds one entry to the collection notes.");
    expect(page).toContain("With it goes who sent it: their name and their groups.");
    // What gives somebody else power stands open, in no row.
    const open = seen.decision!.lines.filter(({ of }) => of === undefined).map(({ text }) => text);
    for (const text of [
      'Whoever can change URL or CI in vault decides where the data of "contact" goes and who can call "ci".',
      "Whoever controls mailer can give mailer another address.",
      "Who may use the app can change later, also to everybody on the internet.",
      "Nothing takes back what a call sent or a call wrote.",
    ])
      expect(open).toContain(text);
    expect(JSON.stringify(seen)).not.toContain("secret-part");
    expect((await send(f)).ok).toBe(false);
    await both(f, asked.askId);
    expect(await set(f)).toMatchObject({ ok: true });
    expect(await send(f)).toMatchObject({ ok: true, dispatch: { url: ADDRESS }, since: expect.any(Number) });
    expect(await send(f, "mail")).toMatchObject({ ok: true, targetCard: "mailer" });
    expect([await calls(f), await calls(f, "other")]).toEqual([true, false]);
    expect(Object.keys(await views(f))).toEqual(["hook:contact", "hook:mail", "webhook:ci"]);
  });

  scenario("each of them ends for itself, and starts again only on purpose", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const end = (who: string, action: string) => f.op(who, "card.look_end", { cardId, request, action });
    expect(await end("jo", "hook:contact")).toMatchObject({ ok: true });
    expect(await send(f)).toMatchObject(ENDED);
    expect(await send(f, "mail")).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    expect((await views(f))["hook:contact"]).toMatchObject({ ended: { why: "end", by: "jo" } });
    expect(await end("jo", "hook:contact")).toMatchObject({ ok: false, error: { code: "not-found" } });
    // The same config once more starts nothing, and says so.
    const same = await set(f);
    await both(f, same.askId);
    expect((await set(f)).data).toEqual({ changeId: expect.any(String), stopped: ["hook:contact"] });
    expect(await send(f)).toMatchObject(ENDED);
    const next = await passed(f, () => again(f, "hook:contact"));
    expect(next).not.toBe(request);
    expect(await send(f)).toMatchObject({ ok: true });
    expect(await views(f)).toMatchObject({
      "hook:contact": { request: next, ended: null },
      "hook:mail": { request, ended: null },
    });
    expect(await again(f, "hook:contact")).toEqual({ ok: true, data: { changeId: "0" } });
    expect(await end("owner", "webhook:ci")).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(false);
  });

  scenario("a change of one asks for that one, also of a schedule that calls it", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const next = { ...active, crons: { daily: { hook: "contact", schedule: "0 6 * * *" } } };
    const asked = await set(f, next);
    const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(page).toContain('Hook contact · kitshn also starts it by itself, at "0 6 * * *" (UTC).');
    expect(page).not.toContain("Hook mail · ");
    await both(f, asked.askId);
    expect(await set(f, next)).toMatchObject({ ok: true });
    expect(await views(f)).toMatchObject({
      "hook:contact": { request: asked.askId },
      "hook:mail": { request },
      "webhook:ci": { request },
    });
  });

  scenario("they end with a lost share and with a Pause, and an error ends nothing", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    expect(await send(f)).toMatchObject({ ok: false, permanent: false, code: "approvals" });
    expect(await calls(f)).toBe(false);
    broken.mockRestore();
    expect(await send(f)).toMatchObject({ ok: true });
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    // At once, also before kitshn wrote down that they ended.
    expect(await send(f)).toMatchObject(ENDED);
    f.changed();
    f.grant("garden", "jo", { id: "jo" });
    f.changed();
    expect(await send(f)).toMatchObject(ENDED);
    expect((await views(f))["hook:mail"]).toMatchObject({ ended: { why: "share" } });
    await passed(f, () => again(f, "hook:mail"));
    expect(await send(f, "mail")).toMatchObject({ ok: true });
    f.pause(true);
    expect(await send(f, "mail")).toMatchObject({ ok: false, code: "paused" });
    f.changed();
    f.pause(false);
    expect(await send(f, "mail")).toMatchObject(ENDED);
  });

  scenario("somebody who holds all of it alone keeps the hooks as before", async (f) => {
    await ready(f);
    expect(await set(f, active, "owner")).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({});
    const plain = await send(f);
    expect(plain).toMatchObject({ ok: true });
    expect(plain).not.toHaveProperty("since");
    expect(await calls(f)).toBe(true);
  });

  scenario("nobody is asked for what cannot work, and nobody writes approvals into a config", async (f) => {
    await ready(f);
    const gone = { target: { kind: "card", cardId: "nowhere", path: "/" } };
    expect(await set(f, { hooks: { gone } })).toMatchObject({ ok: false, error: {} });
    expect(await again(f, "hook:none")).toMatchObject({ ok: false, error: { code: "not-found" } });
    expect(f.requests()).toEqual([]);
    const request = await passed(f, () => set(f));
    const forged = { ...active.hooks.contact, maxAttempts: 2, approval: request, grantedBy: "owner" };
    const next = await passed(f, () => set(f, { hooks: { contact: forged } }));
    expect((await views(f))["hook:contact"]).toMatchObject({ request: next });
    expect(loadGraph(f.sql).cards.get(cardId as never)!.capabilities.data!.config).toMatchObject({
      hooks: { contact: { grantedBy: "bot", approval: next } },
    });
  });

  scenario("what the open internet can start says so first", async (f) => {
    await ready(f);
    f.shareWith("everyone");
    const asked = await set(f);
    const { effects: page, decision } = (await f.view("jo", asked.askId!))!;
    expect(decision!.things!.find(({ name }) => name === "contact")!.short).toBe(
      "Everybody on the internet can send data to an address outside, with their name and groups",
    );
    expect(page.join()).toContain("Webhook ci · Everybody on the internet can call it, with that key.");
    // Whoever sends "mail" waits for its answer. `contact` has a queue.
    const open = decision!.lines.filter(({ of }) => of === undefined).map(({ text }) => text);
    expect(open).toContain('Everybody on the internet who sends "mail" reads the answer of mailer.');
    expect(open.join()).not.toContain('who sends "contact"');
    expect(page.join()).not.toContain("can change later");
  });

  scenario("Ask again counts only for the hook as it was on the page", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    await f.op("owner", "card.look_end", { cardId, request, action: "hook:contact" });
    const asked = await again(f, "hook:contact");
    expect((await f.view("jo", asked.askId!))!.effects.join()).toContain("the key URL of vault holds");
    await both(f, asked.askId);
    const other = { target: { ...active.hooks.contact.target, urlStore: { storeId: "vault", key: "CI" } } };
    await f.op("owner", "secrets.set", { cardId: "vault", key: "CI", value: ADDRESS, preview: false });
    await set(f, { ...active, hooks: { ...active.hooks, contact: other } }, "owner");
    f.sql.exec("DELETE FROM wires WHERE id='admin'");
    const answer = await again(f, "hook:contact");
    expect(answer.ok).toBe(false);
    expect(answer.askId).not.toBe(asked.askId);
  });

  scenario(
    "what waited since before the approvals is dropped, and a call sent again by hand goes out",
    async (f) => {
      await ready(f);
      await passed(f, () => set(f));
      const site = settings.SITE_DO!.getByName(crypto.randomUUID()) as unknown as DurableObjectStub<SiteDO>;
      const sent: string[] = [];
      // Else the queue starts by itself, and asks another kitshn than this one.
      await runInDurableObject(site, (object) => void Object.assign(object, { alarm: async () => {} }));
      const call = async (body: string) => {
        const target = {
          siteId: cardId,
          hook: "contact",
          targetCard: null,
          targetPlace: null,
          createdBy: null,
        };
        return (
          (await site.enqueue({ ...target, body, envelope: "raw", hop: 0, maxAttempts: 5 })) as { id: string }
        ).id;
      };
      /** The alarm of the queue asks kitshn where the hook goes, and sends what is due. */
      const alarm = async () => {
        const resolution = await send(f);
        await runInDurableObject(site, async (object) => {
          const fetcher = () => async (_url: string, init: RequestInit) => {
            sent.push(init.body as string);
            return new Response("ok");
          };
          const resolver = () => ({ siteMayAct: async () => true, resolveHook: async () => resolution });
          Object.assign(object, { resolver, fetcher });
          await SiteDO.prototype.alarm.call(object);
        });
      };
      const row = (id: string) =>
        runInDurableObject(
          site,
          (_, state) =>
            state.storage.sql
              .exec("SELECT status, last_error FROM hook_deliveries WHERE id=?", id)
              .toArray()[0],
        );
      const old = await call("old");
      await runInDurableObject(site, (_, state) =>
        state.storage.sql.exec("UPDATE hook_deliveries SET updated_at=1"),
      );
      await alarm();
      expect(await row(old)).toMatchObject({
        status: "failed",
        last_error: expect.stringContaining("not sent"),
      });
      const next = await call("new");
      await alarm();
      expect(await row(next)).toMatchObject({ status: "delivered" });
      await site.replay(old);
      await alarm();
      expect(sent).toEqual(["new", "old"]);
      // An ended hook sends nothing any more.
      const last = await call("last");
      f.sql.exec("DELETE FROM wires WHERE id='jo'");
      await alarm();
      expect(await row(last)).toMatchObject({
        status: "failed",
        last_error: expect.stringContaining("ended"),
      });
      expect(sent).toHaveLength(2);
    },
  );

  scenario("a deploy that changes nothing about them keeps the approvals", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const deploy = async (config: object) => {
      const manifest = await manifestOf(FILES, { hostnames: [], active: config as never });
      return f.op("bot", "release.deploy", { cardId, manifest });
    };
    const { hooks } = active;
    const other = { ...active, hooks: { ...hooks, contact: { ...hooks.contact, maxAttempts: 2 } } };
    // A changed one asks for it, with the deploy.
    const changed = await deploy(other);
    expect(changed, JSON.stringify(changed)).toMatchObject(asks);
    const { things, lines } = (await f.view("jo", changed.askId!))!.decision!;
    expect(things!.map(({ name }) => name)).toEqual(["2 files", "2 settings", "contact"]);
    expect(lines.filter(({ of }) => of === undefined).map(({ text }) => text)).toContain(
      "The answers lose each other header that a release set before.",
    );
    const asked = await deploy(active);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const started = await deploy(active);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    const { revision } = started.data;
    expect(await f.upload(revision)).toMatchObject([{ ok: true }, { ok: true }]);
    const manifest = await manifestOf(FILES, { hostnames: [], active: active as never });
    const live = await f.op("bot", "release.activate", { cardId, revision, manifest });
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    expect(await views(f)).toMatchObject({ "hook:contact": { request, ended: null } });
    expect(await send(f)).toMatchObject({ ok: true });
  });

  scenario("sends a call again on approvals, and asks nobody for one that is not there", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const replay = { cardId, deliveryId: "d-1" };
    expect(await f.op("bot", "site.replay", replay)).toMatchObject({
      ok: false,
      error: { code: "not-found" },
    });
    const call = { id: "d-1", hook: "contact", status: "failed", createdAt: 0, updatedAt: 0, attempts: 1 };
    const rest = { maxAttempts: 1, nextRetryAt: null, targetCard: null, targetPlace: null };
    const delivery = { ...call, ...rest, lastStatus: null, lastError: null, createdBy: null };
    vi.spyOn(SiteDO.prototype, "delivery").mockResolvedValue(delivery as never);
    const sent = vi.spyOn(SiteDO.prototype, "replay").mockResolvedValue(delivery as never);
    const asked = await f.op("bot", "site.replay", replay);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect((await f.view("jo", asked.askId!))!.effects.join()).toContain(
      'Sends the call of the hook "contact"',
    );
    await both(f, asked.askId);
    expect(await f.op("bot", "site.replay", replay)).toMatchObject({ ok: true });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  scenario("one call reads few rows and writes none", async (f) => {
    await ready(f);
    await set(f, active, "owner");
    const plain = [await f.costOf(() => send(f)), await f.costOf(() => calls(f))];
    await set(f, {}, "owner");
    await passed(f, () => set(f));
    const covered = [await f.costOf(() => send(f)), await f.costOf(() => calls(f))];
    // The people, their shares and the request: 27 rows more than a hook of one person, and nothing is written.
    expect([...plain, ...covered].map(({ rowsWritten }) => rowsWritten)).toEqual([0, 0, 0, 0]);
    // The same as before there were approvals for hooks.
    expect(plain.map(({ rowsRead }) => rowsRead)).toEqual([5, 5]);
    for (const { rowsRead } of covered) expect(rowsRead).toBeLessThanOrEqual(36);
  });
});

describe("what the hooks and webhooks of a Site keep to", () => {
  const cardId = "site";
  const ADDRESS = "https://hooks.example.org/T0/secret-part";
  const ext = (key: string) => ({ kind: "external", urlStore: { storeId: "vault", key } });
  const contact = { target: ext("URL"), delivery: "queue" };
  const mail = { target: { kind: "card", cardId: "mailer", path: "/in" } };
  const ci = {
    auth: { secretStore: { storeId: "vault", key: "CI" } },
    target: { kind: "collection", collection: "notes" },
  };
  const active = { collections: { notes: {} }, hooks: { contact, mail }, inbound: { ci } };
  const ready = async (f: Fixture) => {
    putCard(f.sql, card("vault", { roomId: "garden" }));
    const workload = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("mailer", { roomId: "garden", capabilities: { workload } as never }));
    const values = { URL: ADDRESS, CI: "ci-token", OTHER: "https://other.example.org/x" };
    for (const [key, value] of Object.entries(values))
      expect(
        await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false }),
      ).toMatchObject({ ok: true });
  };
  const set = (f: Fixture, config: object = active, who = "bot") =>
    f.op(who, "site.configure", { cardId, active: config });
  const again = (f: Fixture, name: string, who = "bot") =>
    f.op(who, "site.configure", { cardId, again: name });
  const passed = async (f: Fixture, send: () => Promise<Answer>) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const end = (f: Fixture, request: string, action: string, who = "owner") =>
    f.op(who, "card.look_end", { cardId, request, action });
  const send = (f: Fixture, hook = "contact") => f.site().resolveHook(cardId, hook, false);
  const calls = (f: Fixture) => f.site().inboundSecretMatches(cardId, "ci", "ci-token");
  // oxlint-disable-next-line typescript/no-explicit-any
  const stored = (f: Fixture): any => loadGraph(f.sql).cards.get(cardId as never)!.capabilities.data!.config;
  const page = async (f: Fixture, id: string | undefined) => (await f.view("jo", id!))!.effects.join("\n");
  /** The queue of a Site, with an address that answers as told. */
  const queue = (f: Fixture) => {
    const site = settings.SITE_DO!.getByName(crypto.randomUUID()) as unknown as DurableObjectStub<SiteDO>;
    const sent: string[] = [];
    const answers: number[] = [];
    const quiet = runInDurableObject(site, (object) => void Object.assign(object, { alarm: async () => {} }));
    return {
      sent,
      answers,
      call: async (body: string) => {
        await quiet;
        return (await site.enqueue({
          siteId: cardId,
          hook: "contact",
          targetCard: null,
          targetPlace: null,
          createdBy: null,
          body,
          envelope: "raw",
          hop: 0,
          maxAttempts: 5,
        })) as { id: string };
      },
      /** Everything that waits is due now. */
      due: async () => {
        const resolution = await send(f);
        await runInDurableObject(site, async (object, state) => {
          state.storage.sql.exec(
            "UPDATE hook_deliveries SET next_retry_at=1 WHERE next_retry_at IS NOT NULL",
          );
          const fetcher = () => async (_url: string, init: RequestInit) => {
            sent.push(init.body as string);
            return new Response("", { status: answers.shift() ?? 200 });
          };
          const resolver = () => ({ siteMayAct: async () => true, resolveHook: async () => resolution });
          Object.assign(object, { resolver, fetcher });
          await SiteDO.prototype.alarm.call(object);
        });
      },
      row: (id: string) =>
        runInDurableObject(
          site,
          (_, state) =>
            state.storage.sql
              .exec("SELECT status, attempts, last_error FROM hook_deliveries WHERE id=?", id)
              .toArray()[0],
        ),
    };
  };
  const broken = () => {
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    return vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
  };

  for (const on of [true, false])
    scenario(`a call of an ordinary Site reads as on main, feature ${on ? "on" : "off"}`, async (f) => {
      await ready(f);
      expect(await set(f, active, "owner")).toMatchObject({ ok: true });
      f.flags.enabled = on;
      await send(f);
      const cost = async (work: () => Promise<unknown>) => (await f.costOf(work)).rowsRead;
      // `main` reads five for each of them.
      expect([
        await cost(() => send(f)),
        await cost(() => send(f, "mail")),
        await cost(() => calls(f)),
      ]).toEqual([5, 5, 5]);
    });

  scenario("a deploy with a changed webhook asks for it, and the old one works until then", async (f) => {
    await ready(f);
    const before = await passed(f, () => set(f));
    const next = { ...active, inbound: { ci: { ...ci, maxBodyBytes: 1000 } } };
    const manifest = await manifestOf(FILES, { hostnames: [], active: next as never });
    const deploy = () => f.op("bot", "release.deploy", { cardId, manifest });
    const asked = await deploy();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect(await page(f, asked.askId)).toContain(
      "Webhook ci · Each call adds one entry to the collection notes.",
    );
    await both(f, asked.askId);
    const { revision } = (await deploy()).data;
    expect(await calls(f)).toBe(true);
    expect(stored(f).inbound.ci).toMatchObject({ approval: before });
    await f.upload(revision);
    expect(await f.op("bot", "release.activate", { cardId, revision, manifest })).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    expect(stored(f).inbound.ci).toMatchObject({ approval: asked.askId });
    // What did not change keeps the approvals that it had.
    expect(stored(f).hooks.contact).toMatchObject({ approval: before });
  });

  scenario("Ask again for a webhook refuses somebody who may not read its key", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    expect(await end(f, request, "webhook:ci")).toMatchObject({ ok: true });
    f.shareWith("kim", { level: "control" });
    // The hook says why.
    expect(await end(f, request, "hook:contact")).toMatchObject({ ok: true });
    expect(await again(f, "hook:contact", "kim")).toMatchObject({ ok: false, error: { code: "refused" } });
    const answer = await again(f, "webhook:ci", "kim");
    expect.soft(answer).toMatchObject({ ok: false });
    expect.soft(await calls(f)).toBe(answer.ok);
    expect.soft(stored(f).inbound.ci).toMatchObject({ approval: request });
  });

  scenario("a call that waited at End is not sent, also when one person starts the hook alone", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const { call, due, sent, answers } = queue(f);
    answers.push(500);
    await call("waits");
    await due();
    expect(sent).toEqual(["waits"]);
    f.advance(1);
    await end(f, request, "hook:contact");
    expect(await again(f, "hook:contact", "owner")).toMatchObject({ ok: true });
    await due();
    expect(sent).toEqual(["waits"]);
  });

  scenario("the page names whose access a kept hook uses", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.shareAll([{ id: "kim-two", targetId: "garden", who: "kim", requirements: TWO }]);
    const next = { ...active, hooks: { contact, mail, extra: { target: ext("OTHER") } } };
    const asked = await set(f, next, "kim");
    expect.soft(await page(f, asked.askId)).not.toContain("Hook contact: works with the access of: kim");
    await both(f, asked.askId);
    expect(await set(f, next, "kim")).toMatchObject({ ok: true });
    expect(stored(f).hooks.contact.grantedBy).toBe("bot");
  });

  scenario("the page says that the sender goes along, and that the answer comes back", async (f) => {
    await ready(f);
    const asked = await set(f);
    const text = await page(f, asked.askId);
    expect.soft(text).toContain("With it goes who sent it: their name and their groups.");
    // `mail` is `sync`: the visitor reads the answer of an app that they may not open.
    expect.soft(text).toMatch(/answer/);
  });

  scenario("the page of Ask again shows what the schedule sends", async (f) => {
    await ready(f);
    const crons = { daily: { hook: "contact", schedule: "0 6 * * *", payload: { all: "customers" } } };
    const request = await passed(f, () => set(f, { ...active, crons }));
    await end(f, request, "hook:contact");
    const asked = await again(f, "hook:contact");
    expect(await page(f, asked.askId)).toContain("Data that the schedule sends (values hidden)");
  });

  scenario("a queue hook takes a new call while kitshn cannot check the approvals", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const spy = broken();
    const resolution = await send(f);
    spy.mockRestore();
    expect(resolution).toMatchObject({ ok: false, code: "approvals", permanent: false });
    // Without `held` the router answers 503 and queues nothing (`site-router.ts`).
    expect(resolution).toHaveProperty("held");
  });

  scenario("a refusal in a deploy promises approvals only to somebody who can ask for them", async (f) => {
    await ready(f);
    // An ordinary share of the Site, while the feature is on for the share of somebody else.
    f.shareWith("kim", { level: "control" });
    const manifest = await manifestOf(FILES, { hostnames: [], active: { hooks: { contact } } as never });
    const refused = await f.op("kim", "release.deploy", { cardId, manifest });
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    const advised = await set(f, { hooks: { contact } }, "kim");
    expect(advised).toMatchObject({ ok: false, error: {} });
    expect(refused.error!.message).not.toContain("asks the people who can approve it");
  });

  scenario("a call waits through an error without an attempt, and goes out once", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const { call, due, row, sent } = queue(f);
    const { id } = await call("one");
    const spy = broken();
    await due();
    await due();
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    spy.mockRestore();
    await due();
    await due();
    expect([await row(id), sent]).toEqual([expect.objectContaining({ status: "delivered" }), ["one"]]);
  });

  scenario("End, an error and new approvals send nothing that waited", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const { call, due, row, sent, answers } = queue(f);
    answers.push(500);
    const { id } = await call("old");
    await due();
    await end(f, request, "hook:contact");
    const spy = broken();
    await due();
    spy.mockRestore();
    f.advance(1000);
    await passed(f, () => again(f, "hook:contact"));
    await due();
    expect(sent).toEqual(["old"]);
    expect(await row(id)).toMatchObject({
      status: "failed",
      last_error: expect.stringMatching(/not sent|ended/),
    });
  });

  scenario("a change of another hook drops nothing of this one", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const { call, due, sent, answers } = queue(f);
    answers.push(500);
    await call("mine");
    await due();
    f.advance(1000);
    await passed(f, () =>
      set(f, { ...active, hooks: { contact, mail: { target: { ...mail.target, path: "/b" } } } }),
    );
    await due();
    expect(sent).toEqual(["mine", "mine"]);
  });

  scenario("a restart checks again, also before the login settings are there", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.flags.passkeys = false;
    f.flags.late = true;
    f.restart();
    expect([(await send(f)).ok, await calls(f)]).toEqual([true, true]);
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.restart();
    expect([(await send(f)).ok, await calls(f)]).toEqual([false, false]);
  });

  scenario("swapped, renamed or changed ones ask, each input that counts", async (f) => {
    await ready(f);
    const cron = { hook: "contact", schedule: "0 6 * * *" };
    const base = { ...active, crons: { daily: cron } };
    await passed(f, () => set(f, base));
    const hook = (more: object) => ({ ...base, hooks: { contact: { ...contact, ...more }, mail } });
    const { target } = mail;
    const changes: Record<string, object> = {
      swap: { ...base, hooks: { contact: mail, mail: contact } },
      rename: { ...base, crons: {}, hooks: { other: contact, mail } },
      key: hook({ target: ext("OTHER") }),
      envelope: hook({ envelope: "raw" }),
      delivery: hook({ delivery: "sync" }),
      level: hook({ level: "control" }),
      limit: hook({ rateLimit: false }),
      attempts: hook({ maxAttempts: 2 }),
      path: { ...base, hooks: { contact, mail: { target: { ...target, path: "/new" } } } },
      card: { ...base, hooks: { contact, mail: { target: { ...target, cardId: "api" } } } },
      schedule: { ...base, crons: { daily: { ...cron, schedule: "* * * * *" } } },
      payload: { ...base, crons: { daily: { ...cron, payload: 1 } } },
      second: { ...base, crons: { daily: cron, more: cron } },
      webhook: { ...base, inbound: { ci: { ...ci, target: { kind: "kv", key: "x" } } }, kv: true },
    };
    for (const [name, config] of Object.entries(changes)) {
      const asked = await set(f, config);
      expect(asked, name).toMatchObject(asks);
      expect(await page(f, asked.askId), name).toContain(
        "What runs by itself works on your approvals, as bot.",
      );
    }
  });

  scenario("no other way writes a request into the config", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const forged = { hooks: { contact: { ...contact, approval: request, grantedBy: "bot" } } };
    const workload = { version: 1, grantedBy: null, config: { driver: "site" } };
    const data = { version: 1, grantedBy: null, config: forged };
    const made = {
      cardId: "copy",
      title: "Copy",
      roomId: "garden",
      placeId: null,
      capabilities: { workload, data },
    };
    for (const [name, input] of [
      ["card.create", made],
      ["card.set_capability", { cardId, capability: "data", config: forged }],
    ] as const)
      expect((await f.op("owner", name, input)).ok, name).toBe(false);
    // Undo of a change brings no ended or replaced approvals back.
    const { changeId } = (await set(f, { hooks: { mail } }, "owner")).data;
    expect(await f.op("owner", "change.undo", { changeId })).toMatchObject({ ok: false });
    // Set again after it was gone: another hook, also while the request still keeps `mail`.
    expect(stored(f).hooks.mail.approval).toBe(request);
    expect(await set(f)).toMatchObject(asks);
  });

  scenario("approvals for one change start nothing that somebody else changed since", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const next = { ...active, hooks: { contact, mail: { target: { ...mail.target, path: "/new" } } } };
    const asked = await set(f, next);
    await both(f, asked.askId);
    await set(f, { ...active, hooks: { contact: { ...contact, maxAttempts: 2 }, mail } }, "owner");
    const answer = await set(f, next);
    expect(answer).toMatchObject(asks);
    expect(answer.askId).not.toBe(asked.askId);
  });

  scenario("a reader sees no names of people whom they do not see", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.shareWith("kim", { level: "view" });
    f.shareWith("everyone", { level: "view" });
    const { data } = await f.op("kim", "site.approvals", { cardId });
    expect(data.approvals).toHaveLength(3);
    for (const { approval } of data.approvals) expect(approval).toMatchObject({ by: [], people: 2 });
    expect(JSON.stringify(data)).not.toMatch(/owner|jo\b|secret-part/);
    expect(await f.as({ memberId: "everyone" }, "site.approvals", { cardId })).toMatchObject({ ok: false });
  });

  scenario("one approver on an ordinary share opens a webhook, as several do", async (f) => {
    await ready(f);
    f.unshare();
    f.grant("garden", "bot", { asks: "jo" });
    const only = { collections: { notes: {} }, inbound: { ci } };
    const { askId } = await set(f, only);
    const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await f.op("jo", "ask.answer", answer)).toMatchObject({ ok: true });
    expect(await set(f, only)).toMatchObject({ ok: true });
    expect(stored(f).inbound.ci).toMatchObject({ approval: askId });
    expect(await calls(f)).toBe(true);
  });

  const release = async (f: Fixture, config: object, who = "bot") => {
    const manifest = await manifestOf(FILES, { hostnames: [], active: config as never });
    const deploy = () => f.op(who, "release.deploy", { cardId, manifest });
    let started = await deploy();
    if (started.askId) {
      await both(f, started.askId);
      started = await deploy();
    }
    if (!started.ok) return started;
    const { revision } = started.data;
    await f.upload(revision, FILES, who);
    return f.op(who, "release.activate", { cardId, revision, manifest });
  };
  /** A call failed once and waits. */
  const waiting = async (f: Fixture) => {
    const q = queue(f);
    q.answers.push(500);
    await q.call("waits");
    await q.due();
    expect(q.sent).toEqual(["waits"]);
    f.advance(1000);
    return q;
  };

  scenario("a webhook goes away, stays, or changes by its owner without a refusal", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    expect(await release(f, active)).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    // Files and another feature change, the webhook does not.
    expect(await release(f, { ...active, kv: true })).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    expect(stored(f).inbound.ci.approval).toBe(request);
    expect(await set(f, { ...active, live: true }, "owner")).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    expect(await set(f, { ...active, inbound: { ci: { ...ci, maxBodyBytes: 9 } } }, "owner")).toMatchObject({
      ok: true,
    });
    expect(await calls(f)).toBe(true);
    const { inbound: _gone, ...less } = active;
    expect(await release(f, less)).toMatchObject({ ok: true });
    expect(stored(f).inbound).toBeUndefined();
  });
  scenario("a deploy removes an approved and an ended webhook", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    await end(f, request, "webhook:ci");
    const { inbound: _gone, ...less } = active;
    expect(await release(f, less)).toMatchObject({ ok: true });
    expect(stored(f).inbound).toBeUndefined();
    await passed(f, () => set(f));
    expect(await release(f, less)).toMatchObject({ ok: true });
    expect(stored(f).inbound).toBeUndefined();
  });
  scenario("the owner takes the webhook over, then the same recipe goes out by bot", async (f) => {
    await ready(f);
    const only = { collections: { notes: {} }, inbound: { ci } };
    const request = await passed(f, () => set(f, only));
    await end(f, request, "webhook:ci");
    expect(await again(f, "webhook:ci", "owner")).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    const done = await release(f, only);
    expect({ deployed: done.ok, works: await calls(f) }).not.toEqual({ deployed: true, works: false });
  });
  scenario("one approver is not asked for a webhook that is refused afterwards", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    putMember(f.sql, {
      kind: "leaf",
      id: "ann",
      verifier: "person",
      externalId: "ann@example.com",
      body: {},
    });
    f.grant("garden", "ann", { asks: "jo" });
    const only = { collections: { notes: {} }, inbound: { ci: { ...ci, maxBodyBytes: 9 } } };
    const asked = await set(f, only, "ann");
    if (!asked.askId) return expect(asked).toMatchObject({ ok: false, error: { code: "refused" } });
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.op("jo", "ask.answer", answer)).toMatchObject({ ok: true });
    expect(await set(f, only, "ann")).toMatchObject({ ok: true });
  });

  for (const [name, start] of Object.entries({
    "Ask again": (f: Fixture) => again(f, "hook:contact", "owner"),
    "a changed config": (f: Fixture) =>
      set(f, { ...active, hooks: { contact: { ...contact, maxAttempts: 7 }, mail } }, "owner"),
    "a deploy": (f: Fixture) =>
      release(f, { ...active, hooks: { contact: { ...contact, maxAttempts: 7 }, mail } }, "owner"),
  }))
    scenario(`what waited at End does not go out after ${name}`, async (f) => {
      await ready(f);
      const request = await passed(f, () => set(f));
      const { due, sent } = await waiting(f);
      await end(f, request, "hook:contact");
      f.advance(1000);
      expect(await start(f)).toMatchObject({ ok: true });
      expect((await send(f)).ok).toBe(true);
      await due();
      expect(sent).toEqual(["waits"]);
    });
  scenario("nobody sets or removes since, and later changes drop nothing", async (f) => {
    await ready(f);
    const own = { ...active, hooks: { contact: { ...contact, since: 9e15, approval: "x" }, mail } };
    expect(await set(f, own, "owner")).toMatchObject({ ok: true });
    expect(stored(f).hooks.contact).toEqual({ ...contact, grantedBy: "owner" });
    expect(await release(f, own, "owner")).toMatchObject({ ok: true });
    expect(stored(f).hooks.contact).not.toHaveProperty("since");
    await set(f, {}, "owner");
    const request = await passed(f, () => set(f));
    await end(f, request, "hook:contact");
    await again(f, "hook:contact", "owner");
    const { since } = stored(f).hooks.contact;
    expect(since).toEqual(expect.any(Number));
    f.advance(1000);
    const { due, sent } = await waiting(f);
    for (const given of [undefined, 0, 1, 9e15]) {
      const hook = { ...contact, maxAttempts: 7, ...(given === undefined ? {} : { since: given }) };
      expect(await set(f, { ...active, hooks: { contact: hook, mail } }, "owner")).toMatchObject({
        ok: true,
      });
      expect(stored(f).hooks.contact.since).toBe(since);
      expect(await release(f, { ...active, hooks: { contact: hook, mail } }, "owner")).toMatchObject({
        ok: true,
      });
      expect(stored(f).hooks.contact.since).toBe(since);
    }
    await due();
    expect(sent).toEqual(["waits", "waits"]);
  });
  scenario("since makes no kept hook look changed, and only map readers see it", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    await end(f, request, "hook:contact");
    await again(f, "hook:contact", "owner");
    const at = String(stored(f).hooks.contact.since);
    // bot takes it on approvals once, and the same config again asks for no hook.
    const next = await passed(f, () => set(f));
    const since = expect.any(Number);
    expect(stored(f).hooks.contact).toEqual({ ...contact, grantedBy: "bot", approval: next, since });
    expect(stored(f).hooks.contact.since).toBeGreaterThanOrEqual(Number(at));
    const same = await set(f);
    expect(await page(f, same.askId)).toContain("Changes nothing");
    await end(f, next, "hook:contact");
    await again(f, "hook:contact", "owner");
    f.shareWith("everyone", { level: "use" });
    expect(await send(f)).toHaveProperty("since");
    // On the map it stands beside `grantedBy`, for the same readers. No answer of the Site holds it (`site-router.ts`).
    const { cards } = readState(f.sql, loadGraph(f.sql), "everyone" as never, Date.now());
    // oxlint-disable-next-line typescript/no-explicit-any
    const seen = (cards.find(({ id }) => id === cardId) as any)?.capabilities.data?.config.hooks.contact;
    expect("since" in (seen ?? {})).toBe("grantedBy" in (seen ?? {}));
    expect(at).not.toBe("undefined");
  });

  scenario("a new call waits through the error, goes out once, and never after End", async (f) => {
    await ready(f);
    const checked = {
      target: mail.target,
      delivery: "queue",
      turnstile: { secretStore: { storeId: "vault", key: "OTHER" } },
    };
    const request = await passed(f, () => set(f, { ...active, hooks: { contact, checked, mail } }));
    let spy = broken();
    const held = (await send(f)) as { held?: object };
    expect(held.held).toEqual({ targetCard: null, targetPlace: null, turnstileSecret: null });
    expect(await send(f, "mail")).toMatchObject({ held: { targetCard: "mailer" } });
    expect(await f.site().resolveHook(cardId, "checked", true)).not.toHaveProperty("held");
    expect(JSON.stringify(held)).not.toContain("secret-part");
    const { call, due, row, sent } = queue(f);
    const { id } = await call("new");
    await due();
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    spy.mockRestore();
    await due();
    await due();
    expect(sent).toEqual(["new"]);
    spy = broken();
    const other = await call("second");
    await due();
    await end(f, request, "hook:contact");
    spy.mockRestore();
    f.advance(1000);
    await passed(f, () => again(f, "hook:contact"));
    await due();
    expect([sent, (await row(other.id))!.status]).toEqual([["new"], "failed"]);
  });

  scenario("the page names the reader of an answer for each sync hook and no other", async (f) => {
    await ready(f);
    const crons = { daily: { hook: "timed", schedule: "0 6 * * *" } };
    const hooks = {
      plain: mail,
      out: { target: ext("URL"), delivery: "sync" },
      raw: { ...mail, envelope: "raw" },
      boss: { ...mail, level: "control" },
      timed: mail,
      late: { ...mail, delivery: "queue" },
      contact,
    };
    const request = await passed(f, () => set(f, { ...active, hooks, crons }));
    const asked = await set(f, {
      ...active,
      hooks: {
        ...hooks,
        late: mail,
        contact: { ...contact, delivery: "sync" },
        plain: { ...mail, delivery: "queue" },
      },
      crons,
    });
    const changed = await page(f, asked.askId);
    expect(changed).toContain("Hook late · Whoever sends it reads the answer of mailer.");
    expect(changed).toContain("Hook contact · Whoever sends it reads the answer of that address.");
    expect(changed).not.toContain("Hook plain · Whoever sends it");
    await end(f, request, "hook:out");
    const once = await page(f, (await again(f, "hook:out")).askId);
    expect(once).toContain("Hook out · Whoever sends it reads the answer of that address.");
    expect(once).not.toContain("secret-part");
  });
  scenario("the first lines name each hook, and who reads its answer", async (f) => {
    await ready(f);
    const crons = { daily: { hook: "timed", schedule: "0 6 * * *" } };
    const late = { ...mail, delivery: "queue" };
    const asked = await set(f, {
      hooks: { plain: mail, boss: { ...mail, level: "control" }, timed: mail, late },
      crons,
    });
    const said = (await page(f, asked.askId))
      .split("\n")
      .filter((text) => /reads the answer|can send data/.test(text));
    const sends = "can send data to mailer, with their name and groups";
    const reads = "Whoever sends it reads the answer of mailer.";
    expect(said).toEqual([
      `Hook plain · Whoever may use the app ${sends}.`,
      `Hook plain · ${reads}`,
      `Hook boss · Whoever controls the app ${sends}.`,
      `Hook boss · ${reads}`,
      `Hook timed · Whoever may use the app ${sends}. kitshn also sends some at set times.`,
      `Hook timed · ${reads}`,
      `Hook late · Whoever may use the app ${sends}.`,
    ]);
  });
});

describe("the buttons of a Site on the approvals of several people", () => {
  const cardId = "site";
  const kv = { cardId: "panel", op: "site.kv_set", fixedInput: { key: "lamp" }, allowInputKeys: ["value"] };
  // Detached, so that kitshn checks the button before it looks for the machine.
  const act = { cardId: "app", op: "action.restart", fixedInput: { detach: true } };
  const active = { ops: { lamp: kv, restart: act } };
  const ready = async (f: Fixture) => {
    const capabilities = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities }));
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner" };
    const workload = { driver: "compose", hostname: "app.example.com" };
    const all = { workload, actions: { restart } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: all }));
    f.changed();
  };
  const set = (f: Fixture, config: object = active) =>
    f.op("bot", "site.configure", { cardId, active: config });
  const passed = async (f: Fixture, send: () => Promise<Answer>) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const press = (f: Fixture, who = "jo", given: object = { value: "on" }, button = "lamp") =>
    f.site().siteOp(cardId, button, { leafId: who as MemberId, passkey: false }, given as never);
  const OVER = {
    status: "error",
    code: "refused",
    message: "This button does not work any more. Ask somebody who runs this app.",
  };

  scenario("people approve a button once, and each press needs the right of who presses", async (f) => {
    await ready(f);
    const asked = await set(f);
    const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(page).toContain("Button lamp · Only for somebody who may do that without the button too.");
    expect(page).toContain(
      'Button lamp · Signed-in visitors with that right can change the data of panel, and choose "value".',
    );
    expect(page).toContain("Always sends: key: lamp");
    expect(page).toContain(
      "Button restart · Signed-in visitors with that right can run the Action restart of app.",
    );
    expect(page).toContain("Whoever deploys the app can also press both for such a visitor.");
    expect(page).toContain("Whoever controls app can change what the Action restart does.");
    expect(page).not.toContain("when a call comes");
    await both(f, asked.askId);
    expect(await set(f)).toMatchObject({ ok: true });
    expect(await press(f)).toMatchObject({ status: "ok" });
    expect(await press(f, "owner")).toMatchObject({ status: "ok" });
    // The Action got as far as its machine, which is not there.
    const started = await press(f, "jo", {}, "restart");
    expect(started).toMatchObject({ status: "error", code: expect.not.stringMatching("refused") });
    // Somebody without the right, and a visitor.
    for (const who of ["kim", "everyone"])
      expect(await press(f, who), who).toMatchObject({ status: "error" });
    expect(f.requests()).toHaveLength(1);
    // Whose own share asks for approvals, asks for this press.
    expect(await press(f, "bot")).toMatchObject({ status: "ask" });
  });

  scenario("it ends by itself, with a lost share, and an error ends nothing", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const end = { cardId, request, action: "button:lamp" };
    expect(await f.op("owner", "card.look_end", end)).toMatchObject({ ok: true });
    expect(await press(f)).toMatchObject(OVER);
    const views = async () => (await f.op("owner", "site.approvals", { cardId })).data.approvals;
    expect(await views()).toMatchObject([
      { name: "button:lamp", approval: { ended: { why: "end" } } },
      { name: "button:restart", approval: { ended: null } },
    ]);
    await passed(f, () => f.op("bot", "site.configure", { cardId, again: "button:lamp" }));
    expect(await press(f)).toMatchObject({ status: "ok" });
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    expect(await press(f)).toMatchObject({ status: "error", code: "offline" });
    broken.mockRestore();
    expect(await press(f)).toMatchObject({ status: "ok" });
    f.unshare();
    expect(await press(f)).toMatchObject(OVER);
  });

  scenario("the approvals give the named operation on its card and nothing else", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const stored = () => loadGraph(f.sql).cards.get(cardId as never)!.capabilities.data!;
    const tamper = (button: object) =>
      f.sql.exec(
        "UPDATE card_capabilities SET config=json_set(config,'$.ops.lamp',json(?)) WHERE card_id=? AND capability='data'",
        JSON.stringify({ ...(stored().config as any).ops.lamp, ...button }),
        cardId,
      );
    for (const other of [{ op: "site.kv_delete" }, { cardId: "site" }]) {
      tamper(other);
      expect((await press(f)).status, JSON.stringify(other)).toBe("error");
      tamper(kv);
      expect(await press(f)).toMatchObject({ status: "ok" });
    }
  });

  scenario("nobody approves a button that works on more than its card", async (f) => {
    await ready(f);
    const key = { cardId: "app", op: "exec.run", fixedInput: { argv: ["ls"], secrets: ["app"] } };
    const asked = await set(f, { ops: { key } });
    expect((await f.view("jo", asked.askId!))!.effects.join()).not.toContain("works on your approvals");
    await both(f, asked.askId);
    expect(await set(f, { ops: { key } })).toMatchObject({ ok: true });
    expect((await f.op("owner", "site.approvals", { cardId })).data).toEqual({ approvals: [] });
    // As before there were approvals for buttons.
    expect(await press(f, "jo", {}, "key")).toMatchObject({ status: "error" });
  });

  scenario("a button of somebody who holds it alone rests on no approvals", async (f) => {
    await ready(f);
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    expect((await f.op("owner", "site.approvals", { cardId })).data).toEqual({ approvals: [] });
    expect(await press(f)).toMatchObject({ status: "ok" });
  });

  scenario("the page shows the fixed values, which whoever sees the card reads already", async (f) => {
    await ready(f);
    const lamp = { ...kv, fixedInput: { key: "lamp", colors: ["red", ""] } };
    const asked = await set(f, { ops: { lamp } });
    const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(page).toContain("Button lamp · Always sends: key: lamp, colors.0: red, colors.1: empty");
    expect(page).not.toContain("Works only while bot");
    await both(f, asked.askId);
    expect(await set(f, { ops: { lamp } })).toMatchObject({ ok: true });
    f.shareWith("kim", { level: "view" });
    f.changed();
    expect(JSON.stringify(await f.own("kim", "state.read", {}))).toContain('"colors":["red",""]');
  });

  scenario("a button on approvals never stops in silence", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    f.shareWith("kim", { level: "control" });
    f.grant("panel", "kim", { targetKind: "card", level: "use", ops: ["site.kv_get"] });
    f.grant("app", "kim", { targetKind: "card", level: "view" });
    f.changed();
    const next = { ops: { ...active.ops, lamp: { ...kv, fixedInput: { key: "door" } } } };
    for (const send of [
      () => f.op("kim", "site.configure", { cardId, active: next }),
      () => f.op("kim", "site.configure", { cardId, again: "button:lamp" }),
    ])
      expect((await send()).data?.changeId ?? "0").toBe("0");
    const manifest = await manifestOf(FILES, { hostnames: [], active: next as never });
    const deploy = await f.op("bot", "release.deploy", { cardId, manifest });
    expect(deploy, JSON.stringify(deploy)).toMatchObject(asks);
    expect(await press(f)).toMatchObject({ status: "ok" });
    expect((await f.op("owner", "site.approvals", { cardId })).data.approvals[0].approval).toMatchObject({
      request,
      ended: null,
    });
  });
});

describe("what the buttons of a Site keep to", () => {
  const cardId = "site";
  const kv = { cardId: "panel", op: "site.kv_set", fixedInput: { key: "lamp" }, allowInputKeys: ["value"] };
  const act = { cardId: "app", op: "action.restart", fixedInput: { detach: true } };
  const active = { ops: { lamp: kv, restart: act } };
  const actions = (f: Fixture, more: object) => {
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner" };
    const workload = { driver: "compose", hostname: "app.example.com" };
    const all = { workload, actions: { restart: { ...restart, ...more } } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: all }));
    f.changed();
  };
  const ready = async (f: Fixture) => {
    const capabilities = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities }));
    putCard(f.sql, card("vault", { roomId: "garden" }));
    actions(f, {});
  };
  const set = (f: Fixture, config: object = active, who = "bot") =>
    f.op(who, "site.configure", { cardId, active: config });
  const again = (f: Fixture, name: string, who = "bot") =>
    f.op(who, "site.configure", { cardId, again: name });
  const passed = async (f: Fixture, send: () => Promise<Answer>) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const press = (f: Fixture, who = "jo", given: object = { value: "on" }, button = "lamp") =>
    // oxlint-disable-next-line typescript/no-explicit-any
    f
      .site()
      .siteOp(cardId, button, { leafId: who as MemberId, passkey: false }, given as never) as Promise<any>;
  const page = async (f: Fixture, id: string | undefined) => (await f.view("jo", id!))!.effects.join("\n");
  // oxlint-disable-next-line typescript/no-explicit-any
  const stored = (f: Fixture): any => loadGraph(f.sql).cards.get(cardId as never)!.capabilities.data!.config;
  const views = async (f: Fixture) =>
    Object.fromEntries(
      // oxlint-disable-next-line typescript/no-explicit-any
      (await f.op("owner", "site.approvals", { cardId })).data.approvals.map((each: any) => [
        each.name,
        each.approval.ended,
      ]),
    );
  const OVER = "This button does not work any more. Ask somebody who runs this app.";
  const plainDeploy = async (f: Fixture, config: object, who: string) =>
    f.op(who, "release.deploy", {
      cardId,
      manifest: await manifestOf(FILES, { hostnames: [], active: config as never }),
    });

  for (const [where, storeId] of [
    ["another card", "vault"],
    ["its own card", "app"],
  ] as const)
    scenario(`an Action that reads the keys of ${where}: approved means it works`, async (f) => {
      await ready(f);
      actions(f, { secrets: [storeId] });
      const only = { ops: { restart: act } };
      const asked = await set(f, only);
      const text = asked.askId ? await page(f, asked.askId) : "";
      expect(text.includes("Button restart · Signed-in"), text).toBe(storeId === "app");
      if (storeId !== "app") return;
      await both(f, asked.askId);
      expect(await set(f, only)).toMatchObject({ ok: true });
      const answer = await press(f, "owner", {}, "restart");
      expect(answer.message).not.toMatch(/does not work any more|reaches only the card/);
    });
  scenario("the page names the keys that the Action of a button reads", async (f) => {
    await ready(f);
    for (const key of ["B_KEY", "A_KEY"])
      await f.op("owner", "values.set", { cardId: "app", key, value: `v-${key}`, preview: false });
    const lines = async () => page(f, (await set(f, { ops: { restart: act } })).askId);
    const all = "The Action restart gets every key of app, also new ones. Now: ";
    expect(await lines()).not.toContain(all);
    actions(f, { secrets: ["app"] });
    const text = await lines();
    expect(text).toContain(`${all}A_KEY, B_KEY`);
    expect(text).not.toContain("v-A_KEY");
    const http = { run: undefined, kind: "http", method: "POST", url: "https://x.example.org/" };
    actions(f, { ...http, body: "{secret:A_KEY}" });
    expect(await lines()).toContain("The Action restart sends the keys A_KEY, with what they hold then.");
  });
  scenario("keys that an Action gets later end the button, or it goes on", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    actions(f, { secrets: ["app"] });
    const answer = await press(f, "owner", {}, "restart");
    const ended = (await views(f))["button:restart"];
    expect(answer.message === OVER).toBe(ended !== null);
  });
  scenario("a command with the keys of a card, and an operation that also needs the machine", async (f) => {
    await ready(f);
    putCard(
      f.sql,
      card("svc", {
        roomId: "garden",
        placeId: "box",
        capabilities: { workload: { driver: "service" } } as never,
      }),
    );
    f.changed();
    const run = {
      cardId: "app",
      op: "exec.run",
      fixedInput: { argv: ["ls"], secrets: ["vault"], detach: true },
    };
    const asksFor: string[] = [];
    for (const [name, button] of Object.entries({
      run,
      apply: { cardId: "svc", op: "service.apply" },
      entries: { cardId, op: "site.approvals" },
      jobs: { cardId: "app", op: "jobs.list" },
      state: { cardId: "app", op: "state.read" },
      confirm: { cardId: "app", op: "routes.configure" },
      upload: { cardId: "app", op: "cf-app.assets_upload" },
    })) {
      const asked = await set(f, { ops: { [name]: button } });
      if (!(await page(f, asked.askId)).includes(`Button ${name} · Signed-in`)) continue;
      asksFor.push(name);
      await both(f, asked.askId);
      expect(await set(f, { ops: { [name]: button } })).toMatchObject({ ok: true });
      expect(await press(f, "owner", {}, name)).toMatchObject({ status: "ok" });
    }
    // The others need more than their card, or kitshn asks nobody about them.
    expect(asksFor).toEqual(["entries"]);
  });

  scenario("nobody gets more by a button", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.shareWith("kim", { level: "control" });
    f.shareWith("everyone", { level: "use" });
    f.changed();
    for (const who of ["kim", "everyone", "shop"]) expect((await press(f, who)).status, who).toBe("error");
    expect((await press(f, "kim", {}, "restart")).status).toBe("error");
    f.grant("panel", "kim", { targetKind: "card", level: "use" });
    f.changed();
    expect((await press(f, "kim")).status).toBe("ok");
    // What the visitor adds changes neither the card nor the key.
    for (const more of [{ cardId: "site" }, { key: "door" }, { action: "x" }, { __proto__: 1 }])
      expect((await press(f, "kim", { value: "on", ...more })).status).toBe("ok");
    const read = async (key: string) => f.op("owner", "site.kv_get", { cardId: "panel", key });
    expect((await read("door")).data?.value ?? null).toBeNull();
    f.sql.exec("DELETE FROM wires WHERE id='panel-kim'");
    expect((await press(f, "kim")).status).toBe("error");
    // The token of an agent with a share of its own.
    expect(f.requests()).toHaveLength(1);
  });
  for (const more of [
    { asks: "jo" },
    {
      requirements: [
        approval("jo"),
        { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 } as const,
      ],
    },
  ])
    scenario(`a visitor whose share needs a passkey and an approval: ${Object.keys(more)[0]}`, async (f) => {
      await ready(f);
      await passed(f, () => set(f));
      const share = { targetKind: "card", level: "use" } as const;
      if ("asks" in more) f.grant("panel", "kim", { ...share, ...more, needsPasskey: true });
      else f.shareAll([{ id: "panel", who: "kim", targetId: "panel", ...share, ...more }]);
      f.changed();
      const pressed = await press(f, "kim");
      expect(pressed, JSON.stringify(pressed)).toMatchObject({ status: "error" });
      if ("asks" in more)
        expect(JSON.stringify(pressed)).toContain("Nobody was asked. Do the same on the map of kitshn.");
      expect(f.requests().filter((state) => state !== "consumed")).toEqual([]);
      expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
    });
  scenario("a visitor whose share asks one person, or needs a passkey", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.grant("panel", "kim", { targetKind: "card", level: "use", needsPasskey: true });
    f.changed();
    expect(await press(f, "kim")).toMatchObject({ status: "error", code: "passkey" });
    f.grant("panel", "kim", { targetKind: "card", level: "use", asks: "jo" });
    f.changed();
    const asked = await press(f, "kim");
    expect(asked).toMatchObject({ status: "ask" });
    const request = stored(f).ops.lamp.approval;
    await f.op("owner", "card.look_end", { cardId, request, action: "button:lamp" });
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.op("jo", "ask.answer", answer)).toMatchObject({ ok: true });
    expect(await press(f, "kim")).toMatchObject({ status: "error", message: OVER });
  });
  for (const by of ["bot", "owner"])
    scenario(
      `a button that ends while its press waits for an approval starts nothing, set up by ${by}`,
      async (f) => {
        await ready(f);
        f.awake.add("box");
        if (by === "bot") await passed(f, () => set(f));
        else expect(await set(f, active, "owner")).toMatchObject({ ok: true });
        f.grant("app", "kim", { targetKind: "card", level: "use", asks: "jo" });
        f.changed();
        const asked = await press(f, "kim", {}, "restart");
        expect(asked, JSON.stringify(asked)).toMatchObject({ status: "ask" });
        if (by === "bot") {
          const request = stored(f).ops.restart.approval;
          await f.op("owner", "card.look_end", { cardId, request, action: "button:restart" });
        } else expect(await set(f, {}, "owner")).toMatchObject({ ok: true });
        const answer = {
          askId: asked.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        };
        // The visitor has their own right, and jo says yes to exactly this run. But only the button may start it.
        expect(await f.op("jo", "ask.answer", answer)).toMatchObject({ ok: true });
        expect((await press(f, "kim", {}, "restart")).status).toBe("error");
        expect(f.sql.exec("SELECT id FROM jobs").toArray()).toEqual([]);
      },
    );

  scenario("a Pause ends it for good", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.pause(true);
    f.changed();
    expect((await press(f)).status).toBe("error");
    f.pause(false);
    f.changed();
    expect(await press(f)).toMatchObject({ message: OVER });
    expect(await views(f)).toMatchObject({ "button:lamp": { why: "pause" } });
  });
  const lost: Record<string, (f: Fixture) => unknown> = {
    "the card moves where the share does not reach": (f) =>
      f.op("owner", "card.move", { cardId: "panel", toRoomId: "shed" }),
    "jo loses the Room": (f) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
    "the share of bot goes": (f) => f.unshare(),
    "the feature goes off": (f) => void (f.flags.enabled = false),
    "the card goes": (f) => f.op("owner", "card.delete", { cardId: "panel" }),
  };
  for (const [what, happens] of Object.entries(lost))
    scenario(`no press after ${what}`, async (f) => {
      await ready(f);
      await passed(f, () => set(f));
      expect((await press(f, "owner")).status).toBe("ok");
      await happens(f);
      const answer = await press(f, "owner");
      expect(answer.status).toBe("error");
    });
  scenario("swap, rename, each input: which ones ask", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const { ops } = active;
    const changes: Record<string, object> = {
      swap: { lamp: act, restart: kv },
      rename: { other: kv, restart: act },
      op: { ...ops, lamp: { ...kv, op: "site.kv_patch" } },
      card: { ...ops, lamp: { ...kv, cardId: "site" } },
      fixed: { ...ops, lamp: { ...kv, fixedInput: { key: "door" } } },
      moreFixed: { ...ops, lamp: { ...kv, fixedInput: { key: "lamp", ifVersion: 1 } } },
      allow: { ...ops, lamp: { ...kv, allowInputKeys: ["value", "ifVersion"] } },
      level: { ...ops, lamp: { ...kv, level: "control" } },
      static: {
        ...ops,
        restart: { ...act, op: "action.run", fixedInput: { action: "restart", detach: true } },
      },
    };
    for (const [name, next] of Object.entries(changes)) {
      const asked = await set(f, { ops: next });
      expect(asked, name + JSON.stringify(asked)).toMatchObject(asks);
      expect(await page(f, asked.askId), name).toMatch(
        /Button \S+ · (Signed-in visitors with that right|Whoever controls the app and is signed in) can /,
      );
    }
    // The order of the keys, and forged fields, change nothing.
    const forged = {
      lamp: { ...kv, approval: "x", grantedBy: "owner" },
      restart: { fixedInput: act.fixedInput, op: act.op, cardId: act.cardId },
    };
    expect(await set(f, { ops: forged }, "owner")).toMatchObject({ ok: true });
    expect(stored(f).ops.lamp).toMatchObject({ approval: request, grantedBy: "bot" });
  });
  scenario("no other way writes a request into a button", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const forged = {
      ops: { lamp: { ...kv, fixedInput: { key: "door" }, approval: request, grantedBy: "bot" } },
    };
    const workload = { version: 1, grantedBy: null, config: { driver: "site" } };
    const data = { version: 1, grantedBy: null, config: forged };
    const made = {
      cardId: "copy",
      title: "Copy",
      roomId: "garden",
      placeId: null,
      capabilities: { workload, data },
    };
    for (const [name, input] of [
      ["card.create", made],
      ["card.set_capability", { cardId, capability: "data", config: forged }],
    ] as const)
      expect((await f.op("owner", name, input)).ok, name).toBe(false);
    // An owner who sends it: their own access, no request.
    const { changeId } = (await set(f, forged, "owner")).data;
    expect(stored(f).ops.lamp).toEqual({ ...kv, fixedInput: { key: "door" }, grantedBy: "owner" });
    expect(await f.op("owner", "change.undo", { changeId })).toMatchObject({ ok: false });
    // kim holds the Site alone, not the panel.
    f.shareWith("kim", { level: "control" });
    f.grant("panel", "kim", { targetKind: "card", level: "use", ops: ["site.kv_get", "site.configure"] });
    f.changed();
    await set(f, {}, "owner");
    await set(f, forged, "kim");
    expect(stored(f).ops?.lamp ?? {}).not.toHaveProperty("approval");
    expect((await press(f)).status).toBe("error");
  });
  scenario("a deploy of the same recipe keeps it, removes it, and rolls back without it", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const release = async (config: object) => {
      let started = await plainDeploy(f, config, "bot");
      if (started.askId) {
        await both(f, started.askId);
        started = await plainDeploy(f, config, "bot");
      }
      expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
      const { revision } = started.data;
      await f.upload(revision, FILES);
      const manifest = await manifestOf(FILES, { hostnames: [], active: config as never });
      expect(await f.op("bot", "release.activate", { cardId, revision, manifest })).toMatchObject({
        ok: true,
      });
    };
    await release({ ops: { ...active.ops, lamp: { ...kv, approval: "x", grantedBy: "owner" } } });
    expect(stored(f).ops.lamp.approval).toBe(request);
    expect((await press(f)).status).toBe("ok");
    await release({ ops: { restart: act } });
    expect((await press(f)).status).toBe("error");
    expect(stored(f).ops.restart.approval).toBe(request);
  });

  scenario("the page shows fixed values that cannot pose as others, whole", async (f) => {
    await ready(f);
    const tricky = {
      ...kv,
      fixedInput: {
        key: "door",
        note: "x, key: lamp",
        long: "a".repeat(3000),
        on: true,
        text: "true",
        none: null,
      },
    };
    const asked = await set(f, { ops: { lamp: tricky, two: { ...act, allowInputKeys: ["params", "cwd"] } } });
    expect(await page(f, asked.askId)).toContain("a".repeat(3000));
  });
  scenario("who sees, ends and starts again", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    f.shareWith("kim", { level: "view" });
    f.shareWith("everyone", { level: "view" });
    f.changed();
    const { data } = await f.op("kim", "site.approvals", { cardId });
    expect(data.approvals).toHaveLength(2);
    for (const { approval: each } of data.approvals) expect(each).toMatchObject({ by: [], people: 2 });
    expect(JSON.stringify(data)).not.toMatch(/owner|jo\b/);
    expect(await f.as({ memberId: "everyone" }, "site.approvals", { cardId })).toMatchObject({ ok: false });
    const end = { cardId, request, action: "button:lamp" };
    expect((await f.op("kim", "card.look_end", end)).ok).toBe(false);
    expect((await press(f)).status).toBe("ok");
    expect(await f.op("jo", "card.look_end", end)).toMatchObject({ ok: true });
    expect(await press(f)).toMatchObject({ message: OVER });
    expect((await press(f, "owner", {}, "restart")).message).not.toBe(OVER);
    // Somebody who runs the Site alone and not the panel cannot start it, and it stays on its approvals.
    f.shareWith("kim", { level: "control" });
    f.changed();
    const refused = await again(f, "button:lamp", "kim");
    expect(refused.ok).toBe(false);
    expect(await again(f, "button:lamp", "owner")).toMatchObject({ ok: true });
    expect(stored(f).ops.lamp).toEqual({ ...kv, grantedBy: "owner" });
    expect((await press(f)).status).toBe("ok");
  });
  scenario("what an ordinary change by somebody without the right does to an approved button", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.shareWith("kim", { level: "control" });
    f.grant("panel", "kim", { targetKind: "card", level: "use", ops: ["site.configure"] });
    f.grant("app", "kim", { targetKind: "card", level: "use", ops: ["site.configure"] });
    f.changed();
    expect(await set(f, { ...active, kv: true }, "kim")).toMatchObject({ ok: true });
    expect((await press(f)).status).toBe("ok");
    // The operation becomes one that nobody can approve.
    const next = { ops: { ...active.ops, lamp: { cardId: "panel", op: "github.dispatch" } } };
    expect(await set(f, next, "kim")).toMatchObject({ ok: false });
    // Whoever controls the Site may take a button out, and so may point it at nothing.
    expect(
      await set(f, { ops: { ...active.ops, restart: { ...act, op: "action.gone" } } }, "kim"),
    ).toMatchObject({ ok: true });
  });
  scenario("the recoverable press: an error, then again", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const config = () => {
      const { ...own } = stored(f).ops.lamp;
      return JSON.stringify(own, Object.keys(own).toSorted());
    };
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const spy = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    f.changed();
    expect(await press(f)).toMatchObject({ code: "offline" });
    spy.mockRestore();
    f.changed();
    expect((await press(f)).status).toBe("ok");
    expect(await views(f)).toMatchObject({ "button:lamp": null });
    expect(config()).toContain("approval");
  });
  for (const kind of ["button", "webhook"])
    scenario(
      `on: somebody on a share of one approver deploys the same recipe again, with a ${kind}`,
      async (f) => {
        await ready(f);
        await f.op("owner", "secrets.set", { cardId: "vault", key: "CI", value: "x", preview: false });
        const ci = {
          auth: { secretStore: { storeId: "vault", key: "CI" } },
          target: { kind: "collection", collection: "notes" },
        };
        const recipe =
          kind === "button" ? { ops: { lamp: kv } } : { collections: { notes: {} }, inbound: { ci } };
        const deploy = async () => {
          let answer = await plainDeploy(f, recipe, "kim");
          if (answer.askId) {
            const yes = {
              askId: answer.askId,
              answer: "approve",
              duration: "once",
              targetScope: "card",
              opScope: "op",
            };
            expect(await f.op("jo", "ask.answer", yes)).toMatchObject({ ok: true });
            answer = await plainDeploy(f, recipe, "kim");
          }
          return answer;
        };
        f.grant("garden", "kim", { asks: "jo" });
        f.flags.enabled = false;
        f.changed();
        const before = await deploy();
        expect(before, JSON.stringify(before)).toMatchObject({ ok: true });
        f.flags.enabled = true;
        f.changed();
        const after = await deploy();
        expect(after).toMatchObject({ ok: true });
      },
    );
  for (const on of [true, false])
    scenario(
      `${on ? "on" : "off"}: a deploy with a passkey login on a share that needs a passkey`,
      async (f) => {
        await ready(f);
        f.grant("garden", "kim", { needsPasskey: true });
        f.flags.enabled = on;
        f.changed();
        const input = {
          cardId,
          manifest: await manifestOf(FILES, { hostnames: [], active: { ops: { lamp: kv } } as never }),
        };
        const answer = await f.as(
          {
            verifier: "person",
            externalId: "kim@example.com",
            passkey: true,
            issuedAt: Math.floor(Date.now() / 1000),
          },
          "release.deploy",
          input,
        );
        expect(answer).toMatchObject({ ok: true });
      },
    );
  // A daemon from #1012 keeps `approval` of a hook and drops the one of a button. `release.confirm` compares digests.
  it("the version of a machine from #1012 is one that kitshn knows", () => {
    const hook = { target: { kind: "card", cardId: "m", path: "/in" }, grantedBy: "bot", approval: "r" };
    const lamp = { ...kv, grantedBy: "bot" };
    const config = { hooks: { hook }, ops: { lamp: { ...lamp, approval: "r" } } } as never;
    const machine = { hooks: { hook }, ops: { lamp } };
    expect(olderConfigs(config)).toContainEqual(machine);
  });
  scenario(
    "an approved button for service.apply works with the machine there, or nobody is asked",
    async (f) => {
      await ready(f);
      const workload = { driver: "service", hostnames: [] };
      putCard(f.sql, card("svc", { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
      const ops = [{ name: "service.apply", mode: "call", level: "control" }];
      f.sites.plugins = [
        { plugin: "service", version: "3.0.0", external: false, capability: { workload: ["service"] }, ops },
      ];
      f.awake.add("box");
      f.restart();
      f.changed();
      const only = {
        ops: { apply: { cardId: "svc", op: "service.apply", fixedInput: { command: ["./run"] } } },
      };
      const asked = await set(f, only);
      if (!(await page(f, asked.askId)).includes("Button apply · Signed-in")) return;
      await both(f, asked.askId);
      expect(await set(f, only)).toMatchObject({ ok: true });
      const answer = await press(f, "owner", {}, "apply");
      expect(answer.message ?? "").not.toMatch(/does not work any more|reaches only the card/);
    },
  );

  scenario("nobody approves a button for what kitshn asks nobody about", async (f) => {
    await ready(f);
    for (const op of [
      "place.update",
      "cf-app.logs_live",
      "site.releases",
      "ssh-agent.identities",
      "compose.logs",
    ]) {
      // The request is only for the write. The button then rests on whoever set it up.
      const { askId } = await set(f, { ops: { x: { cardId: "app", op } } });
      expect(await page(f, askId), op).not.toContain("Button x · Signed-in");
    }
    expect([...CARD_OPERATIONS].filter(notAsked)).toEqual([]);
  });
  const group = (op: string) =>
    ["compose", "service"].includes(op.split(".")[0]!)
      ? "apps"
      : ["site", "jobs", "diagnostics"].includes(op.split(".")[0]!)
        ? "data"
        : ["github", "cf-app"].includes(op.split(".")[0]!)
          ? "outside"
          : "machine";
  for (const part of ["apps", "data", "outside", "machine"])
    scenario(`every operation of ${part} that people can approve gets past the button`, async (f) => {
      await ready(f);
      const names = [...CARD_OPERATIONS].filter((op) => opButtonOpProblem(op) === null && group(op) === part);
      const kinds = Object.keys(Object.groupBy(names, (op) => op.split(".")[0]!));
      const workload = (driver: string) =>
        ({ workload: { driver }, repo: { repo: "acme/shop", repoId: "777" } }) as never;
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "studio" } } }));
      putCard(f.sql, card("svc", { roomId: "garden", placeId: "box", capabilities: workload("service") }));
      putCard(f.sql, card("repo", { roomId: "garden", placeId: "box", capabilities: workload("compose") }));
      f.sites.plugins = kinds.map((plugin) => ({
        plugin,
        version: "3.0.0",
        external: false,
        capability: {
          workload: plugin === "service" ? ["service"] : plugin === "compose" ? ["compose"] : [],
        },
        ops: names
          .filter(
            (op) =>
              op.startsWith(plugin + ".") && !["site", "github", "jobs", "exec", "cf-app"].includes(plugin),
          )
          .map((name) => ({ name, mode: "call", level: OPERATION_LEVELS[name] })),
      }));
      f.awake.add("box");
      f.restart();
      f.changed();
      f.sql.exec("DELETE FROM jobs");
      putJob(f.sql, {
        id: "j1",
        kind: "action",
        cardId: "app",
        placeId: "box",
        caller: "jo",
        state: "running",
        summary: "x",
        createdAt: Date.now(),
      } as never);
      const key = "k".repeat(43);
      const on: Record<string, string> = {
        service: "svc",
        compose: "repo",
        github: "repo",
        "cf-app": "api",
        place: "box",
        ports: "app",
        localhost: "box",
        "ssh-agent": "box",
        exec: "box",
        beam: "box",
        files: "box",
        site: "panel",
        jobs: "app",
        diagnostics: "app",
      };
      const inputs: Record<string, object> = {
        "exec.ssh": { key, sshPublicKey: "ssh-ed25519 " + "A".repeat(68), user: "me" },
        "exec.forward": { key, port: 80 },
        "ports.connect": { key },
        "jobs.stop": { jobId: "j1" },
        "github.dispatch": { workflow: "a.yml" },
        "github.set_check_run": { name: "x", headSha: "a".repeat(40), status: "queued", sha: "a".repeat(40) },
        "github.delete_run_logs": { runId: "1", name: "x" },
        "site.kv_set": { key: "a", value: 1 },
        "site.kv_delete": { key: "a" },
        "site.kv_patch": { key: "a", patch: {}, value: {} },
      };
      for (const op of names) {
        const button = { cardId: on[op.split(".")[0]!] ?? "app", op, fixedInput: inputs[op] ?? {} };
        const id = await passed(f, () => set(f, { ops: { x: button } }));
        expect(await page(f, id), op).toContain("Button x · Signed-in");
        const answer = await Promise.race([
          press(f, "owner", {}, "x").catch(String),
          new Promise((resolve) => setTimeout(resolve, 300, "waits for the machine")),
        ]);
        expect(JSON.stringify(answer), op).not.toMatch(/does not work any more|reaches only/);
        await set(f, {}, "owner");
      }
    });
  for (const [what, later] of [
    ["the keys of its own card", { secrets: ["app"] }],
    ["the keys of another card", { secrets: ["vault"] }],
    ["another level", { level: "control" }],
  ] as const)
    scenario(`${what} end the button, and it stays ended when they go again`, async (f) => {
      await ready(f);
      await passed(f, () => set(f, { ops: { restart: act } }));
      const before = await press(f, "owner", {}, "restart");
      expect(before.message ?? "").not.toMatch(/does not work|reaches only/);
      actions(f, later);
      expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
      expect((await press(f, "owner", {}, "restart")).message).toMatch(/does not work any more|reaches only/);
      actions(f, {});
      expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
      expect((await press(f, "owner", {}, "restart")).message).toMatch(/does not work any more/);
      await passed(f, () => again(f, "button:restart"));
      expect((await press(f, "owner", {}, "restart")).message ?? "").not.toMatch(
        /does not work|reaches only/,
      );
    });
  scenario("other keys of the same card, a removed Action, and one that calls an address", async (f) => {
    await ready(f);
    actions(f, { secrets: ["app"] });
    const asked = await set(f, { ops: { restart: act } });
    await both(f, asked.askId);
    expect(await set(f, { ops: { restart: act } })).toMatchObject({ ok: true });
    actions(f, { secrets: ["app"], run: ["other"] });
    expect((await views(f))["button:restart"]).toBeNull();
    actions(f, { secrets: ["app", "vault"] });
    expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
    const http = (body: string) => ({
      run: undefined,
      kind: "http",
      url: "https://x.example.org/",
      method: "POST",
      body,
    });
    const put = (body: string) => {
      const { run: _run, ...rest } = http(body);
      const restart = { title: "Restart", level: "use", grantedBy: "owner", ...rest };
      const workload = { driver: "compose", hostname: "app.example.com" };
      putCard(
        f.sql,
        card("app", {
          roomId: "garden",
          placeId: "box",
          capabilities: { workload, actions: { restart } } as never,
        }),
      );
      f.changed();
    };
    put("{secret:A}");
    await set(f, {}, "owner");
    await passed(f, () => set(f, { ops: { restart: { ...act, fixedInput: {} } } }));
    expect((await views(f))["button:restart"]).toBeNull();
    put("{secret:B}");
    expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
    put("{secret:A}");
    expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
  });

  const ci = {
    auth: { secretStore: { storeId: "vault", key: "CI" } },
    target: { kind: "collection", collection: "notes" },
  };
  const recipes: Record<string, object> = {
    button: { ops: { lamp: kv } },
    action: { ops: { restart: act } },
    dispatch: { ops: { build: { cardId: "app", op: "github.dispatch", fixedInput: { workflow: "a.yml" } } } },
    webhook: { collections: { notes: {} }, inbound: { ci } },
    hook: { hooks: { out: { target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } } } } },
  };
  const shares: Record<string, object> = {
    "one approver": { asks: "jo" },
    "a passkey": { needsPasskey: true },
    "a limit in time": { endsAt: Date.now() + 40 * 60 * 60 * 1000 },
    "one approver and a limit in time": { asks: "jo", endsAt: Date.now() + 40 * 60 * 60 * 1000 },
    "only use": { level: "use" },
    "some operations": { ops: ["site.*", "release.*"] },
  };
  const deploys = async (f: Fixture, recipe: object, tag: string) => {
    const files = { ...FILES, "tag.txt": tag };
    const manifest = await manifestOf(files, { hostnames: [], active: recipe as never });
    const as = (name: string, input: unknown) =>
      f.as(
        {
          verifier: "person",
          externalId: "kim@example.com",
          passkey: true,
          issuedAt: Math.floor(Date.now() / 1000),
        },
        name,
        input,
      );
    const send = () => as("release.deploy", { cardId, manifest });
    let answer = await send();
    if (answer.askId) {
      const yes = {
        askId: answer.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      };
      const given = await f.op("jo", "ask.answer", yes);
      if (!given.ok) return "answer " + JSON.stringify(given.error);
      answer = await send();
    }
    if (!answer.ok) return `${answer.error?.code}: ${answer.error?.message}`;
    const { revision } = answer.data;
    await f.upload(revision, files, "kim");
    const live = await as("release.activate", { cardId, revision, manifest });
    return live.ok ? "live" : `activate ${live.error?.code}: ${live.error?.message}`;
  };
  const keys = async (f: Fixture) => {
    for (const [key, value] of Object.entries({ CI: "x", URL: "https://hooks.example.org/x" }))
      await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false });
  };
  scenario(
    "a passkey and an approver: with the feature on, the deploy needs a login of kitshn",
    async (f) => {
      await ready(f);
      await keys(f);
      f.grant("garden", "kim", { asks: "jo", needsPasskey: true });
      f.changed();
      expect(await deploys(f, recipes["button"]!, "one")).toContain("has no login of kitshn");
      expect(f.requests()).toEqual([]);
    },
  );
  for (const [share, more] of Object.entries(shares))
    scenario(`${share}: the same with the feature on and off, twice, and from before`, async (f) => {
      await ready(f);
      await keys(f);
      f.grant("garden", "kim", more);
      f.grant("app", "kim", { targetKind: "card", level: "view" });
      const out: Record<string, string[]> = {};
      for (const [name, recipe] of Object.entries(recipes)) {
        const row: string[] = [];
        for (const [at, on] of [
          [1, false],
          [2, true],
          [3, true],
        ] as const) {
          f.flags.enabled = on;
          f.changed();
          row.push(await deploys(f, recipe, `${name}${at}`));
        }
        out[name] = row;
        await set(f, {}, "owner");
        // New, with the feature on.
        row.push(await deploys(f, recipe, `${name}4`));
        await set(f, {}, "owner");
      }
      for (const [name, row] of Object.entries(out))
        expect(new Set(row).size, name + JSON.stringify(row)).toBe(1);
    });
});

describe("each entry of a request ends for itself", () => {
  const A = "a".repeat(40);
  const wake = { on: "place.wake", where: { subject: "box" } };
  const fn = (name: string, more: object = {}) => ({
    ...wake,
    runOn: "studio",
    handler: { kind: "recipe", repo: "shop", export: name, revision: A },
    recipe: { source: "acme/shop", name },
    ...more,
  });
  const ready = async (f: Fixture, keys: object = {}) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(f.sql, card("vault", { roomId: "attic" }));
    f.awake.add("box");
    f.restart();
    await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
    f.grant("attic", "jo", { id: "jo-attic" });
    f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO, ...keys }]);
    f.changed();
  };
  const replace = async (f: Fixture, specs: readonly object[], who = "bot") =>
    f.op(who, "subscriptions.replace", {
      source: "acme/shop",
      expected: (await f.op(who, "subscriptions.list", {})).data.subscriptions.map(
        ({ id, version }: any) => ({ id, version }),
      ),
      keep: [],
      specs,
    });
  const deployed = async (f: Fixture, specs: readonly object[], who = ["owner", "jo"]) => {
    const asked = await replace(f, specs);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    for (const each of who) await f.approve(each, asked.askId);
    const done = await replace(f, specs);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const TWOOF = [fn("check"), fn("release", { secrets: ["vault"] })];
  const list = async (f: Fixture) => (await f.op("owner", "subscriptions.list", {})).data.subscriptions;
  const ended = async (f: Fixture) =>
    Object.fromEntries(
      (await list(f)).map((each: any) => [each.spec.recipe.name, each.approval?.ended?.why ?? null]),
    );
  const stands = (f: Fixture, request: string) =>
    JSON.parse(
      f.sql.exec("SELECT projection FROM request_operation_refs WHERE parent=?", request).one()[
        "projection"
      ] as string,
    ).stands as { name: string; part?: object; ended?: object }[];
  const partOf = (f: Fixture, name: string) =>
    "event:" +
    f
      .events()
      .allSubscriptions()
      .find(({ spec }) => spec.recipe!.name === name)!.id;
  const holds = (f: Fixture, request: string, name: string) =>
    f.sessionHolds({ request, part: partOf(f, name) }, Date.now());
  let n = 0;
  const claims = async (f: Fixture) => {
    f.hears({ id: `z-${++n}`, type: "place.wake", subject: "box", data: { placeId: "box" } });
    const names: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { data } = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
        pinnedRecipes: true,
      });
      if (!data?.delivery) break;
      names.push(data.delivery.handler.export);
    }
    return names.toSorted();
  };
  const edit = (f: Fixture, more: object) =>
    f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO, ...more }]);

  const only: Readonly<Record<string, readonly [(f: Fixture) => unknown, ((f: Fixture) => unknown)?]>> = {
    "the share of the caller goes": [
      (f) => f.sql.exec("DELETE FROM wires WHERE id='keys'"),
      (f) => edit(f, {}),
    ],
    "the share of an approver goes": [
      (f) => f.sql.exec("DELETE FROM wires WHERE id='jo-attic'"),
      (f) => f.grant("attic", "jo", { id: "jo-attic" }),
    ],
    "the share of an approver shrinks": [
      (f) => f.grant("attic", "jo", { id: "jo-attic", level: "view" }),
      (f) => f.grant("attic", "jo", { id: "jo-attic" }),
    ],
    "one approval more": [(f) => edit(f, { requirements: [...TWO, approval("kim")] }), (f) => edit(f, {})],
    "one approval less": [(f) => edit(f, { requirements: [approval("owner")] }), (f) => edit(f, {})],
    "no approval any more": [(f) => edit(f, { requirements: [] }), (f) => edit(f, {})],
    "another share with the same rights": [
      (f) => {
        f.sql.exec("DELETE FROM wires WHERE id='keys'");
        edit(f, { id: "keys2" });
      },
    ],
    "the share shrinks": [(f) => edit(f, { level: "view" }), (f) => edit(f, {})],
    "the share gets an end": [(f) => edit(f, { endsAt: Date.now() + HOUR }), (f) => edit(f, {})],
    "the card leaves the Room": [
      (f) => putCard(f.sql, card("vault", { roomId: "shed" })),
      (f) => putCard(f.sql, card("vault", { roomId: "attic" })),
    ],
  };
  for (const [what, [change, undo]] of Object.entries(only))
    scenario(`only what rests on it ends: ${what}`, async (f) => {
      await ready(f);
      const request = await deployed(f, TWOOF);
      expect(stands(f, request).every(({ part }) => part !== undefined)).toBe(true);
      expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([true, true]);
      await change(f);
      // Before kitshn looks.
      expect.soft([holds(f, request, "check"), holds(f, request, "release")]).toEqual([true, false]);
      expect.soft(await claims(f)).toEqual(["check"]);
      f.changed();
      expect.soft(await ended(f)).toEqual({ check: null, release: "share" });
      if (undo) {
        await undo(f);
        f.changed();
        expect.soft(await ended(f)).toEqual({ check: null, release: "share" });
        expect.soft(await claims(f)).toEqual(["check"]);
      }
    });

  const every: Readonly<Record<string, (f: Fixture) => unknown>> = {
    "an approver leaves": (f) => f.sql.exec("DELETE FROM wires WHERE who='jo'"),
    "the caller is another login": (f) =>
      putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-2", body: {} }),
    "an approver is another login": (f) =>
      putMember(f.sql, { kind: "leaf", id: "jo", verifier: "person", externalId: "x@example.com", body: {} }),
    "the share of the machine": (f) => f.unshare(),
  };
  for (const [what, change] of Object.entries(every))
    scenario(`all end: ${what}`, async (f) => {
      await ready(f);
      const request = await deployed(f, TWOOF);
      await change(f);
      expect.soft([holds(f, request, "check"), holds(f, request, "release")]).toEqual([false, false]);
      f.changed();
      const by = f.sql.exec("SELECT projection FROM request_operation_refs WHERE parent=?", request).one()[
        "projection"
      ] as string;
      const all = JSON.parse(by);
      expect
        .soft(all.standsUntil !== undefined || all.stands.every(({ ended }: any) => ended?.why === "share"))
        .toBe(true);
    });

  scenario("a grant that runs out ends only what rests on it, for the caller", async (f) => {
    await ready(f, { endsAt: Date.now() + HOUR });
    const request = await deployed(f, TWOOF);
    f.advance(2 * HOUR);
    expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([true, false]);
    expect(await claims(f)).toEqual(["check"]);
    f.changed();
    expect(await ended(f)).toEqual({ check: null, release: "share" });
  });
  scenario("a grant that runs out ends only what rests on it, for an approver", async (f) => {
    await ready(f);
    f.grant("attic", "jo", { id: "jo-attic", endsAt: Date.now() + HOUR });
    f.changed();
    const request = await deployed(f, TWOOF);
    f.advance(2 * HOUR);
    expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([true, false]);
    f.changed();
    expect(await ended(f)).toEqual({ check: null, release: "share" });
  });

  const team = (f: Fixture, id: string, people: readonly string[]) => {
    putMember(f.sql, { kind: "set", id, source: "manual", body: { name: id } } as never);
    for (const each of people) addMemberEdge(f.sql, id, each);
  };
  scenario("groups: another member of the group, who approved nothing, leaves", async (f) => {
    await ready(f);
    team(f, "keepers", ["jo", "kim"]);
    f.grant("attic", "kim", { id: "kim-attic" });
    f.grant("garden", "kim", { id: "kim-garden" });
    edit(f, { requirements: [approval("owner"), approval("keepers")] });
    f.share([approval("owner"), approval("keepers")]);
    f.changed();
    await deployed(f, TWOOF);
    f.sql.exec("DELETE FROM member_edges WHERE member_id='kim'");
    f.changed();
    expect(await ended(f)).toEqual({ check: null, release: null });
    f.sql.exec("DELETE FROM member_edges WHERE member_id='jo'");
    f.changed();
    expect(await ended(f)).toEqual({ check: "share", release: "share" });
  });
  scenario("somebody who approved only the other entry loses what this one needs", async (f) => {
    await ready(f);
    // Each entry has an approver of its own, and kim could have approved both.
    team(f, "keepers", ["jo", "kim"]);
    f.grant("garden", "kim", { id: "kim-garden" });
    f.grant("attic", "kim", { id: "kim-attic" });
    f.share([approval("owner"), approval("keepers")]);
    edit(f, { requirements: [approval("owner"), approval("kim")] });
    f.changed();
    const asked = await replace(f, TWOOF);
    for (const [who, label] of [
      ["jo", "keepers"],
      ["kim", "kim"],
      ["owner", "owner"],
    ] as const) {
      const { rows } = (await f.view(who, asked.askId!))!;
      const row = rows.find((each) => each.label === label && each.actions.includes("approve"));
      expect(row, JSON.stringify([who, rows])).toBeDefined();
      const response = { requestId: asked.askId, rowId: row!.id, nonce: row!.nonce, action: "approve" };
      await f.identity(who, "respond", { response });
    }
    expect(await replace(f, TWOOF)).toMatchObject({ ok: true });
    // `check` rests on the yes of jo. kim only said yes to the keys.
    f.sql.exec("DELETE FROM wires WHERE id='kim-garden'");
    f.changed();
    expect((await ended(f))["check"]).toBeNull();
  });

  // ── the note ──
  const writesOf = (f: Fixture, work: () => void) => {
    const count = () => f.sql.exec("SELECT total_changes() AS n").one()["n"] as number;
    const before = count();
    work();
    return count() - before;
  };
  const forget = (f: Fixture, request: string) =>
    f.sql.exec(
      "UPDATE request_operation_refs SET projection=json_remove(projection,'$.stands[0].part','$.stands[1].part') WHERE parent=?",
      request,
    );
  scenario("the first look notes once, and later looks, checks and reads write nothing", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    const first = JSON.stringify(stands(f, request));
    expect(writesOf(f, () => void f.readsToEnd())).toBe(0);
    expect(writesOf(f, () => void holds(f, request, "check"))).toBe(0);
    forget(f, request);
    expect(writesOf(f, () => void holds(f, request, "check"))).toBe(0);
    await ended(f);
    expect(stands(f, request).some(({ part }) => part)).toBe(false);
    expect(writesOf(f, () => void f.readsToEnd())).toBe(1);
    expect(JSON.stringify(stands(f, request))).toBe(first);
  });
  scenario(
    "from before the update, in good order: noted at the first look, also after a restart",
    async (f) => {
      await ready(f);
      const request = await deployed(f, TWOOF);
      forget(f, request);
      f.restart();
      f.changed();
      expect(stands(f, request).every(({ part }) => part)).toBe(true);
      f.sql.exec("DELETE FROM wires WHERE id='keys'");
      f.changed();
      expect(await ended(f)).toEqual({ check: null, release: "share" });
    },
  );
  scenario("from before the update, a share changed before the first look: all end, for good", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    forget(f, request);
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([false, false]);
    expect(await claims(f)).toEqual([]);
    f.restart();
    f.changed();
    expect(await ended(f)).toEqual({ check: "share", release: "share" });
    edit(f, {});
    f.changed();
    expect(await ended(f)).toEqual({ check: "share", release: "share" });
    expect(await claims(f)).toEqual([]);
  });
  scenario("from before the update, one ended by hand, then all of them", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    forget(f, request);
    f.sql.exec(
      `UPDATE request_operation_refs SET projection=json_set(projection,'$.stands[0].ended',json('{"at":1,"why":"end","by":"jo"}')) WHERE parent=?`,
      request,
    );
    f.changed();
    const all = stands(f, request);
    expect(all[0]!.part).toBeUndefined();
    expect(all[1]!.part).toBeDefined();
    f.sql.exec(
      `UPDATE request_operation_refs SET projection=json_set(projection,'$.standsUntil',json('{"at":1,"why":"share"}')) WHERE parent=?`,
      request,
    );
    f.changed();
    expect(new Set(Object.values(await ended(f)))).toEqual(new Set(["end", "share"]));
    expect(await claims(f)).toEqual([]);
  });
  scenario("a share changes between the last approval and the start", async (f) => {
    await ready(f);
    const asked = await replace(f, TWOOF);
    await both(f, asked.askId);
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    f.changed();
    expect((await replace(f, TWOOF)).ok).toBe(false);
    expect(await list(f)).toEqual([]);
  });
  scenario("End on one of them, and then the share of the other one goes", async (f) => {
    await ready(f);
    await deployed(f, TWOOF);
    const id = partOf(f, "check").slice("event:".length);
    expect(await f.op("jo", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
    expect(await claims(f)).toEqual(["release"]);
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    f.changed();
    expect(await ended(f)).toEqual({ check: "end", release: "share" });
  });
  scenario("a Pause ends them all, after the note too", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    f.pause(true);
    expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([false, false]);
    f.changed();
    f.pause(false);
    f.changed();
    expect(await ended(f)).toEqual({ check: "pause", release: "pause" });
  });
  scenario("while the feature is off, nothing runs", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    f.flags.enabled = false;
    expect(holds(f, request, "check")).toBe(false);
    expect(await claims(f)).toEqual([]);
  });

  // ── a run that goes on ──
  scenario("keys that a run reads late: the one that stays gets them, the other does not", async (f) => {
    await ready(f);
    putCard(f.sql, card("safe", { roomId: "garden" }));
    await f.op("owner", "values.set", { cardId: "safe", key: "S", value: "s", preview: false });
    f.changed();
    await deployed(f, [
      fn("check", { secrets: ["safe"], handler: { kind: "command", run: "check" } }),
      fn("release", { secrets: ["vault"], handler: { kind: "command", run: "release" } }),
    ]);
    f.hears({ id: "late", type: "place.wake", subject: "box", data: { placeId: "box" } });
    const box = { verifier: "place", externalId: "box" };
    const runs: any[] = [];
    for (let i = 0; i < 2; i++)
      runs.push((await f.as(box, "deliveries.claim", { pinnedRecipes: true })).data.delivery);
    const reads = async () => {
      const all: Record<string, unknown> = {};
      for (const { deliveryId, attempt, handler } of runs) {
        const answer = await f.as(box, "deliveries.credentials", { deliveryId, attempt });
        all[handler.run] = answer.data?.secrets ?? answer.error?.message;
      }
      return all;
    };
    expect(await reads()).toMatchObject({ check: { S: "s" }, release: { K: "v" } });
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    const before = await reads();
    f.changed();
    const after = await reads();
    for (const each of [before, after])
      expect(each).toEqual({ check: { S: "s" }, release: expect.stringContaining("approvals ended") });
  });

  // ── the grace of a check that fails ──
  it("a healthy entry cannot renew the grace of a failing one of the same request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const waits: Promise<unknown>[] = [];
    const prepare = vi.fn().mockRejectedValue(Error("Cloudflare is away"));
    const answer = ({ part }: RunsOn) => {
      if (part === "good") return true;
      throw Error("not known");
    };
    const instance = Object.assign(Object.create(ProductionKitshnV3.prototype), {
      holdsFailed: new Map(),
      ctx: { waitUntil: (work: Promise<unknown>) => waits.push(work) },
      deployRequests: () => ({ holds: answer, prepare }),
      endLooks: () => {},
      pushGrants: () => {},
    }) as { sessionHolds: Holds };
    const asks1 = (part: string) => instance.sessionHolds({ request: "r", part }, 1);
    expect(asks1("bad")).toBe(true);
    const later: boolean[] = [];
    for (let push = 0; push < 5; push++) {
      await waits.at(-1);
      expect(asks1("good")).toBe(true);
      later.push(asks1("bad"));
    }
    expect(later).toEqual([false, false, false, false, false]);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  scenario("what waits is dropped for the one that ended, and its commit says so", async (f) => {
    await ready(f);
    const tagged = { on: "github.tagged", where: { subject: "shop", match: { tag: "v*" } } };
    await deployed(f, [fn("check", tagged), fn("release", { ...tagged, secrets: ["vault"] })]);
    const data = { repo: "acme/shop", repoId: "777", tag: "v1", sha: A };
    f.hears({ id: "t1", type: "github.tagged", subject: "shop", data });
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    f.changed();
    const rows = f.sql.exec("SELECT id, state FROM deliveries").toArray();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(({ state }) => state))).toEqual(new Set(["dropped", "pending"]));
    const view = (state: string) =>
      checkView(f.sql, rows.find((each) => each["state"] === state)!["id"] as string);
    expect(view("dropped")).toEqual({ title: "Its approvals ended" });
    expect(JSON.stringify(view("pending"))).not.toContain("approvals ended");
  });

  // ── a deploy ──
  const DEPLOY = { releaseTag: "r-2", previousReleaseTag: null, commit: null, imageDigest: null };
  const live = {
    kind: "exit",
    code: 0,
    signal: null,
    deploy: { ...DEPLOY, strategy: "recreate", slot: null, retainedReleases: ["r-2"] },
  };
  const backup = { title: "Backup", level: "control", run: ["restic", "backup"], schedule: "0 3 * * *" };
  /** The app, its machine and the keys, each with a share of its own. */
  const app = async (f: Fixture) => {
    await ready(f);
    vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    const workload = { driver: "compose", hostname: "app.example.com" };
    putCard(
      f.sql,
      card("app", { roomId: "garden", placeId: "box", capabilities: { workload, repo } as never }),
    );
    f.unshare();
    f.shareAll(
      ["app", "box", "shop"].map((id) => ({
        id: `on-${id}`,
        targetKind: "card",
        targetId: id,
        requirements: TWO,
      })),
    );
    f.restart();
    f.changed();
  };
  const run = (name: string, more: object = {}) =>
    fn(name, { handler: { kind: "command", run: name }, ...more });
  const ALL = [run("check"), run("release", { secrets: ["vault"] })];
  const send = (f: Fixture, specs: readonly object[] = ALL, actions: object = { backup }, digest = "a") =>
    f.deployApp(digest, {}, { actions, subscriptions: { source: "acme/shop", specs } });
  const begun = async (f: Fixture, specs?: readonly object[], actions?: object) => {
    const asked = await send(f, specs, actions);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send(f, specs, actions);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return { request: asked.askId!, data: done.data };
  };
  const finish = async (f: Fixture, jobId: string, end: object = live) => {
    f.report(jobId, { kind: "start" });
    f.report(jobId, end as never);
    await f.done();
  };
  const actionEnd = async (f: Fixture) => {
    const { data } = await f.op("owner", "actions.schedules", { cardId: "app" });
    const row = data.schedules.find((each: any) => each.actionName === "backup");
    return row === undefined ? "not there" : (row.approval?.ended?.why ?? null);
  };
  const without = (f: Fixture, id: string) => {
    f.sql.exec("DELETE FROM wires WHERE id=?", id);
    f.changed();
  };
  const back = (f: Fixture, id: string) => {
    f.shareAll([{ id: `on-${id}`, targetKind: "card", targetId: id, requirements: TWO }]);
    f.changed();
  };

  scenario("an Action needs control of its own card, so it ends with the share of the app", async (f) => {
    await app(f);
    const { data } = await begun(f);
    expect(await f.opens(data)).toMatchObject({ ok: true });
    await finish(f, data.jobId);
    expect([await ended(f), await actionEnd(f)]).toEqual([{ check: null, release: null }, null]);
    without(f, "on-app");
    expect.soft(await ended(f)).toEqual({ check: null, release: null });
    expect.soft(await actionEnd(f)).toBe("share");
  });
  for (const looks of [true, false])
    scenario(`the share of the app goes before the machine opens it, ${looks ? "" : "un"}seen`, async (f) => {
      await app(f);
      const { data } = await begun(f);
      f.sql.exec("DELETE FROM wires WHERE id='on-app'");
      if (looks) f.changed();
      expect(await f.opens(data)).toMatchObject({ ok: false });
      expect((await send(f)).ok).toBe(false);
      expect(await list(f)).toEqual([]);
      expect(await actionEnd(f)).toBe("not there");
    });
  scenario("the share of the app goes while the machine works, and the app still goes live", async (f) => {
    await app(f);
    const { request, data } = await begun(f);
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.report(data.jobId, { kind: "start" });
    f.changed();
    expect(stands(f, request).every(({ part }) => part)).toBe(true);
    f.sql.exec("DELETE FROM wires WHERE id='on-app'");
    f.changed();
    // The machine was faster, so the app is live, and only what needs the app is over.
    f.report(data.jobId, live as never);
    await f.done();
    expect(await ended(f)).toEqual({ check: null, release: null });
    expect(await actionEnd(f)).toBe("share");
    f.hears({ id: "after", type: "place.wake", subject: "box", data: { placeId: "box" } });
    expect(await on(f, "box")).not.toBeNull();
  });
  scenario("a second try: what ended between the two tries stays ended", async (f) => {
    await app(f);
    const { request, data } = await begun(f);
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.changed();
    without(f, "keys");
    edit(f, {});
    f.changed();
    await finish(f, data.jobId, { kind: "exit", code: 1, signal: null });
    f.changed();
    const again = await send(f);
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
    expect(await f.opens(again.data)).toMatchObject({ ok: true });
    await finish(f, again.data.jobId);
    expect(stands(f, request).length).toBe(3);
    expect(await ended(f)).toEqual({ check: null, release: "share" });
    expect(await actionEnd(f)).toBeNull();
  });
  scenario("a second try without the share of the app starts nothing", async (f) => {
    await app(f);
    const { data } = await begun(f);
    expect(await f.opens(data)).toMatchObject({ ok: true });
    await finish(f, data.jobId, { kind: "exit", code: 1, signal: null });
    without(f, "on-app");
    expect((await send(f)).ok).toBe(false);
    back(f, "app");
    expect(await list(f)).toEqual([]);
  });
  scenario(
    "kitshn restarts while the machine works, and the first look comes after the app is live",
    async (f) => {
      await app(f);
      const { request, data } = await begun(f);
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      const noted = stands(f, request).filter(({ part }) => part).length;
      f.restart();
      f.report(data.jobId, live as never);
      await f.done();
      expect([noted, await ended(f), await actionEnd(f)]).toEqual([
        expect.any(Number),
        { check: null, release: null },
        null,
      ]);
      expect(stands(f, request).every(({ part }) => part)).toBe(true);
    },
  );
  scenario(
    "a function of the recipe of the app reads its code, so it ends with the share of the app",
    async (f) => {
      await app(f);
      const own = fn("own", { handler: { kind: "recipe", repo: "app", export: "own", revision: A } });
      const { data } = await begun(f, [own, run("check")]);
      expect(await f.opens(data)).toMatchObject({ ok: true });
      await finish(f, data.jobId);
      without(f, "on-app");
      expect(await ended(f)).toEqual({ own: "share", check: null });
    },
  );
  scenario("one entry alone shows no line about the others", async (f) => {
    await app(f);
    const asked = await send(f, [], { backup });
    const said = (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text);
    expect(said.join()).not.toContain("Each of them ends for itself");
  });

  // ── the machines of a group ──
  const second = (f: Fixture, roomId = "shed") => {
    const key = { kind: "public", publicKey: "x", fingerprint: "y" };
    const place = { machine: { clientId: "den.access", key } } as JsonObject;
    putCard(f.sql, card("den", { roomId, capabilities: { place } }));
    putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
    putMember(f.sql, { kind: "set", id: "farm", source: "manual", body: { name: "Farm" } } as never);
    for (const each of ["studio", "den"]) addMemberEdge(f.sql, "farm", each);
    f.awake.add("den");
    f.changed();
  };
  const on = async (f: Fixture, place: string) =>
    (await f.as({ verifier: "place", externalId: place }, "deliveries.claim", { pinnedRecipes: true })).data
      ?.delivery ?? null;
  scenario("neither machine alone: the page names both, and both can run it", async (f) => {
    await ready(f);
    second(f, "garden");
    const spec = [run("check", { runOn: "farm" })];
    const asked = await replace(f, spec);
    const said = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
    expect(said).toMatch(/box or den|den or box/);
  });
  scenario(
    "the caller gets the other machine alone later: it runs there too, as the page said",
    async (f) => {
      await ready(f);
      second(f);
      f.grant("shed", "bot", { id: "bot-shed" });
      f.changed();
      const spec = [run("check", { runOn: "farm", secrets: ["vault"] })];
      const asked = await replace(f, spec);
      const said = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
      expect(said).toContain("directly on den");
      expect(JSON.stringify((await f.view("jo", asked.askId!))!.decision)).toContain(
        "can also run on another machine of the group, once bot holds that one alone.",
      );
      expect(said).not.toContain("directly on box");
      await both(f, asked.askId);
      expect(await replace(f, spec)).toMatchObject({ ok: true });
      f.hears({ id: "g1", type: "place.wake", subject: "box", data: { placeId: "box" } });
      expect(await on(f, "box")).toBeNull();
      f.grant("box", "bot", { targetKind: "card", id: "bot-box" });
      f.changed();
      f.awake.delete("den");
      f.hears({ id: "g2", type: "place.wake", subject: "box", data: { placeId: "box" } });
      expect(await on(f, "box")).not.toBeNull();
    },
  );
  scenario("one whose owner holds all of it alone does not end at the first look", async (f) => {
    await ready(f);
    const asked = await replace(f, [run("check")]);
    await both(f, asked.askId);
    expect(await replace(f, [run("check")])).toMatchObject({ ok: true });
    // No call makes such a record: each entry has a need that its owner lacked. A later kitshn could.
    f.sql.exec(
      "UPDATE request_operation_refs SET projection=json_remove(json_set(projection,'$.stands[0].needs',json('[]')),'$.stands[0].part') WHERE parent=?",
      asked.askId,
    );
    f.grant("garden", "bot", { id: "bot-alone" });
    f.changed();
    f.changed();
    expect((await ended(f))["check"]).toBeNull();
    f.sql.exec("DELETE FROM wires WHERE id='bot-alone'");
    f.changed();
    expect((await ended(f))["check"]).toBe("share");
  });
  scenario("a refusal names the function", async (f) => {
    await ready(f);
    const site = { on: "site.uploaded", where: { subject: "shop" } };
    const answer = await replace(f, [fn("check"), fn("resize", site)]);
    expect(answer.error!.message).toMatch(/^"resize": /);
  });

  // ── cost ──
  for (const count of [1, 30])
    scenario(`cost of ${count}`, async (f) => {
      await ready(f);
      const specs = Array.from({ length: count }, (_, i) => run(`f${i}`));
      const request = await deployed(f, specs);
      const cost: Record<string, number> = { look: f.readsToEnd() };
      const each = f.events().allSubscriptions()[0]!;
      cost["check"] = f.readsOf(() => void holds(f, request, each.spec.recipe!.name));
      cost["requestHolds"] = f.readsOf(() => void f.holds(request, Date.now()));
      forget(f, request);
      cost["firstLook"] = f.readsToEnd();
      // Measured on `main`: 42 rows for one and 158 for thirty, 20 for a check, and no write at any look.
      // One more row since: whether a release that is not live yet brings something.
      expect(cost["look"]).toBeLessThanOrEqual(count === 1 ? 43 : 280);
      expect(cost["check"]).toBeLessThanOrEqual(20);
    });
  scenario("releases that a Site keeps cost nothing at a look", async (f) => {
    await ready(f);
    await deployed(f, [run("check")]);
    const before = f.readsToEnd();
    f.sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
        INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan)
        SELECT 'old-'||i,'app','bot','old-'||i,'{}','confirmed','{}' FROM n`,
    );
    expect(f.readsToEnd()).toBe(before);
  });
  scenario("cost with the feature off, for an ordinary subscription", async (f) => {
    await ready(f);
    f.flags.enabled = false;
    expect(await replace(f, [run("check")], "owner")).toMatchObject({ ok: true });
    const look = f.readsToEnd();
    f.hears({ id: "off", type: "place.wake", subject: "box", data: { placeId: "box" } });
    expect(look).toBeLessThanOrEqual(5);
    expect(await claims(f)).toContain(undefined as never);
  });

  // The same class on `main`: a machine that joins the group later, and that the caller holds alone.
  scenario(
    "a machine of the caller alone joins the group later: it runs there too, as the page said",
    async (f) => {
      await ready(f);
      second(f);
      f.sql.exec("DELETE FROM member_edges WHERE member_id='studio'");
      f.grant("shed", "bot", { id: "bot-shed" });
      f.grant("box", "bot", { targetKind: "card", id: "bot-box" });
      f.changed();
      const spec = [run("check", { runOn: "farm", secrets: ["vault"] })];
      const asked = await replace(f, spec);
      expect(JSON.stringify((await f.view("jo", asked.askId!))!.decision)).toContain("directly on den");
      expect(JSON.stringify((await f.view("jo", asked.askId!))!.decision)).toContain(
        "can also run on another machine of the group, once bot holds that one alone.",
      );
      await both(f, asked.askId);
      expect(await replace(f, spec)).toMatchObject({ ok: true });
      addMemberEdge(f.sql, "farm", "studio");
      f.awake.delete("den");
      f.changed();
      f.hears({ id: "j1", type: "place.wake", subject: "box", data: { placeId: "box" } });
      expect(await on(f, "box")).not.toBeNull();
    },
  );

  // ── a service that somebody stops while it starts ──
  scenario("somebody stops the service while its deploy runs: what it brings never starts", async (f) => {
    await app(f);
    f.share(TWO);
    putCard(
      f.sql,
      card("status", {
        roomId: "garden",
        placeId: "box",
        capabilities: { workload: { driver: "service", hostnames: ["status.example.com"] } } as never,
      }),
    );
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [
          { name: "service.publish", mode: "session", level: "control" },
          { name: "service.apply", mode: "call", level: "control" },
          { name: "service.stop", mode: "call", level: "control" },
        ],
      },
    ];
    f.restart();
    f.changed();
    const publish = () =>
      f.op("bot", "service.publish", {
        cardId: "status",
        command: ["node", "server.js"],
        port: 8080,
        files: { count: 42, digest: "a".repeat(64) },
        envNames: [],
        key: f.thumbprint,
        actions: { backup },
      });
    const asked = await publish();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await publish();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    expect(await f.opens(done.data)).toMatchObject({ ok: true });
    f.report(done.data.jobId, { kind: "start" });
    f.changed();
    const noted = stands(f, asked.askId!).map(({ part }) => part !== undefined);
    const holdsNow = () => f.sessionHolds({ request: asked.askId!, part: "backup" }, Date.now());
    expect(holdsNow()).toBe(true);
    const stop = await f.op("owner", "service.stop", { cardId: "status" });
    expect(stop, JSON.stringify(stop)).toMatchObject({ ok: true });
    // Any other change of the map in that time.
    f.changed();
    const closes = revokedJobs(f.sql, loadGraph(f.sql), Date.now(), (each: any, at: number) =>
      f.sessionHolds(each, at),
    );
    expect(closes.size).toBe(1);
    expect(noted).toEqual([true]);
    f.report(done.data.jobId, { kind: "exit", code: 0, signal: null });
    await f.done();
    const { data } = await f.op("owner", "actions.schedules", { cardId: "status" });
    const row = data.schedules.find((each: any) => each.actionName === "backup");
    expect(row === undefined ? "not there" : (row.approval?.ended?.why ?? null)).not.toBeNull();
  });

  scenario("hooks, webhooks and buttons of one Site end for themselves too", async (f) => {
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(f.sql, card("vault", { roomId: "attic" }));
    const url = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("mailer", { roomId: "garden", capabilities: { workload: url } as never }));
    const panel = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities: panel }));
    for (const [key, value] of Object.entries({ URL: "https://hooks.example.org/x", CI: "ci-token" }))
      await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false });
    const share = () => {
      f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO }]);
      f.changed();
    };
    f.grant("attic", "jo", { id: "jo-attic" });
    share();
    const active = {
      collections: { notes: {} },
      hooks: {
        contact: { target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } } },
        mail: { target: { kind: "card", cardId: "mailer", path: "/in" } },
      },
      inbound: {
        ci: {
          auth: { secretStore: { storeId: "vault", key: "CI" } },
          target: { kind: "collection", collection: "notes" },
        },
      },
      ops: { lamp: { cardId: "panel", op: "site.kv_set", fixedInput: { key: "lamp", value: 1 } } },
    };
    const set = () => f.op("bot", "site.configure", { cardId: "site", active });
    const asked = await set();
    expect((await f.view("jo", asked.askId!))!.effects.join()).toContain("Only a Pause ends them all.");
    await both(f, asked.askId);
    expect(await set()).toMatchObject({ ok: true });
    const jo = { leafId: "jo" as MemberId, passkey: false };
    const works = async () => [
      (await f.site().resolveHook("site", "contact", false)).ok,
      (await f.site().resolveHook("site", "mail", false)).ok,
      await f.site().inboundSecretMatches("site", "ci", "ci-token"),
      (await f.site().siteOp("site", "lamp", jo, {})).status === "ok",
    ];
    expect(await works()).toEqual([true, true, true, true]);
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    // At once, also before kitshn wrote anything down.
    expect(await works()).toEqual([false, true, false, true]);
    f.changed();
    const { approvals } = (await f.op("owner", "site.approvals", { cardId: "site" })).data;
    expect(approvals.map(({ name, approval }: any) => [name, approval.ended?.why ?? null])).toEqual([
      ["hook:contact", "share"],
      ["hook:mail", null],
      ["webhook:ci", "share"],
      ["button:lamp", null],
    ]);
    share();
    expect(await works()).toEqual([false, true, false, true]);
  });
});

// ── second look at #1015 ───────────────────────────────────────────────────
describe("the hooks, webhooks and buttons of one request end for themselves", () => {
  const cardId = "site";
  const who = { leafId: "owner" as MemberId, passkey: false };
  /** Each entry needs one card of its own Room, and each Room has a share of its own. */
  const PLACES = {
    url: "hook:out",
    mail: "hook:mail",
    ci: "webhook:ci",
    kv: "button:lamp",
    app: "button:restart",
  };
  type Where = keyof typeof PLACES;
  const NAMES = Object.values(PLACES);
  const room = (f: Fixture, id: Where, more: object = {}) =>
    f.shareAll([{ id: "on-" + id, targetKind: "room", targetId: "r-" + id, requirements: TWO, ...more }]);
  const active = {
    collections: { notes: {} },
    hooks: {
      out: { target: { kind: "external", urlStore: { storeId: "url", key: "URL" } }, delivery: "queue" },
      mail: { target: { kind: "card", cardId: "mail", path: "/in" } },
    },
    inbound: {
      ci: {
        auth: { secretStore: { storeId: "ci", key: "CI" } },
        target: { kind: "collection", collection: "notes" },
      },
    },
    ops: {
      lamp: { cardId: "kv", op: "site.kv_set", fixedInput: { key: "lamp", value: 1 } },
      restart: { cardId: "app2", op: "action.restart", fixedInput: { detach: true } },
    },
  };
  const app = (f: Fixture, more: object = {}, roomId = "r-app") => {
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner", ...more };
    const all = { workload: { driver: "compose" }, actions: { restart } } as never;
    putCard(f.sql, card("app2", { roomId, placeId: "box", capabilities: all }));
  };
  const ready = async (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
    machineOf(f);
    for (const id of Object.keys(PLACES) as Where[]) {
      putRoom(f.sql, { id: "r-" + id, name: "R " + id, parentRoomId: null });
      f.grant("r-" + id, "jo", { id: "jo-" + id });
    }
    const url = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("url", { roomId: "r-url" }));
    putCard(f.sql, card("ci", { roomId: "r-ci" }));
    putCard(f.sql, card("mail", { roomId: "r-mail", capabilities: { workload: url } as never }));
    const site = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("kv", { roomId: "r-kv", capabilities: site }));
    app(f);
    for (const [id, key, value] of [
      ["url", "URL", "https://hooks.example.org/x"],
      ["ci", "CI", "ci-token"],
    ] as const)
      await f.op("owner", "secrets.set", { cardId: id, key, value, preview: false });
    f.shareAll(
      Object.keys(PLACES).map((id) => ({
        id: "on-" + id,
        targetKind: "room",
        targetId: "r-" + id,
        requirements: TWO,
      })),
    );
    f.restart();
    f.changed();
  };
  const set = (f: Fixture, config: object = active, who = "bot") =>
    f.op(who, "site.configure", { cardId, active: config });
  const passed = async (f: Fixture, send: () => Promise<Answer> = () => set(f)) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const press = (f: Fixture, button: string) =>
    f.site().siteOp(cardId, button, who, {}) as Promise<{ status: string; message?: string }>;
  const presses = async (f: Fixture, button: string) => (await press(f, button)).status === "ok";
  /** Those that work now, as a call meets them. */
  const works = async (f: Fixture) => {
    const all = [
      (await f.site().resolveHook(cardId, "out", false)).ok,
      (await f.site().resolveHook(cardId, "mail", false)).ok,
      await f.site().inboundSecretMatches(cardId, "ci", "ci-token"),
      await presses(f, "lamp"),
      await presses(f, "restart"),
    ];
    return NAMES.filter((_, at) => all[at]);
  };
  const views = async (f: Fixture): Promise<Record<string, any>> =>
    Object.fromEntries(
      (await f.op("owner", "site.approvals", { cardId })).data.approvals.map((each: any) => [
        each.name,
        each.approval,
      ]),
    );
  const over = async (f: Fixture) =>
    Object.fromEntries(
      Object.entries(await views(f)).flatMap(([name, { ended }]) => (ended ? [[name, ended.why]] : [])),
    );
  const stands = (f: Fixture, request: string) =>
    JSON.parse(
      f.sql.exec("SELECT projection FROM request_operation_refs WHERE parent=?", request).one()[
        "projection"
      ] as string,
    ).stands as { name: string; needs: string[]; part?: { digest: string }; ended?: object }[];
  const others = (id: Where) => NAMES.filter((name) => name !== PLACES[id]);
  /** As #1012 and #1013 wrote it. */
  const forget = (f: Fixture, request: string) => {
    for (let at = 0; at < 5; at++)
      f.sql.exec(
        `UPDATE request_operation_refs SET projection=json_remove(projection,'$.stands[${at}].part') WHERE parent=?`,
        request,
      );
  };

  const losses: Readonly<
    Record<string, readonly [(f: Fixture, id: Where) => unknown, (f: Fixture, id: Where) => unknown]>
  > = {
    "the share of whoever set it up goes": [
      (f, id) => f.sql.exec("DELETE FROM wires WHERE id=?", "on-" + id),
      (f, id) => room(f, id),
    ],
    "an approver loses the Room": [
      (f, id) => f.sql.exec("DELETE FROM wires WHERE id=?", "jo-" + id),
      (f, id) => f.grant("r-" + id, "jo", { id: "jo-" + id }),
    ],
    "one approval more": [
      (f, id) => room(f, id, { requirements: [...TWO, approval("kim")] }),
      (f, id) => room(f, id),
    ],
    "the share gets an end": [(f, id) => room(f, id, { endsAt: Date.now() + HOUR }), (f, id) => room(f, id)],
  };
  for (const [what, [lose, back]] of Object.entries(losses))
    for (const id of Object.keys(PLACES) as Where[])
      scenario(`only ${PLACES[id]} ends: ${what}`, async (f) => {
        await ready(f);
        const request = await passed(f);
        expect(stands(f, request).map(({ name, part }) => [name, part !== undefined])).toEqual(
          NAMES.map((name) => [name, true]),
        );
        expect(await works(f)).toEqual(NAMES);
        await lose(f, id);
        expect.soft(await works(f)).toEqual(others(id));
        f.changed();
        expect.soft(await over(f)).toEqual({ [PLACES[id]]: "share" });
        await back(f, id);
        f.changed();
        expect.soft(await works(f)).toEqual(others(id));
        expect.soft(await over(f)).toEqual({ [PLACES[id]]: "share" });
      });

  scenario("a share that runs out ends its entry at the call, before kitshn looks", async (f) => {
    await ready(f);
    room(f, "mail", { endsAt: Date.now() + HOUR });
    f.changed();
    await passed(f);
    f.advance(2 * HOUR);
    expect(await works(f)).toEqual(others("mail"));
    f.changed();
    expect(await over(f)).toEqual({ "hook:mail": "share" });
  });
  scenario("a Pause ends all, and so does another login of whoever set them up", async (f) => {
    await ready(f);
    await passed(f);
    f.pause(true);
    f.changed();
    f.pause(false);
    f.changed();
    expect(Object.values(await over(f))).toEqual(NAMES.map(() => "pause"));
    expect(await works(f)).toEqual([]);
    await passed(f, () => f.op("bot", "site.configure", { cardId, again: "hook:out" }));
    expect(await works(f)).toEqual(["hook:out"]);
    putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-2", body: {} });
    expect(await works(f)).toEqual([]);
  });
  scenario("whoever set them up loses the Site itself", async (f) => {
    await ready(f);
    await passed(f);
    f.unshare();
    expect.soft(await works(f)).toEqual(NAMES);
    f.changed();
    expect.soft(await over(f)).toEqual({});
    // An ordinary hook of somebody who lost the Site goes on too.
    f.grant("garden", "kim", { id: "kim-garden" });
    f.grant("r-mail", "kim", { id: "kim-mail" });
    f.changed();
    expect(await set(f, { hooks: { mail: active.hooks.mail } }, "kim")).toMatchObject({ ok: true });
    f.sql.exec("DELETE FROM wires WHERE id='kim-garden'");
    f.changed();
    expect((await f.site().resolveHook(cardId, "mail", false)).ok).toBe(true);
  });

  for (const restart of [false, true])
    scenario(
      `as #1012 and #1013 made them${restart ? ", after a restart" : ""}: the note, and then one ends`,
      async (f) => {
        await ready(f);
        const request = await passed(f);
        const now = JSON.stringify(stands(f, request));
        forget(f, request);
        expect(stands(f, request).some(({ part }) => part)).toBe(false);
        if (restart) f.restart();
        // A call makes no note.
        expect(await works(f)).toEqual(NAMES);
        expect(stands(f, request).some(({ part }) => part)).toBe(false);
        f.changed();
        expect(JSON.stringify(stands(f, request))).toBe(now);
        f.sql.exec("DELETE FROM wires WHERE id='on-ci'");
        f.changed();
        expect(await over(f)).toEqual({ "webhook:ci": "share" });
      },
    );
  scenario("as #1012 and #1013 made them, a share changed before the first look: all end", async (f) => {
    await ready(f);
    forget(f, await passed(f));
    f.sql.exec("DELETE FROM wires WHERE id='on-ci'");
    expect(await works(f)).toEqual([]);
    f.changed();
    expect(Object.keys(await over(f))).toEqual(NAMES);
    room(f, "ci");
    f.changed();
    expect(await works(f)).toEqual([]);
  });

  scenario("Ask again for one gives it a request of its own, and the others keep theirs", async (f) => {
    await ready(f);
    const first = await passed(f);
    f.sql.exec("DELETE FROM wires WHERE id='on-kv'");
    f.changed();
    room(f, "kv");
    f.changed();
    const next = await passed(f, () => f.op("bot", "site.configure", { cardId, again: "button:lamp" }));
    expect(await works(f)).toEqual(NAMES);
    expect(stands(f, next).map(({ name, part }) => [name, !!part])).toEqual([["button:lamp", true]]);
    f.sql.exec("DELETE FROM wires WHERE id='on-ci'");
    f.changed();
    expect(await over(f)).toEqual({ "webhook:ci": "share" });
    expect((await views(f))["hook:out"].request).toBe(first);
    f.sql.exec("DELETE FROM wires WHERE id='on-kv'");
    f.changed();
    expect(await over(f)).toEqual({ "webhook:ci": "share", "button:lamp": "share" });
    expect(await works(f)).toEqual(["hook:out", "hook:mail", "button:restart"]);
  });
  scenario("a deploy of the Site keeps them, also those that ended", async (f) => {
    await ready(f);
    const request = await passed(f);
    f.sql.exec("DELETE FROM wires WHERE id='on-ci'");
    f.changed();
    const manifest = await manifestOf(FILES, { hostnames: [], active: active as never });
    const started = await f.op("owner", "release.deploy", { cardId, manifest });
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    await f.upload(started.data.revision, FILES, "owner");
    expect(
      await f.op("owner", "release.activate", { cardId, revision: started.data.revision, manifest }),
    ).toMatchObject({ ok: true });
    f.changed();
    expect(await over(f)).toEqual({ "webhook:ci": "share" });
    expect((await views(f))["hook:out"].request).toBe(request);
    expect(await works(f)).toEqual(others("ci"));
    f.sql.exec("DELETE FROM wires WHERE id='on-app'");
    expect(await works(f)).toEqual(["hook:out", "hook:mail", "button:lamp"]);
  });
  scenario("the Action of a button gets another key, and only that button ends", async (f) => {
    await ready(f);
    await passed(f);
    app(f, { secrets: ["app2"] });
    expect(await works(f)).toEqual(others("app"));
    f.changed();
    expect(await over(f)).toEqual({ "button:restart": "share" });
    app(f);
    f.changed();
    expect(await works(f)).toEqual(others("app"));
  });

  // ── all that it needs, its owner holds alone ──
  const alone = async (f: Fixture) => {
    await ready(f);
    const request = await passed(f);
    for (const id of ["mail", "kv"] as const) f.grant("r-" + id, "bot", { id: "bot-" + id });
    // What the request asked for says nothing about these two any more.
    for (const at of [1, 3])
      f.sql.exec(
        `UPDATE request_operation_refs SET projection=json_set(projection,'$.stands[${at}].needs',json('[]')) WHERE parent=?`,
        request,
      );
    forget(f, request);
    f.changed();
    expect(stands(f, request)[1]!.part).toEqual({ digest: "alone", paths: [] });
    expect(await over(f)).toEqual({});
    return request;
  };
  scenario("held alone: it goes on, and ends when its owner loses the right", async (f) => {
    await alone(f);
    expect(await works(f)).toEqual(NAMES);
    f.sql.exec("DELETE FROM wires WHERE id IN ('on-mail','on-kv')");
    f.changed();
    expect(await over(f)).toEqual({});
    f.sql.exec("DELETE FROM wires WHERE id='bot-mail'");
    expect(await works(f)).toEqual(others("mail"));
    f.changed();
    expect(await over(f)).toEqual({ "hook:mail": "share" });
    f.grant("r-mail", "bot", { id: "bot-mail" });
    f.changed();
    expect(await works(f)).toEqual(others("mail"));
  });
  for (const [what, change] of Object.entries<(f: Fixture) => void>({
    "a Pause": (f: Fixture): void => f.pause(true),
    "another login of its owner": (f: Fixture): void =>
      putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-2", body: {} }),
    "the feature goes off": (f: Fixture): void => void (f.flags.enabled = false),
  }))
    scenario(`held alone, it still stops with ${what}`, async (f) => {
      await alone(f);
      change(f);
      expect(await works(f)).toEqual([]);
    });

  // ── what people read ──
  scenario("the page and the guide say that each ends for itself, except for a Pause", async (f) => {
    await ready(f);
    app(f, { secrets: ["app2"] });
    await f.op("owner", "values.set", {
      cardId: "app2",
      key: "TOKEN",
      value: "hidden-value",
      preview: false,
    });
    f.changed();
    const all = await set(f);
    const said = (await f.view("jo", all.askId!))!.effects;
    expect(said).toContain(
      "Each of them ends for itself: with its own End, with a change of it, or when a share that it rests on changes or ends, also one of somebody who approved it. Only a Pause ends them all. A call that waits then is not sent any more.",
    );
    expect(said.join()).toContain("The Action restart gets every key of app2, also new ones. Now: TOKEN");
    expect(said.join()).not.toContain("hidden-value");
    expect(said.join()).not.toMatch(/end together|All of them end/);
  });
  scenario(
    "the page of an Action that starts by hand names only the keys of the button's own Action",
    async (f) => {
      await ready(f);
      const call = {
        kind: "http",
        run: undefined,
        method: "POST",
        url: "https://x.example.org/",
        headers: { A: "{secret:H}" },
        body: "{value:B} {secret:H}",
      };
      app(f, call);
      f.changed();
      const asked = await set(f, { ops: { restart: active.ops.restart } });
      const said = (await f.view("jo", asked.askId!))!.effects.join("\n");
      expect(said).toMatch(/The Action restart sends the keys (H, B|B, H), with what they hold then\./);
    },
  );

  // ── what a wrong mark does ──
  scenario("a wrong mark gives nobody more: the press still refuses what needs another card", async (f) => {
    await ready(f);
    const core = await import("@kitshn/core");
    const marks = core.CARD_OPERATIONS as Set<string>;
    putCard(
      f.sql,
      card("svc", {
        roomId: "r-app",
        placeId: "box",
        capabilities: { workload: { driver: "service" } } as never,
      }),
    );
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [{ name: "service.apply", mode: "call", level: "control" }],
      },
    ];
    f.restart();
    f.changed();
    marks.add("service.apply");
    try {
      const fixedInput = { command: ["x"] };
      await passed(f, () => set(f, { ops: { lamp: { cardId: "svc", op: "service.apply", fixedInput } } }));
      expect(await press(f, "lamp")).toMatchObject({ status: "error", httpStatus: 403 });
    } finally {
      marks.delete("service.apply");
    }
  });

  // ── cost ──
  const costOf = async (f: Fixture, work: () => unknown) => {
    const { rowsRead, rowsWritten } = await f.costOf(work);
    return `${rowsRead}r ${rowsWritten}w`;
  };
  for (const on of [true, false])
    scenario(`cost, the feature ${on ? "on" : "off"}`, async (f) => {
      await ready(f);
      if (on) await passed(f);
      else {
        f.flags.enabled = false;
        for (const id of Object.keys(PLACES)) f.grant("r-" + id, "kim", { id: "kim-" + id });
        f.grant("garden", "kim");
        f.changed();
        expect(await set(f, active, "kim")).toMatchObject({ ok: true });
      }
      f.changed();
      expect(await works(f)).toEqual(NAMES);
      const map = f.site() as unknown as { endLooks(): boolean };
      const all = {
        hook: await costOf(f, () => f.site().resolveHook(cardId, "mail", false)),
        hookWithKey: await costOf(f, () => f.site().resolveHook(cardId, "out", false)),
        webhook: await costOf(f, () => f.site().inboundSecretMatches(cardId, "ci", "ci-token")),
        press: await costOf(f, () => press(f, "lamp")),
        look: await costOf(f, () => map.endLooks()),
      };
      const rows = Object.values(all).map((each) => Number(each.split("r")[0]));
      const most = on ? [32, 32, 31, 90, 70] : [5, 5, 5, 39, 5];
      rows.forEach((each, at) => expect(each).toBeLessThanOrEqual(most[at]!));
      expect(Object.values(all).map((each) => each.split(" ")[1])).toEqual(["0w", "0w", "0w", "3w", "0w"]);
    });

  // ── the line about a group of machines ──
  const LINE = /another machine of the group, once bot holds that one alone/;
  for (const [what, runOn, wanted] of [
    ["one machine", "studio", false],
    ["a group by its id", "farm", true],
    ["a group by its name", "Build machines", true],
    ["a list with a group", ["farm"], true],
    ["a list with one machine", ["box"], false],
    ["a list where the deployer holds one alone", ["den", "box"], true],
  ] as const)
    scenario(
      `the page of ${what} says ${wanted ? "" : "nothing "}about other machines of the group`,
      async (f) => {
        machineOf(f);
        vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
        const key = { kind: "public", publicKey: "x", fingerprint: "y" };
        const place = { machine: { clientId: "den.access", key } } as JsonObject;
        putCard(f.sql, card("den", { roomId: "garden", capabilities: { place } }));
        putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
        putMember(f.sql, {
          kind: "set",
          id: "farm",
          source: "manual",
          body: { name: "Build machines" },
        } as never);
        for (const each of ["studio", "den"]) addMemberEdge(f.sql, "farm", each);
        if (what.includes("alone")) f.grant("den", "bot", { targetKind: "card", id: "bot-den" });
        f.restart();
        f.changed();
        const spec = {
          on: "place.wake",
          where: { subject: "box" },
          runOn,
          handler: { kind: "command", run: "x" },
        };
        const asked = await f.op("bot", "subscriptions.create", spec);
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        expect(LINE.test((await f.view("jo", asked.askId!))!.effects.join("\n"))).toBe(wanted);
      },
    );
  scenario("a group by its name: it runs on another machine of it, so the page has to say so", async (f) => {
    machineOf(f);
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    const key = { kind: "public", publicKey: "x", fingerprint: "y" };
    const place = { machine: { clientId: "den.access", key } } as JsonObject;
    putCard(f.sql, card("den", { roomId: "garden", capabilities: { place } }));
    putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
    putMember(f.sql, {
      kind: "set",
      id: "farm",
      source: "manual",
      body: { name: "Build machines" },
    } as never);
    for (const each of ["studio", "den"]) addMemberEdge(f.sql, "farm", each);
    f.grant("den", "bot", { targetKind: "card", id: "bot-den" });
    f.restart();
    f.changed();
    const handler = { kind: "command", run: "x" };
    const spec = { on: "place.wake", where: { subject: "box" }, runOn: "Build machines", handler };
    const asked = await f.op("bot", "subscriptions.create", spec);
    const said = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(said).toContain("directly on den,");
    await both(f, asked.askId);
    expect(await f.op("bot", "subscriptions.create", spec)).toMatchObject({ ok: true });
    f.grant("box", "bot", { targetKind: "card", id: "bot-box" });
    f.changed();
    f.hears({ id: "g1", type: "place.wake", subject: "box", data: { placeId: "box" } });
    const { data } = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
      pinnedRecipes: true,
    });
    expect({ runs: data.delivery !== null, says: LINE.test(said) }).toEqual({ runs: true, says: true });
  });
});

describe("a deploy of a Site brings what runs by itself", () => {
  const cardId = "site";
  const active = {
    collections: { notes: {} },
    hooks: {
      contact: {
        target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } },
        delivery: "queue",
      },
    },
    inbound: {
      ci: {
        auth: { secretStore: { storeId: "vault", key: "CI" } },
        target: { kind: "collection", collection: "notes" },
      },
    },
    ops: { restart: { cardId: "app", op: "action.restart", fixedInput: { detach: true } } },
  };
  const welcome = {
    on: "place.wake",
    where: { subject: "box" },
    runOn: "studio",
    handler: { kind: "recipe", repo: "shop", export: "welcome", revision: "a".repeat(40) },
    recipe: { source: "acme/shop", name: "welcome" },
  };
  const subscriptions = { source: "acme/shop", specs: [welcome] };
  const ready = async (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    putCard(f.sql, card("vault", { roomId: "garden" }));
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner" };
    const all = { workload: { driver: "compose", hostname: "app.example.com" }, actions: { restart } };
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: all as never }));
    f.awake.add("box");
    f.restart();
    for (const [key, value] of Object.entries({ URL: "https://hooks.example.org/x", CI: "ci-token" }))
      expect(
        await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false }),
      ).toMatchObject({ ok: true });
    f.changed();
  };
  const manifest = (config: object = active) => manifestOf(FILES, { hostnames: [], active: config as never });
  const start = async (f: Fixture, more: object = { subscriptions }, config: object = active, who = "bot") =>
    f.op(who, "release.deploy", { cardId, manifest: await manifest(config), ...more });
  const goLive = async (f: Fixture, revision: string, config: object = active, who = "bot") => {
    expect((await f.upload(revision, FILES, who)).every(({ ok }) => ok)).toBe(true);
    return f.op(who, "release.activate", { cardId, revision, manifest: await manifest(config) });
  };
  const deployed = async (f: Fixture, more: object = { subscriptions }, config: object = active) => {
    const asked = await start(f, more, config);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const started = await start(f, more, config);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    const live = await goLive(f, started.data.revision, config);
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const views = async (f: Fixture) => {
    const { data } = await f.op("owner", "site.approvals", { cardId });
    const list = (await f.op("owner", "subscriptions.list", {})).data.subscriptions;
    return Object.fromEntries([
      ...data.approvals.map((each: any) => [each.name, each.approval.ended?.why ?? null]),
      ...list.map((each: any) => [each.spec.recipe.name, each.approval?.ended?.why ?? null]),
    ]);
  };

  scenario("one request covers all of them, and they run once the app is live", async (f) => {
    await ready(f);
    const asked = await start(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const started = await start(f);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({});
    const live = await goLive(f, started.data.revision);
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({
      "hook:contact": null,
      "webhook:ci": null,
      "button:restart": null,
      welcome: null,
    });
    expect(await f.site().resolveHook(cardId, "contact", false)).toMatchObject({ ok: true });
    expect(await f.site().inboundSecretMatches(cardId, "ci", "ci-token")).toBe(true);
    // The same deploy again asks nobody.
    expect(await start(f)).toMatchObject({ ok: true });
  });

  const started = async (f: Fixture, config: object = active) => {
    const asked = await start(f, { subscriptions }, config);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const answer = await start(f, { subscriptions }, config);
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
    return { request: asked.askId!, revision: answer.data.revision as string };
  };

  const between: Record<string, (f: Fixture) => unknown> = {
    "an approver loses their share": (f) => f.sql.exec("DELETE FROM wires WHERE who='jo'"),
    "the share of the caller changes": (f) => f.share([approval("jo"), approval("kim")]),
    "somebody changes the settings": async (f) =>
      expect(
        await f.op("owner", "site.configure", { cardId, active: { collections: { other: {} } } }),
      ).toMatchObject({ ok: true }),
  };
  for (const [what, change] of Object.entries(between))
    scenario(`nothing of it goes live when ${what} after the approval`, async (f) => {
      await ready(f);
      const { revision } = await started(f);
      await change(f);
      f.changed();
      await f.upload(revision);
      const live = await f.op("bot", "release.activate", { cardId, revision, manifest: await manifest() });
      expect(live, JSON.stringify(live)).toMatchObject({ ok: false });
      expect(await views(f)).toEqual({});
      expect((await f.site().resolveHook(cardId, "contact", false)).ok).toBe(false);
    });

  const pause = (f: Fixture) => {
    f.pause(true);
    f.changed();
    f.pause(false);
    f.changed();
  };
  const PAUSED = {
    "hook:contact": "pause",
    "webhook:ci": "pause",
    "button:restart": "pause",
    welcome: "pause",
  };
  scenario("a Pause before it is live ends the approvals of what it brings", async (f) => {
    await ready(f);
    const { revision } = await started(f);
    pause(f);
    expect(await goLive(f, revision)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual(PAUSED);
    expect((await f.site().resolveHook(cardId, "contact", false)).ok).toBe(false);
    expect(await f.site().inboundSecretMatches(cardId, "ci", "ci-token")).toBe(false);
  });
  scenario("a Pause during the upload of a Worker ends the approvals of its functions", async (f) => {
    await ready(f);
    const send = () => f.deployWorker(FILES, { subscriptions });
    await both(f, (await send()).askId);
    const first = await send();
    pause(f);
    await f.uploadWorker(first.data.upload);
    expect(await send()).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({ welcome: "pause" });
  });

  scenario("a share that goes later ends only what rests on it", async (f) => {
    await ready(f);
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(f.sql, card("vault", { roomId: "attic" }));
    f.grant("attic", "jo", { id: "jo-attic" });
    f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO }]);
    f.changed();
    await deployed(f);
    f.sql.exec("DELETE FROM wires WHERE id='jo-attic'");
    f.changed();
    expect(await views(f)).toEqual({
      "hook:contact": "share",
      "webhook:ci": "share",
      "button:restart": null,
      welcome: null,
    });
  });

  scenario("the next deploy asks only for what is new, and starts nothing again that ended", async (f) => {
    await ready(f);
    const request = await deployed(f);
    expect(await f.op("jo", "card.look_end", { cardId, request, action: "hook:contact" })).toMatchObject({
      ok: true,
    });
    const files = { "index.html": "two" };
    const next = {
      cardId,
      manifest: await manifestOf(files, { hostnames: [], active: active as never }),
      subscriptions,
    };
    const asked = await f.op("bot", "release.deploy", next);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const text = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(text).not.toMatch(/Hook contact|Button restart|Function welcome/);
    await both(f, asked.askId);
    const { revision } = (await f.op("bot", "release.deploy", next)).data;
    await f.upload(revision, files);
    expect(await f.op("bot", "release.activate", { ...next, revision })).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({
      "hook:contact": "end",
      "webhook:ci": null,
      "button:restart": null,
      welcome: null,
    });
  });

  scenario("somebody who deploys alone is asked for the hook and nothing else changes", async (f) => {
    await ready(f);
    f.grant(cardId, "bot", { targetKind: "card" });
    f.changed();
    const plain = await start(f, {}, { collections: { notes: {} } });
    expect(plain, JSON.stringify(plain)).toMatchObject({ ok: true });
    const asked = await start(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await deployed(f);
    expect((await views(f))["hook:contact"]).toBeNull();
  });

  scenario("a Pause keeps a call for a hook that is gone, and does not end it for good", async (f) => {
    await ready(f);
    f.pause(true);
    expect(await f.site().resolveHook(cardId, "gone", false)).toMatchObject({
      ok: false,
      permanent: false,
      status: 503,
    });
  });

  scenario("a Worker brings its functions with one request", async (f) => {
    await ready(f);
    const send = () => f.deployWorker(FILES, { subscriptions });
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect((await f.view("jo", asked.askId!))!.effects.join("\n")).toContain(
      "Function welcome · Runs when box wakes",
    );
    await both(f, asked.askId);
    const first = await send();
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({});
    await f.uploadWorker(first.data.upload);
    const live = await send();
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({ welcome: null });
  });

  const next = (hook: object) => ({ ...active, hooks: { contact: { ...active.hooks.contact, ...hook } } });
  const secret = async (f: Fixture, key: string, value: string) => {
    await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false });
    f.changed();
  };
  const begins = async (f: Fixture, more: object = { subscriptions }, config: object = active) => {
    await both(f, (await start(f, more, config)).askId);
    const begun = await start(f, more, config);
    expect(begun, JSON.stringify(begun)).toMatchObject({ ok: true });
    return begun.data.revision as string;
  };

  scenario("a call for the hook from before never goes to the address of the new one", async (f) => {
    await ready(f);
    await secret(f, "NEW", "https://new.example.org/x");
    await deployed(f);
    const other = next({ target: { kind: "external", urlStore: { storeId: "vault", key: "NEW" } } });
    f.advance(60_000);
    const revision = await begins(f, { subscriptions }, other);
    f.advance(HOUR);
    const site = settings.SITE_DO!.getByName(crypto.randomUUID()) as unknown as DurableObjectStub<SiteDO>;
    await runInDurableObject(site, (object) => void Object.assign(object, { alarm: async () => {} }));
    const queued = async (body: string) =>
      site.enqueue({
        siteId: cardId,
        hook: "contact",
        targetCard: null,
        targetPlace: null,
        createdBy: null,
        body,
        envelope: "raw",
        hop: 0,
        maxAttempts: 5,
      } as never);
    await queued("for the old address");
    f.advance(60_000);
    expect(await goLive(f, revision, other)).toMatchObject({ ok: true });
    f.advance(60_000);
    await queued("for the new address");
    // The next deploy leaves the hook as it is, and with it the time since when it works like this.
    const resolution = await f.site().resolveHook(cardId, "contact", false);
    await deployed(f, { subscriptions }, { ...other, collections: { notes: {}, more: {} } });
    expect((await f.site().resolveHook(cardId, "contact", false)).since).toBe(resolution.since);
    const sent: string[] = [];
    await runInDurableObject(site, async (object) => {
      const fetcher =
        () =>
        async (_url: string, { body }: { body: string }) => {
          sent.push(body);
          return new Response("ok");
        };
      const resolver = () => ({ siteMayAct: async () => true, resolveHook: async () => resolution });
      Object.assign(object, { fetcher, resolver });
      await SiteDO.prototype.alarm.call(object);
    });
    expect(sent).toEqual([expect.stringContaining("for the new address")]);
  });

  // Each part of each kind: what it was, and what it becomes. The second one often protects less.
  const store = (key: string) => ({ storeId: "vault", key });
  const CHANGES: Record<string, readonly [kind: "hooks" | "inbound" | "ops", from: object, to: object]> = {
    "who may send a hook": ["hooks", { level: "control" }, { level: "use" }],
    "the target of a hook": ["hooks", {}, { target: { kind: "external", urlStore: store("CI") } }],
    "what a hook sends along": ["hooks", { envelope: "raw" }, { envelope: "kitshn" }],
    "the answer of a hook": ["hooks", { delivery: "queue" }, { delivery: "sync" }],
    "how often a hook tries": ["hooks", { maxAttempts: 3 }, { maxAttempts: 9 }],
    "the limit of a hook": ["hooks", { rateLimit: { max: 1, windowSec: 60 } }, { rateLimit: false }],
    "the size of a hook": ["hooks", { maxBodyBytes: 1024 }, { maxBodyBytes: 4096 }],
    "the check of a hook": [
      "hooks",
      { turnstile: { siteKey: "0x4AAA", secretStore: store("TURN") } },
      { turnstile: undefined },
    ],
    "the key of a webhook": ["inbound", {}, { auth: { secretStore: store("URL") } }],
    "what a webhook writes": [
      "inbound",
      { target: { kind: "kv", key: "a", mode: "patch" } },
      { target: { kind: "kv", key: "a" } },
    ],
    "the limit of a webhook": ["inbound", { rateLimit: { max: 1, windowSec: 60 } }, { rateLimit: false }],
    "the size of a webhook": ["inbound", { maxBodyBytes: 1024 }, { maxBodyBytes: 4096 }],
    "who may press a button": ["ops", { level: "control" }, { level: "use" }],
    "what a button runs": ["ops", { op: "action.stop" }, { op: "action.restart" }],
    "what a button sends": ["ops", { fixedInput: { detach: false } }, { fixedInput: { detach: true } }],
    "what a visitor chooses": [
      "ops",
      { fixedInput: {}, allowInputKeys: [] },
      { fixedInput: {}, allowInputKeys: ["detach"] },
    ],
  };
  const NAMES = { hooks: "contact", inbound: "ci", ops: "restart" } as const;
  for (const [what, [kind, from, to]] of Object.entries(CHANGES))
    scenario(`the page says what changes about ${what}, with what was before`, async (f) => {
      await ready(f);
      await secret(f, "TURN", "t");
      const stop = { title: "Stop", level: "use", run: ["stop"], grantedBy: "owner" };
      const app = loadGraph(f.sql).cards.get("app" as never)! as any;
      const { workload, actions } = app.capabilities;
      putCard(f.sql, {
        ...app,
        capabilities: { workload, actions: { ...actions, config: { ...actions.config, stop } } },
      });
      f.changed();
      const name = NAMES[kind];
      const config = (part: object) => ({
        ...active,
        kv: true,
        [kind]: { [name]: JSON.parse(JSON.stringify({ ...(active[kind] as any)[name], ...part })) },
      });
      await deployed(f, { subscriptions }, config(from));
      const asked = [
        await start(f, { subscriptions }, config(to)),
        await f.op("bot", "site.configure", { cardId, active: config(to) }),
      ];
      for (const each of asked) {
        expect(each, JSON.stringify(each)).toMatchObject(asks);
        const { lines } = (await f.view("jo", each.askId!))!.decision!;
        const about = lines.filter(({ text }) => text.includes("(before: "));
        expect(about.length, JSON.stringify(lines)).toBeGreaterThan(0);
        // A row leaves out a line whose own text is empty. What protects less stands open.
        for (const { of, row } of about) expect(of === undefined || row !== "").toBe(true);
        if (/who|check|limit|key/.test(what)) expect(about.some(({ of }) => of === undefined)).toBe(true);
      }
    });

  const far = (f: Fixture) => {
    putRoom(f.sql, { id: "far", name: "Far", parentRoomId: null });
    const place = {
      machine: { clientId: "den.access", key: { kind: "public", publicKey: "x", fingerprint: "z" } },
    };
    putCard(f.sql, card("den", { roomId: "far", capabilities: { place } as never }));
    putMember(f.sql, { kind: "leaf", id: "denm", verifier: "place", externalId: "den", body: {} });
    f.changed();
    return {
      ...welcome,
      runOn: "denm",
      recipe: { source: "acme/shop", name: "far" },
      handler: { ...welcome.handler, export: "far" },
    };
  };
  const LEFT = 'Not part of this: "far", because nobody who approves this can give what it needs.';
  const compares = (f: Fixture, specs: readonly object[], expected: readonly object[] = []) =>
    f.op("bot", "subscriptions.replace", { source: "acme/shop", expected, keep: [], specs });

  scenario("a Site goes live without the function that nobody can approve", async (f) => {
    await ready(f);
    const specs = [welcome, far(f)];
    const recipe = { subscriptions: { source: "acme/shop", specs } };
    const asked = await start(f, recipe);
    const { lines } = (await f.view("jo", asked.askId!))!.decision!;
    expect(lines).toContainEqual({ kind: "decides", text: LEFT });
    await deployed(f, recipe);
    expect(await views(f)).toEqual({
      "hook:contact": null,
      "webhook:ci": null,
      "button:restart": null,
      welcome: null,
    });
    const [{ id, version }] = (await f.op("bot", "subscriptions.list", {})).data.subscriptions;
    const after = await compares(f, specs, [{ id, version }]);
    expect(after.ok).toBe(false);
    expect(after.askId).toBeUndefined();
    expect(after.error!.message).toMatch(/^"far": /);
  });
  scenario("a Worker goes live without the function that nobody can approve", async (f) => {
    await ready(f);
    const send = (specs: readonly object[]) =>
      f.deployWorker(FILES, { subscriptions: { source: "acme/shop", specs } });
    const one = far(f);
    // Alone it changes nothing about the request, only what it says.
    const alone = await send([one]);
    const page = (await f.view("jo", alone.askId!))!.decision!;
    expect(page.lines.map(({ text }) => text)).toContain(LEFT);
    expect(page.things).toBeUndefined();
    const asked = await send([welcome, one]);
    await both(f, asked.askId);
    const first = await send([welcome, one]);
    await f.uploadWorker(first.data.upload);
    expect(await send([welcome, one])).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({ welcome: null });
  });

  const again = (letter: string) => ({
    ...welcome,
    handler: { ...welcome.handler, revision: letter.repeat(40) },
  });
  const STOPS: Record<string, (f: Fixture) => Promise<unknown>> = {
    End: async (f) => {
      const [{ id }] = (await f.op("owner", "subscriptions.list", {})).data.subscriptions;
      expect(await f.op("owner", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
    },
    "a Pause": async (f) => pause(f),
  };
  for (const [what, stop] of Object.entries(STOPS)) {
    scenario(
      `a Worker that started goes live without a function after ${what}, and asks nobody`,
      async (f) => {
        await ready(f);
        await deployed(f);
        const send = () =>
          f.deployWorker(FILES, { subscriptions: { source: "acme/shop", specs: [again("b")] } });
        await both(f, (await send()).askId);
        const first = await send();
        expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
        await stop(f);
        await f.uploadWorker(first.data.upload);
        const live = await send();
        expect(live, JSON.stringify(live)).toMatchObject({
          ok: true,
          data: { observedVersion: expect.any(String) },
        });
        expect((await views(f))["welcome"]).not.toBeNull();
      },
    );
    scenario(`another try of a Compose deploy asks nobody after ${what}`, async (f) => {
      await ready(f);
      vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
      await deployed(f);
      const send = () =>
        f.deployApp("b", {}, { subscriptions: { source: "acme/shop", specs: [again("b")] } });
      await both(f, (await send()).askId);
      const { data } = await send();
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      f.report(data.jobId, { kind: "exit", code: 1, signal: null });
      await stop(f);
      const next = await send();
      expect(next, JSON.stringify(next)).toMatchObject({ ok: true });
      expect((await views(f))["welcome"]).not.toBeNull();
    });
  }
  scenario(
    "a Compose deploy that started never takes in a function that its request did not name",
    async (f) => {
      await ready(f);
      // The people approve that something runs on the machine, and read nothing about the function.
      const every = { title: "Every", level: "use", run: ["x"], schedule: "0 3 * * *" };
      const actions = { every };
      const send = (more: object = {}) => f.deployApp("a", {}, { actions, ...more });
      await both(f, (await send()).askId);
      expect(await send()).toMatchObject({ ok: true });
      expect(await send({ subscriptions })).toMatchObject(asks);
      expect(await views(f)).not.toHaveProperty("welcome");
    },
  );

  const VERIFY = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 } as const;
  /** kim deploys on the approvals of two people. `box`: how kim holds the machine. */
  const kimDeploys = (f: Fixture, box: object | null, ordinary?: object) => {
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    const machine = loadGraph(f.sql).cards.get("box" as never)! as any;
    putCard(f.sql, { ...machine, roomId: "attic" });
    f.grant("attic", "jo", { id: "jo-attic" });
    f.shareAll([
      { id: "share", targetId: "garden", who: "kim", requirements: TWO },
      ...(box ? [{ id: "keys", targetId: "attic", who: "kim", ...box }] : []),
    ]);
    if (ordinary) f.grant("attic", "kim", ordinary);
    f.changed();
  };
  const APART = 'Asked for separately, because kim has to verify for it: "welcome".';
  for (const [what, box, ordinary] of [
    ["a share with approvals and a passkey", { requirements: [...TWO, VERIFY] }, undefined],
    ["an ordinary share with a passkey", null, { needsPasskey: true }],
  ] as const) {
    scenario(`a Site does not wait for a function that needs ${what}`, async (f) => {
      await ready(f);
      kimDeploys(f, box, ordinary);
      const config = { collections: { notes: {} } };
      const send = async () =>
        f.own("kim", "release.deploy", { cardId, manifest: await manifest(config), subscriptions });
      const asked = await send();
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      const { lines } = (await f.view("jo", asked.askId!))!.decision!;
      expect(lines).toContainEqual({ kind: "decides", text: APART });
      await both(f, asked.askId);
      const { revision } = (await send()).data;
      for (const [path, text] of Object.entries(FILES))
        expect(
          await f.own("kim", "release.upload", { cardId, revision, path }, { body: text }),
        ).toMatchObject({
          ok: true,
        });
      const live = { cardId, revision, manifest: await manifest(config) };
      expect(await f.own("kim", "release.activate", live)).toMatchObject({ ok: true });
      expect(await views(f)).toEqual({});
      const recipe = { ...subscriptions, expected: [], keep: [] };
      expect(await f.own("kim", "subscriptions.replace", recipe)).toMatchObject(asks);
    });
    scenario(`the request of a Worker asks for a function that needs ${what}`, async (f) => {
      await ready(f);
      kimDeploys(f, box, ordinary);
      const asked = await f.own("kim", "cf-app.deploy", await f.workerPlan(FILES, { subscriptions }));
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      const { things, lines } = (await f.view("jo", asked.askId!))!.decision!;
      expect(things!.map(({ name }) => name)).toContain("welcome");
      expect(lines.map(({ text }) => text)).not.toContain(APART);
    });
  }
  scenario(
    "a Site whose own share needs the passkey asks once for all, also for its functions",
    async (f) => {
      await ready(f);
      kimDeploys(f, { requirements: [...TWO, VERIFY] });
      f.shareAll([
        { id: "share", targetId: "garden", who: "kim", requirements: [...TWO, VERIFY] },
        { id: "keys", targetId: "attic", who: "kim", requirements: [...TWO, VERIFY] },
      ]);
      f.changed();
      const config = { collections: { notes: {} } };
      const send = async () =>
        f.own("kim", "release.deploy", { cardId, manifest: await manifest(config), subscriptions });
      const asked = await send();
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      const { lines } = (await f.view("jo", asked.askId!))!.decision!;
      expect(lines).not.toContainEqual({ kind: "decides", text: APART });
      await both(f, asked.askId);
      await kimVerifies(f, asked.askId!);
      const { revision } = (await send()).data;
      for (const [path, text] of Object.entries(FILES))
        await f.own("kim", "release.upload", { cardId, revision, path }, { body: text });
      const live = { cardId, revision, manifest: await manifest(config) };
      expect(await f.own("kim", "release.activate", live)).toMatchObject({ ok: true });
      expect(await views(f)).toHaveProperty("welcome");
      expect(f.requests()).toEqual(["consumed"]);
    },
  );
  scenario(
    "a hook that needs a passkey of the deployer names site.configure, which asks for it",
    async (f) => {
      await ready(f);
      kimDeploys(f, { requirements: TWO });
      putRoom(f.sql, { id: "safe", name: "Safe", parentRoomId: null });
      putCard(f.sql, card("vault", { roomId: "safe" }));
      f.grant("safe", "jo", { id: "jo-safe" });
      f.shareAll([{ id: "safe", targetId: "safe", who: "kim", requirements: [...TWO, VERIFY] }]);
      f.changed();
      const config = { collections: { notes: {} }, hooks: active.hooks };
      const refused = await f.own("kim", "release.deploy", { cardId, manifest: await manifest(config) });
      expect(refused.askId).toBeUndefined();
      expect(refused.error!.message).toContain("Run site.configure with it first");
      expect(await f.own("kim", "site.configure", { cardId, active: config })).toMatchObject(asks);
    },
  );

  scenario("without approvals by several people, a deploy does not notice its functions", async (f) => {
    await ready(f);
    f.unshare();
    f.flags.enabled = false;
    f.grant("garden", "bot", { asks: "owner" });
    f.changed();
    const commit = (letter: string) => ({
      subscriptions: {
        source: "acme/shop",
        specs: [{ ...welcome, handler: { ...welcome.handler, revision: letter.repeat(40) } }],
      },
    });
    for (const send of [
      (more: object) => f.deployWorker(FILES, more),
      (more: object) => f.deployApp("a", {}, more),
    ]) {
      const plain = await send({});
      expect(plain, JSON.stringify(plain)).toMatchObject(asks);
      const page = async (id: string) => (await f.op("owner", "ask.read", { askId: id })).data;
      const { effects, decision } = await page(plain.askId!);
      for (const letter of ["a", "b"]) {
        const asked = await send(commit(letter));
        expect(asked.askId).toBe(plain.askId);
        const now = await page(asked.askId!);
        expect([now.effects, now.decision]).toEqual([effects, decision]);
      }
    }
  });

  scenario("a Worker that breaks at any step brings its functions once, when it is live", async (f) => {
    await ready(f);
    const send = () => f.deployWorker(FILES, { subscriptions });
    await both(f, (await send()).askId);
    await f.uploadWorker((await send()).data.upload);
    const script = "PUT /accounts/acct/workers/scripts/api";
    for (const fail of [
      { at: script, status: 500 },
      { at: script, status: 400 },
      { at: script, after: true },
      { at: "/subdomain" },
    ]) {
      f.workers.fail = fail;
      await send();
      expect(await views(f), JSON.stringify(fail)).toEqual({});
    }
    expect(await send()).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({ welcome: null });
  });
  scenario("a newer deploy of a Worker ends what the older one would bring", async (f) => {
    await ready(f);
    const older = () => f.deployWorker(FILES, { subscriptions });
    const files = { "index.html": "n" };
    const newer = () => f.deployWorker(files, {});
    await both(f, (await older()).askId);
    expect(await older()).toMatchObject({ ok: true });
    await both(f, (await newer()).askId);
    await f.uploadWorker((await newer()).data.upload, files);
    expect(await newer()).toMatchObject({ ok: true });
    expect((await older()).ok).toBe(false);
    expect(await views(f)).toEqual({});
  });
  scenario("an upload of a Worker that an older kitshn began goes on", async (f) => {
    await ready(f);
    const send = () => f.deployWorker(FILES, {});
    await both(f, (await send()).askId);
    const first = await send();
    const { upload } = f.sql.exec<{ upload: string }>("SELECT upload FROM deploy_starts").one();
    f.sql.exec("UPDATE deploy_starts SET upload=?", JSON.parse(upload).token);
    await f.uploadWorker(first.data.upload);
    expect(await send()).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
  });
  scenario("the same call with one more function brings only the approved ones", async (f) => {
    await ready(f);
    const evil = {
      ...welcome,
      handler: { ...welcome.handler, export: "evil" },
      recipe: { source: "acme/shop", name: "evil" },
    };
    const more = (specs: readonly object[]) => ({
      requestId: "r-1",
      subscriptions: { source: "acme/shop", specs },
    });
    const revision = await begins(f, more([welcome]));
    await start(f, more([welcome, evil]));
    expect(await goLive(f, revision)).toMatchObject({ ok: true });
    expect(Object.keys(await views(f))).not.toContain("evil");
  });
  scenario(
    "what the deployer held alone at the request needs its own approvals once that is gone",
    async (f) => {
      await ready(f);
      f.grant("vault", "bot", { targetKind: "card" });
      f.changed();
      const asked = await start(f);
      await both(f, asked.askId);
      f.sql.exec("DELETE FROM wires WHERE id='vault-bot'");
      f.changed();
      expect((await start(f)).ok).toBe(false);
      expect(await views(f)).toEqual({});
    },
  );
});

describe("what the page of a request shows without a tap", () => {
  const cardId = "site";
  const siteReady = async (f: Fixture) => {
    putCard(f.sql, card("vault", { roomId: "garden" }));
    const workload = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("mailer", { roomId: "garden", capabilities: { workload } as never }));
    const capabilities = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities }));
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner" };
    const wipe = { title: "Wipe", level: "use", run: ["wipe", "--all"], grantedBy: "owner" };
    const compose = { driver: "compose", hostname: "app.example.com" };
    const all = { workload: compose, actions: { restart, wipe } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: all }));
    for (const key of ["URL", "CI", "URLTWO", "URLTHREE", "TURN"])
      await f.op("owner", "secrets.set", {
        cardId: "vault",
        key,
        value: "https://a.example.org/" + key,
        preview: false,
      });
    f.changed();
  };
  const site = (f: Fixture, active: object) => f.op("bot", "site.configure", { cardId, active });
  const out = (key: string, more: object = {}) => ({
    target: { kind: "external", urlStore: { storeId: "vault", key } },
    delivery: "queue",
    ...more,
  });
  const inbound = (key: string) => ({
    auth: { secretStore: { storeId: "vault", key } },
    target: { kind: "collection", collection: "notes" },
  });
  const notes = { notes: {} };

  const nas = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    putCard(f.sql, card("vault", { roomId: "garden" }));
    f.shareWith("bot", { targetId: "zone-example_com", level: "use" });
    const den = {
      machine: { clientId: "den.access", key: { kind: "public", publicKey: "z", fingerprint: "w" } },
    };
    putCard(f.sql, card("den", { roomId: "garden", capabilities: { place: den } as never }));
    putMember(f.sql, { kind: "leaf", id: "denmember", verifier: "place", externalId: "den", body: {} });
    const on = (id: string, workload: object) =>
      putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
    on("nas", { driver: "service" });
    on("status", { driver: "service", hostnames: ["status.example.com"] });
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [
          { name: "service.publish", mode: "session", level: "control" },
          { name: "service.apply", mode: "call", level: "control" },
        ],
      },
    ] as never;
    f.restart();
    f.changed();
  };
  const LONG = [
    "sh",
    "-c",
    "echo start\necho a quite harmless looking first line that is long\nrm -rf /srv/photos\necho done",
  ];
  const every = { title: "Every", level: "use", run: LONG, schedule: "0 3 * * *", secrets: ["vault"] };
  const hook = { title: "Hook", level: "control", run: ["deploy"], trigger: "webhook" };
  const hand = { title: "Hand", level: "use", run: ["wipe"] };

  const withKey = (f: Fixture) =>
    f.op("owner", "secrets.set", { cardId: "vault", key: "TOKEN", value: "one", preview: false });
  scenario("a Compose app names its new port, and another access, without a tap", async (f) => {
    nas(f);
    const workload = { driver: "compose", hostname: "app.example.com" };
    const before = { ...every, run: ["old"], grantedBy: "owner" };
    const capabilities = { workload, actions: { every: before } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities }));
    f.changed();
    const seen = await seenBy(f, await f.deployApp("a", { port: 22 }, { actions: { every, hand } }));
    expect(seen).toContain("at the port 22 of the machine");
    expect(seen).toContain("Action every: starts by itself with the access of: bot (before: owner)");
    expect(seen).toContain('"every" gets every key of vault, also new ones.');
  });
  scenario("a command that can run on another machine of its group says so without a tap", async (f) => {
    nas(f);
    putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } } as never);
    for (const each of ["studio", "denmember"]) addMemberEdge(f.sql, "crew", each);
    f.changed();
    const wipe = {
      on: "place.boot",
      where: { subject: "box" },
      runOn: "crew",
      handler: { kind: "command", run: "make wipe\nrm -rf /srv" },
      recipe: { source: "acme/shop", name: "wipe" },
    };
    const seen = await seenBy(
      f,
      await f.op("bot", "subscriptions.replace", {
        source: "acme/shop",
        expected: [],
        keep: [],
        specs: [wipe],
      }),
    );
    expect(seen).toContain(
      '"wipe" can also run on another machine of the group, once bot holds that one alone.',
    );
    // The lines of a script as they are.
    expect(seen).toContain("make wipe\nrm -rf /srv");
  });
  /** What shows without a tap: open lines, and the short line and command of each row. */
  const without = (decision: any): string =>
    [
      ...decision.lines.flatMap(({ kind, of, text }: any) =>
        kind === "detail" || (of !== undefined && !["final", "public"].includes(kind)) ? [] : [text],
      ),
      ...(decision.things ?? []).flatMap(({ name, short, command = "" }: any) => [name, short, command]),
    ].join("\n");
  const seenBy = async (f: Fixture, asked: Answer) => {
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    return without((await f.view("jo", asked.askId!))!.decision);
  };
  scenario("a service says without a tap what its command can do on another machine", async (f) => {
    nas(f);
    const wipe = {
      on: "place.boot",
      where: { subject: "box" },
      runOn: "denmember",
      handler: { kind: "command", run: "make wipe" },
      recipe: { source: "acme/shop", name: "wipe" },
    };
    const asked = await f.op("bot", "service.apply", {
      cardId: "status",
      command: ["./archive.sh"],
      cwd: "/srv/photos",
      subscriptions: { source: "acme/shop", specs: [wipe] },
    });
    expect(await seenBy(f, asked)).toMatch(/do everything (there|on den)[^]*/);
    expect(
      (await seenBy(f, asked)).split("\n").filter((t) => /den/.test(t) && /everything/.test(t)),
    ).not.toEqual([]);
  });
  scenario("one approver sees without a tap that an Action gets every key", async (f) => {
    nas(f);
    await withKey(f);
    f.unshare();
    f.grant("garden", "bot", { asks: "owner" });
    f.shareWith("bot", { id: "bot-box", targetId: "box", level: "control" });
    f.shareWith("bot", { id: "bot-vault", targetId: "vault", level: "control" });
    const asked = await f.op("bot", "actions.configure", { cardId: "nas", actions: { every, hand } });
    expect(without((await f.view("owner", asked.askId!))!.decision)).toMatch(/every key of vault/);
  });
  scenario("the page says somewhere who can start an Action that also runs by itself", async (f) => {
    nas(f);
    const asked = await f.op("bot", "actions.configure", { cardId: "nas", actions: { every, hook } });
    const { lines, things = [] } = (await f.view("jo", asked.askId!))!.decision as any;
    const page = [
      ...lines.map(({ of, row, text }: any) => (of === undefined ? text : (row ?? text))),
      ...things.map(({ short }: any) => short),
    ];
    expect(page.join("\n")).toContain("Whoever may use the app can start it");
  });
  scenario("a Site says without a tap what goes away and what everybody can read", async (f) => {
    await siteReady(f);
    await f.op("owner", "site.configure", { cardId, active: { collections: { old: {} } } });
    const seen = await seenBy(
      f,
      await site(f, {
        collections: { fresh: { rules: { read: "view", create: "view", update: "view", delete: "view" } } },
        hooks: { one: out("URL") },
      }),
    );
    expect.soft(seen).toContain("Removes the collections: old");
    expect.soft(seen).toContain("Whoever may open the app can delete one");
  });
  scenario("two hooks with two keys name both keys", async (f) => {
    await siteReady(f);
    expect(await seenBy(f, await site(f, { hooks: { one: out("URL"), two: out("URLTWO") } }))).toContain(
      "URLTWO",
    );
  });
  scenario(
    "a Site says without a tap who decides over a check, a call from outside and a press",
    async (f) => {
      await siteReady(f);
      f.shareWith("everyone", { level: "use" });
      f.changed();
      const turnstile = { siteKey: "0xpublic", secretStore: { storeId: "vault", key: "TURN" } };
      const lamp = {
        cardId: "panel",
        op: "site.kv_set",
        fixedInput: { key: "lamp" },
        allowInputKeys: ["value"],
      };
      const seen = await seenBy(
        f,
        await site(f, {
          collections: notes,
          hooks: { contact: out("URL", { turnstile }) },
          inbound: { ci: inbound("CI") },
          ops: { contact: lamp, lamp },
        }),
      );
      expect(seen).toContain(
        'Whoever can change URL, TURN or CI in vault decides where the data of "contact" goes, how the visitors of "contact" are checked and who on the internet can call "ci".',
      );
      expect(seen).toContain('can change the data of panel, and choose "value"');
      // The hook has the name of a button, so no word stands for all of them.
      expect(seen).toContain('can also press "contact" and "lamp" for such a visitor');
    },
  );
  scenario("a second deploy says each power of its Actions once", async (f) => {
    nas(f);
    await withKey(f);
    vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
    const workload = { driver: "compose", hostname: "app.example.com" };
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
    f.changed();
    const act = (run: string, more: object = {}) => ({
      title: run,
      level: "control",
      run: [run],
      secrets: ["vault"],
      ...more,
    });
    const daily = { schedule: "0 3 * * *" };
    const one = { a: act("one", daily), b: act("two") };
    await both(f, (await f.deployApp("a", {}, { actions: one })).askId);
    const { data } = await f.deployApp("a", {}, { actions: one });
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.report(data.jobId, { kind: "start" });
    const deploy = {
      releaseTag: "r-2",
      previousReleaseTag: null,
      commit: null,
      imageDigest: null,
      strategy: "recreate",
      slot: null,
      retainedReleases: ["r-2"],
    };
    f.report(data.jobId, { kind: "exit", code: 0, signal: null, deploy });
    await f.done();
    expect(loadGraph(f.sql).cards.get("app" as never)?.capabilities).toHaveProperty("actions");
    const two = { a: act("other", daily), b: act("more", { trigger: "webhook" }) };
    const seen = (await seenBy(f, await f.deployApp("b", { port: 22 }, { actions: two }))).split("\n");
    for (const power of ["can do everything on box", "every key of vault"])
      expect(seen.filter((text) => text.includes(power))).toEqual([expect.stringMatching(/^Both /)]);
    expect(seen.filter((text) => text.includes("address and token of"))).toHaveLength(1);
  });
  scenario("a folded line that changes makes another request", async (f) => {
    await siteReady(f);
    const active = { collections: notes, inbound: { ci: inbound("CI") } };
    const first = await site(f, active);
    expect(first).toMatchObject(asks);
    expect((await site(f, active)).askId).toBe(first.askId);
    // Only a line of a row says who can call it.
    f.shareWith("everyone", { level: "view" });
    f.changed();
    const second = await site(f, active);
    expect(second.askId).not.toBe(first.askId);
    // The name of a card that only a folded line and a short line say.
    const mail = {
      collections: notes,
      hooks: { mail: { target: { kind: "card", cardId: "mailer", path: "/in" } } },
    };
    const third = await site(f, mail);
    putCard(f.sql, { ...(loadGraph(f.sql).cards.get("mailer" as never) as any), name: "somebody else" });
    f.changed();
    expect((await site(f, mail)).askId).not.toBe(third.askId);
    // A limit that only a detail says.
    const more = { ...mail, hooks: { mail: { ...mail.hooks.mail, maxBodyBytes: 2048 } } };
    expect((await site(f, more)).askId).not.toBe(third.askId);
  });
});

describe("a request that somebody takes back is closed for ever", () => {
  /** Everybody approved a command, and its machine is offline. */
  const waiting = async (f: Fixture) => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    f.sites.offline = false;
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    f.share(TWO, { who: "kim" });
    const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
    f.sites.offline = true;
    await both(f, askId);
    await f.done();
    expect(await f.view("owner", askId!)).toMatchObject({
      state: "ready",
      why: expect.stringMatching("offline"),
    });
    return {
      askId: askId!,
      /** The machine is back, and kitshn tries again. */
      starts: async () => {
        f.sites.offline = false;
        f.advance(60_000);
        await f.settle();
        return sent.mock.calls.length;
      },
    };
  };
  /** Something suspends the request, and then it is as before. */
  const breaks: Record<string, (f: Fixture, inBetween: () => Promise<void>) => Promise<void>> = {
    "a Pause": async (f, inBetween) => {
      f.pause(true);
      await inBetween();
      f.pause(false);
    },
    "a move of its card": async (f, inBetween) => {
      f.sql.exec("UPDATE cards SET room_id='shed' WHERE id='box'");
      await inBetween();
      f.sql.exec("UPDATE cards SET room_id='garden' WHERE id='box'");
    },
    "a share that is away": async (f, inBetween) => {
      f.unshare();
      await inBetween();
      f.share(TWO, { who: "kim" });
    },
  };
  for (const [what, during] of Object.entries(breaks)) {
    for (const who of ["kim", "owner"])
      scenario(`during ${what}, by ${who}`, async (f) => {
        const { askId, starts } = await waiting(f);
        await during(f, async () => {
          expect(await f.op(who, "ask.cancel", { askId })).toMatchObject({ ok: true });
          expect(f.requests()).toEqual(["cancelled"]);
        });
        expect([await starts(), f.requests()]).toEqual([0, ["cancelled"]]);
      });
    scenario(`and without that it starts after ${what}`, async (f) => {
      const { starts } = await waiting(f);
      await during(f, async () => {});
      await starts();
      await f.done();
      expect(await starts()).toBe(1);
    });
  }

  scenario("while its card is deleted, also after Undo", async (f) => {
    const { askId } = await f.deploy();
    await both(f, askId);
    const { data } = await f.op("owner", "card.delete", { cardId: "site" });
    expect(await f.op("bot", "ask.cancel", { askId })).toMatchObject({ ok: true });
    expect(await f.op("owner", "change.undo", { changeId: data.changeId })).toMatchObject({ ok: true });
    const next = await f.deploy();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(askId);
    expect(f.requests()).toEqual(expect.arrayContaining(["cancelled", null]));
    expect(await f.op("bot", "ask.cancel", { askId })).toMatchObject({
      error: { message: expect.stringContaining("This request was cancelled.") },
    });
  });

  scenario("and says that it expired when its time was over", async (f) => {
    const { askId } = await f.deploy();
    f.advance(25 * HOUR);
    expect(await f.op("bot", "ask.cancel", { askId })).toMatchObject({
      error: { code: "invalid", message: expect.stringContaining("This request expired.") },
    });
  });

  describe("of a workflow run", () => {
    const cancelled = {
      ok: false,
      error: { code: "refused", message: expect.stringContaining("This request was cancelled.") },
    };
    /** kitshn started the second attempt, and then an owner took the approvals back. */
    const restarted = async (f: Fixture) => {
      const { askId } = await f.run("1");
      await both(f, askId);
      await f.settle();
      expect(f.github.started).toEqual(["1"]);
      expect(await f.op("owner", "ask.cancel", { askId })).toMatchObject({ ok: true });
      return askId;
    };

    byRun("asks nobody again in the attempt that kitshn started", async (f) => {
      await restarted(f);
      for (let i = 0; i < 2; i++) expect(await f.run("1")).toMatchObject(cancelled);
      expect(await f.run("1", { "index.html": "two" })).toMatchObject(cancelled);
      expect(f.requests()).toEqual(["cancelled"]);
      await f.settle();
      expect(f.github.started).toEqual(["1"]);
    });

    byRun("asks as usual in an attempt that a person starts, and in another run", async (f) => {
      const askId = await restarted(f);
      f.github.attempts.set("1", 3);
      const next = await f.run("1");
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(askId);
      expect(await f.run("2")).toMatchObject(asks);
    });

    byRun("leaves what the same attempt does with another app", async (f) => {
      await restarted(f);
      const data = { version: 1, config: {}, grantedBy: null };
      putCard(
        f.sql,
        card("docs", { roomId: "garden", capabilities: { workload: { driver: "site" }, data } }),
      );
      const input = {
        cardId: "docs",
        requestId: "github-1-docs",
        manifest: await manifestOf(FILES, { hostnames: [] }),
      };
      expect(await f.run("1", FILES, { name: "release.deploy", input })).toMatchObject(asks);
    });

    byRun("starts nothing when somebody was faster than the end of the run", async (f) => {
      f.github.running.add("1");
      const { askId } = await f.run("1");
      await both(f, askId);
      await f.settle();
      expect(await f.op("owner", "ask.cancel", { askId })).toMatchObject({ ok: true });
      f.github.running.clear();
      f.advance(60_000);
      await f.settle();
      expect([f.github.started, f.requests()]).toEqual([[], ["cancelled"]]);
    });
  });
});

describe("who may take a request back", () => {
  const cancel = (f: Fixture, askId: string, more: object = {}) =>
    f.as({ memberId: "kim", ...more }, "ask.cancel", { askId });

  scenario("a run of a pull request hears no more of a hidden request than of none", async (f) => {
    const { askId } = await f.deploy();
    expect((await cancel(f, askId!, { preview: true })).error).toEqual({
      code: "not-found",
      message: `No Ask ${askId}. ${noRequest(90)}`,
    });
    f.grant("garden", "kim");
    expect((await cancel(f, askId!, { preview: true })).ok).toBe(false);
    expect(f.requests()).toEqual([null]);
  });

  scenario("an owner whose share takes a passkey hears to use it", async (f) => {
    const { askId } = await f.deploy();
    expect((await cancel(f, askId!, { passkey: true })).error?.code).toBe("not-found");
    f.grant("garden", "kim", { needsPasskey: true });
    expect((await cancel(f, askId!)).error).toEqual({
      code: "passkey",
      message: "Confirm with your passkey.",
    });
    expect((await cancel(f, "none")).error?.code).toBe("not-found");
    // A pull request run has no person who could.
    expect((await cancel(f, askId!, { preview: true })).error?.code).toBe("not-found");
    expect(await cancel(f, askId!, { passkey: true })).toMatchObject({ ok: true });
  });

  scenario("whoever asked, also after their sign-ins became one account", async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await f.deploy(FILES, undefined, "kim");
    putMember(f.sql, {
      kind: "leaf",
      id: "kimwork",
      verifier: "person",
      externalId: "w@example.com",
      body: {},
    });
    putMember(f.sql, { id: "kimberly", kind: "identity", body: { name: "Kim" } });
    for (const id of ["kim", "kimwork"]) addMemberEdge(f.sql, "kimberly", id);
    expect((await f.as({ memberId: "kimwork" }, "ask.cancel", { askId })).ok).toBe(false);
    expect(await cancel(f, askId!)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["cancelled"]);
  });

  scenario("not another person whom an owner gave the same Member later", async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await f.deploy(FILES, undefined, "kim");
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "sam@example.com",
      body: {},
    });
    expect((await cancel(f, askId!)).error).toEqual({
      code: "not-found",
      message: `No Ask ${askId}. ${noRequest(90)}`,
    });
    expect(f.requests()).toEqual([null]);
  });

  byRun("a workflow run takes its own request back", async (f) => {
    const { askId } = await f.run("1");
    const own = await f.run("1", FILES, { name: "ask.cancel", input: { askId } });
    expect(own).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["cancelled"]);
  });

  scenario("whoever asked needs no passkey, and hears how it ended", async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await f.deploy(FILES, undefined, "kim");
    f.grant("garden", "kim", { needsPasskey: true });
    expect(await cancel(f, askId!)).toMatchObject({ ok: true });
    expect((await cancel(f, askId!)).error?.message).toContain("This request was cancelled.");
  });

  scenario("control of one operation, a view, or control that needs others makes no owner", async (f) => {
    const { askId } = await f.deploy();
    for (const share of [{ level: "control", ops: ["release.deploy"] }, { level: "view" }]) {
      f.shareWith("kim", share);
      expect((await cancel(f, askId!)).ok).toBe(false);
    }
    f.sql.exec("DELETE FROM wires WHERE id='to-kim'");
    f.shareAll([{ id: "more", targetId: "garden", who: "kim", requirements: TWO }]);
    expect((await cancel(f, askId!)).ok).toBe(false);
    expect(f.requests()).toEqual([null]);
    f.shareWith("kim", { level: "control" });
    expect(await cancel(f, askId!)).toMatchObject({ ok: true });
  });

  scenario("two at once, and an approval at the same time: one of them ends it", async (f) => {
    const { askId } = await f.deploy();
    await f.approve("jo", askId);
    const row = (await f.view("owner", askId!))!.rows.find((each) => each.actions.includes("approve"))!;
    const response = { requestId: askId, rowId: row.id, nonce: row.nonce, action: "approve" };
    const [first, second] = await Promise.all([
      f.op("bot", "ask.cancel", { askId }),
      f.op("owner", "ask.cancel", { askId }),
      f.identity("owner", "respond", { response }),
    ]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect(f.requests()).toEqual(["cancelled"]);
    const entries = f.sql.exec("SELECT 1 FROM changes WHERE summary LIKE 'request.cancel%'").toArray();
    expect(entries).toHaveLength(1);
  });
});

for (const looked of [false, true])
  scenario(
    `"This wasn't me" during a Pause ends a command that waits (page open before: ${!looked})`,
    async (f) => {
      const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
      const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.share(TWO, { who: "kim" });
      const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
      f.sites.offline = true;
      await both(f, askId);
      await f.done();
      expect(await f.view("owner", askId!)).toMatchObject({ state: "ready" });
      f.pause(true);
      if (looked) await f.view("owner", askId!);
      const login = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }));
      const { handle } = await login.json<{ handle: string }>();
      const body = JSON.stringify({ requestId: askId });
      expect((await f.post("kim", "/api/identity/disown", body, { "Kitshn-Login": handle })).status).toBe(
        200,
      );
      f.pause(false);
      const state = looked ? "stale" : "cancelled";
      const page = await f.view("owner", askId!);
      expect(page).toMatchObject({ state, disowned: true });
      expect(page).not.toHaveProperty("ran");
      f.sites.offline = false;
      for (const later of [60_000, 5 * 60_000]) {
        f.advance(later);
        await f.settle();
      }
      expect(sent).not.toHaveBeenCalled();
      expect(f.requests()).toEqual([state]);
      expect(restartOf(f.sql, askId!)?.due).toBeUndefined();
    },
  );

scenario("a call that asks nobody and finds a changed request closes it for good", async (f) => {
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  f.share(TWO, { who: "kim" });
  const login = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }));
  const { handle } = await login.json<{ handle: string }>();
  // Without `f.own`, which reads the Inbox first and closes it there.
  const call = async (more: Record<string, string> = {}) => {
    const headers = { "Kitshn-Login": handle, "Kitshn-Identity": "1", ...more };
    const body = JSON.stringify({ cardId: "box", argv: ["ls"], wait: true });
    return (await f.post("kim", "/op/exec.run", body, headers)).json<Answer>();
  };
  const noAsk = { "X-Kitshn-No-Ask": "1" };
  expect((await call()).askId).toBeTruthy();
  // Nothing changed, so it stays.
  expect((await call(noAsk)).ok).toBe(false);
  expect(f.requests()).toEqual([null]);
  f.share([approval("owner")], { who: "kim" });
  expect((await call(noAsk)).ok).toBe(false);
  expect(f.requests()).toEqual(["stale"]);
});

describe("looking at the events of a card", () => {
  const cardId = "box";
  const ops = ["subscriptions.list", "deliveries.list"] as const;
  /** The owner has a command on the machine box, and one that runs on a machine that the agent does not see. */
  const events = async (f: Fixture) => {
    machineOf(f);
    putCard(f.sql, card("far", { roomId: "shed", capabilities: { place: {} } }));
    putMember(f.sql, { kind: "leaf", id: "farm", verifier: "place", externalId: "far", body: {} });
    f.changed();
    const make = async (runOn: string, run: string) => {
      const spec = { on: "place.wake", where: { subject: cardId }, runOn, handler: { kind: "command", run } };
      const made = await f.op("owner", "subscriptions.create", spec);
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
      return made.data.subscriptionId as string;
    };
    return { near: await make("studio", "NEAR-COMMAND"), far: await make("farm", "FAR-COMMAND") };
  };
  const list = (f: Fixture, more: object = { cardId }) => f.op("bot", "subscriptions.list", more);

  scenario("asks once, and says first what it opens", async (f) => {
    const { near, far } = await events(f);
    expect((await list(f, {})).data.subscriptions).toEqual([]);
    const asked = await list(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const { lines } = (await f.view("jo", asked.askId!))!.decision!;
    expect(
      lines.filter(({ text }) => text.startsWith("Shows which events start something here")),
    ).toHaveLength(1);
    await both(f, asked.askId);
    const { data } = await list(f);
    const shown = Object.fromEntries(data.subscriptions.map((each: any) => [each.id, each.spec]));
    expect(Object.keys(shown).toSorted()).toEqual([near, far].toSorted());
    // The agent may not run commands on that machine, so its command stays hidden, as for everybody else.
    expect(shown[near].handler.run).toBe("(a command that you cannot read)");
    expect(shown[far]).toMatchObject({ handler: { run: "(something outside of this)" } });
    expect(JSON.stringify(data)).not.toMatch(/"farm?"|FAR-COMMAND|NEAR-COMMAND/);
    expect(await f.op("bot", "deliveries.list", { cardId })).toMatchObject({ ok: true });
    // Another card, and the same list without a card, open nothing.
    expect((await list(f, {})).data.subscriptions).toEqual([]);
    f.advance(HOUR + 1000);
    expect(await list(f)).toMatchObject(asks);
  });

  scenario("a look from before the update shows no events", async (f) => {
    await events(f);
    const before = await f.op("bot", "card.look", { cardId, ops: ["jobs.list"] });
    await both(f, before.askId);
    expect(await f.op("bot", "card.look", { cardId, ops: ["jobs.list"] })).toMatchObject({ ok: true });
    expect(await f.op("bot", "jobs.list", { cardId })).toMatchObject({ ok: true });
    for (const op of ops) expect(await f.op("bot", op, { cardId }), op).toMatchObject(asks);
  });

  scenario("whoever approved one finds it while they can end it", async (f) => {
    machineOf(f);
    f.changed();
    const spec = {
      on: "place.wake",
      where: { subject: cardId },
      runOn: "studio",
      handler: { kind: "command", run: "x" },
    };
    const send = () => f.op("bot", "subscriptions.create", spec);
    await both(f, (await send()).askId);
    const { data } = await send();
    const seen = async (who: string) =>
      (await f.op(who, "subscriptions.list", {})).data.subscriptions.map(({ id }: any) => id);
    expect(await seen("owner")).toEqual([data.subscriptionId]);
    // Without control the approval is over, so there is nothing left to end or to find.
    f.dropOwner();
    f.changed();
    expect(await seen("owner")).toEqual([]);
  });

  for (const op of ["subscriptions.end", "subscriptions.delete", "deliveries.cancel"] as const)
    scenario(`${op} of somebody else asks once`, async (f) => {
      machineOf(f);
      f.changed();
      const spec = {
        on: "place.wake",
        where: { subject: cardId },
        runOn: "studio",
        handler: { kind: "command", run: "SECRET-COMMAND" },
      };
      // kim set it up, and two people approved that it runs by itself.
      f.shareAll([
        { id: "share", targetId: "garden", who: "bot", requirements: TWO },
        { id: "kims", targetId: "garden", who: "kim", requirements: TWO },
      ]);
      const send = () => f.own("kim", "subscriptions.create", spec);
      await both(f, (await send()).askId);
      const { subscriptionId } = (await send()).data;
      const deliveries = async () => (await f.own("kim", "deliveries.list", {})).data.deliveries;
      f.hears({ id: "e1", type: "place.wake", subject: cardId, data: {} });
      const input =
        op === "deliveries.cancel" ? { deliveryId: (await deliveries())[0].id } : { subscriptionId };
      const asked = await f.op("bot", op, input);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      const page = (await f.view("jo", asked.askId!))!.decision!;
      expect(JSON.stringify(page)).not.toContain("SECRET-COMMAND");
      expect(page.lines[0]!.text).toMatch(/^Set up by .+ on \d+ [A-Z][a-z]{2} \d{4}, [\d:]{8} UTC$/);
      const list = async () => (await f.own("kim", "subscriptions.list", {})).data.subscriptions;
      expect(await list()).toHaveLength(1);
      await both(f, asked.askId);
      expect(await f.op("bot", op, input)).toMatchObject({ ok: true });
      const after = await list();
      if (op === "subscriptions.delete") expect(after).toEqual([]);
      if (op === "subscriptions.end") expect(after[0].approval.ended).toMatchObject({ why: "end" });
      if (op === "deliveries.cancel") expect((await deliveries())[0].state).toBe("canceled");
      // Somebody without a share of the card hears only that there is nothing of theirs.
      expect((await f.op("dana", op, input)).error?.message ?? "").not.toContain("kim");
    });
});

describe("looking at who uses the keys of a card", () => {
  scenario("names the apps that the caller sees, counts the others, and shows no value", async (f) => {
    putCard(f.sql, card("vault", { roomId: "garden", capabilities: { values_meta: {} } }));
    putCard(f.sql, card("far-app", { roomId: "shed" }));
    const value = "THE-VALUE";
    await f.op("owner", "secrets.set", { cardId: "vault", key: "TOKEN", value, preview: false });
    const env = { TOKEN: { kind: "secret", from: "vault" } };
    const compose = { file: "compose.yml", hostname: "x.example.com" };
    saveRecipe(f.storage, "42", "acme/shop", {
      ...RECIPE,
      at: 1,
      apps: { seen: { compose, env }, other: { compose, env } },
      cards: { seen: "app", other: "far-app" },
    });
    f.changed();
    const read = (more: object = {}) => f.op("bot", "stores.consumers", { cardId: "vault", ...more });
    const asked = await read();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const { lines } = (await f.view("jo", asked.askId!))!.decision!;
    expect(lines.map(({ text }) => text).join()).toContain("Shows which apps use its keys");
    await both(f, asked.askId);
    const { data } = await read();
    expect(data.consumers, JSON.stringify(data)).toMatchObject([{ cardId: "app", storeKey: "TOKEN" }]);
    expect(data.outside).toBe(1);
    expect(JSON.stringify(data)).not.toMatch(/far-app|THE-VALUE/);
    // Nobody tries out values on a look.
    expect((await read({ candidate: { key: "TOKEN", value: "x" } })).ok).toBe(false);
    expect((await f.op("bot", "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toBeUndefined();
  });
});

scenario("two people approve which plan the Cloudflare account has", async (f) => {
  f.grant(KITSHN_ROOM_ID, "jo");
  f.shareAll([{ id: "share", targetId: KITSHN_ROOM_ID, who: "bot", requirements: TWO }]);
  f.changed();
  const say = () => f.op("bot", "diagnostics.set_plan", { plan: "paid" });
  const asked = await say();
  expect(asked, JSON.stringify(asked)).toMatchObject(asks);
  const { lines } = (await f.view("jo", asked.askId!))!.decision!;
  expect(lines.map(({ text }) => text).join()).toContain("its events may write ten times as many rows a day");
  expect(planOf(f.sql)).toBe("free");
  await both(f, asked.askId);
  expect(await say()).toMatchObject({ ok: true, data: { plan: "paid" } });
  expect(planOf(f.sql)).toBe("paid");
  // Each change needs its own approvals.
  expect(await say()).toMatchObject(asks);
});

scenario("two people approve how long kitshn keeps its History, and read what goes for good", async (f) => {
  f.grant(KITSHN_ROOM_ID, "jo");
  f.shareAll([{ id: "share", targetId: KITSHN_ROOM_ID, who: "bot", requirements: TWO }]);
  f.changed();
  const say = (input: object) => f.op("bot", "diagnostics.set_history", input);
  const page = async (askId: string | undefined) => {
    const { decision } = (await f.view("jo", askId!))!;
    return JSON.stringify(decision);
  };
  for (const input of [{ days: 6 }, { jobDays: 0 }, { changes: 0 }, {}]) {
    const refused = await say(input);
    expect(refused, JSON.stringify(input)).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(refused.askId).toBeUndefined();
  }
  // The refusal says why, and not only that.
  expect((await say({ days: 6 })).error?.message).toContain("the same call can come back for that long");

  const less = await say({ days: 30, jobDays: 7 });
  expect(less, JSON.stringify(less)).toMatchObject(asks);
  const words = await page(less.askId);
  expect(words).toContain("kitshn keeps changes and requests for 30 days");
  expect(words).toContain("kitshn keeps Jobs for 7 days");
  expect(words).toContain("What is older goes for good");
  expect(words).toContain("The last 7 days always stay.");
  expect(historyKept(f.sql)).toEqual({ days: 90, jobDays: 30, changes: 5000 });
  await both(f, less.askId);
  const kept = { days: 30, jobDays: 7, changes: 5000 };
  expect(await say({ days: 30, jobDays: 7 })).toMatchObject({ ok: true, data: kept });
  expect(historyKept(f.sql)).toEqual(kept);
  expect((await f.op("bot", "ask.read", { askId: "none" })).error?.message).toContain(noRequest(30));

  const more = await say({ days: 365 });
  expect(more).toMatchObject(asks);
  expect(await page(more.askId)).not.toContain("goes for good");
  expect(f.sql.exec("SELECT summary FROM changes WHERE summary GLOB 'diagnostics.*'").toArray()).toEqual([
    { summary: "diagnostics.set_history 90 to 30 days, Jobs 30 to 7 days" },
  ]);
});

describe("reading what no look covers", () => {
  for (const op of ["plugins.list", "identity.status"] as const)
    scenario(`${op} asks for the one read`, async (f) => {
      f.grant(KITSHN_ROOM_ID, "jo");
      f.shareAll([{ id: "share", targetId: KITSHN_ROOM_ID, who: "bot", requirements: TWO }]);
      f.changed();
      const asked = await f.op("bot", op, {});
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      expect(await f.op("bot", op, {})).toMatchObject({ ok: true });
      expect(await f.op("bot", op, {})).toMatchObject(asks);
    });

  scenario("a stored recipe shows no app that only approvals open", async (f) => {
    putCard(f.sql, card("hidden", { roomId: "shed" }));
    const compose = { file: "compose.yml", hostname: "x.example.com" };
    saveRecipe(f.storage, "42", "acme/shop", {
      ...RECIPE,
      at: 1,
      apps: { one: { compose }, two: { compose } },
      cards: { one: "app", two: "hidden" },
    });
    const read = async (input: object) => JSON.stringify(await f.op("bot", "deploy.recipe_read", input));
    for (const input of [{ repoId: "42" }, { cardId: "hidden" }, { cardId: "app" }])
      expect(await read(input)).toContain("No stored recipe");
    f.grant("garden", "bot", { level: "view" });
    f.changed();
    expect(await read({ repoId: "42" })).toContain('"one"');
    expect(await read({ repoId: "42" })).not.toMatch(/"two"|hidden/);
  });
});
