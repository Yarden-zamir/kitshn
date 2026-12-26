// What needs the approvals of several people, part one: deploys of Sites and Compose apps, values, commands and settings.
import {
  type JsonObject,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  type MemberId,
  type Verifier,
  approvalDecision,
  execOps,
  exportSessionJwk,
  isTerminal,
  jwkThumbprint,
  newSessionKey,
  notAsked,
} from "@kitshn/core";
import { RELEASE_CHANGED } from "@kitshn/core/publish";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { ACTION_KINDS } from "../../kitshn/src/v3/recipe.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { addMemberEdge, putCard, putJob, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { UnconfirmedJobRequest } from "../src/v3/kernel/exec.ts";
import { currentProjection } from "../src/v3/kernel/external-projection.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { looksToEnd, openLooks } from "../src/v3/kernel/looks.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { type Holds, allOf, revokedJobs } from "../src/v3/kernel/passes.ts";
import { recipeByRepoId, saveRecipe } from "../src/v3/kernel/recipes.ts";
import { endRestart, oweRestart, restartOf } from "../src/v3/kernel/run-restarts.ts";
import { approvedFor } from "../src/v3/kernel/standing.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { SiteDO } from "../src/v3/site/do.ts";
import { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { accessToken } from "./access.ts";
import { manifestOf, sha256 } from "./site.ts";
import {
  type Answer,
  CALLERS,
  DAY,
  FILES,
  type Fixture,
  HOUR,
  RECIPE,
  REPO,
  TWO,
  approval,
  asks,
  both,
  byRun,
  changes,
  command,
  kept,
  machineOf,
  marksOf,
  once,
  opens,
  outcomes,
  run,
  scenario,
  send,
  settings,
} from "./two-approvals.ts";

const CHANGED = { ok: false, error: { code: "refused", message: RELEASE_CHANGED } };

// "Anyone who signs in" may open the Site, and a new upload starts a command on a machine.
const RUN = "~/bin/sort-files --all";

function withMachine(f: Fixture) {
  const data = { uploads: { enabled: true, create: "control" } };
  putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" }, data } }));
  putMember(f.sql, { kind: "leaf", id: "box", verifier: "place", externalId: "box", body: {} });
  putCard(f.sql, card("box", { roomId: "shed", capabilities: { place: { name: "studio" } } }));
  f.shareWith(KERNEL_SETS.signedIn.id);
}

const handler = (f: Fixture) =>
  f.op("owner", "subscriptions.create", {
    on: "site.uploaded",
    where: { subject: "site" },
    runOn: "box",
    handler: { kind: "command", run: RUN },
  });

const reads = async (f: Fixture, who: string) => {
  const { askId } = await opens(f);
  return (await f.view(who, askId!))!.effects.join("\n");
};

const url = (run: string) => "https://github.com/acme/shop/actions/runs/" + run;

type RunMode = (typeof execOps)["exec.run"]["output"]["Type"]["kind"];

/** Each kind of command and Action that somebody can ask for, with its call. A kind without an entry fails. */
const STARTS: Record<string, { op: string; input: object; card?: Record<string, JsonObject> }> = {
  "exec.run": { op: "exec.run", input: { cardId: "box", argv: run } },
  "command Action": {
    op: "action.run",
    input: { cardId: "tool", action: "x" },
    card: { actions: { x: command } },
  },
  "command Action in a service": {
    op: "action.run",
    input: { cardId: "tool", action: "x" },
    card: { workload: { driver: "compose" }, actions: { x: { ...command, service: "web" } } },
  },
  "command Action of a service card": {
    op: "action.run",
    input: { cardId: "tool", action: "x" },
    card: { workload: { driver: "service" }, actions: { x: command } },
  },
  "http Action": {
    op: "action.run",
    input: { cardId: "tool", action: "x" },
    card: {
      actions: { x: { kind: "http", title: "X", level: "control", url: "https://bell.example.org/" } },
    },
  },
};

const MODES: Record<RunMode, object> = { done: { wait: true }, started: { detach: true }, session: {} };

const starting = Object.entries(STARTS).flatMap(([kind, start]) =>
  Object.entries(MODES).flatMap(([mode, how]) =>
    // The Worker makes the call itself, and always waits for its end.
    kind === "http Action" && mode !== "done"
      ? []
      : (["two approvers", "one approver", "one approver, combined approvals off"] as const).map((who) => ({
          ...start,
          kind,
          mode,
          how,
          who,
        })),
  ),
);

scenario("both approvers read one request, and the deploy goes live once", async (f) => {
  const asked = await f.deploy();
  expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
  // The same call finds the same request.
  expect((await f.deploy()).askId).toBe(asked.askId);
  const status = async () => (await f.op("bot", "ask.read", { askId: asked.askId })).data;
  const decides = async () => approvalDecision(await status(), asked.askId!, "release.deploy");
  expect(await status()).toMatchObject({ state: "pending", nextAction: { kind: "wait" } });
  expect((await f.op("kim", "ask.read", { askId: asked.askId })).error?.code).toBe("not-found");
  await f.approve("owner", asked.askId);
  expect(await decides()).toBe("pending");
  // As on an ordinary request, the lines are for the approvers. The caller reads its own words.
  expect(await status()).toMatchObject({ text: expect.stringContaining("site"), effects: [] });
  expect((await f.op("jo", "ask.read", { askId: asked.askId })).data.effects.join()).toContain("about.html");
  expect((await f.deploy()).askId).toBe(asked.askId);
  const seen = await f.view("jo", asked.askId!);
  expect(seen).toMatchObject({ op: "release.deploy", state: "pending" });
  expect(seen!.effects.join("\n")).toContain("about.html");
  await f.approve("jo", asked.askId);
  expect(await decides()).toBe("retryExact");
  const started = await f.deploy();
  expect(await decides()).toBe("verify");
  expect(started).toMatchObject({ ok: true, data: { state: "staging" } });
  const { revision } = started.data;
  expect(f.requests()).toEqual(["consumed"]);
  // A lost reply: the same call goes on.
  expect((await f.deploy()).data.revision).toBe(revision);
  expect((await f.upload(revision)).every(({ ok }) => ok)).toBe(true);
  expect(await f.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
  expect(f.live()).toBe(revision);
  expect((await f.deploy()).data.revision).toBe(revision);
  expect(f.requests()).toEqual(["consumed"]);
  // Other files are another request.
  expect(await f.deploy({ "index.html": "two" })).toMatchObject({ ok: false, identityRequest: true });
});

// The table "What happens after an interruption" of #728, for a Site that kitshn hosts.
describe.each([
  ["one approval", [approval("owner")]],
  ["two approvals", TWO],
] as const)("a deploy on %s that stops", (_, requirements) => {
  const stops = (name: string, test: (f: Fixture) => Promise<void>) =>
    scenario(name, async (f) => {
      f.share(requirements);
      await test(f);
    });

  stops("before its approval shows the same request, for a day", async (f) => {
    const { askId } = await f.deploy();
    f.advance(DAY - 60_000);
    expect(await f.deploy()).toMatchObject({ ok: false, askId });
    f.advance(60_001);
    const again = await f.deploy();
    expect(again).toMatchObject(asks);
    expect(again.askId).not.toBe(askId);
  });

  stops("after its approval starts within that day, and then asks again", async (f) => {
    await f.approved();
    f.advance(DAY - 60_000);
    expect(await f.deploy()).toMatchObject({ ok: true });
    const two = { "index.html": "two" };
    const askId = await f.approved(two);
    f.advance(DAY + 1);
    const again = await f.deploy(two);
    expect(again).toMatchObject(asks);
    expect(again.askId).not.toBe(askId);
  });

  for (const requestId of ["run-1", undefined])
    stops(
      `starts once for two clients at the same moment, ${requestId ? "with" : "without"} a request ID`,
      async (f) => {
        await f.approved(FILES, requestId);
        const all = await Promise.all([1, 2, 3].map(() => f.deploy(FILES, requestId)));
        expect(new Set(all.map(({ data }) => data?.revision)).size).toBe(1);
        expect(f.rows()).toBe(1);
        expect((await f.deploy(FILES, requestId)).data.revision).toBe(all[0]!.data.revision);
      },
    );

  stops("during the upload sends only what is missing, for a day after its start", async (f) => {
    await f.approved();
    const { revision } = (await f.deploy()).data;
    await f.upload(revision, { "index.html": "one" });
    f.advance(DAY - 60_000);
    // The approval ended long ago. The start used it up.
    expect((await f.deploy()).data.revision).toBe(revision);
    const missing = await f.op("bot", "release.missing", { cardId: "site", revision });
    expect(missing.data).toMatchObject({ count: 1, files: [{ path: "about.html" }] });
    expect(await f.activate(revision)).toMatchObject({ ok: false });
    expect(f.live()).toBeNull();
    await f.upload(revision, { "about.html": "who" });
    f.advance(60_001);
    expect(await f.activate(revision)).toMatchObject(CHANGED);
    expect(await f.deploy()).toMatchObject(asks);
    expect(f.live()).toBeNull();
  });

  stops("and comes back with other files is refused, and a new request ID asks", async (f) => {
    await f.approved(FILES, "run-1");
    const { revision } = (await f.deploy(FILES, "run-1")).data;
    const other = { ...FILES, "index.html": "two" };
    expect(await f.deploy(other, "run-1")).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect((await f.upload(revision, other)).map(({ ok }) => ok)).toEqual([false, true]);
    expect(await f.activate(revision, other)).toMatchObject(CHANGED);
    expect(await f.deploy(other, "run-2")).toMatchObject(asks);
  });

  /** What happens, and whether the same call can ask again after it. */
  const meanwhile: Record<string, (f: Fixture) => Promise<unknown>> = {
    "the clean-up ended it": async (f) =>
      f.sql.exec("UPDATE site_releases SET plan=json_set(plan,'$.cancelled','ended'), files=NULL"),
    "another version went live": async (f) => {
      const { revision } = (await f.deploy({ "index.html": "owner" }, undefined, "owner")).data;
      await f.upload(revision, { "index.html": "owner" }, "owner");
      expect(await f.activate(revision, { "index.html": "owner" }, "owner")).toMatchObject({ ok: true });
    },
    "the Site moved to another Room": (f) => f.op("owner", "card.move", { cardId: "site", toRoomId: "shed" }),
    "the share was removed": async (f) => f.unshare(),
    "the share got an end": async (f) => f.share(requirements, { endsAt: Date.now() + HOUR }),
    "the share got another condition": async (f) =>
      f.share(requirements.map((row) => ({ ...row, self: false }))),
    "the share covers fewer operations": async (f) => f.share(requirements, { ops: ["release.*"] }),
    "another share took its place": async (f) => {
      f.unshare();
      f.shareAll([{ id: "other", targetId: "garden", requirements }]);
    },
    "an approver lost their access": async (f) => f.dropOwner(),
  };
  for (const [what, happens] of Object.entries(meanwhile))
    stops(`while ${what} never goes live`, async (f) => {
      await f.approved();
      const { revision } = (await f.deploy()).data;
      await f.upload(revision);
      await happens(f);
      const before = f.live();
      // Exactly this text makes `kitshn publish` start a new request.
      expect((await f.upload(revision, { "index.html": "one" }))[0]).toMatchObject({
        ok: false,
        error: { message: RELEASE_CHANGED },
      });
      expect(await f.activate(revision)).toMatchObject({ ok: false, error: { code: "refused" } });
      const again = await f.deploy();
      if (["the Site moved to another Room", "the share was removed"].includes(what))
        expect(again).toMatchObject({ ok: false, error: { code: "refused" } });
      else if (what !== "an approver lost their access") expect(again).toMatchObject(asks);
      else expect(again.ok).toBe(false);
      expect(f.live()).toBe(before);
    });

  const shares: Record<string, (f: Fixture) => unknown> = {
    "somebody else got a share": (f) => f.shareWith("kim"),
    "a share of somebody else ended": (f) => f.advance(HOUR),
    "it opened to everyone": (f) => f.shareWith("everyone", { level: "view" }),
    "an approver got another share": (f) => f.shareWith("owner", { level: "control", needsPasskey: true }),
  };
  for (const [what, happens] of Object.entries(shares))
    stops(`goes on after ${what}`, async (f) => {
      if (what === "a share of somebody else ended") f.shareWith("kim", { endsAt: Date.now() + HOUR });
      const { askId } = await f.deploy();
      if (requirements.length > 1) {
        // Also between the two answers, because the page says nothing about who can open the app.
        await f.approve("owner", askId);
        if (what !== "a share of somebody else ended") f.shareWith("kim", { id: "between" });
        expect((await f.deploy()).askId).toBe(askId);
        await f.approve("jo", askId);
      } else await f.approved();
      const { revision } = (await f.deploy()).data;
      await f.upload(revision, { "index.html": "one" });
      await happens(f);
      expect((await f.deploy()).data.revision).toBe(revision);
      await f.upload(revision, { "about.html": "who" });
      expect(await f.activate(revision)).toMatchObject({ ok: true });
      expect(f.live()).toBe(revision);
    });

  stops("on its route is not confirmed on another one", async (f) => {
    await f.approved();
    const { revision } = (await f.deploy()).data;
    await f.upload(revision);
    expect(await f.activate(revision)).toMatchObject({ ok: true });
    f.sql.exec("UPDATE site_releases SET state='routing', activated='another route' WHERE current=1");
    expect(await f.activate(revision)).toMatchObject(CHANGED);
  });

  stops("during a Pause goes on after it", async (f) => {
    await f.approved(FILES, "run-1");
    const { revision } = (await f.deploy(FILES, "run-1")).data;
    const state = async () =>
      (await f.op("bot", "release.inspect", { cardId: "site", requestId: "run-1" })).data[0]?.state;
    expect(await state()).toBe("staging");
    await f.upload(revision);
    f.pause(true);
    expect(await f.activate(revision)).toMatchObject({ ok: false, error: { code: "paused" } });
    f.pause(false);
    expect(await f.activate(revision)).toMatchObject({ ok: true });
    // An approver no longer matters once it is live.
    f.dropOwner();
    expect(f.live()).toBe(revision);
    // The caller still needs a share that covers a deploy to read about it.
    f.unshare();
    const inspected = await f.op("bot", "release.inspect", { cardId: "site", requestId: "run-1" });
    expect(inspected.data).toEqual([]);
    for (const answer of [await f.deploy(FILES, "run-1"), await f.activate(revision)])
      expect(answer).toMatchObject(CHANGED);
  });
});

scenario("a call that cannot verify says so, and nobody is asked", async (f) => {
  const verify = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 } as const;
  f.share([...TWO, verify], { who: "kim" });
  expect(await f.deploy(FILES, undefined, "kim")).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringContaining("this call can't do that") },
  });
  expect(f.requests()).toEqual([]);
});

scenario("without a share, a Card that exists and one that does not read the same", async (f) => {
  const call = async (cardId: string, more: object = {}) =>
    f.op("kim", "release.deploy", { cardId, manifest: await manifestOf(FILES, { hostnames: [], ...more }) });
  const unknown = await call("nothing");
  expect(unknown).toMatchObject({ error: { message: RELEASE_CHANGED } });
  for (const more of [{}, { runsOn: ["studio"] }, { spa: true }])
    expect(await call("site", more)).toEqual(unknown);
});

scenario("a release from before the update uses its approval up when it goes live", async (f) => {
  f.share([approval("owner")]);
  const askId = await f.approved();
  const { spec } = f.sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id=?", askId).one();
  const { revision } = (await f.deploy()).data;
  // Its request ended while the files arrived.
  f.sql.exec("UPDATE asks SET expires_at=1, spec=? WHERE id=?", spec, askId);
  await f.upload(revision);
  expect(await f.activate(revision)).toMatchObject({ ok: true });
  expect(f.sql.exec("SELECT json_extract(spec,'$.usedAt') AS at FROM asks").one()["at"]).not.toBeNull();
});

scenario("a release outlives its request, and never goes live without it", async (f) => {
  await f.approved(FILES, "run-1");
  const { revision } = (await f.deploy(FILES, "run-1")).data;
  await f.upload(revision);
  f.sql.exec("DELETE FROM request_parents");
  expect(await f.op("bot", "release.inspect", { cardId: "site", requestId: "run-1" })).toMatchObject({
    ok: true,
  });
  expect(await f.activate(revision)).toMatchObject(CHANGED);
});

scenario("the lines name only what everybody who can answer may see", async (f) => {
  withMachine(f);
  expect(await handler(f)).toMatchObject({ ok: true });
  // The caller may see the machine and its command. jo may not.
  for (const cardId of ["box", "site"])
    f.shareWith("bot", { id: "bot-" + cardId, targetId: cardId, level: "control", ops: ["exec.run"] });
  for (const who of ["owner", "jo"]) {
    const text = await reads(f, who);
    expect(text).toContain("can start");
    expect(text).not.toContain(RUN);
  }
  f.share([approval("owner"), approval("kim")]);
  f.shareWith("kim", { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control" });
  expect(await reads(f, "owner")).toContain(RUN);
});

scenario("a request ends when its lines say something else, before anybody answers in vain", async (f) => {
  withMachine(f);
  const { askId } = await opens(f);
  expect(await handler(f)).toMatchObject({ ok: true });
  expect(await f.view("jo", askId!)).toBeUndefined();
  expect(f.requests()).toEqual(["stale"]);
  const again = await opens(f);
  expect(again).toMatchObject(asks);
  expect(again.askId).not.toBe(askId);
});

byRun("the last of two approvals starts the workflow run again, and that attempt deploys once", async (f) => {
  const asked = await f.run("1");
  expect(asked).toMatchObject(asks);
  const { askId } = asked;
  await f.approve("owner", askId);
  await f.settle();
  expect(f.github.started).toEqual([]);
  await f.approve("jo", askId);
  expect(await f.view("owner", askId!)).toMatchObject({ state: "ready", run: { url: url("1") } });
  await f.settle();
  expect(f.github.started).toEqual(["1"]);
  expect(await f.view("jo", askId!)).toMatchObject({ run: { state: "started", why: null, url: url("1") } });
  // The second attempt is the same request.
  const started = await f.run("1");
  expect(started).toMatchObject({ ok: true, data: { state: "staging" } });
  expect(await f.view("jo", askId!)).not.toHaveProperty("run");
  await f.settle();
  expect(f.github.started).toEqual(["1"]);
  expect((await f.run("1")).data.revision).toBe(started.data.revision);
});

byRun("the run starts at once, without an alarm", async (f) => {
  const { askId } = await f.run("1");
  await both(f, askId);
  await expect.poll(() => f.github.started).toEqual(["1"]);
});

byRun("a run that still goes on starts again as soon as it ended", async (f) => {
  f.github.running.add("1");
  const { askId } = await f.run("1");
  await both(f, askId);
  await f.settle();
  expect(f.github.started).toEqual([]);
  expect(await f.view("jo", askId!)).toMatchObject({ run: { state: "waits" } });
  f.github.running.clear();
  f.advance(60_000);
  await f.settle();
  expect(f.github.started).toEqual(["1"]);
});

byRun("a newer run ends the older request, also one that everybody approved", async (f) => {
  f.github.running.add("9");
  const old = await f.run("9");
  await both(f, old.askId);
  const next = await f.run("10", { "index.html": "two" });
  expect(next).toMatchObject(asks);
  expect(f.requests()).toEqual(expect.arrayContaining([null, "stale"]));
  // The older run cannot take the place back, and nothing starts it.
  f.github.running.clear();
  f.advance(60_000);
  await f.settle();
  expect(f.github.started).toEqual([]);
  expect(await f.run("9")).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringContaining("a newer run of this repository") },
  });
  expect((await f.run("10", { "index.html": "two" })).askId).toBe(next.askId);
});

scenario("another deploy of the same agent ends its older request", async (f) => {
  await f.deploy();
  await f.deploy({ "index.html": "two" });
  expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
});

scenario("a person who only asks does not read the lines for the approvers", async (f) => {
  f.share(TWO, { who: "kim" });
  const asked = await f.deploy(FILES, undefined, "kim");
  expect(await f.view("kim", asked.askId!)).toMatchObject({ effects: [], decision: { lines: [] } });
  expect((await f.view("jo", asked.askId!))!.effects.join()).toContain("about.html");
});

scenario("a live release goes on when its caller got an ordinary share instead", async (f) => {
  f.shareWith("bot", { level: "view" });
  await f.approved(FILES, "run-1");
  const { revision } = (await f.deploy(FILES, "run-1")).data;
  await f.upload(revision);
  expect(await f.activate(revision)).toMatchObject({ ok: true });
  f.unshare();
  f.shareWith("bot", { level: "control" });
  for (const answer of [await f.deploy(FILES, "run-1"), await f.activate(revision)])
    expect(answer).toMatchObject({ ok: true, data: { revision, state: "confirmed" } });
});

scenario("a passkey setting that changed during the upload stops the last step", async (f) => {
  f.shareWith("jo", { level: "control", needsPasskey: true });
  await f.approved();
  const { revision } = (await f.deploy()).data;
  await f.upload(revision);
  // With a passkey, jo can still approve it.
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  expect((await f.deploy()).data.revision).toBe(revision);
  f.flags.passkeys = false;
  expect(await f.activate(revision)).toMatchObject(CHANGED);
  expect(f.live()).toBeNull();
});

scenario("a share that adds a warning to the page asks again, until the deploy starts", async (f) => {
  f.shareWith("jo", { targetId: "zone-example_com" });
  f.shareAll([
    { id: "zone", targetId: "zone-example_com", targetKind: "card", level: "use", requirements: TWO },
  ]);
  const site = f.releaseOf("site", { hostnames: ["site.example.com"] });
  const { askId } = await site.deploy();
  await f.approve("owner", askId);
  f.shareWith("everyone", { level: "view" });
  const next = await site.deploy();
  expect(next).toMatchObject(asks);
  expect(next.askId).not.toBe(askId);
  expect((await f.view("jo", next.askId!))!.effects.join("\n")).toContain("internet");
});

scenario("a deploy goes on when more people of a group could approve it now", async (f) => {
  putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
  for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
  f.share([approval("owner"), approval("team")]);
  await f.approved();
  const { revision } = (await f.deploy()).data;
  await f.upload(revision);
  f.shareWith("kim", { level: "control" });
  expect(await f.activate(revision)).toMatchObject({ ok: true });
});

scenario("a request to several people quotes a name with a space once", async (f) => {
  f.sql.exec("UPDATE cards SET name='Trip planner' WHERE id='site'");
  f.sql.exec("UPDATE rooms SET name='Old shed' WHERE id='shed'");
  f.grant("shed", "jo");
  f.shareAll([{ id: "shed", targetId: "shed", requirements: TWO }]);
  const { askId } = await f.op("bot", "card.move", { cardId: "site", toRoomId: "shed" });
  const { effects } = (await f.view("jo", askId!))!;
  expect(effects.join("\n")).toContain('"Trip planner"');
  expect(effects.join("\n")).toContain('"Old shed"');
  expect(effects.filter((text) => text.includes("\\"))).toEqual([]);
});

describe("a page under a share that needs two approvals", () => {
  const page = async (f: Fixture, requestId: string, files: Record<string, string> = FILES) => {
    const manifest = await manifestOf(files, { key: "site", hostnames: [] });
    return {
      deploy: (more: object = {}) =>
        f.op("bot", "release.deploy", { cardId: "site", requestId, manifest: { ...manifest, ...more } }),
      activate: (revision: string) => f.op("bot", "release.activate", { cardId: "site", revision, manifest }),
    };
  };
  const says = async (f: Fixture, askId?: string) =>
    (await f.view("jo", askId!))!.effects.filter((text) => !text.startsWith("Checksum"));

  scenario("asks in the words of a page: what, where, and who can open it", async (f) => {
    f.sql.exec("UPDATE cards SET name='Trip planner' WHERE id='site'");
    const { deploy } = await page(f, "one");
    const { askId } = await deploy();
    const start = ['New files for the page "Trip planner" in Garden.', "The page has no address."];
    expect(await f.view("jo", askId!)).toMatchObject({
      text: 'publish the page "Trip planner" with no address',
      decision: { headline: start[0], access: "none" },
    });
    expect(await says(f, askId)).toEqual([
      ...start,
      "Who can open it: jo, owner.",
      "Publishes 2 files.",
      "Files: about.html, index.html",
    ]);
  });

  scenario("asks again when somebody else can open it, but not once it started", async (f) => {
    const { deploy, activate } = await page(f, "one");
    const { askId } = await deploy();
    await f.approve("owner", askId);
    f.shareWith("kim");
    expect(await f.view("owner", askId!)).toMatchObject({ state: "stale" });
    const next = await deploy();
    expect(next).toMatchObject(asks);
    expect(await says(f, next.askId)).toContain("Who can open it: jo, kim, owner.");
    await both(f, next.askId);
    const { revision } = (await deploy()).data;
    await f.upload(revision);
    f.shareWith("everyone", { level: "view" });
    expect(await activate(revision)).toMatchObject({ ok: true });
    expect(await deploy()).toMatchObject({ data: { page: { version: 1 } } });
    const two = await page(f, "two", { "index.html": "two" });
    const lines = await says(f, (await two.deploy()).askId);
    expect(lines).toContain("Anyone on the internet can open it.");
    expect(lines).toContain("New since the live version was approved: Everyone.");
  });

  scenario("keeps its addresses, so new files cannot bring another one", async (f) => {
    const capabilities = { workload: { driver: "site", hostnames: ["site.example.com"] } };
    putCard(f.sql, card("site", { roomId: "garden", capabilities }));
    f.shareAll([{ id: "zone", targetId: "zone-example_com", targetKind: "card", requirements: TWO }]);
    f.shareWith("jo", { targetId: "zone-example_com" });
    const { deploy } = await page(f, "one");
    const { askId } = await deploy({ hostnames: undefined });
    expect(await says(f, askId)).toContain("Address: https://site.example.com");
    for (const hostnames of [["other.example.com"], []])
      expect((await deploy({ hostnames })).error?.message).toContain("New files keep the addresses");
    expect(f.requests()).toHaveLength(1);
  });
});

scenario("a person deploys with their own login: ask, wait, start, upload, live", async (f) => {
  f.share(TWO, { who: "kim" });
  const manifest = await manifestOf(FILES, { hostnames: [] });
  const deploy = (parent?: string) =>
    f.own("kim", "release.deploy", { cardId: "site", manifest }, parent ? { parent } : {});
  const asked = await deploy();
  expect(asked).toMatchObject({ status: 202, identityRequest: true, askId: expect.any(String) });
  for (const who of ["owner", "jo"]) await f.approve(who, asked.askId);
  const started = await deploy(asked.askId);
  expect(started).toMatchObject({ status: 200, ok: true, data: { state: "staging" } });
  const ref = { cardId: "site", revision: started.data.revision };
  for (const [path, body] of Object.entries(FILES))
    expect(await f.own("kim", "release.upload", { ...ref, path }, { body })).toMatchObject({
      status: 200,
      ok: true,
    });
  expect(await f.own("kim", "release.activate", { ...ref, manifest })).toMatchObject({
    ok: true,
    data: { state: "confirmed" },
  });
  expect(f.live()).toBe(ref.revision);
  expect(f.requests()).toEqual(["consumed"]);
});

scenario(
  "a login of a person sends no file to an operation that takes none, and no parent to another one",
  async (f) => {
    f.shareWith("kim", { targetKind: "room", targetId: "garden", level: "control" });
    const rename = { roomId: "garden", name: "Orchard" };
    expect((await f.own("kim", "room.rename", rename, { body: "file" })).status).toBe(400);
    expect(
      (await f.own("kim", "card.move", { cardId: "site", toRoomId: "shed" }, { parent: crypto.randomUUID() }))
        .status,
    ).toBe(403);
  },
);

describe.each([
  ["no approval", []],
  ["one approval", [approval("owner")]],
  ["two approvals", TWO],
] as const)("a restart before the machine opens the files of a Site that needs %s", (_, requirements) => {
  scenario("lets the machine open them", async (f) => {
    f.share(requirements);
    const hostnames = ["site.example.com"];
    const capabilities = { workload: { driver: "site", hostnames } };
    putCard(f.sql, card("site", { roomId: "garden", placeId: "box", capabilities }));
    const site = f.releaseOf("site", { hostnames });
    const asked = await site.deploy();
    if (asked.identityRequest) await both(f, asked.askId);
    else if (asked.askId)
      await f.op("owner", "ask.answer", {
        askId: asked.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      });
    const { revision } = (asked.ok ? asked : await site.deploy()).data;
    const { data } = await site.bundle(revision);
    f.restart();
    expect(await f.opens(data)).toMatchObject({ ok: true });
  });
});

describe.each([
  ["one approval", [approval("owner")]],
  ["two approvals", TWO],
] as const)("a Site on a machine under a share that needs %s", (_, requirements) => {
  const agree = async (f: Fixture, asked: Answer) => {
    if (asked.identityRequest) return both(f, asked.askId);
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
  };
  const onMachine = (f: Fixture) => {
    f.share(requirements);
    const capabilities = { workload: { driver: "site", hostnames: ["site.example.com"] } };
    putCard(f.sql, card("site", { roomId: "garden", placeId: "box", capabilities }));
    return f.releaseOf("site", { hostnames: ["site.example.com"] });
  };

  scenario("asks both once, and the machine switches once", async (f) => {
    const site = onMachine(f);
    const asked = await site.deploy();
    expect(asked).toMatchObject(asks);
    await agree(f, asked);
    const { revision } = (await site.deploy()).data;
    const first = (await site.bundle(revision)).data;
    const second = (await site.bundle(revision)).data;
    expect(await f.opens(first)).toMatchObject({ ok: false });
    expect(await f.opens(second)).toMatchObject({ ok: true });
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    expect(f.sites.calls.filter((name) => name === "site.activate_release")).toHaveLength(1);
    expect(f.live()).toBe(revision);
    expect((await site.deploy()).data.revision).toBe(revision);
  });

  for (const [name, change] of [
    ["the share goes", (f: Fixture) => f.unshare()],
    ["an approver leaves", (f: Fixture) => f.dropOwner()],
    ["kitshn pauses", (f: Fixture) => f.pause(true)],
    ["somebody cancels it", (f: Fixture) => f.sql.exec("DELETE FROM site_releases")],
  ] as const)
    scenario(`gives its machine nothing after ${name}`, async (f) => {
      const site = onMachine(f);
      await agree(f, await site.deploy());
      const { revision } = (await site.deploy()).data;
      const { data } = await site.bundle(revision);
      change(f);
      expect(await f.opens(data)).toMatchObject({ ok: false });
      expect((await site.activate(revision)).ok).toBe(false);
      expect(f.sites.calls).not.toContain("site.activate_release");
    });

  scenario("asks again after a rollback on the machine", async (f) => {
    const site = onMachine(f);
    const asked = await site.deploy();
    await agree(f, asked);
    f.sites.current = "20261224100000-abc1234-1a2b";
    const again = await site.deploy();
    expect(again).toMatchObject(asks);
    expect(again.askId).not.toBe(asked.askId);
  });
});

scenario("asks again when another computer is the machine of the deployer's own Site", async (f) => {
  const box = (key: string) =>
    putCard(
      f.sql,
      card("box", { roomId: "shed", capabilities: { place: { name: "box", machine: { key } } } }),
    );
  box("key-1");
  const workload = { driver: "site", hostnames: ["old.example.com"] };
  putCard(f.sql, card("msite", { roomId: "garden", placeId: "box", capabilities: { workload } }));
  f.grant("garden", "bot");
  f.shareWith("jo", { targetId: "zone-example_com" });
  f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
  const site = f.releaseOf("msite", { hostnames: ["new.example.com"] });
  const asked = await site.deploy();
  await both(f, asked.askId);
  box("key-2");
  expect((await site.deploy()).ok).toBe(false);
  expect(f.rows()).toBe(0);
});

describe("an app that turns into a Site under a share that needs two approvals", () => {
  const hostnames = ["api.example.com"];
  const mover = (f: Fixture) => {
    const capabilities = { workload: { driver: "cf-worker", script: "api", hostnames } };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities }));
    return f.releaseOf("api", { move: true, hostnames });
  };

  scenario("names what goes for good, and removes it once the Site answers", async (f) => {
    const input = { cardId: "api", key: "app", hostnames: [], driver: "site" };
    expect(await f.op("bot", "deploy.ensure_card", input)).toMatchObject({
      ok: true,
      data: { created: false },
    });
    const site = mover(f);
    const asked = await site.deploy();
    expect(asked).toMatchObject(asks);
    const seen = (await f.view("jo", asked.askId!))!;
    expect(seen.effects.join("\n")).toMatch(/cf-worker → site on kitshn itself.*\nRetire Worker script api/);
    expect(seen.effects).toContain("Permanently delete any Durable Object data of the Worker");
    await both(f, asked.askId);
    const { revision } = (await site.deploy()).data;
    await site.upload(revision);
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    expect(f.workers.scripts.has("api")).toBe(true);
    // The app is another one now than its approvals saw, and the clean-up still goes on.
    site.route();
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect(f.workers.scripts.has("api")).toBe(false);
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("ends a Compose app the same way, and keeps its volumes", async (f) => {
    const deploy = { activeRelease: "20261224100000-1a2b", retainedReleases: [], strategy: "recreate" };
    const capabilities = { workload: { driver: "compose", hostnames: ["app.example.com"], deploy } };
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities }));
    const site = f.releaseOf("app", { move: true, hostnames: ["app.example.com"] });
    const asked = await site.deploy();
    expect(asked).toMatchObject(asks);
    const { effects } = (await f.view("jo", asked.askId!))!;
    expect(effects.join("\n")).toMatch(/compose → site on kitshn itself.*\nRetire Compose/);
    expect(effects).toContain("Keep the volumes.");
    await both(f, asked.askId);
    const { revision } = (await site.deploy()).data;
    await site.upload(revision);
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    expect(f.sites.calls).not.toContain("compose.retire_release");
    site.route();
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect(f.sites.calls.filter((name) => name === "compose.retire_release")).toHaveLength(1);
  });

  scenario("asks again when the app from before is another one", async (f) => {
    const site = mover(f);
    const asked = await site.deploy();
    await both(f, asked.askId);
    f.workers.live("api", "somebody-else");
    const again = await site.deploy();
    expect(again).toMatchObject(asks);
    expect(again.askId).not.toBe(asked.askId);
  });

  scenario("removes the Worker with the approvals of the move, also after a newer version", async (f) => {
    const site = mover(f);
    await both(f, (await site.deploy()).askId);
    const { revision } = (await site.deploy()).data;
    await site.upload(revision);
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    const next = f.releaseOf("api", { hostnames }, { "index.html": "new" });
    const asked = await next.deploy();
    // People read only what is new. They approved the removal before.
    expect((await f.view("jo", asked.askId!))!.effects.join("\n")).not.toContain("Retire");
    await both(f, asked.askId);
    const { revision: second } = (await next.deploy()).data;
    await next.upload(second);
    expect(await next.activate(second)).toMatchObject({ ok: true, data: { state: "routing" } });
    expect(f.workers.scripts.has("api")).toBe(true);
    next.route();
    expect(await next.activate(second)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect(f.workers.scripts.has("api")).toBe(false);
  });

  scenario("asks both when the deployer holds the Card itself, and only the Room asks", async (f) => {
    f.shareWith("bot", { targetId: "api", level: "control" });
    const site = mover(f);
    const asked = await site.deploy();
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
    await both(f, asked.askId);
    const { revision } = (await site.deploy()).data;
    await site.upload(revision);
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    site.route();
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect(f.workers.scripts.has("api")).toBe(false);
  });

  scenario("asks both for a new address in a zone that only their share covers", async (f) => {
    f.shareWith("bot", { level: "control" });
    f.shareWith("jo", { targetId: "zone-example_com" });
    f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
    const site = f.releaseOf("site", { hostnames: ["site.example.com"] });
    const asked = await site.deploy();
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
    await both(f, asked.askId);
    expect(await site.deploy()).toMatchObject({ ok: true, data: { revision: expect.any(String) } });
  });

  scenario(
    "asks both for the zone of a Site on a machine, also when its Card asks one of them",
    async (f) => {
      f.shareWith("bot", { level: "control", asks: "owner" });
      f.shareWith("jo", { targetId: "zone-example_com" });
      f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
      const capabilities = { workload: { driver: "site", hostnames: ["old.example.com"] } };
      putCard(f.sql, card("site", { roomId: "garden", placeId: "box", capabilities }));
      const site = f.releaseOf("site", { hostnames: ["site.example.com"] });
      const asked = await site.deploy();
      expect(asked).toMatchObject({ ...asks, identityRequest: true });
      await both(f, asked.askId);
      expect(await site.deploy()).toMatchObject({ ok: true, data: { revision: expect.any(String) } });
    },
  );

  scenario("asks nobody for a part of it", async (f) => {
    f.share(TWO, { who: "kim", ops: ["release.deploy"] });
    // One yes covers the removal of the Worker, but no request can hold a verification now.
    f.shareWith("kim", {
      targetId: "api",
      level: "control",
      ops: ["cf-app.teardown"],
      needsPasskey: true,
      asks: "owner",
    });
    f.flags.passkeys = false;
    mover(f);
    const manifest = await manifestOf(FILES, { hostnames, move: true });
    const at = Math.floor(Date.now() / 1000);
    const step = {
      "cf-access-jwt-assertion": await accessToken(
        "step",
        { email: "kim@example.com" },
        { issuedAt: at, expiresAt: at + 300 },
      ),
    };
    const answer = await f.post(
      "kim",
      "/op/passkey/release.deploy",
      JSON.stringify({ cardId: "api", manifest }),
      step,
    );
    const refused = await answer.json<Answer>();
    expect(refused.error?.message).toContain("needs control on card:api");
    expect(f.sql.exec("SELECT id FROM asks").toArray()).toEqual([]);
    expect(f.requests()).toEqual([]);
  });

  scenario("needs the Room too, and says so", async (f) => {
    f.share(TWO, { targetKind: "card", targetId: "api" });
    const refused = await mover(f).deploy();
    expect(refused.error?.message).toContain("needs control on room:garden");
    expect(refused.error?.message).not.toContain("card:api");
    expect(f.requests()).toEqual([]);
  });
});

describe("a Compose app under a share that needs two approvals", () => {
  const deploy = { releaseTag: "r-2", previousReleaseTag: null, commit: null, imageDigest: null };
  const live = {
    kind: "exit",
    code: 0,
    signal: null,
    deploy: { ...deploy, strategy: "recreate", slot: null, retainedReleases: ["r-2"] },
  };

  scenario("asks both once, goes on after a failed build, and goes live once", async (f) => {
    const asked = await f.deployApp();
    expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
    expect((await f.view("jo", asked.askId!))!.effects).toContain("Variables: TOKEN");
    await f.approve("owner", asked.askId);
    expect((await f.deployApp()).askId).toBe(asked.askId);
    await f.approve("jo", asked.askId);

    const first = (await f.deployApp()).data;
    expect(await f.opens(first)).toMatchObject({ ok: true });
    f.report(first.jobId, { kind: "start" });
    expect((await f.deployApp()).data).toMatchObject({ running: { jobId: first.jobId } });
    expect((await f.deployApp("b")).data).toEqual({ running: { since: expect.any(Number) } });
    f.report(first.jobId, { kind: "exit", code: 1, signal: null });
    expect(outcomes(f)).toEqual(["committed"]);

    const second = (await f.deployApp()).data;
    expect(second.jobId).not.toBe(first.jobId);
    expect(await f.opens(second)).toMatchObject({ ok: true });
    f.report(second.jobId, { kind: "start" });
    f.report(second.jobId, live);
    expect(outcomes(f)).toEqual(["confirmed"]);
    expect(f.requests()).toEqual(["consumed"]);
    // The approvals are used up, so the same deploy asks again.
    expect(await f.deployApp()).toMatchObject({ ok: false, identityRequest: true });
  });

  describe("with Actions that run by themselves", () => {
    const DAY = 24 * HOUR;
    const backup = {
      title: "Backup",
      level: "control",
      run: ["restic", "backup"],
      schedule: "0 3 * * *",
    };
    /** The share also reaches the machine. */
    const ready = (f: Fixture) => {
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.restart();
      f.changed();
      return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
    };
    const lands = async (f: Fixture, data: { pass: string; jobId: string }) => {
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      f.report(data.jobId, live);
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const send = (f: Fixture, actions: object, digest = "a") => f.deployApp(digest, {}, { actions });
    const deployed = async (f: Fixture, actions: object, digest?: string) => {
      const { askId } = await send(f, actions, digest);
      await both(f, askId);
      const done = await send(f, actions, digest);
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
      await lands(f, done.data);
      return askId!;
    };
    const night = async (f: Fixture) => {
      f.advance(DAY);
      await f.ticks();
    };
    const approvalOf = async (f: Fixture, name = "backup") => {
      const { data } = await f.op("owner", "actions.schedules", { cardId: "app" });
      return data.schedules.find((each: { actionName: string }) => each.actionName === name)?.approval;
    };

    describe("second look at #1007", () => {
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      const onCard = (f: Fixture) =>
        loadGraph(f.sql).cards.get("app" as never)!.capabilities["actions"]?.config;
      const set = (f: Fixture, actions: object) =>
        f.op("owner", "actions.configure", { cardId: "app", actions });
      scenario("the next try leaves what the owner changed since the first", async (f) => {
        ready(f);
        await set(f, { backup, clean });
        const next = { backup, clean: { ...clean, run: ["prune", "all"] } };
        await both(f, (await send(f, next)).askId);
        const { data } = await send(f, next);
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        f.report(data.jobId, { kind: "exit", code: 1, signal: null });
        await set(f, { clean: { ...clean, run: ["safe"] } });
        const again = await send(f, next);
        if (!again.ok) return;
        await lands(f, again.data);
        expect(onCard(f)).not.toHaveProperty("backup");
        expect(onCard(f)).toMatchObject({ clean: { run: ["safe"], grantedBy: "owner" } });
      });
      scenario("a deploy that an older kitshn started still changes the Actions", async (f) => {
        ready(f);
        f.flags.enabled = false;
        f.unshare();
        f.grant("garden", "bot", { id: "outright" });
        f.changed();
        await lands(f, (await send(f, { backup })).data);
        const { data } = await send(f, { backup: { ...backup, run: ["new"] } }, "b");
        f.sql.exec("UPDATE deploy_starts SET upload=json_remove(upload,'$.before')");
        await lands(f, data);
        expect(onCard(f)).toMatchObject({ backup: { run: ["new"] } });
      });
    });

    describe("and functions that events start", () => {
      const A = "a".repeat(40);
      const B = "b".repeat(40);
      const fn = (name: string, revision = A, more: object = {}) => ({
        on: "site.submitted",
        where: { subject: "form" },
        runOn: "studio",
        handler: { kind: "recipe", repo: "app", export: name, revision },
        recipe: { source: "acme/shop", name },
        ...more,
      });
      const prepared = (f: Fixture) => {
        ready(f);
        machineOf(f);
        vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
        const site = { workload: { driver: "site" } };
        putCard(f.sql, card("form", { roomId: "garden", capabilities: site as never }));
        const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
        const workload = { driver: "compose", hostname: "app.example.com" };
        const app = { roomId: "garden", placeId: "box", capabilities: { workload, repo } };
        putCard(f.sql, card("app", app as never));
        f.restart();
        f.changed();
      };
      const send = (f: Fixture, specs: readonly object[], actions: object = {}, digest = "a") =>
        f.deployApp(digest, {}, { actions, subscriptions: { source: "acme/shop", specs } });
      const deployed = async (f: Fixture, specs: readonly object[], actions: object = {}, digest = "a") => {
        const asked = await send(f, specs, actions, digest);
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        await both(f, asked.askId);
        const done = await send(f, specs, actions, digest);
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
        return { request: asked.askId!, data: done.data };
      };
      const all = async (f: Fixture) => (await f.op("bot", "subscriptions.list", {})).data.subscriptions;
      const seen = async (f: Fixture) =>
        Object.fromEntries(
          (await all(f)).map(({ spec, approval }: any) => [
            spec.recipe.name,
            [spec.handler.revision?.slice(0, 1), approval?.request, approval?.ended?.why ?? null],
          ]),
        );
      /** What `kitshn deploy` does afterwards. */
      const compares = async (f: Fixture, specs: readonly object[]) =>
        f.op("bot", "subscriptions.replace", {
          source: "acme/shop",
          expected: (await all(f)).map(({ id, version }: any) => ({ id, version })),
          keep: [],
          specs,
        });

      scenario("one request covers the app, its Actions and its functions", async (f) => {
        prepared(f);
        const specs = [fn("welcome"), fn("tidy", A, { on: "place.wake", where: { subject: "box" } })];
        const { request, data } = await deployed(f, specs, { backup });
        const { lines } = (await f.view("jo", request))!.decision!;
        const texts = lines.map(({ text }) => text);
        expect(texts).toContain(
          "Function welcome · Runs when somebody adds a row to form, as bot, however often that is.",
        );
        for (const name of ["welcome", "tidy"])
          expect(texts.join()).toContain(`Function ${name} · Runs directly on box, not in a container.`);
        expect(texts).toContain("Function welcome · Comes from the recipe of app, commit aaaaaaa.");
        expect(texts.join()).toContain("Action backup · Runs by itself");
        expect(texts).toContain(
          "All 3 can do everything on box, and bot could copy its key. That works until an owner connects box again.",
        );
        // Nothing changes before the app is live.
        expect(await all(f)).toEqual([]);
        await lands(f, data);
        expect(await seen(f)).toEqual({ welcome: ["a", request, null], tidy: ["a", request, null] });
        expect(await approvalOf(f)).toMatchObject({ request, ended: null });
        expect(await compares(f, specs)).toMatchObject({ ok: true, data: { changed: 0 } });
        expect(f.requests()).toEqual(["consumed"]);
        f.hears({ id: "w1", type: "place.wake", subject: "box", data: { placeId: "box" } });
        const claimed = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
          pinnedRecipes: true,
        });
        expect(claimed.data.delivery).toMatchObject({ handler: { revision: A } });
      });

      scenario("each of a deploy ends for itself, and what stays goes on running", async (f) => {
        prepared(f);
        putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
        putCard(f.sql, card("vault", { roomId: "attic" }));
        await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
        f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO }]);
        f.grant("attic", "jo");
        f.changed();
        const specs = [
          fn("welcome", A, { on: "place.wake", where: { subject: "box" } }),
          fn("tidy", A, { on: "place.wake", where: { subject: "box" }, secrets: ["vault"] }),
        ];
        const { request, data } = await deployed(f, specs, { backup });
        const said = (await f.view("jo", request))!.decision!.lines.map(({ text }) => text);
        expect(said).toContain(
          "Each of them ends for itself, and the others go on. Only a Pause ends them all.",
        );
        await lands(f, data);
        f.sql.exec("DELETE FROM wires WHERE id='keys'");
        // A run that goes on for one of them does not stop because of the other one.
        const on = (part: string | undefined) => f.sessionHolds({ request, part }, Date.now());
        expect([on("backup"), on(undefined)]).toEqual([true, false]);
        // Before kitshn wrote anything down.
        f.hears({ id: "w1", type: "place.wake", subject: "box", data: { placeId: "box" } });
        const claim = () =>
          f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", { pinnedRecipes: true });
        const { delivery } = (await claim()).data;
        expect(delivery).toMatchObject({ handler: { export: "welcome" } });
        const lease = { deliveryId: delivery.id, attempt: delivery.attempt };
        expect(
          (await f.as({ verifier: "place", externalId: "box" }, "deliveries.credentials", lease)).error
            ?.message ?? "",
        ).not.toContain("approvals");
        expect((await claim()).data.delivery).toBeNull();
        f.changed();
        expect(await seen(f)).toEqual({ welcome: ["a", request, null], tidy: ["a", request, "share"] });
        expect(await approvalOf(f)).toMatchObject({ request, ended: null });
        // It never comes back by itself.
        f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO }]);
        f.changed();
        expect((await seen(f))["tidy"]).toEqual(["a", request, "share"]);
        f.unshare();
        f.changed();
        expect((await seen(f))["welcome"]).toEqual(["a", request, "share"]);
        expect(await approvalOf(f)).toMatchObject({ request, ended: { why: "share" } });
      });

      scenario("the page names only the machines where a function can run", async (f) => {
        prepared(f);
        putMember(f.sql, {
          kind: "set",
          id: "builders",
          source: "manual",
          body: { name: "Builders" },
        } as never);
        const key = { kind: "public", publicKey: "x", fingerprint: "y" };
        const place = { machine: { clientId: "den.access", key } } as JsonObject;
        putCard(f.sql, card("den", { roomId: "shed", capabilities: { place } }));
        putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
        for (const machine of ["studio", "den"]) addMemberEdge(f.sql, "builders", machine);
        f.grant("shed", "bot", { id: "bot-shed" });
        f.changed();
        const asked = await send(f, [fn("welcome", A, { runOn: "builders" })]);
        const said = (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text).join("\n");
        expect(said).toContain("Function welcome · Runs directly on den, not in a container.");
        expect(said).not.toContain("box or den");
        expect(said).not.toContain("den or box");
      });

      scenario("End on an Action after the last approval makes the deploy ask again", async (f) => {
        prepared(f);
        const first = await deployed(f, [], { backup });
        await lands(f, first.data);
        const next = { backup: { ...backup, run: ["new"] } };
        const asked = await send(f, [], next, "b");
        await both(f, asked.askId);
        const end = { cardId: "app", request: first.request, action: "backup" };
        expect(await f.op("jo", "card.look_end", end)).toMatchObject({ ok: true });
        const again = await send(f, [], next, "b");
        expect(again).toMatchObject(asks);
        expect(again.askId).not.toBe(asked.askId);
        const said = (await f.view("jo", again.askId!))!.decision!.lines.map(({ text }) => text);
        expect(said).toContain("The approvals of the Action backup ended, and it starts again.");
      });

      scenario('a machine that joined a label is no part of "only its code is new"', async (f) => {
        prepared(f);
        putMember(f.sql, {
          kind: "set",
          id: "builders",
          source: "manual",
          body: { name: "Builders" },
        } as never);
        addMemberEdge(f.sql, "builders", "studio");
        f.changed();
        const group = { runOn: "builders" };
        await lands(f, (await deployed(f, [fn("welcome", A, group)])).data);
        const first = async (revision: string, digest: string) => {
          const asked = await send(f, [fn("welcome", revision, group)], {}, digest);
          return (await f.view("jo", asked.askId!))!
            .decision!.lines.map(({ text }) => text)
            .find((text) => /code is new|its code/.test(text));
        };
        expect(await first(B, "b")).toBe("Function welcome · Only its code is new.");
        const key = { kind: "public", publicKey: "x", fingerprint: "y" };
        const place = { machine: { clientId: "den.access", key } } as JsonObject;
        putCard(f.sql, card("den", { roomId: "shed", capabilities: { place } }));
        putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
        addMemberEdge(f.sql, "builders", "den");
        f.grant("shed", "bot", { id: "bot-shed" });
        f.changed();
        expect(await first(B, "c")).toBe("Function welcome · Changes where it can run and its code.");
      });

      scenario("a deploy that asks for no function does not stop at the limit of them", async (f) => {
        prepared(f);
        f.grant("garden", "bot", { id: "outright" });
        f.changed();
        const ids = Array.from({ length: 101 }, (_, index) => `many-${index}`);
        const real = f.events().allSubscriptions();
        const spec = { on: "place.wake", where: { subject: "box" }, handler: { kind: "command", run: "x" } };
        vi.spyOn(Object.getPrototypeOf(f.events()), "allSubscriptions").mockReturnValue([
          ...real,
          ...ids.map((id) => ({ id, owner: "bot", version: 1, createdAt: 0, spec })),
        ]);
        expect(await send(f, [fn("welcome")])).toMatchObject({ ok: true });
        f.sql.exec("DELETE FROM wires WHERE id='outright'");
        f.changed();
        const { askId, error } = await send(f, [fn("welcome")], {}, "b");
        expect(askId).toBeUndefined();
        expect(error!.message).toContain("holds at most");
      });

      scenario("a deploy that fails leaves the functions of the last one", async (f) => {
        prepared(f);
        const first = await deployed(f, [fn("welcome")]);
        await lands(f, first.data);
        const { data } = await deployed(f, [fn("welcome", B)], {}, "b");
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        f.report(data.jobId, { kind: "exit", code: 1, signal: null });
        expect(await seen(f)).toEqual({ welcome: ["a", first.request, null] });
        // The next try needs no new approval, and brings them.
        const again = await send(f, [fn("welcome", B)], {}, "b");
        expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
        await lands(f, again.data);
        expect((await seen(f))["welcome"][0]).toBe("b");
        expect(await all(f)).toHaveLength(1);
      });

      scenario("a Pause before the app is live ends them, and End holds for the next commit", async (f) => {
        prepared(f);
        const { request, data } = await deployed(f, [fn("welcome"), fn("tidy")]);
        await lands(f, data);
        const { id } = (await all(f)).find(({ spec }: any) => spec.recipe.name === "welcome");
        await f.op("jo", "subscriptions.end", { subscriptionId: id });
        const next = await deployed(f, [fn("welcome", B), fn("tidy", B)], {}, "b");
        expect(JSON.stringify((await f.view("jo", next.request))!.decision)).not.toContain("welcome");
        await lands(f, next.data);
        // The deploy brought only the other one. The comparison notes the commit, asks nobody and starts nothing.
        const after = await compares(f, [fn("welcome", B), fn("tidy", B)]);
        expect(after).toMatchObject({ ok: true, data: { changed: 1, stopped: ["welcome"] } });
        expect(await seen(f)).toEqual({ welcome: ["b", request, "end"], tidy: ["b", next.request, null] });
        const last = await deployed(f, [fn("welcome", B), fn("tidy", A)], {}, "c");
        await f.op("owner", "pause.set", { paused: true });
        await f.op("owner", "pause.set", { paused: false });
        await lands(f, last.data);
        expect((await seen(f))["tidy"]).toEqual(["a", last.request, "pause"]);
      });

      scenario("what somebody changed since the start stays, and the comparison asks", async (f) => {
        prepared(f);
        const first = await deployed(f, [fn("welcome")]);
        await lands(f, first.data);
        const { data } = await deployed(f, [fn("welcome", B)], {}, "b");
        const [{ id }] = await all(f);
        await f.op("bot", "subscriptions.delete", { subscriptionId: id });
        await lands(f, data);
        expect(await all(f)).toEqual([]);
        expect(await compares(f, [fn("welcome", B)])).toMatchObject(asks);
      });

      scenario("a function that nobody can approve stays out, and the comparison says why", async (f) => {
        prepared(f);
        const far = fn("tidy", A, { secrets: ["vault"] });
        putCard(f.sql, card("vault", { roomId: "shed" }));
        await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
        f.changed();
        const LEFT = 'Not part of this: "tidy", because nobody who approves this can give what it needs.';
        const asked = await send(f, [fn("welcome"), far]);
        const { lines, things } = (await f.view("jo", asked.askId!))!.decision!;
        expect(lines).toContainEqual({ kind: "decides", text: LEFT });
        expect(things!.map(({ name }) => name)).not.toContain("tidy");
        await lands(f, (await deployed(f, [fn("welcome"), far])).data);
        expect(Object.keys(await seen(f))).toEqual(["welcome"]);
        const after = await compares(f, [fn("welcome"), far]);
        expect(after.ok).toBe(false);
        expect(after.askId).toBeUndefined();
        expect(after.error!.message).toMatch(/^"tidy": Refused: The subscriber lacks /);
        // Alone it holds nothing up either, and promises nothing that runs by itself.
        const alone = await send(f, [far], {}, "b");
        const said = (await f.view("jo", alone.askId!))!.decision!.lines.map(({ text }) => text);
        expect(said).toContain(LEFT);
        expect(said.join()).not.toContain("What runs by itself works on your approvals");
      });

      scenario("an ordinary deploy leaves them to the comparison", async (f) => {
        prepared(f);
        f.unshare();
        f.grant("garden", "bot", { id: "outright" });
        f.changed();
        const { data } = await send(f, [fn("welcome")]);
        await lands(f, data);
        expect(await all(f)).toEqual([]);
        expect(await compares(f, [fn("welcome")])).toMatchObject({ ok: true, data: { changed: 1 } });
        expect(f.requests()).toEqual([]);
      });

      scenario("each function rests only on its own needs, and so does an Action", async (f) => {
        prepared(f);
        putCard(f.sql, card("vault", { roomId: "garden" }));
        await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
        f.changed();
        const { request, data } = await deployed(f, [fn("welcome"), fn("keys", A, { secrets: ["vault"] })], {
          backup,
        });
        await lands(f, data);
        const needs = (name: string) => [...approvedFor(f.sql, request, name).needs].join();
        const idOf = (name: string) =>
          "event:" +
          f
            .events()
            .allSubscriptions()
            .find(({ spec }) => spec.recipe!.name === name)!.id;
        expect(needs(idOf("keys"))).toContain('"targetId":"vault"');
        expect(needs(idOf("welcome"))).toContain('"targetId":"form"');
        for (const other of ['"targetId":"vault"', "actions.configure", "deploy.start"])
          expect(needs(idOf("welcome"))).not.toContain(other);
        expect(needs("backup")).toContain("actions.configure");
        expect(needs("backup")).not.toContain("events.run");
      });

      scenario("the page of the next deploy says what is new about its functions", async (f) => {
        prepared(f);
        const first = await deployed(f, [fn("welcome"), fn("tidy")]);
        await lands(f, first.data);
        const news = async (specs: readonly object[], digest: string) =>
          marksOf((await f.view("jo", (await send(f, specs, {}, digest)).askId!))!);
        expect(await news([fn("welcome", B), fn("tidy", B)], "b")).toEqual(["All have new code: bbbbbbb"]);
        const wake = { on: "place.wake", where: { subject: "box" } };
        expect(await news([fn("welcome", B), fn("tidy", B, wake), fn("extra", B)], "c")).toEqual([
          "All have new code: bbbbbbb",
          "tidy: changed: when it starts and what it can reach",
          "extra: new",
        ]);
      });

      scenario(
        "a function that needs nobody is not on the page, and the page claims nothing about it",
        async (f) => {
          prepared(f);
          putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
          putCard(f.sql, card("mail", { roomId: "shed" }));
          for (const id of ["attic", "mail"]) f.grant(id, "bot", { targetKind: "card" });
          f.changed();
          const own = (run: string) => ({
            ...fn("own", A, { on: "job.ended", where: { subject: "mail" }, runOn: "attic" }),
            handler: { kind: "command", run },
          });
          const { data } = await deployed(f, [fn("welcome"), fn("tidy"), own("one")]);
          await lands(f, data);
          await compares(f, [fn("welcome"), fn("tidy"), own("one")]);
          const next = await send(f, [fn("welcome", B), fn("tidy", B), own("two")], {}, "b");
          const seen = (await f.view("jo", next.askId!))!;
          const texts = seen.decision!.lines.map(({ text }) => text);
          expect(marksOf(seen)).toEqual(["All have new code: bbbbbbb"]);
          expect(texts.join()).not.toMatch(/\bown ·|"own"|nothing else|Its 2 functions/);
        },
      );

      scenario("a deploy leaves the open request of another app of the recipe alone", async (f) => {
        prepared(f);
        const web = await compares(f, [fn("web")]);
        expect(web).toMatchObject(asks);
        const { data } = await deployed(f, [fn("welcome")]);
        await lands(f, data);
        // `web` was never live, so the command line cannot name it as one that it keeps.
        expect(await compares(f, [fn("welcome")])).toMatchObject({ ok: true, data: { changed: 0 } });
        expect((await f.view("jo", web.askId!))!.state).toBe("pending");
      });

      describe("what happens around the deploy", () => {
        const wake = (name: string, revision = A, more: object = {}) =>
          fn(name, revision, { on: "place.wake", where: { subject: "box" }, ...more });
        const fails = async (f: Fixture, data: { pass: string; jobId: string }) => {
          expect(await f.opens(data)).toMatchObject({ ok: true });
          f.report(data.jobId, { kind: "start" });
          f.report(data.jobId, { kind: "exit", code: 1, signal: null });
        };
        const idOf = async (f: Fixture, name: string) =>
          (await all(f)).find(({ spec }: any) => spec.recipe.name === name)?.id;

        scenario("a function with a long name can end, change and go", async (f) => {
          prepared(f);
          const name = "notify_customers_about_orders";
          const { data } = await deployed(f, [fn(name)]);
          await lands(f, data);
          const id = await idOf(f, name);
          const same = await compares(f, [fn(name)]);
          const end = await f.op("jo", "subscriptions.end", { subscriptionId: id });
          const del = await f.op("bot", "subscriptions.delete", { subscriptionId: id });
          expect([same.ok, end.ok, del.ok]).toEqual([true, true, true]);
        });
        scenario("what somebody ends while the deploy runs stays ended", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome")]);
          await lands(f, first.data);
          const { data } = await deployed(f, [fn("welcome", B)], {}, "b");
          expect(
            await f.op("jo", "subscriptions.end", { subscriptionId: await idOf(f, "welcome") }),
          ).toMatchObject({ ok: true });
          await lands(f, data);
          const now = await seen(f);
          expect(now["welcome"][2]).toBe("end");
        });
        scenario("the next try brings nothing that the page did not name", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome"), fn("tidy")]);
          await lands(f, first.data);
          await f.op("jo", "subscriptions.end", { subscriptionId: await idOf(f, "welcome") });
          const specs = [fn("welcome", B), fn("tidy", B)];
          const next = await deployed(f, specs, {}, "b");
          expect(JSON.stringify((await f.view("jo", next.request))!.decision)).not.toContain("welcome");
          await fails(f, next.data);
          expect(
            await f.op("bot", "subscriptions.delete", { subscriptionId: await idOf(f, "welcome") }),
          ).toMatchObject({ ok: true });
          const again = await send(f, specs, {}, "b");
          if (again.ok) await lands(f, again.data);
          const now = await seen(f);
          expect(now["welcome"]).toBeUndefined();
        });
        scenario("the same without a second try: deleted between approval and start", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome"), fn("tidy")]);
          await lands(f, first.data);
          await f.op("jo", "subscriptions.end", { subscriptionId: await idOf(f, "welcome") });
          const specs = [fn("welcome", B), fn("tidy", B)];
          const asked = await send(f, specs, {}, "b");
          await both(f, asked.askId);
          await f.op("bot", "subscriptions.delete", { subscriptionId: await idOf(f, "welcome") });
          const again = await send(f, specs, {}, "b");
          expect(again.ok).toBe(false);
        });
        scenario("what somebody deleted between two tries stays away", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome")]);
          await lands(f, first.data);
          const next = await deployed(f, [fn("welcome", B)], {}, "b");
          await fails(f, next.data);
          const gone = await f.op("owner", "subscriptions.delete", {
            subscriptionId: await idOf(f, "welcome"),
          });
          expect(gone, JSON.stringify(gone)).toMatchObject({ ok: true });
          const again = await send(f, [fn("welcome", B)], {}, "b");
          expect(again.ok).toBe(true);
          await lands(f, again.data);
          expect(await all(f)).toEqual([]);
        });
        scenario("the limit of 100 holds", async (f) => {
          prepared(f);
          const many = (from: number, count: number) =>
            Array.from({ length: count }, (_, i) => fn("f" + (from + i)));
          for (let i = 0; i < 98; i++)
            f.events().putSubscription(
              "other" + i,
              "bot" as never,
              { ...fn("o" + i), recipe: { source: "acme/other", name: "o" + i } } as never,
              Date.now(),
              Date.now(),
            );
          const asked = await send(f, many(0, 5));
          expect(asked.askId).toBeUndefined();
          expect(asked.error!.message).toContain("at most 100 subscriptions");
          expect(f.requests()).toEqual([]);
          expect(await send(f, many(0, 2))).toMatchObject(asks);
        });
        scenario("a hundred long commands", async (f) => {
          prepared(f);
          const big = Array.from({ length: 100 }, (_, i) =>
            wake("f" + i, A, { handler: { kind: "command", run: `echo ${i} ` + "x".repeat(4000) } }),
          );
          const { data } = await deployed(f, big);
          await lands(f, data);
          expect(await all(f)).toHaveLength(100);
          expect(await compares(f, big)).toMatchObject({ ok: true, data: { changed: 0 } });
        });
        for (const [what, change] of Object.entries({
          "the share of the caller goes": (f: Fixture) => f.unshare(),
          "the caller gets the same share anew": async (f: Fixture) => {
            f.unshare();
            f.changed();
            f.share(TWO);
          },
          "one who approved loses the Room": (f: Fixture) =>
            putWire(f.sql, {
              id: "jo",
              targetKind: "room",
              targetId: "shed",
              who: "jo",
              level: "control",
              ops: null,
              endsAt: null,
              asks: null,
              needsPasskey: false,
            } as never),
        }))
          scenario("before the app is live: " + what, async (f) => {
            prepared(f);
            const { data } = await deployed(f, [wake("tidy")]);
            expect(await f.opens(data)).toMatchObject({ ok: true });
            f.report(data.jobId, { kind: "start" });
            await change(f);
            f.changed();
            f.report(data.jobId, live);
            await new Promise((resolve) => setTimeout(resolve, 20));
            const rows = f.events().allSubscriptions();
            const { approvalStands } = await import("../src/v3/kernel/standing.ts");
            const stands = rows.map((sub) => approvalStands(f.sql, sub.request, "event:" + sub.id));
            f.hears({ id: "w1", type: "place.wake", subject: "box", data: { placeId: "box" } });
            const claimed = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
              pinnedRecipes: true,
            });
            expect(claimed.data?.delivery ?? null).toBeNull();
            expect(stands.every((each) => !each)).toBe(true);
          });
        scenario("storing fails after the app is live, and the comparison repairs it", async (f) => {
          prepared(f);
          const { data } = await deployed(f, [fn("welcome"), fn("tidy")], { backup });
          const put = vi
            .spyOn(Object.getPrototypeOf(f.events()), "putSubscription")
            .mockImplementationOnce(() => {
              throw new Error("full");
            });
          await lands(f, data);
          put.mockRestore();
          expect(await all(f)).toEqual([]);
          expect(await approvalOf(f)).toMatchObject({ ended: null });
          const after = await compares(f, [fn("welcome"), fn("tidy")]);
          expect(after).toMatchObject(asks);
          await both(f, after.askId);
          expect(await compares(f, [fn("welcome"), fn("tidy")])).toMatchObject({
            ok: true,
            data: { changed: 2 },
          });
        });
        scenario("kitshn restarts while the machine works", async (f) => {
          prepared(f);
          const { data, request } = await deployed(f, [fn("welcome")]);
          expect(await f.opens(data)).toMatchObject({ ok: true });
          f.report(data.jobId, { kind: "start" });
          f.restart();
          f.changed();
          f.report(data.jobId, live);
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(await seen(f)).toEqual({ welcome: ["a", request, null] });
        });
        scenario("of two deploys only the newer one lands", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome")]);
          const second = await deployed(f, [fn("welcome", B)], {}, "b");
          await lands(f, second.data);
          f.report(first.data.jobId, live);
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(await seen(f)).toEqual({ welcome: ["b", second.request, null] });
        });
        scenario("a function that moves, and another recipe with the same name", async (f) => {
          prepared(f);
          const other = { ...fn("welcome"), recipe: { source: "acme/other", name: "welcome" } };
          f.events().putSubscription("other", "bot" as never, other as never, Date.now(), Date.now());
          const old = fn("welcome", A, {
            handler: { kind: "recipe", repo: "form", export: "old", revision: A },
          });
          f.events().putSubscription("moved", "bot" as never, old as never, Date.now(), Date.now());
          f.events().putSubscription("left", "bot" as never, fn("left") as never, Date.now(), Date.now());
          const { data } = await deployed(f, [fn("welcome")]);
          await lands(f, data);
          const now = (await all(f))
            .map(({ id, spec }: any) => [id, spec.recipe.source, spec.handler.repo])
            .sort();
          expect(now).toEqual([
            ["left", "acme/shop", "app"],
            ["moved", "acme/shop", "app"],
            ["other", "acme/other", "app"],
          ]);
          // The comparison removes what left the recipe, and asks nobody.
          expect(await compares(f, [fn("welcome")])).toMatchObject({ error: { code: "invalid" } });
        });

        scenario("every command line reads the list of a function with a long name", async (f) => {
          prepared(f);
          const { data } = await deployed(f, [fn("notify_customers_about_orders")]);
          await lands(f, data);
          const { eventOps } = await import("@kitshn/core");
          const { Schema } = await import("effect");
          const list = (await f.op("owner", "subscriptions.list", {})).data;
          const read = Schema.decodeUnknownOption(eventOps["subscriptions.list"].output as never)(list);
          expect((read as any)._tag).toBe("Some");
        });
        scenario("a deploy that cannot work asks nobody, also with functions", async (f) => {
          prepared(f);
          const bad = { envNames: ["1 BAD"] };
          const withThem = await f.deployApp("a", bad, {
            actions: {},
            subscriptions: { source: "acme/shop", specs: [fn("welcome")] },
          });
          const unguarded = await f.deployApp(
            "a",
            { files: undefined },
            { subscriptions: { source: "acme/shop", specs: [fn("welcome")] } },
          );
          expect([withThem.askId, unguarded.askId]).toEqual([undefined, undefined]);
        });
        scenario("a repository gets what several people can give, and one person the rest", async (f) => {
          prepared(f);
          f.share(TWO, { who: "shop" });
          putCard(f.sql, card("vault", { roomId: "shed" }));
          await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
          f.changed();
          const specs = [fn("welcome"), fn("far", A, { secrets: ["vault"] })];
          const input = {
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
            actions: {},
            subscriptions: { source: "acme/shop", specs },
          };
          const start = () => f.run("1", undefined, { name: "deploy.start", input });
          const asked = await start();
          expect(asked).toMatchObject(asks);
          const text = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
          // One person can give this one, but not with this request.
          expect(text).toContain('Not part of this: \\"far\\"');
          expect(text.split("far")).toHaveLength(2);
          expect(text).not.toContain("vault");
          await both(f, asked.askId);
          await lands(f, (await start()).data);
          const subs = f.events().allSubscriptions();
          const after = await f.run("1", undefined, {
            name: "subscriptions.replace",
            input: {
              source: "acme/shop",
              expected: subs.map(({ id, version }) => ({ id, version })),
              keep: [],
              specs,
            },
          });
          expect(subs.map(({ spec }) => spec.recipe!.name)).toEqual(["welcome"]);
          expect(after.ok).toBe(false);
        });
        for (const [what, spec] of Object.entries({
          "runs offline": {
            on: "place.boot",
            where: { subject: "box" },
            handler: { kind: "command", run: "make" },
            offline: true,
          },
          "starts an operation": {
            on: "place.boot",
            where: { subject: "box" },
            runOn: undefined,
            handler: { kind: "op", op: "action.run", input: { cardId: "app", action: "x" } },
          },
        }))
          scenario("an app whose function " + what, async (f) => {
            prepared(f);
            const one = await send(f, [JSON.parse(JSON.stringify(fn("boot", A, spec)))]);
            expect(one, JSON.stringify(one)).toMatchObject(asks);
            expect(JSON.stringify((await f.view("jo", one.askId!))!.decision)).not.toContain("boot");
            await both(f, one.askId);
            await lands(f, (await send(f, [JSON.parse(JSON.stringify(fn("boot", A, spec)))])).data);
            expect(await all(f)).toEqual([]);
            const after = await compares(f, [JSON.parse(JSON.stringify(fn("boot", A, spec)))]);
            expect(after.error!.message).toMatch(/^"boot": /);
          });
        scenario("Actions: End while the deploy runs", async (f) => {
          prepared(f);
          const first = await deployed(f, [], { backup });
          await lands(f, first.data);
          const next = await deployed(f, [], { backup: { ...backup, run: ["other"] } }, "b");
          const ended = await f.op("jo", "card.look_end", {
            cardId: "app",
            request: first.request,
            action: "backup",
          });
          await lands(f, next.data);
          expect(ended, JSON.stringify(ended)).toMatchObject({ ok: true });
          expect(await approvalOf(f)).toMatchObject({ request: first.request, ended: { why: "end" } });
        });
        const kinds: Record<string, (f: Fixture) => unknown> = {
          "outright, on elsewhere": (f) => {
            f.share(TWO, { who: "kim" });
            f.grant("garden", "bot", { id: "outright" });
          },
          "outright, off": (f) => {
            f.unshare();
            f.flags.enabled = false;
            f.grant("garden", "bot", { id: "outright" });
          },
          "only the app, on elsewhere": (f) => {
            f.share(TWO, { who: "kim" });
            f.grant("app", "bot", { id: "outright", targetKind: "card" });
          },
          "only the app, off": (f) => {
            f.unshare();
            f.flags.enabled = false;
            f.grant("app", "bot", { id: "outright", targetKind: "card" });
          },
          "the app outright, the rest with two": (f) =>
            f.grant("app", "bot", { id: "outright", targetKind: "card" }),
          "one approver, on elsewhere": (f) => {
            f.share(TWO, { who: "kim" });
            f.grant("garden", "bot", { id: "outright", asks: "owner" });
          },
          "one approver, off": (f) => {
            f.unshare();
            f.flags.enabled = false;
            f.grant("garden", "bot", { id: "outright", asks: "owner" });
          },
          "the owner, on elsewhere": () => {},
          "the owner, off": (f) => {
            f.unshare();
            f.flags.enabled = false;
          },
          "a workflow run, outright": (f) => f.grant("garden", "shop", { id: "outright" }),
          "a workflow run, only the app": (f) =>
            f.grant("app", "shop", { id: "outright", targetKind: "card" }),
          "a workflow run, two approvals": (f) => f.share(TWO, { who: "shop" }),
        };
        for (const way of ["compose", "service.apply", "service.publish"])
          for (const [what, share] of Object.entries(kinds))
            scenario(`${way}, as before for the others: ${what}`, async (f) => {
              prepared(f);
              share(f);
              const service = way !== "compose";
              if (service) {
                vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
                const repo = {
                  owner: "acme",
                  name: "shop",
                  slug: "shop",
                  repoId: "777",
                  defaultBranch: "main",
                };
                putCard(
                  f.sql,
                  card("app", {
                    roomId: "garden",
                    placeId: "box",
                    capabilities: { repo, workload: { driver: "service", hostnames: [] } } as never,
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
                    ],
                  },
                ];
                f.restart();
              }
              f.changed();
              const who = what.startsWith("the owner") ? "owner" : "bot";
              const runs = what.startsWith("a workflow run");
              const call = (name: string, input: object): Promise<Answer> =>
                runs ? f.run("1", undefined, { name, input }) : f.op(who, name, input);
              const subscriptions = { source: "acme/shop", specs: [fn("welcome")] };
              const base = { cardId: "app", key: f.thumbprint };
              const start = () =>
                way === "compose"
                  ? call("deploy.start", {
                      ...base,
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
                      actions: {},
                      subscriptions,
                    })
                  : way === "service.apply"
                    ? call(way, { cardId: "app", command: ["./run"], subscriptions })
                    : call(way, {
                        ...base,
                        command: ["./run"],
                        files: { count: 2, digest: "a".repeat(64) },
                        envNames: [],
                        subscriptions,
                      });
              const log: string[] = [];
              const short = (a: Answer) =>
                a.ok
                  ? "ok" +
                    (a.data?.changed === undefined
                      ? ""
                      : " changed " + a.data.changed + (a.data.askId ? " +asks one" : ""))
                  : a.askId
                    ? a.identityRequest
                      ? "asks several"
                      : "asks one"
                    : "no: " + a.error!.message;
              const stored = () =>
                f
                  .events()
                  .allSubscriptions()
                  .map(({ request }) => (request ? "on approvals" : "own"))
                  .join() || "none";
              let done = await start();
              log.push(short(done));
              if (done.askId) {
                if (done.identityRequest) {
                  log.push(
                    "names it: " +
                      JSON.stringify((await f.view("jo", done.askId))!.decision).includes("welcome"),
                  );
                  await both(f, done.askId);
                } else {
                  log.push("names it: " + JSON.stringify(f.asks()).includes("welcome"));
                  await f.op("owner", "ask.answer", {
                    askId: done.askId,
                    answer: "approve",
                    duration: "once",
                    targetScope: "card",
                    opScope: "op",
                  });
                }
                done = await start();
                log.push("again " + short(done));
              }
              if (done.ok && way !== "service.apply") {
                expect(await f.opens(done.data)).toMatchObject({ ok: true });
                f.report(done.data.jobId, { kind: "start" });
                f.report(done.data.jobId, way === "compose" ? live : { kind: "exit", code: 0, signal: null });
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              log.push("stands " + stored());
              const expected = f
                .events()
                .allSubscriptions()
                .map(({ id, version }) => ({ id, version }));
              const after = await call("subscriptions.replace", {
                source: "acme/shop",
                expected,
                keep: [],
                specs: subscriptions.specs,
              });
              log.push("compare " + short(after), "stands " + stored());
              const several = log.includes("asks several");
              expect(log.filter((each) => each.startsWith("names it"))).toEqual(
                log.some((each) => each.startsWith("asks")) ? [`names it: ${several}`] : [],
              );
              expect(log).toContain(several ? "stands on approvals" : "stands none");
              if (several) expect(log).toContain("compare ok changed 0");
            });
      });
    });

    scenario("one request covers the app and what it runs at night", async (f) => {
      const start = ready(f);
      const { askId } = await send(f, { backup });
      const { lines } = (await f.view("jo", askId!))!.decision!;
      const of = (wanted: string) => lines.flatMap(({ kind, text }) => (kind === wanted ? [text] : []));
      expect(of("decides").join()).toContain(
        "Action backup · Runs by itself, every day at 03:00 UTC, as bot.",
      );
      expect(of("detail")).toContain(
        "What runs by itself works on your approvals, as bot. Nobody is asked again.",
      );
      expect(of("decides").join()).not.toContain("0 3 * * *");
      expect(of("detail").join()).toContain('Its schedule: "0 3 * * *" (UTC)');
      expect(of("differs").join()).toContain("programs and scripts as they are on the machine");
      expect(of("decides").join()).toContain("Variables: TOKEN");
      expect(of("final")).toEqual([
        '"backup" can do everything on box, and bot could copy its key. That works until an owner connects box again.',
        "Nothing takes back what a run did.",
      ]);
      const request = await deployed(f, { backup });
      expect(request).toBe(askId);
      expect(await approvalOf(f)).toMatchObject({ request, by: ["jo", "owner"], ended: null });
      for (let nights = 1; nights <= 9; nights++) {
        await night(f);
        f.sweeps();
        const { id } = f.sql
          .exec("SELECT id FROM jobs WHERE kind='action' ORDER BY rowid DESC LIMIT 1")
          .one();
        f.report(id as string, { kind: "start" });
        f.report(id as string, { kind: "exit", code: 0, signal: null });
      }
      expect(start).toHaveBeenCalledTimes(9);
    });

    scenario("each Action keeps only what people approved for it", async (f) => {
      ready(f);
      putCard(f.sql, card("vault", { roomId: "garden" }));
      await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
      f.changed();
      const sync = { ...backup, title: "Sync", run: ["sync"], secrets: ["vault"] };
      const request = await deployed(f, { backup, sync });
      const needs = (name: string) => [...approvedFor(f.sql, request, name).needs].join();
      expect(needs("sync")).toContain('"targetId":"vault"');
      expect(needs("backup")).toContain('"targetId":"box"');
      expect(needs("backup")).not.toContain('"targetId":"vault"');
      expect(needs("another")).toBe("");
      expect(await approvalOf(f)).toMatchObject({ request, ended: null });
    });

    scenario("the next deploy leaves an Action as it is, also one that somebody ended", async (f) => {
      const start = ready(f);
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      const request = await deployed(f, { backup, clean });
      const ended = { cardId: "app", request, action: "backup" };
      expect(await f.op("jo", "card.look_end", ended)).toMatchObject({ ok: true });
      const { askId } = await send(f, { backup, clean }, "b");
      expect((await f.view("jo", askId!))!.decision!.lines.filter(({ kind }) => kind === "differs")).toEqual(
        [],
      );
      await deployed(f, { backup, clean }, "b");
      expect(await approvalOf(f)).toMatchObject({ request, ended: { why: "end" } });
      expect(await approvalOf(f, "clean")).toMatchObject({ request, ended: null });
      // A changed one rests on the deploy that brings it.
      const other = { backup, clean: { ...clean, run: ["prune", "all"] } };
      const next = await deployed(f, other, "c");
      expect(await approvalOf(f, "clean")).toMatchObject({ request: next, ended: null });
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });

    scenario("a deploy that fails changes no Action", async (f) => {
      ready(f);
      await both(f, (await send(f, { backup })).askId);
      const { data } = await send(f, { backup });
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      f.report(data.jobId, { kind: "exit", code: 1, signal: null });
      expect(await approvalOf(f)).toBeUndefined();
      const again = await send(f, { backup });
      await lands(f, again.data);
      expect(await approvalOf(f)).toMatchObject({ ended: null });
    });

    scenario("leaves what the owner took away while the machine worked on it", async (f) => {
      const start = ready(f);
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      await deployed(f, { backup, clean });
      const next = { backup: { ...backup, run: ["new"] }, clean };
      await both(f, (await send(f, next, "b")).askId);
      const { data } = await send(f, next, "b");
      const left = { backup: { ...backup } };
      expect(await f.op("owner", "actions.configure", { cardId: "app", actions: left })).toMatchObject({
        ok: true,
      });
      await lands(f, data);
      expect(await approvalOf(f, "clean")).toBeUndefined();
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });

    scenario("asks nobody when the share does not reach what an Action needs", async (f) => {
      // The machine stands in another Room.
      const refused = await send(f, { backup });
      expect(refused.error!.message).toContain("exec.run on a machine that you do not see");
      ready(f);
      f.unshare();
      f.share(TWO, { ops: ["deploy.*"] });
      f.changed();
      const ping = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/" };
      const alone = await send(f, { ping: { ...ping, schedule: "0 3 * * *" } });
      expect(alone.error!.message).toContain("cannot give what it also needs: actions.configure on app");
      expect(f.requests()).toEqual([]);
      expect(await send(f, { ping })).toMatchObject(asks);
    });

    scenario("an owner deploys them as before", async (f) => {
      const start = ready(f);
      f.unshare();
      f.grant("garden", "bot");
      f.changed();
      const { data } = await send(f, { backup });
      await lands(f, data);
      expect(await approvalOf(f)).toBeNull();
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });
  });

  scenario("goes on after new shares, before and after its start", async (f) => {
    const { askId } = await f.deployApp();
    await f.approve("owner", askId);
    f.shareWith("kim", { targetId: "app" });
    await f.approve("jo", askId);
    const { data } = await f.deployApp();
    f.shareWith("everyone", { targetId: "app", level: "view" });
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.report(data.jobId, { kind: "start" });
    f.report(data.jobId, live);
    expect(outcomes(f)).toEqual(["confirmed"]);
  });

  scenario("compares nothing for somebody who may not see the app", async (f) => {
    const hostnames = ["app.example.com", "internal-billing.example.com"];
    const workload = { driver: "compose", hostname: "app.example.com", hostnames };
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: { workload } }));
    await both(f, (await f.deployApp("a", {}, { hostnames })).askId);
    const { data } = await f.deployApp("a", {}, { hostnames });
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.report(data.jobId, { kind: "start" });
    f.report(data.jobId, live);
    await vi.waitUntil(
      () => f.sql.exec("SELECT 1 FROM plugin_kv WHERE plugin_kind='deploy-says'").toArray().length > 0,
    );

    const page = async (who: string) => {
      const { askId } = await f.deployApp("a", {}, { hostAccess: ["docker-socket"] });
      return (await f.view(who, askId!))!.effects.join("\n");
    };
    const box = { id: "box", targetKind: "card", targetId: "box" };
    f.grant("shed", "jo");
    f.shareAll([
      { id: "share", targetId: "garden", requirements: TWO },
      { ...box, requirements: TWO },
    ]);
    expect(await page("jo")).toContain("Address: gone internal-billing.example.com");
    // Now jo decides only on the machine.
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.grant("garden", "kim");
    f.shareAll([
      { id: "share", targetId: "garden", requirements: [approval("owner"), approval("kim")] },
      { ...box, requirements: TWO },
    ]);
    const hidden = await page("jo");
    expect(hidden).toContain("may not see the app, so the page does not compare it");
    expect(hidden).toContain("app.example.com");
    expect(hidden).not.toContain("billing");
  });

  scenario("asks nobody when the call does not name its files", async (f) => {
    const refused = await f.deployApp("a", { files: undefined });
    expect(refused.error?.message).toContain("which files and variables it sends");
    expect(f.requests()).toEqual([]);
  });

  for (const [name, change] of [
    ["the share goes", (f: Fixture) => f.unshare()],
    ["an approver leaves", (f: Fixture) => f.dropOwner()],
    ["kitshn pauses", (f: Fixture) => f.pause(true)],
    [
      "another login takes the place of an approver",
      (f: Fixture) => f.sql.exec("UPDATE members SET external_id='new@example.com' WHERE id='jo'"),
    ],
    ["a day", (f: Fixture) => f.sql.exec("UPDATE deploy_starts SET at=1")],
    [
      "another release went live",
      (f: Fixture) =>
        f.sql.exec(
          "UPDATE card_capabilities SET config=json_set(config,'$.deploy',json(?)) WHERE card_id='app' AND capability='workload'",
          JSON.stringify({
            activeRelease: "r-2",
            retainedReleases: [],
            commit: null,
            strategy: "recreate",
            at: 1,
          }),
        ),
    ],
    [
      "somebody changed its addresses",
      (f: Fixture) =>
        f.sql.exec(
          "UPDATE card_capabilities SET config=json_set(config,'$.hostnames',json('[\"b.example.com\"]')) WHERE card_id='app' AND capability='workload'",
        ),
    ],
  ] as const)
    scenario(`gives its machine nothing after ${name}`, async (f) => {
      await both(f, (await f.deployApp()).askId);
      const { data } = await f.deployApp();
      change(f);
      expect(await f.opens(data)).toMatchObject({ ok: false });
      expect((await f.deployApp()).ok).toBe(false);
    });
});

describe("secrets and values under a share that needs two approvals", () => {
  const SECRET = "s3cret-4711";
  const PLAIN = "plain-0815";
  const of = (key: string) => ({ cardId: "api", key });
  const text = async (f: Fixture, asked: Answer) => {
    const seen = await f.view("jo", asked.askId!);
    return [seen!.text, ...seen!.effects].join("\n");
  };
  const send = async (f: Fixture, name: string, input: object, id?: string) =>
    (
      await f.post("bot", "/op/" + name, JSON.stringify(input), id ? { "x-kitshn-request-id": id } : {})
    ).json<Answer>();

  scenario("names the keys once, on approvals, and gives no value", async (f) => {
    for (const [kind, key, value] of [
      ["secrets.set", "TOKEN", SECRET],
      ["values.set", "REGION", PLAIN],
    ] as const)
      expect(await f.op("owner", kind, { ...of(key), value, preview: false })).toMatchObject({ ok: true });
    const list = () => send(f, "secrets.list", { cardId: "api" });
    const look = async () =>
      (
        await f.post("bot", "/op/secrets.list", '{"cardId":"api"}', { "x-kitshn-no-ask": "1" })
      ).json<Answer>();
    expect(await look()).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(f.requests()).toEqual([]);
    const asked = await list();
    expect(asked).toMatchObject(asks);
    expect((await f.view("jo", asked.askId!))!.decision!.undo).toEqual({
      lost: "Whoever asks learns the names of all keys, and no value.",
    });
    await both(f, asked.askId);
    const { data } = await list();
    expect(data.keys.map((each: { key: string }) => each.key).toSorted()).toEqual(["REGION", "TOKEN"]);
    expect(JSON.stringify(data)).not.toMatch(new RegExp(`${SECRET}|${PLAIN}`));
    expect((await list()).askId).not.toBe(asked.askId);
    // Whoever may read one key alone keeps seeing that one, and asks nobody.
    const before = f.requests().length;
    f.grant("garden", "bot", { ops: ["values.read.REGION"] });
    expect(await list()).toMatchObject({ ok: true, data: { keys: [{ key: "REGION", value: PLAIN }] } });
    // Without any share, this card, a foreign one and one that is not there answer the same.
    f.sql.exec("DELETE FROM wires WHERE id='garden-bot'");
    f.unshare();
    const answers = [];
    for (const cardId of ["api", "box", "nothing"]) {
      const { error, askId } = await send(f, "secrets.list", { cardId });
      expect(askId).toBeUndefined();
      answers.push(JSON.stringify(error).replaceAll(cardId, "ID"));
    }
    expect(new Set(answers).size, answers.join(" ")).toBe(1);
    expect(f.requests()).toHaveLength(before);
  });

  for (const id of [undefined, "mine"])
    scenario(
      `writes, reads and deletes once each, and keeps no value${id ? ", by its request ID" : ""}`,
      async (f) => {
        for (const [kind, value] of [
          ["secrets", SECRET],
          ["values", PLAIN],
        ] as const) {
          const write = { ...of("TOKEN"), value, preview: false };
          const calls = [
            [kind + ".set", write, {}],
            [kind + ".read", of("TOKEN"), { value }],
            ["secrets.inject", { cardId: "api", keys: ["TOKEN"] }, { values: { TOKEN: value } }],
            [kind + ".delete", { ...of("TOKEN"), preview: false }, {}],
          ] as const;
          for (const [name, input, data] of calls) {
            const requestId = id && `${id}-${name.replace(".", "-")}`;
            const asked = await send(f, name, input, requestId);
            expect(asked, name).toMatchObject({ ...asks, identityRequest: true });
            expect(await text(f, asked)).not.toContain(value);
            await f.approve("owner", asked.askId);
            expect((await send(f, name, input, requestId)).askId, name).toBe(asked.askId);
            await f.approve("jo", asked.askId);
            expect(await send(f, name, input, requestId), name).toMatchObject({ ok: true, data });
            const read = await f.op("bot", "ask.read", { askId: asked.askId });
            expect(read.data).toMatchObject({ used: true });
            const again = await send(f, name, input, requestId);
            // Whoever got a value may read it again. Anything else asks again, and no kept answer holds the value.
            if (name === "secrets.inject" || name.endsWith(".read"))
              expect(again, name).toMatchObject({ ok: true, data });
            else {
              expect(again, name).not.toMatchObject({ ok: true });
              expect(again.askId).not.toBe(asked.askId);
            }
            expect(kept(f)).not.toContain(value);
          }
        }
      },
    );

  const write = (more: object = {}) => ({ ...of("TOKEN"), value: SECRET, preview: false, ...more });
  const store = (f: Fixture, more: object = {}, kind = "secrets") =>
    f.op("owner", kind + ".set", write(more)).then((done) => expect(done).toMatchObject({ ok: true }));

  scenario("says what is there now, and asks again when that changed", async (f) => {
    const fresh = await f.op("bot", "secrets.set", write());
    expect(await text(f, fresh)).toContain("There is none now.");
    await both(f, fresh.askId);
    await store(f, { value: "from the owner" });
    const next = await f.op("bot", "secrets.set", write());
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(fresh.askId);
    expect(await text(f, next)).toMatch(/Replaces the one from \d+ \w+ \d{4}, [\d:]+ UTC\./);
    // Another value is another call.
    const other = await f.op("bot", "secrets.set", write({ value: "another" }));
    expect(other.askId).not.toBe(next.askId);
    await both(f, next.askId);
    expect(await f.op("bot", "secrets.set", write())).toMatchObject({ ok: true });
    expect((await f.op("owner", "secrets.read", of("TOKEN"))).data).toEqual({ value: SECRET });
    // Only the value for previews: that one is not there yet.
    const preview = await f.op("bot", "secrets.set", write({ preview: true }));
    expect(await text(f, preview)).toMatch(/preview value: true[^]*There is none now\./);
  });

  /** A read on two approvals, which ran once. */
  const readOnce = async (f: Fixture) => {
    await store(f);
    const read = () => f.op("bot", "secrets.inject", { cardId: "api", keys: ["TOKEN"] });
    const got = { ok: true, data: { values: { TOKEN: SECRET } } };
    const asked = await read();
    await both(f, asked.askId);
    expect(await read()).toMatchObject(got);
    return { read, got, askId: asked.askId };
  };

  scenario("reads again for a day on the same approvals, and only exactly that", async (f) => {
    const { read, got, askId } = await readOnce(f);
    f.advance(DAY - HOUR);
    expect(await read()).toMatchObject(got);
    expect(await f.op("bot", "secrets.inject", { cardId: "api", keys: null })).toMatchObject(asks);
    expect(await f.op("bot", "secrets.read", of("TOKEN"))).toMatchObject(asks);
    // A repeat does not make the day longer.
    f.advance(2 * HOUR);
    const next = await read();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(askId);
  });

  const ends: Record<string, (f: Fixture) => unknown> = {
    "somebody replaced the value": (f) => store(f, { value: "newer" }),
    "somebody wrote the same value again": (f) => store(f),
    "the share is another one": (f) => f.share([approval("jo"), approval("kim")]),
    "an approver lost their access": (f) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
  };
  for (const [why, change] of Object.entries(ends))
    scenario(`does not read again when ${why}`, async (f) => {
      const { read, askId } = await readOnce(f);
      await change(f);
      const next = await read();
      expect(next.ok).toBe(false);
      expect(JSON.stringify(next)).not.toContain(SECRET);
      expect(next.askId).not.toBe(askId);
    });

  scenario(
    "a deploy that reads its keys in each run asks once for the keys and once for the files",
    async (f) => {
      const { read, got } = await readOnce(f);
      const asked = await f.deployWorker();
      await both(f, asked.askId);
      expect(await read()).toMatchObject(got);
      expect(await f.deployWorker()).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
      expect(f.requests()).toEqual(["consumed", "consumed"]);
    },
  );

  scenario("says before anybody approves that it will fail", async (f) => {
    for (const name of ["secrets.read", "secrets.delete"])
      expect(
        await text(
          f,
          await f.op("bot", name, {
            ...of("TOKEN"),
            ...(name === "secrets.delete" ? { preview: false } : {}),
          }),
        ),
      ).toContain("This will fail: there is none now.");
    await store(f, { value: PLAIN }, "values");
    expect(await text(f, await f.op("bot", "secrets.set", write()))).toContain(
      "This will fail: TOKEN is a plain value now.",
    );
  });

  scenario("tells nobody about a name that one approver may not know", async (f) => {
    await store(f);
    // Jo may approve the write, but lists and reads no names.
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.grant("garden", "jo", { ops: ["secrets.set"] });
    const send = () => f.op("bot", "secrets.set", write({ value: "another" }));
    const asked = await send();
    const page = await text(f, asked);
    expect(page).toContain("Not everybody who reads this may know whether there is one now.");
    expect(page).not.toContain("Replaces the one");
    // The call still notices that the present one is another one by now.
    await store(f, { value: "in between" });
    expect((await send()).askId).not.toBe(asked.askId);
  });

  scenario("asks both for the keys and the bindings of an app", async (f) => {
    const env = { TOKEN: { kind: "secret", from: "api" } };
    for (const [name, input] of [
      ["stores.env", { cardId: "api", env }],
      ["stores.set_bindings", { cardId: "api", bindings: { stores: ["site"] } }],
    ] as const) {
      const asked = await f.op("bot", name, input);
      expect(asked, name).toMatchObject({ ...asks, identityRequest: true });
      await both(f, asked.askId);
      expect(await f.op("bot", name, input), name).toMatchObject({ ok: true });
      expect((await f.op("bot", name, input)).askId, name).not.toBe(asked.askId);
    }
  });
});

it("has a call for each kind that can be asked", () => {
  const kinds = [
    ...Object.entries(execOps).flatMap(([op, { read }]) =>
      // A stop starts nothing, and a terminal is no command. They have tests of their own.
      read || notAsked(op) || isTerminal(op) || op === "action.run" || op === "jobs.stop" ? [] : [op],
    ),
    ...ACTION_KINDS.map((kind) => `${kind} Action`),
  ];
  expect(kinds.filter((kind) => !(kind in STARTS))).toEqual([]);
});

for (const { kind, op, input, card: capabilities, mode, how, who } of starting)
  scenario(`really starts after everybody approved, once: ${kind}, ${mode}, ${who}`, async (f) => {
    if (who === "one approver") f.share([approval("owner")]);
    if (who === "one approver, combined approvals off") {
      f.unshare();
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
      f.flags.enabled = false;
      f.grant("garden", "bot", { asks: "owner" });
    }
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    const outside = vi.mocked(globalThis.fetch);
    const certs = outside.getMockImplementation()!;
    const called = vi.fn(() => new Response("ok"));
    outside.mockImplementation(async (to, init) =>
      String(to instanceof Request ? to.url : to).includes("bell.example.org") ? called() : certs(to, init),
    );
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    if (capabilities) putCard(f.sql, card("tool", { roomId: "garden", placeId: "box", capabilities }));
    const call = () =>
      f.op("bot", op, { ...input, ...how, ...(mode === "session" ? { key: f.thumbprint } : {}) });
    const starts = () => sent.mock.calls.length + called.mock.calls.length;

    const asked = await call();
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    // One approver answers a new request, or an Ask as before.
    const combined = asked.identityRequest === true;
    if (who === "two approvers") await both(f, asked.askId);
    else if (combined) await f.approve("owner", asked.askId);
    else {
      const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      const answer = await f.op("owner", "ask.answer", { askId: asked.askId, ...once });
      expect(answer).toMatchObject({ ok: true });
    }
    if (who.endsWith("off")) expect(combined).toBe(false);
    if (mode === "started") {
      // Nobody waits for a detached command, so the last approval starts it.
      await expect.poll(starts).toBe(1);
      expect((await call()).askId).not.toBe(asked.askId);
      expect(starts()).toBe(1);
      return;
    }
    expect(starts()).toBe(0);
    const answer = await call();
    expect(answer).toMatchObject({ ok: true, data: { kind: mode } });
    // The machine opens the Session with the command that everybody approved.
    if (mode === "session") {
      expect(await f.opens(answer.data)).toMatchObject({ ok: true, job: { spec: { argv: run } } });
      expect(await f.opens(answer.data)).toMatchObject({ ok: false });
    } else expect(starts()).toBe(1);
    if (combined)
      expect(await f.view("owner", asked.askId!)).toMatchObject({
        state: "consumed",
        // The machine reports the start of a Session itself.
        ran: { done: "well", started: "runs", session: "starts" }[mode],
      });
    // Its approvals are used, so the next one asks again.
    expect((await call()).askId).not.toBe(asked.askId);
    expect(starts()).toBe(mode === "session" ? 0 : 1);
  });

scenario("a detached command starts by itself once, and checks everything again", async (f) => {
  const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
  const started = () => sent.mock.calls.length;
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  const call = (more: object = {}) =>
    f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], detach: true, ...more });

  // One approver works as several do.
  f.share([approval("owner")]);
  const first = await call();
  expect(first).toMatchObject({ identityRequest: true, startsItself: true });
  const read = async () => (await f.op("bot", "ask.read", { askId: first.askId })).data;
  expect(await read()).toMatchObject({
    state: "pending",
    next: expect.stringMatching("do not send it again"),
    nextAction: { kind: "wait", onApproval: "startJob" },
  });
  await f.approve("owner", first.askId);
  await expect.poll(started).toBe(1);
  expect(await read()).toMatchObject({ state: "approved", nextAction: { kind: "followJob", cardId: "box" } });

  // kitshn keeps no value of a variable, so the caller sends this one again.
  const env = { env: { LEVEL: "private-value" } };
  await f.approve("owner", (await call(env)).askId);
  await f.settle();
  expect(started()).toBe(1);
  for (const table of ["request_operation_refs", "run_restarts"])
    expect(JSON.stringify(f.sql.exec("SELECT * FROM " + table).toArray())).not.toContain("private-value");
  expect(await call(env)).toMatchObject({ ok: true, data: { kind: "started" } });
  expect(started()).toBe(2);

  // The machine goes away before the last approval. The approvals wait for it, and the page says why.
  f.share(TWO);
  const [waits, late] = [(await call()).askId!, (await call({ cwd: "/tmp" })).askId!];
  f.sites.offline = true;
  await both(f, waits);
  await both(f, late);
  await expect
    .poll(() => f.view("owner", waits))
    .toMatchObject({ state: "ready", ran: "starts", why: expect.stringMatching("offline") });
  expect(started()).toBe(2);
  f.sites.offline = false;
  f.advance(60_000);
  await f.settle();
  await expect.poll(started).toBe(4);
  // Nothing is due any more.
  f.advance(HOUR / 4);
  await f.settle();
  expect(started()).toBe(4);
});

scenario("a share that ends before a detached command starts leaves nothing running", async (f) => {
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob");
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  const { askId } = await f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
  f.sites.offline = true;
  await both(f, askId);
  await f.settle();
  f.share(TWO, { level: "view" });
  f.sites.offline = false;
  f.advance(60_000);
  await f.settle();
  expect(sent).not.toHaveBeenCalled();
});

for (const [kind, caller] of Object.entries(CALLERS))
  scenario(`a detached command of each kind of caller starts, or nobody is asked: ${kind}`, async (f) => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    machineOf(f);
    if (caller.outcome === "starts" || kind === "site button") f.share(TWO, { who: caller.who });
    const asked = await send(f, caller);
    if (caller.outcome === "refused") {
      expect(asked).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(f.requests()).toEqual([]);
      return;
    }
    expect(asked).toMatchObject({ ok: false, startsItself: true });
    await both(f, asked.askId);
    await expect.poll(() => sent.mock.calls.length).toBe(1);
    expect(f.requests()).toEqual(["consumed"]);
    expect(f.sql.exec("SELECT caller FROM jobs").toArray()).toEqual([{ caller: caller.who }]);
  });

for (const [what, { kind, change }] of Object.entries(changes))
  scenario(`a detached command does not start once ${what} that asked`, async (f) => {
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob");
    machineOf(f);
    f.share(TWO, { who: CALLERS[kind].who });
    const asked = await send(f, CALLERS[kind]);
    f.sites.offline = true;
    await both(f, asked.askId);
    await f.settle();
    change(f);
    f.sites.offline = false;
    f.advance(60_000);
    await f.settle();
    expect(sent).not.toHaveBeenCalled();
    expect(f.requests()).not.toContain(null);
  });

describe("a detached command that waits for its machine", () => {
  const input = { cardId: "box", argv: ["ls"], detach: true };
  /** Kim asks with a login of their own, or an agent asks. Everybody approves while the machine is offline. */
  const waiting = async (f: Fixture, who: "kim" | "bot" = "kim") => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    f.sites.offline = false;
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    f.share(TWO, { who });
    const { askId } = await (who === "kim" ? f.own(who, "exec.run", input) : f.op(who, "exec.run", input));
    f.sites.offline = true;
    await both(f, askId);
    const page = () => f.view("owner", askId!);
    await expect.poll(page).toMatchObject({ state: "ready", why: expect.stringMatching("offline") });
    /** The machine is back, and kitshn tries again. */
    const back = async (after = 60_000) => {
      f.sites.offline = false;
      f.advance(after);
      await f.settle();
    };
    const open = () => f.requests().filter((closed) => closed === null).length;
    return { askId: askId!, page, back, open, started: () => sent.mock.calls.length };
  };

  for (const who of ["kim", "bot"] as const)
    scenario(`starts on exactly the approvals of its request: ${who}`, async (f) => {
      const { page, back, open, started } = await waiting(f, who);
      await back();
      await expect.poll(started).toBe(1);
      expect(await page()).toMatchObject({ state: "consumed", ran: "runs" });
      expect([f.requests(), open()]).toEqual([["consumed"], 0]);
      expect(f.sql.exec("SELECT caller FROM jobs").toArray()).toEqual([{ caller: who }]);
    });

  scenario("starts once when the alarm and the machine come together after a restart", async (f) => {
    const { started, open } = await waiting(f, "bot");
    f.restart();
    f.sites.offline = false;
    f.advance(60_000);
    const alarm = f.settle();
    f.cameOnline("box");
    f.cameOnline("box");
    await alarm;
    await expect.poll(started).toBe(1);
    f.advance(5 * 60_000);
    await f.settle();
    expect([started(), open()]).toEqual([1, 0]);
  });

  scenario("does not start on another share of its caller", async (f) => {
    const { started, back } = await waiting(f, "bot");
    f.unshare();
    f.grant("garden", "bot");
    await back();
    await back(5 * 60_000);
    expect(started()).toBe(0);
  });

  scenario("does not start on another share either when the machine connects twice", async (f) => {
    const { started, back } = await waiting(f, "bot");
    f.unshare();
    f.grant("garden", "bot");
    const reply = Promise.withResolvers<void>();
    vi.mocked(ConnectBridge.prototype.startJob).mockImplementationOnce(async () => {
      await reply.promise;
      return { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    });
    await back();
    await expect.poll(() => started() > 0 || !f.requests().includes(null)).toBe(true);
    f.cameOnline("box");
    f.advance(1000);
    await f.settle();
    reply.resolve();
    await back(5 * 60_000);
    expect(started()).toBeLessThanOrEqual(1);
  });

  scenario("keeps its input with combined approvals off, also through an ordinary request", async (f) => {
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "bot", { asks: "owner" });
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const call = () =>
      f.op("bot", "exec.run", {
        cardId: "box",
        argv: ["cat"],
        stdin: true,
        stdinByDefault: "drop",
        key: f.thumbprint,
      });
    const { askId } = await call();
    expect(
      await f.op("owner", "ask.answer", {
        askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      }),
    ).toMatchObject({ ok: true });
    const result = await call();
    expect(await f.opens(result.data)).toMatchObject({ ok: true, job: { spec: { stdin: true } } });
  });

  scenario("does not start when its hour ends during the last check", async (f) => {
    const { started, back } = await waiting(f, "bot");
    const real = ProductionKitshnV3.prototype as unknown as { requestHolds(): Promise<unknown> };
    const orig = real.requestHolds;
    const check = vi.spyOn(real, "requestHolds").mockImplementation(async function (this: typeof real) {
      f.advance(2000);
      return orig.call(this);
    });
    await back(HOUR - 1000);
    await expect.poll(() => check.mock.calls.length).toBeGreaterThan(0);
    await back(60000);
    expect(started()).toBe(0);
  });

  scenario("starts once when its caller sends it twice as the machine comes back", async (f) => {
    const { started, open } = await waiting(f, "bot");
    f.sites.offline = false;
    const call = () => f.op("bot", "exec.run", input);
    const retries = Promise.all([call(), call()]);
    f.cameOnline("box");
    await retries;
    await expect.poll(started).toBe(1);
    f.advance(60_000);
    await f.settle();
    expect(started()).toBe(1);
    expect(open()).toBeLessThanOrEqual(1);
  });

  scenario("does not call it started when the answer of the machine got lost", async (f) => {
    const { askId, started, back, page } = await waiting(f, "bot");
    vi.mocked(ConnectBridge.prototype.startJob).mockRejectedValue(new UnconfirmedJobRequest("lost reply"));
    await back();
    await expect.poll(page).toMatchObject({ ran: "unsure" });
    f.restart();
    await back(10 * 60_000);
    expect(started()).toBe(1);
    const read = await f.op("bot", "ask.read", { askId });
    expect(read.data.next).toMatch(/not known whether it started|has not started it yet/);
  });

  scenario("gets no input after the approvals, also when the caller got access meanwhile", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const call = (offers: object) =>
      f.op("bot", "exec.run", { cardId: "box", argv: ["cat"], key: f.thumbprint, ...offers });
    const asked = await call({ stdin: true, stdinByDefault: "drop" });
    expect(asked).toMatchObject({ withoutInput: true });
    const { askId } = asked;
    await both(f, askId);
    expect(await f.view("owner", askId!)).toMatchObject({ command: { input: "none" } });
    f.grant("garden", "bot");
    // What the command line sends once it knows.
    const answer = await call({ stdin: false });
    expect(answer).toMatchObject({ ok: true, data: { stdin: false } });
    expect(await f.opens(answer.data)).toMatchObject({ ok: true, job: { spec: { stdin: false } } });
  });

  scenario("waits on the same request from a second command line", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const call = (key: string) =>
      f.op("bot", "exec.run", {
        cardId: "box",
        argv: ["cat"],
        stdin: true,
        stdinByDefault: "drop",
        key,
      });
    const { askId } = await call("a".repeat(43));
    expect(askId).toBeDefined();
    expect(await call(f.thumbprint)).toMatchObject({ askId });
    expect(f.requests()).toEqual([null]);
    await both(f, askId);
    const answer = await call(f.thumbprint);
    expect(await f.opens(answer.data)).toMatchObject({ ok: true, job: { spec: { stdin: false } } });
  });

  scenario("does not call it started before the Session opens", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const call = () => f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], key: f.thumbprint });
    const { askId } = await call();
    await both(f, askId);
    expect(await call()).toMatchObject({ ok: true });
    expect(await f.view("owner", askId!)).toMatchObject({ ran: "waits" });
    const read = await f.op("bot", "ask.read", { askId });
    expect(read.data.next).toMatch(/not known whether it started|has not started it yet/);
  });

  scenario("starts for a workflow run, which ends long before the approvals", async (f) => {
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({
      code: 0,
      signal: null,
      stdout: "",
      stderr: "",
      truncated: false,
    });
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    f.share(TWO, { who: "shop" });
    const asked = await f.run("1", FILES, { name: "exec.run", input });
    expect(asked).toMatchObject({ startsItself: true });
    await both(f, asked.askId);
    await f.settle();
    await expect.poll(() => sent.mock.calls.length).toBe(1);
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("owes a start again when the same request is ready once more", async (f) => {
    // A verification can run out while the machine is offline. The next one makes the request ready again.
    const { askId } = await waiting(f, "bot");
    const call = {
      op: "exec.run",
      input,
      caller: { memberId: "bot" as MemberId, plugin: null, preview: false },
      provenBy: "",
    };
    endRestart(f.sql, askId);
    expect(restartOf(f.sql, askId)?.due).toBeUndefined();
    oweRestart(f.sql, askId, call, Date.now());
    expect(restartOf(f.sql, askId)?.due).toBeDefined();
  });

  scenario("starts as soon as its machine connects again", async (f) => {
    const { started } = await waiting(f);
    f.sites.offline = false;
    f.cameOnline("box");
    await expect.poll(started).toBe(1);
  });

  const ends: Record<string, (f: Fixture, askId: string) => Promise<unknown>> = {
    "signed out": (f) => f.identity("kim", "logout", {}),
    "ended by itself": async (f) => f.advance(6 * 60_000),
    "was somebody else (This wasn't me)": async (f, id) => {
      // From another sign-in of Kim.
      f.advance(1000);
      const login = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }));
      const { handle } = await login.json<{ handle: string }>();
      const closed = await f.post("kim", "/api/identity/disown", JSON.stringify({ requestId: id }), {
        "Kitshn-Login": handle,
      });
      expect(closed.status).toBe(200);
    },
    "took it back": async (f, askId) =>
      expect(await f.own("kim", "ask.cancel", { askId })).toMatchObject({ ok: true }),
    "lost it to an owner, who took it back": async (f, askId) =>
      expect(await f.own("owner", "ask.cancel", { askId })).toMatchObject({ ok: true }),
  };
  for (const [why, end] of Object.entries(ends))
    scenario(`never starts once the login that asked ${why}`, async (f) => {
      const { askId, back, open, started } = await waiting(f);
      await end(f, askId);
      await back();
      await back(HOUR / 4);
      expect([started(), open()]).toEqual([0, 0]);
      expect(f.sql.exec("SELECT 1 FROM jobs").toArray()).toEqual([]);
    });

  scenario("neither starts nor asks anew when somebody takes it back while kitshn starts it", async (f) => {
    const { askId, page, back, open, started } = await waiting(f);
    let taken: unknown;
    // kitshn sends the command itself, and somebody is faster than its check.
    const looks = vi
      .spyOn(ProductionKitshnV3.prototype as unknown as { lookUpNames(): Promise<void> }, "lookUpNames")
      .mockImplementation(async () => {
        looks.mockRestore();
        taken = await f.own("owner", "ask.cancel", { askId });
      });
    await back();
    const closed = (await page())!;
    await back(HOUR / 4);
    expect(taken).toMatchObject({ ok: true });
    expect([started(), open(), f.requests()]).toEqual([0, 0, ["cancelled"]]);
    expect(closed).toMatchObject({ state: "cancelled", takenBackBy: expect.any(String) });
    expect(closed).not.toHaveProperty("ran");
  });

  scenario("starts nothing when its login ends while the keys are read", async (f) => {
    const { back, started } = await waiting(f);
    const holds = vi
      .spyOn(ProductionKitshnV3.prototype as unknown as { requestHolds(): Promise<unknown> }, "requestHolds")
      .mockImplementation(async () => {
        await f.identity("kim", "logout", {});
        return () => true;
      });
    await back();
    expect(holds).toHaveBeenCalled();
    expect(started()).toBe(0);
  });

  scenario("asks once more when something changed, and the first page says so", async (f) => {
    const { page, back, open, started } = await waiting(f);
    // The page would now name another machine.
    putCard(f.sql, { ...card("box", { roomId: "garden", capabilities: { place: {} } }), name: "Other name" });
    await back();
    expect(await page()).toMatchObject({ ran: "refused", why: expect.stringMatching("new request waits") });
    for (let i = 0; i < 4; i++) await back(HOUR / 60);
    expect([started(), open(), f.requests().length]).toEqual([0, 1, 2]);
  });

  scenario("starts nothing during a Pause, and nothing after its hour", async (f) => {
    const { back, started } = await waiting(f, "bot");
    f.pause(true);
    await back();
    expect(started()).toBe(0);
    f.pause(false);
    await back(HOUR / 4);
    await expect.poll(started).toBe(1);
  });
  scenario("tries for an hour, also when nobody looked in the meantime", async (f) => {
    const { askId, back, started } = await waiting(f, "bot");
    f.pause(true);
    await back();
    f.pause(false);
    await back(HOUR + 60_000);
    await back(HOUR / 4);
    expect(started()).toBe(0);
    // The approvals still hold for the one who asked, who reads that they have to send it.
    const { data } = await f.op("bot", "ask.read", { askId });
    expect(data).toMatchObject({ state: "approved", nextAction: { kind: "retryExact" } });
    expect(await f.op("bot", "exec.run", input)).toMatchObject({ ok: true, data: { kind: "started" } });
    expect(started()).toBe(1);
  });
});

it("keeps a Session open only while kitshn prepares its check once, and then an error counts as no", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const prepared = Promise.withResolvers<void>();
  const waits: Promise<unknown>[] = [];
  const again = vi.fn();
  let answer: () => boolean = () => {
    throw new Error("not prepared");
  };
  const kitshn = Object.assign(Object.create(ProductionKitshnV3.prototype), {
    holdsFailed: new Map(),
    ctx: {
      storage: { sql: { exec: () => ({ toArray: () => [], one: () => ({}) }) } },
      waitUntil: (work: Promise<unknown>) => waits.push(work),
    },
    deployRequests: () => ({ holds: () => answer(), prepare: () => prepared.promise }),
    endLooks: () => undefined,
    pushGrants: again,
  }) as { sessionHolds: Holds };
  const holds = () => kitshn.sessionHolds(allOf("request"), 0);
  expect([holds(), holds()]).toEqual([true, true]);
  expect(waits).toHaveLength(1);
  prepared.resolve();
  await Promise.all(waits);
  expect(again).toHaveBeenCalledOnce();
  // It is prepared now, so a second error is no excuse.
  expect([holds(), holds()]).toEqual([false, false]);
  answer = () => true;
  expect(holds()).toBe(true);
  answer = () => false;
  expect(holds()).toBe(false);
});

scenario("a command runs once after its approvals, whether one person gives them or two", async (f) => {
  const done = { code: 0, signal: null, stdout: "ok", stderr: "", truncated: false };
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
  const at = { targetKind: "card", targetId: "box" } as const;
  const plain = {
    ...at,
    level: "control",
    ops: null,
    endsAt: null,
    asks: null,
    needsPasskey: false,
  } as const;
  putWire(f.sql, { ...plain, id: "jo-box", who: "jo" as MemberId });
  const ran = { ok: true, data: { kind: "done", stdout: "ok" } };
  let starts = 0;
  for (const requirements of [TWO, [approval("owner")]]) {
    f.share(requirements, at);
    const run = (more: object = {}) =>
      f.op("bot", "exec.run", { cardId: "box", argv: ["ls", "a b"], wait: true, ...more });
    const asked = await run();
    expect(await f.view("owner", asked.askId!)).toMatchObject({
      command: { argv: ["ls", "a b"], input: "none" },
    });
    if (requirements === TWO) await f.approve("jo", asked.askId);
    expect((await run()).askId).toBe(asked.askId);
    await f.approve("owner", asked.askId);
    expect(sent).toHaveBeenCalledTimes(starts);
    expect(await run()).toMatchObject(ran);
    expect(sent).toHaveBeenCalledTimes((starts += 1));
    const after = await f.view("owner", asked.askId!);
    expect(after).toMatchObject({ state: "consumed", ran: "well" });
    expect(JSON.stringify(after)).not.toContain('"ok"');
    // The approvals were for one run.
    expect((await run()).askId).not.toBe(asked.askId);

    // Without the share, its approvals start nothing.
    const late = await run({ cwd: "/tmp" });
    if (requirements === TWO) await f.approve("jo", late.askId);
    await f.approve("owner", late.askId);
    f.share(requirements, { ...at, level: "view" });
    expect(await run({ cwd: "/tmp" })).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(sent).toHaveBeenCalledTimes(starts);
  }
});

scenario("nobody is asked for two Actions to append at once", async (f) => {
  const ping = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/", method: "GET" };
  const input = { cardId: "api", append: { ping, pong: ping } };
  const asked = await f.op("bot", "actions.configure", input);
  if (asked.askId) {
    await both(f, asked.askId);
    expect((await f.op("bot", "actions.configure", input)).error?.message).toContain("Append exactly one");
  }
  expect(f.requests()).toEqual([]);
});

scenario("nobody is asked for a file of a Site that takes none", async (f) => {
  const file = {
    cardId: "site",
    id: "a".repeat(32),
    filename: "a.txt",
    contentType: "text/plain",
    sizeBytes: 5,
    sha256: await sha256("hello"),
  };
  const asked = await f.op("bot", "site.upload_add", file, "hello");
  if (asked.askId) {
    await both(f, asked.askId);
    expect((await f.op("bot", "site.upload_add", file, "hello")).error?.message).toContain("no Active Site");
  }
  expect(f.requests()).toEqual([]);
});

scenario("nobody is asked for a proxy on a Card that needs its machine route", async (f) => {
  const input = { cardId: "app", proxy: { baseUrl: "https://api.example.org" } };
  const asked = await f.op("bot", "proxy.configure", input);
  if (asked.askId) {
    await both(f, asked.askId);
    expect((await f.op("bot", "proxy.configure", input)).error?.message).toContain("keep the machine route");
  }
  expect(f.requests()).toEqual([]);
});

scenario("nobody is asked for a proxy whose key the caller reads only with approvals", async (f) => {
  putCard(f.sql, card("weather", { roomId: "garden" }));
  expect(
    await f.op("owner", "secrets.set", { cardId: "weather", key: "KEY", value: "fixture", preview: false }),
  ).toMatchObject({ ok: true });
  const input = {
    cardId: "weather",
    proxy: {
      baseUrl: "https://api.example.org",
      auth: { header: "x-api-key", key: "KEY" },
    },
  };
  const asked = await f.op("bot", "proxy.configure", input);
  if (asked.askId) {
    await both(f, asked.askId);
    expect(await f.op("bot", "proxy.configure", input)).toMatchObject({ ok: true });
    const { resolveProxy } = await import("../src/v3/kernel/proxy.ts");
    const resolved = await resolveProxy(
      {
        graph: loadGraph(f.sql),
        now: Date.now(),
        pauseMode: "off",
        reservedHosts: [],
        readSecret: async () => {
          throw Error("unexpected read");
        },
      },
      "owner" as MemberId,
      "weather",
      "GET",
    );
    expect(resolved).toMatchObject({
      ok: false,
      status: 403,
      message: expect.stringContaining("no longer reads"),
    });
  }
  expect(f.requests()).toEqual([]);
});

for (const what of ["pause", "unshare"] as const)
  scenario("a Card gets no repository when access ends while GitHub answers: " + what, async (f) => {
    f.grant(KITSHN_ROOM_ID, "jo");
    f.share(TWO, { targetId: KITSHN_ROOM_ID });
    const send = () => f.op("bot", "github.link_repo", { cardId: "api", repo: "acme/shop" });
    const asked = await send();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    let resolved = false;
    f.github.onResolve = () => {
      resolved = true;
      if (what === "pause") f.pause(true);
      else f.unshare();
    };
    const result = await send();
    expect(resolved).toBe(true);
    expect(
      Array.from(loadGraph(f.sql).cards.values()).find((c) => c.id === "api")?.capabilities.repo,
    ).toBeUndefined();
    expect(result.ok).toBe(false);
  });

describe("the accounts of an app under a share that needs two approvals", () => {
  const cardId = "seats";
  const accounts = {
    slots: [{ id: "max", provider: "anthropic", label: "Claude Max", required: true }],
    loginOp: "claude-accounts.login",
    authOrigins: ["https://claude.ai"],
  };
  const withSeats = (f: Fixture) => {
    f.sites.plugins = [
      {
        plugin: "claude-accounts",
        version: "1.0.0",
        external: true,
        capability: {},
        authOrigins: ["https://claude.ai"],
        ops: [
          { name: "claude-accounts.login", mode: "session", level: "control" },
          { name: "claude-accounts.logout", mode: "call", level: "control" },
        ],
      },
    ];
    f.restart();
    const capabilities = { accounts, "external:claude-accounts": {} };
    putCard(f.sql, card(cardId, { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
    f.share(TWO, { who: "kim" });
  };
  const login = (f: Fixture, passkey: boolean) =>
    f.as({ memberId: "kim", passkey }, "accounts.login", { cardId, slotId: "max", key: f.thumbprint });

  const signIn = (f: Fixture, key: string, input: object = {}, memberId = "kim") =>
    f.as({ memberId, passkey: true }, "accounts.login", { cardId, slotId: "max", key, ...input });
  const seat = (f: Fixture, changes: object = {}, id = cardId) => {
    const capabilities = { accounts: { ...accounts, ...changes }, "external:claude-accounts": {} };
    putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
  };

  scenario("concurrent windows get just one Session", async (f) => {
    withSeats(f);
    const key = await jwkThumbprint(await exportSessionJwk((await newSessionKey()).publicKey));
    const a = await signIn(f, key);
    const b = await login(f, true);
    expect(b.askId).toBe(a.askId);
    await both(f, a.askId);
    // Both windows go on by themselves.
    const ask = { intent: null, requestedDuration: "once", labels: null, noAsk: false, repeats: true };
    const goesOn = (each: string) =>
      f.as({ memberId: "kim", passkey: true, ask }, "accounts.login", { cardId, slotId: "max", key: each });
    const answers = await Promise.all([goesOn(f.thumbprint), goesOn(key)]);
    expect(answers.filter((each) => each.ok)).toHaveLength(1);
    expect(f.requests().filter((state) => state === "consumed")).toHaveLength(1);
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("a newly opened window of the same caller may use the approved login", async (f) => {
    withSeats(f);
    const key = await jwkThumbprint(await exportSessionJwk((await newSessionKey()).publicKey));
    const a = await signIn(f, key);
    await both(f, a.askId);
    const b = await login(f, true);
    expect(b.ok).toBe(true);
    expect(await f.opens(b.data)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("a different app, slot or caller cannot use the approvals", async (f) => {
    withSeats(f);
    const slots = [...accounts.slots, { ...accounts.slots[0]!, id: "other" }];
    seat(f, { slots });
    seat(f, { slots }, "second");
    f.shareAll([
      { id: "share", who: "kim", targetId: "garden", requirements: TWO },
      { id: "another", who: "bot", targetId: "garden", requirements: TWO },
    ]);
    const asked = await login(f, true);
    await both(f, asked.askId);
    for (const answer of [
      await signIn(f, f.thumbprint, { slotId: "other" }),
      await signIn(f, f.thumbprint, { cardId: "second" }),
      await signIn(f, f.thumbprint, {}, "bot"),
    ]) {
      expect(answer.ok).toBe(false);
      expect(answer.askId).not.toBe(asked.askId);
    }
    expect((await login(f, true)).ok).toBe(true);
  });

  for (const change of ["label", "provider", "loginOp", "machine"])
    scenario("approval ends on change of " + change, async (f) => {
      withSeats(f);
      const box = (key: string) =>
        putCard(
          f.sql,
          card("box", { roomId: "shed", capabilities: { place: { name: "box", machine: { key } } } }),
        );
      box("first");
      const asked = await login(f, true);
      await both(f, asked.askId);
      if (change === "machine") box("second");
      else if (change === "loginOp") {
        const loginOp = "claude-accounts.other";
        const plugin = f.sites.plugins![0] as { ops: object[] };
        plugin.ops.push({ name: loginOp, mode: "session", level: "control" });
        seat(f, { loginOp });
      } else seat(f, { slots: [{ ...accounts.slots[0]!, [change]: "changed" }] });
      const result = await login(f, true);
      expect(result.ok).toBe(false);
      expect(result.askId).not.toBe(asked.askId);
      expect(f.requests()).not.toContain("consumed");
    });

  scenario("no request when the manager has login but lacks logout", async (f) => {
    withSeats(f);
    (f.sites.plugins![0] as { ops: object[] }).ops.pop();
    const result = await f.as({ memberId: "kim" }, "accounts.logout", { cardId, slotId: "max" });
    expect(result.askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
  });

  scenario("no request when the login op no longer serves Sessions", async (f) => {
    withSeats(f);
    (f.sites.plugins![0] as { ops: { mode: string }[] }).ops[0]!.mode = "call";
    const result = await login(f, true);
    expect(result.askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
  });

  scenario("replacing all slots names the removed account", async (f) => {
    withSeats(f);
    const requested = await f.as({ memberId: "kim" }, "accounts.configure", {
      cardId,
      accounts: { slots: [] },
    });
    expect(requested.askId).toBeDefined();
    const decision = (await f.view("jo", requested.askId!))?.decision;
    expect(JSON.stringify(decision)).toContain("Claude Max");
  });

  scenario("ordinary and owner, identity turned off", async (f) => {
    withSeats(f);
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "kim", { asks: "owner" });
    f.restart();
    const input = { cardId, slotId: "max", key: f.thumbprint };
    expect((await f.op("kim", "accounts.login", input)).error?.code).toBe("passkey");
    expect(f.asks()).toEqual([]);
    expect((await f.op("owner", "accounts.login", input)).error?.code).toBe("passkey");
    expect((await signIn(f, f.thumbprint, {}, "owner")).ok).toBe(true);
    const asked = await login(f, true);
    expect(asked.askId).toBeDefined();
    expect(asked.identityRequest).toBeUndefined();
    const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await f.op("owner", "ask.answer", { askId: asked.askId, ...once })).ok).toBe(true);
    expect((await login(f, false)).error?.code).toBe("passkey");
    expect((await login(f, true)).ok).toBe(true);
    expect((await login(f, true)).ok).toBe(false);
  });

  for (const change of ["label", "provider", "loginOp", "machine"])
    scenario("Pass checks " + change + " at Session open", async (f) => {
      withSeats(f);
      const box = (key: string) =>
        putCard(
          f.sql,
          card("box", { roomId: "shed", capabilities: { place: { name: "box", machine: { key } } } }),
        );
      box("first");
      const asked = await login(f, true);
      await both(f, asked.askId);
      const grant = await login(f, true);
      expect(grant.ok).toBe(true);
      if (change === "machine") box("second");
      else if (change === "loginOp") seat(f, { loginOp: "claude-accounts.other" });
      else seat(f, { slots: [{ ...accounts.slots[0]!, [change]: "changed" }] });
      expect((await f.opens(grant.data)).ok).toBe(false);
    });

  scenario("direct map dispatch fresh passkey with a request id", async (f) => {
    withSeats(f);
    const send = () =>
      f.as(
        {
          verifier: "person",
          externalId: "kim@example.com",
          passkey: true,
          issuedAt: Math.floor(Date.now() / 1000),
        },
        "accounts.login",
        { cardId, slotId: "max", key: f.thumbprint },
      );
    const asked = await send();
    expect(asked).toMatchObject({ ok: false, identityRequest: true });
    await both(f, asked.askId);
    const grant = await send();
    expect(grant).toMatchObject({ ok: true });
    expect(await f.opens(grant.data)).toMatchObject({ ok: true });
  });

  scenario("an expired passkey after both approvals leaves them for a fresh retry", async (f) => {
    withSeats(f);
    const now = () => Math.floor(Date.now() / 1000);
    const send = (issuedAt: number) =>
      f.as({ verifier: "person", externalId: "kim@example.com", passkey: true, issuedAt }, "accounts.login", {
        cardId,
        slotId: "max",
        key: f.thumbprint,
      });
    const then = now();
    const asked = await send(then);
    await both(f, asked.askId);
    f.advance(11 * 60_000);
    expect((await send(then)).error?.code).toBe("passkey");
    expect(f.requests()).toEqual([null]);
    expect((await send(now())).ok).toBe(true);
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("no slot details without a share, card errors as on the base", async (f) => {
    withSeats(f);
    f.unshare();
    for (const passkey of [true, false]) {
      const send = (target: string, slotId: string) =>
        f.as({ memberId: "kim", passkey }, "accounts.login", { cardId: target, slotId, key: f.thumbprint });
      const result = await send(cardId, "max");
      expect(result.ok).toBe(false);
      expect(await send(cardId, "none")).toEqual(result);
      expect(result.error?.code).toBe("refused");
      expect((await send("absent", "none")).error?.code).toBe("not-found");
    }
    expect(f.requests()).toEqual([]);
  });

  scenario("an external machine plugin cannot add another accounts operation", async (f) => {
    withSeats(f);
    f.sites.plugins = [
      {
        plugin: "accounts",
        version: "1.0.0",
        external: true,
        ops: [{ name: "accounts.check", mode: "call", level: "use" }],
      },
    ];
    putCard(
      f.sql,
      card(cardId, { roomId: "garden", placeId: "box", capabilities: { "external:accounts": {} } }),
    );
    f.restart();
    for (const op of ["accounts.check", "accounts.use.max"]) {
      const result = await f.op("kim", op, { cardId });
      expect(result.ok).toBe(false);
      expect(result.askId).toBeUndefined();
    }
    expect(f.requests()).toEqual([]);
  });

  scenario("an ordinary token caller cannot use accounts.login without a passkey", async (f) => {
    withSeats(f);
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "bot", { asks: "owner" });
    f.restart();
    const result = await f.op("bot", "accounts.login", { cardId, slotId: "max", key: f.thumbprint });
    expect(result.error?.code).toBe("passkey");
    expect(f.asks()).toEqual([]);
  });

  scenario("asks for the passkey first, then the others, and signs in in the same attempt", async (f) => {
    withSeats(f);
    // Without a fresh passkey nobody is asked.
    expect(await login(f, false)).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(f.requests()).toEqual([]);
    const { askId } = await login(f, true);
    const seen = await f.view("jo", askId!);
    const lines = seen!.decision!.lines.map((line) => line.text).join("\n");
    expect(lines).toContain('The account "Claude Max" of anthropic');
    expect(lines).toContain("kitshn does not know which one it is, and not whether the old login stays.");
    expect(seen!.decision!.undo).toEqual({ lost: "If the old login goes, kitshn cannot bring it back." });
    await both(f, askId);
    // The passkey is too old by now: it is asked for again, and the approvals still count.
    expect(await login(f, false)).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(f.requests()).toEqual([null]);
    const opened = await login(f, true);
    expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(await f.opens(opened.data)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
    // Each sign-in needs its own approvals.
    expect((await login(f, true)).askId).not.toBe(askId);
  });

  scenario("spends no ordinary approval on a sign-in without a fresh passkey", async (f) => {
    withSeats(f);
    f.unshare();
    f.grant("garden", "kim", { asks: "owner" });
    const used = () =>
      f.sql.exec("SELECT count(*) AS n FROM asks WHERE json_extract(spec,'$.usedAt') IS NOT NULL").one()["n"];
    expect(await login(f, false)).toMatchObject({ ok: false, error: { code: "passkey" } });
    const { askId } = await login(f, true);
    const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await f.op("owner", "ask.answer", { askId, ...once })).toMatchObject({ ok: true });
    expect(await login(f, false)).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(used()).toBe(0);
    expect(await login(f, true)).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(used()).toBe(1);
  });

  scenario("closes a sign-in whose share is gone before the window opens", async (f) => {
    withSeats(f);
    await both(f, (await login(f, true)).askId);
    const { data } = await login(f, true);
    f.unshare();
    expect(await f.opens(data)).toMatchObject({ ok: false });
  });

  scenario("signs out and configures once each", async (f) => {
    withSeats(f);
    f.share(TWO);
    await once(f, "accounts.logout", { cardId, slotId: "max" }, /The account "Claude Max" of anthropic/);
    expect(f.sites.calls).toEqual(["claude-accounts.logout"]);
    const slots = [{ ...accounts.slots[0]!, label: "Claude Pro" }];
    await once(f, "accounts.configure", { cardId, accounts: { ...accounts, slots } }, /Claude Pro/);
  });

  scenario("asks nobody for what cannot work", async (f) => {
    withSeats(f);
    f.share(TWO);
    const refused = async (op: string, input: object, says: string) => {
      const { error, askId } = await f.op("bot", op, { cardId, ...input });
      expect(askId, op).toBeUndefined();
      expect(error?.message, op).toContain(says);
    };
    await refused("accounts.logout", { slotId: "none" }, "has no account slot none");
    await refused(
      "accounts.configure",
      { accounts: { ...accounts, authOrigins: ["https://evil.example"] } },
      "declares no login origin",
    );
    f.sites.plugins = [];
    f.restart();
    await refused("accounts.logout", { slotId: "max" }, "reports no claude-accounts");
    expect(f.requests()).toEqual([]);
  });
});

describe("a look inside for an hour", () => {
  const LOOK_LINES = [
    "Shows its Jobs, of everybody: what ran, who started it, and how it ended.",
    "Reads what its Jobs wrote, also those of other people.",
    "Shows its settings, its addresses, and its last changes and Jobs. For a machine, those of all its apps.",
    "Shows the memory and processor time that it uses, and its deploys.",
  ];
  const cardId = "app";
  const all = ["jobs.list", "jobs.output", "diagnostics.read", "compose.stats"] as const;
  const look = (f: Fixture, ops: readonly string[] = all, who = "bot") =>
    f.op(who, "card.look", { cardId, ops });
  const jobs = (f: Fixture, who = "bot") => f.op(who, "jobs.list", { cardId });
  const looks = (f: Fixture) => openLooks(f.sql, Date.now());
  const shares = (f: Fixture) => f.sql.exec("SELECT * FROM wires ORDER BY id").toArray();
  const opened = async (f: Fixture, ops?: readonly string[]) => {
    const asked = await look(f, ops);
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await look(f, ops);
    expect(done).toMatchObject({ ok: true, data: { endsAt: expect.any(Number) } });
    return done.data as { request: string; endsAt: number };
  };

  scenario("opens exactly what its page says, for one hour, on one request", async (f) => {
    const { askId } = await look(f);
    const seen = await f.view("jo", askId!);
    expect(seen).toMatchObject({
      op: "card.look",
      decision: { access: { ms: HOUR }, undo: { lost: expect.stringContaining("stays known") } },
    });
    expect(seen!.decision!.lines.filter(({ kind }) => kind !== "detail").map((line) => line.text)).toEqual([
      ...LOOK_LINES,
    ]);
    expect(looks(f)).toEqual([]);
    const before = shares(f);
    const { request, endsAt } = await opened(f);
    expect(looks(f)).toEqual([{ id: request, caller: "bot", cardId, ops: all, until: endsAt }]);
    // It is no share, so nothing that kitshn does with shares happens to it.
    expect(shares(f)).toEqual(before);
    for (let n = 0; n < 3; n++) expect(await jobs(f)).toMatchObject({ ok: true });
    expect(await f.op("bot", "diagnostics.read", { cardId })).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
    // Nothing else: a command still asks, and another person still may not.
    expect(await f.op("bot", "card.set_tags", { cardId, tags: ["archived"] })).toMatchObject(asks);
    expect((await jobs(f, "kim")).ok).toBe(false);
    f.advance(HOUR + 1000);
    expect((await jobs(f)).ok).toBe(false);
    expect(await look(f)).toMatchObject(asks);
  });

  scenario("opens with the first read of any part, which then answers, and so does the rest", async (f) => {
    const asked = await jobs(f);
    expect(asked).toMatchObject(asks);
    // Another part, or the button on the map, joins the same request.
    expect((await f.op("bot", "compose.stats", { cardId })).askId).toBe(asked.askId);
    const seen = await f.view("jo", asked.askId!);
    expect(seen!.op).toBe("card.look");
    await f.approve("owner", asked.askId);
    expect((await jobs(f)).askId).toBe(asked.askId);
    await f.approve("jo", asked.askId);
    expect(looks(f)).toEqual([]);
    expect(await jobs(f)).toMatchObject({ ok: true, data: { jobs: expect.any(Array) } });
    expect(looks(f)).toHaveLength(1);
    expect(await f.op("bot", "diagnostics.read", { cardId })).toMatchObject({ ok: true });
    expect(await f.op("bot", "actions.schedules", { cardId })).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
    f.advance(HOUR + 1000);
    expect(await jobs(f)).toMatchObject(asks);
  });

  const HOURS_END: Record<string, (f: Fixture) => unknown> = {
    "somebody removes the share that it rests on": (f) => f.unshare(),
    "that share gets narrower": (f) => f.share(TWO, { level: "view" }),
    "that share needs somebody else": (f) => f.share([approval("jo"), approval("kim")]),
    "that share gets an earlier end": (f) => f.share(TWO, { endsAt: Date.now() + HOUR / 4 }),
    "an approver may not approve any more": (f) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
    "the card moves to a Room that the share does not reach": (f) =>
      f.sql.exec("UPDATE cards SET room_id='shed' WHERE id='app'"),
    "another token takes the place of the caller": (f) =>
      putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "other", body: {} }),
  };
  for (const [what, happens] of Object.entries(HOURS_END))
    scenario(`ends when ${what}`, async (f) => {
      await opened(f);
      f.changed();
      expect(looks(f)).toHaveLength(1);
      await happens(f);
      f.changed();
      expect(looks(f)).toEqual([]);
      expect((await jobs(f)).ok).toBe(false);
    });

  scenario("ends with the share that it rests on, also before the alarm runs", async (f) => {
    f.share(TWO, { endsAt: Date.now() + HOUR / 4 });
    await opened(f);
    expect(await jobs(f)).toMatchObject({ ok: true });
    f.advance(HOUR / 2);
    expect((await jobs(f)).ok).toBe(false);
    expect(looks(f)).toEqual([]);
  });

  scenario("is nothing that its caller can pass on", async (f) => {
    const { endsAt } = await opened(f);
    // The strongest case: a share of their own lets them share without anybody.
    f.grant("garden", "bot", { ops: ["wire.set", "wire.share", "wire.delete"] });
    const wire = { targetKind: "card", targetId: cardId, level: "control", needsPasskey: false, asks: null };
    for (const [op, input] of [
      ["wire.set", { ...wire, wireId: null, who: "kim", ops: ["jobs.list"], endsAt }],
      ["wire.set", { ...wire, wireId: null, who: "bot", ops: ["jobs.list"], endsAt: null }],
      ["wire.share", { ...wire, who: [{ memberId: "kim" }], ops: ["jobs.list"], endsAt }],
    ] as const) {
      const answer = await f.op("bot", op, input);
      expect(answer.ok, `${op} ${JSON.stringify(input)}`).toBe(false);
      expect(answer.error?.code, JSON.stringify(answer)).not.toBe("internal");
    }
  });

  scenario(
    "ends by a button of the one who looks or of whoever controls the card, and says so",
    async (f) => {
      for (const who of ["bot", "owner", "jo"]) {
        const { request } = await opened(f);
        const end = (as: string) => f.op(as, "card.look_end", { cardId, request });
        expect((await end("kim")).ok).toBe(false);
        const { ok, data } = await end(who);
        expect(ok, who).toBe(true);
        expect(looks(f)).toEqual([]);
        expect((await jobs(f)).ok).toBe(false);
        const summaries = f.sql.exec("SELECT summary FROM changes ORDER BY id DESC LIMIT 2").toArray();
        expect(summaries.map(({ summary }) => summary)).toEqual([
          "card.look_end app",
          expect.stringMatching(/^card\.look app \d+$/),
        ]);
        // Undo brings nothing back, and a second end says that it is over.
        expect((await f.op("owner", "change.undo", { changeId: data.changeId })).ok).toBe(false);
        expect(looks(f)).toEqual([]);
        expect(await end("owner")).toMatchObject({ error: { code: "not-found" } });
      }
    },
  );

  scenario("shows to the one who looks and to whoever controls the card, and to nobody else", async (f) => {
    const { request, endsAt } = await opened(f);
    const seen = (who: string) =>
      readState(f.sql, loadGraph(f.sql), who as MemberId, Date.now()).looks?.map(({ id, until }) => [
        id,
        until,
      ]);
    for (const who of ["bot", "owner", "jo"]) expect(seen(who), who).toEqual([[request, endsAt]]);
    f.shareWith("kim");
    expect(seen("kim")).toBeUndefined();
    // Whoever controls the card only with approvals needs them for the look of somebody else too.
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
    const end = () => f.own("kim", "card.look_end", { cardId, request });
    const { askId } = await end();
    expect(askId).toBeDefined();
    expect(looks(f)).toHaveLength(1);
    await both(f, askId);
    expect(await f.own("kim", "card.look_end", { cardId, request }, { parent: askId! })).toMatchObject({
      ok: true,
    });
    expect(looks(f)).toEqual([]);
  });

  scenario("closes its Sessions when the hour is over, by the alarm alone", async (f) => {
    await opened(f);
    f.advance(HOUR + 1000);
    expect(looks(f)).toEqual([]);
    expect(looksToEnd(f.sql, Date.now())).toHaveLength(1);
    await f.settle();
    expect(looksToEnd(f.sql, Date.now())).toEqual([]);
  });

  scenario("is over for good once somebody switches combined approvals off", async (f) => {
    await opened(f);
    const to = (state: "on" | "off") => {
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state }));
      f.flags.enabled = state === "on";
      f.changed();
    };
    to("off");
    expect(looksToEnd(f.sql, Date.now())).toEqual([]);
    to("on");
    expect(looks(f)).toEqual([]);
    expect(await jobs(f)).toMatchObject(asks);
  });

  scenario("never comes back, whatever does", async (f) => {
    for (const [away, back] of [
      ["UPDATE cards SET room_id='shed' WHERE id='app'", "UPDATE cards SET room_id='garden' WHERE id='app'"],
      ["UPDATE wires SET level='view' WHERE id='jo'", "UPDATE wires SET level='control' WHERE id='jo'"],
    ] as const) {
      await opened(f);
      f.sql.exec(away);
      f.changed();
      f.sql.exec(back);
      f.changed();
      expect(await jobs(f), away).toMatchObject(asks);
      expect(looks(f)).toEqual([]);
    }
  });

  scenario("asks for each read of a workflow run by itself, and opens nothing for another run", async (f) => {
    f.share(TWO, { who: "shop" });
    const read = (run: string, more: object = {}) =>
      f.as({ ...REPO, oidcRunId: run, ...more }, "jobs.list", { cardId });
    const asked = await read("1");
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect((await f.view("jo", asked.askId!))!.op).toBe("jobs.list");
    await both(f, asked.askId);
    const other = await read("2");
    expect(other.ok).toBe(false);
    expect(await read("1")).toMatchObject({ ok: true });
    expect(looks(f)).toEqual([]);
    expect((await read("1", { oidcEvent: "pull_request", oidcPr: "4" })).ok).toBe(false);
    expect((await f.as(REPO, "card.look", { cardId, ops: ["jobs.list"] })).askId).toBeUndefined();
  });

  scenario("asks nobody for a look when a page only looks, and leaves the approvals for a tap", async (f) => {
    f.share(TWO, { who: "kim" });
    const read = (noAsk: boolean, parent?: string) =>
      f.own("kim", "jobs.list", { cardId }, { noAsk, ...(parent ? { parent } : {}) });
    expect(await read(true)).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(f.requests()).toEqual([]);
    const { askId } = await read(false);
    await both(f, askId);
    expect((await read(true)).ok).toBe(false);
    expect(looks(f)).toEqual([]);
    expect(await read(false, askId)).toMatchObject({ ok: true });
  });

  scenario("opens no look for a caller that can hold no share, and no word about the card", async (f) => {
    putMember(f.sql, { kind: "leaf", id: "client", verifier: "oauth", externalId: "client", body: {} });
    f.share(TWO, { who: "client" });
    const { error, askId } = await f.as(CALLERS.oauth.as!, "jobs.list", { cardId });
    expect(askId).toBeUndefined();
    expect(error?.code).toBe("refused");
    f.unshare();
    const without = await jobs(f);
    expect(without.askId).toBeUndefined();
    expect(without.error?.message).not.toContain("look");
    expect(f.requests()).toEqual([]);
  });

  scenario("never lengthens itself, and gives nobody a share for what they can read", async (f) => {
    const { endsAt } = await opened(f, ["jobs.list"]);
    const before = f.requests().length;
    f.advance(HOUR / 2);
    for (const [ops, who] of [
      [["jobs.list"], "bot"],
      [["jobs.list", "jobs.output"], "bot"],
      [["jobs.list"], "jo"],
    ] as const)
      expect(await look(f, ops, who)).toMatchObject({
        ok: false,
        error: { code: "invalid", message: expect.stringContaining("without a look inside: jobs.list") },
      });
    f.grant("garden", "kim", { needsPasskey: true });
    expect((await look(f, ["jobs.list"], "kim")).ok).toBe(false);
    expect(f.requests()).toHaveLength(before);
    expect(looks(f).map(({ until }) => until)).toEqual([endsAt]);
  });

  scenario("asks nobody for what the card does not have", async (f) => {
    expect(await look(f, ["service.logs"])).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("nothing for service.logs") },
    });
    expect(f.requests()).toEqual([]);
  });

  scenario(
    "ends at once when somebody removes the share, and gives nothing to a share that covers less",
    async (f) => {
      await opened(f);
      f.unshare();
      f.changed();
      expect((await jobs(f)).ok).toBe(false);
      f.share(TWO, { ops: ["jobs.list"] });
      expect((await look(f, ["jobs.list", "jobs.output"])).askId).toBeUndefined();
      expect(await look(f, ["jobs.list"])).toMatchObject(asks);
    },
  );

  scenario("leaves an ordinary share its own way: each read asks, and a look asks nobody", async (f) => {
    for (const on of [true, false]) {
      f.unshare();
      if (!on) {
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
        f.flags.enabled = false;
        f.restart();
      }
      f.grant("garden", "kim", { asks: "owner" });
      expect((await look(f, ["jobs.list"], "kim")).askId).toBeUndefined();
      const asked = await f.op("kim", "jobs.list", { cardId });
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(f.asks().find(({ id }) => id === asked.askId)).toBeDefined();
      if (on) f.share(TWO);
    }
  });
  scenario("reading one's own Job still needs no approval", async (f) => {
    const at = Date.now();
    putJob(f.sql, {
      id: "job1",
      placeId: "box",
      cardId,
      kind: "deploy",
      caller: "bot",
      state: "succeeded",
      progress: {},
      summary: null,
      createdAt: at,
      endedAt: at,
    });
    const mine = await f.op("bot", "jobs.get", { cardId, jobId: "job1" });
    expect(mine, JSON.stringify(mine)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual([]);
  });
  scenario("Pause ends the hour even after Resume", async (f) => {
    await opened(f);
    f.pause(true);
    f.changed();
    f.pause(false);
    f.changed();
    expect(await jobs(f)).toMatchObject(asks);
  });
  scenario("a look does not change how other Cards or commands work", async (f) => {
    await opened(f);
    expect(await f.op("bot", "jobs.list", { cardId: "api" })).toMatchObject(asks);
    expect(await f.op("bot", "card.set_tags", { cardId, tags: ["archived"] })).toMatchObject(asks);
    expect((await f.op("bot", "jobs.list", { cardId: "box" })).ok).toBe(false);
  });
  scenario("a live Compose log still depends on the original end time before the alarm", async (f) => {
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
    f.share(TWO, { endsAt: Date.now() + HOUR / 4 });
    await opened(f, ["compose.logs_live"]);
    const streamed = await f.op("bot", "compose.logs_live", { cardId, key: f.thumbprint });
    expect(streamed).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(await f.opens(streamed.data)).toMatchObject({ ok: true });
    const job = streamed.data.jobId;
    f.report(job, { kind: "start" });
    const revoked = () =>
      currentProjection(f.sql)!.compileOffline(
        (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).get("box" as never) ?? [],
      );
    expect(revoked()).toEqual([]);
    f.advance(HOUR / 2);
    const beforeAlarm = revoked();
    f.changed();
    expect(revoked(), "after publishing").toEqual([job]);
    expect(beforeAlarm, "before publishing").toEqual([job]);
  });
  scenario("lockdown ends the hour even after Resume", async (f) => {
    await opened(f);
    putMeta(f.sql, PAUSE_MODE_KEY, "lockdown");
    f.changed();
    f.pause(false);
    f.changed();
    expect(await jobs(f)).toMatchObject(asks);
  });
  scenario("the first share's shorter time also bounds a Pass already issued for live logs", async (f) => {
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
    f.share(TWO, { endsAt: Date.now() + 5000 });
    await opened(f, ["compose.logs_live"]);
    const stream = await f.op("bot", "compose.logs_live", { cardId, key: f.thumbprint });
    expect(stream).toMatchObject({ ok: true, data: { kind: "session" } });
    f.advance(6000);
    expect(await f.opens(stream.data)).toMatchObject({ ok: false });
  });
  scenario("replacing the caller's computer closes its hour", async (f) => {
    machineOf(f);
    f.share(TWO, { who: "studio" });
    const read = () => f.as(CALLERS.place.as!, "jobs.list", { cardId });
    const asked = await read();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    machineOf(f, "new.access");
    f.changed();
    const result = await f.as({ verifier: "token", externalId: "new.access" }, "jobs.list", { cardId });
    expect(result, "read by the new computer " + JSON.stringify(result)).toMatchObject(asks);
    expect(looks(f)).toEqual([]);
  });
  scenario("changing the app driver does not add the new driver's logs", async (f) => {
    await opened(f);
    putCard(
      f.sql,
      card(cardId, { roomId: "garden", placeId: "box", capabilities: { workload: { driver: "service" } } }),
    );
    f.changed();
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [{ name: "service.logs", mode: "call", level: "use" }],
      },
    ];
    f.restart();
    const logs = (input: object) => f.op("bot", "service.logs", { cardId, ...input });
    expect(await logs({})).toMatchObject(asks);
    // A call that its own input stops asks nobody.
    const before = f.requests().length;
    expect(await f.op("bot", "jobs.get", { cardId, jobId: 1 })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(f.requests()).toHaveLength(before);
  });
  scenario("an unfinished request can be disowned before the hour starts", async (f) => {
    f.share(TWO, { who: "kim" });
    const asked = await f.own("kim", "jobs.list", { cardId });
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    f.advance(1000);
    const login = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }));
    const { handle } = await login.json<{ handle: string }>();
    const closed = await f.post("kim", "/api/identity/disown", JSON.stringify({ requestId: asked.askId }), {
      "Kitshn-Login": handle,
    });
    expect(closed.status).toBe(200);
    expect((await f.op("kim", "jobs.list", { cardId })).ok).toBe(false);
    expect(looks(f)).toEqual([]);
  });
  scenario("the jobs approval for a workflow is separate from an attested place's", async (f) => {
    machineOf(f);
    f.share(TWO, { who: "shop" });
    putMember(f.sql, {
      kind: "leaf",
      id: "agent",
      verifier: "place",
      externalId: "box/agent:acme/shop",
      body: {},
    });
    f.shareAll([{ id: "also", targetId: "garden", who: "agent", requirements: TWO }]);
    const asked = await f.as(REPO, "jobs.list", { cardId });
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const other = await f.as({ memberId: "agent" }, "jobs.list", { cardId });
    expect(other).toMatchObject(asks);
    expect(other.askId).not.toBe(asked.askId);
    expect(await f.as(REPO, "jobs.list", { cardId })).toMatchObject({ ok: true });
  });
  for (const op of ["compose.stats", "place.stats", "actions.schedules", "diagnostics.read"] as const)
    scenario("a workflow can request its own " + op, async (f) => {
      f.share(TWO, { who: "shop" });
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      const asked = await f.as(REPO, op, { cardId: op === "place.stats" ? "box" : "app" });
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      expect((await f.view("jo", asked.askId!))!.op).toBe(op);
    });
  scenario("a machine look names the disk and deployments of all apps on the machine", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const asked = await f.op("bot", "place.stats", { cardId: "box" });
    expect(asked).toMatchObject(asks);
    const lines = (await f.view("jo", asked.askId!))!.decision!.lines.map((line) => line.text);
    expect(lines.join(" ")).toMatch(/disk/i);
    expect(lines.join(" ")).toMatch(/deploy/i);
  });
  scenario("a Jobs list alone does not promise output or schedules", async (f) => {
    f.share(TWO, { ops: ["jobs.list"] });
    const asked = await jobs(f);
    expect(asked).toMatchObject(asks);
    const lines = (await f.view("jo", asked.askId!))!.decision!.lines.map((line) => line.text);
    expect(lines.join(" ")).not.toMatch(/what they wrote|when the next ones run/i);
  });
  scenario("a look ends after its Card goes to Private and is restored", async (f) => {
    await opened(f);
    const moved = await f.op("owner", "card.move", { cardId, toRoomId: "private" });
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
    const restored = await f.op("owner", "change.undo", { changeId: moved.data.changeId });
    expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true });
    expect(await jobs(f)).toMatchObject(asks);
  });
  scenario("a guest goes away with the last share even while an hour is open", async (f) => {
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "kim@example.com",
      body: { name: "Kim", guest: true },
    });
    f.share(TWO, { who: "kim" });
    const read = () => f.op("kim", "jobs.list", { cardId: "app" });
    const asked = await read();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    f.unshare();
    f.changed();
    expect(f.sql.exec("SELECT id FROM wires WHERE who='kim'").toArray()).toEqual([]);
    expect(f.sql.exec("SELECT id FROM members WHERE id='kim'").toArray()).toEqual([]);
  });
  scenario("a restored Card does not bring back a look", async (f) => {
    const read = () => f.op("bot", "jobs.list", { cardId });
    const asked = await read();
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    const removed = await f.op("owner", "card.delete", { cardId });
    expect(removed, JSON.stringify(removed)).toMatchObject({ ok: true });
    expect((await read()).ok).toBe(false);
    const restored = await f.op("owner", "change.undo", { changeId: removed.data.changeId });
    expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true });
    expect(await read()).toMatchObject(asks);
  });
});

describe("settings and Site data under a share that needs two approvals", () => {
  const cardId = "site";

  scenario("changes the features and the data of a Site once each", async (f) => {
    const active = { kv: true, state: true, collections: { items: { read: "view", write: "use" } } };
    await once(f, "site.configure", { cardId, active }, /Active Site features/);
    await once(f, "site.kv_set", { cardId, key: "score", value: { best: 4711 } }, /set the key score/);
    await once(f, "site.kv_patch", { cardId, key: "score", patch: { best: 1 } }, /change the key score/);
    await once(f, "site.kv_delete", { cardId, key: "score" }, /delete the key score/);
    const row = { cardId, collection: "items", action: "create", id: "one", data: { name: "Pear" } };
    await once(f, "site.rows_mutate", row, /collection items/);
    await once(
      f,
      "site.import",
      { cardId, snapshot: { version: 1, rows: [] } },
      /every entry of the app with 0 others/,
    );
  });

  scenario("runs one query once, with all that decides what it finds on its page", async (f) => {
    const active = { collections: { items: { read: "view", write: "use" } } };
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    const row = { cardId, collection: "items", action: "create", id: "one", data: { name: "Pear" } };
    expect(await f.op("owner", "site.rows_mutate", row)).toMatchObject({ ok: true });
    const query = {
      cardId,
      sql: "SELECT id FROM rows\nWHERE data_json->>'name' = :name;",
      params: { name: "Pear", n: 1, text: "1", old: false, none: null },
    };
    const asked = await f.op("bot", "site.sql", query);
    const seen = await f.view("jo", asked.askId!);
    // Alone, so nothing in it can look like the words around it.
    expect(seen!.command).toEqual({
      argv: [query.sql],
      query: true,
      facts: [
        { label: "Value name, a text", value: "Pear" },
        { label: "Value n", value: "1" },
        { label: "Value text, a text", value: "1" },
        { label: "Value old", value: "no" },
        { label: "Value none", value: "empty" },
      ],
      variables: [],
      input: "none",
    });
    await both(f, asked.askId);
    const other = await f.op("bot", "site.sql", { ...query, params: { ...query.params, name: "Plum" } });
    expect(other).toMatchObject(asks);
    expect(other.askId).not.toBe(asked.askId);
    expect(await f.op("bot", "site.sql", query)).toMatchObject({ ok: true, data: { rows: [{ id: "one" }] } });
    expect((await f.op("bot", "site.sql", query)).askId).not.toBe(asked.askId);
    const before = f.requests().length;
    for (const [sql, says] of [
      ["SELECT nme FROM rows", "no such column: nme"],
      ["DELETE FROM rows", "SELECT"],
      ["SELECT id FROM rows WHERE id = :one", "The query uses :one"],
    ] as const)
      expect(await f.op("bot", "site.sql", { cardId, sql })).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining(says) },
      });
    expect(f.requests()).toHaveLength(before);
  });

  /** A Site with files, and what a copy of it on two approvals gave the bot. */
  const copied = async (f: Fixture) => {
    // The data of a Site outlives a test, so each one has its own.
    const cardId = crypto.randomUUID();
    putCard(f.sql, card(cardId, { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    const active = { kv: true, uploads: { enabled: true, create: "use", read: "view" } };
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    const add = async (id: string, body: string) =>
      expect(
        await f.op(
          "owner",
          "site.upload_add",
          {
            cardId,
            id,
            filename: `${id}.txt`,
            contentType: "text/plain",
            sizeBytes: body.length,
            sha256: await sha256(body),
            createdAt: 1,
          },
          body,
        ),
      ).toMatchObject({ ok: true });
    await add("one", "first");
    await add("two", "second");
    const take = () => f.op("bot", "site.export", { cardId });
    const asked = await take();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const copy = await take();
    expect(copy).toMatchObject({ ok: true, data: { uploads: [{ id: "one" }, { id: "two" }] } });
    const files = copy.data.files as Record<string, string>;
    const read = (id: string, more: object = {}, who = "bot") =>
      f.op(who, "site.upload_read", { cardId, id, copy: files[id], ...more });
    /** As a page of the Site does it. */
    const remove = (id: string) =>
      (
        (env as unknown as V3Env).SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>
      ).cleanupUpload(id, "control", {
        level: "control",
        principalId: "owner",
      });
    return { cardId, add, take, asked, files, read, remove };
  };
  const text = (body: string) => ({ ok: true, data: { base64: btoa(body), next: null } });
  const no = { ok: false, error: { code: "refused", message: expect.stringContaining("Nobody was asked") } };

  scenario("opens both parts of a large file on the ticket of its copy", async (f) => {
    const { cardId, add, take } = await copied(f);
    const length = 4 * 1024 * 1024;
    await add("three", "a".repeat(length) + "end");
    const request = await take();
    await both(f, request.askId);
    const { data } = await take();
    const read = (offset: number) =>
      f.op("bot", "site.upload_read", { cardId, id: "three", offset, copy: data.files.three });
    const first = await read(0);
    expect(first.data.next).toBe(length);
    expect(atob(first.data.base64) === "a".repeat(length)).toBe(true);
    expect(await read(first.data.next)).toMatchObject(text("end"));
    expect(f.requests()).toEqual(["consumed", "consumed"]);
  });

  scenario("promises no files to a share that does not reach them", async (f) => {
    const { take } = await copied(f);
    f.share(TWO, { ops: ["site.export"] });
    const { askId } = await take();
    expect(askId).toEqual(expect.any(String));
    const { effects } = (await f.view("jo", askId!))!;
    expect(effects.join(" ")).not.toMatch(/For a day after that|all of them/);
    expect(effects).toContain("Files: 2 now, 11 B. The copy holds their names, not the files.");
    await both(f, askId);
    expect(Object.keys((await take()).data).toSorted()).toEqual(["kv", "rows", "uploads", "version"]);
  });

  scenario("says that one file can be read again for a day", async (f) => {
    const { cardId } = await copied(f);
    f.share(TWO, { ops: ["site.upload_read"] });
    const read = () => f.op("bot", "site.upload_read", { cardId, id: "one" });
    const { askId } = await read();
    expect(askId).toEqual(expect.any(String));
    const seen = await f.view("jo", askId!);
    await both(f, askId);
    expect(await read()).toMatchObject(text("first"));
    f.advance(HOUR);
    expect(await read()).toMatchObject(text("first"));
    expect(seen!.effects.join(" ")).toMatch(/a day|24 hours/i);
  });

  scenario("gives one copy, and then each file in it without another request", async (f) => {
    const { asked, files, read, take } = await copied(f);
    expect(Object.keys(files)).toEqual(["one", "two"]);
    for (const [id, body] of [
      ["one", "first"],
      ["two", "second"],
      ["one", "first"],
    ] as const)
      expect(await read(id)).toMatchObject(text(body));
    expect(f.requests()).toEqual(["consumed"]);
    // One copy: the next one asks again.
    expect((await take()).askId).not.toBe(asked.askId);
  });

  scenario("says how many files there are to who approves, and to nobody before", async (f) => {
    const { add, take } = await copied(f);
    const { askId } = await take();
    const seen = await f.view("jo", askId!);
    expect(seen!.effects).toContain("Files: 2 now, 11 B, all of them");
    expect((await f.op("bot", "ask.read", { askId })).data.effects).toEqual([]);
    // Another file changes the number, and not the request.
    await add("three", "third");
    expect((await take()).askId).toBe(askId);
    await both(f, askId);
    expect((await take()).data.uploads).toHaveLength(3);
  });

  /** The rows of the files, as going back in time or a move leaves them. */
  const inSite = <T>(cardId: string, body: (sql: SqlStorage) => T) =>
    runInDurableObject(
      (env as unknown as V3Env).SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>,
      (_, state) => body(state.storage.sql),
    );
  scenario("knows the files of a copy also after going back in time", async (f) => {
    const { cardId, add, files, read, remove, take } = await copied(f);
    await add("gone", "early");
    const early = await inSite(cardId, (sql) => sql.exec("SELECT * FROM uploads").toArray());
    expect(await remove("gone")).toMatchObject({ ok: true });
    expect(await remove("one")).toMatchObject({ ok: true });
    await inSite(cardId, (sql) => {
      for (const row of early.filter(({ id }) => id !== "two"))
        sql.exec(
          `INSERT INTO uploads VALUES (${Object.keys(row)
            .map(() => "?")
            .join(",")})`,
          ...Object.values(row),
        );
    });
    // The same file is back, and opens. One that was not in the copy came back too, and does not.
    expect(await read("one")).toMatchObject(text("first"));
    expect(await read("gone", { copy: files["one"] })).toMatchObject(no);
    expect((await take()).askId).toBeDefined();
  });

  scenario("opens nothing while the Site is on a machine, and the same files once it is back", async (f) => {
    const { cardId, read } = await copied(f);
    const at = (placeId: string) => f.sql.exec("UPDATE cards SET place_id = ? WHERE id = ?", placeId, cardId);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    at("box");
    const away = await read("one");
    expect(away.ok).toBe(false);
    expect(away.askId).toBeUndefined();
    at("place-edge");
    expect(await read("one")).toMatchObject(text("first"));
  });

  scenario("says what to do when the day ends in the middle of a file", async (f) => {
    const { add, take, cardId } = await copied(f);
    await add("three", "a".repeat(4 * 1024 * 1024) + "end");
    await both(f, (await take()).askId);
    const { data } = await take();
    const read = (offset: number) =>
      f.op("bot", "site.upload_read", { cardId, id: "three", offset, copy: data.files.three });
    const { next } = (await read(0)).data;
    expect(next).toBeGreaterThan(0);
    f.advance(DAY + HOUR);
    const { error, askId } = await read(next);
    expect(askId).toBeUndefined();
    expect(error?.message).toContain("Send the call without copy to ask for this one file.");
  });

  scenario("opens no file of a copy for any other kind of caller", async (f) => {
    const { cardId, files } = await copied(f);
    const input = { cardId, id: "one", copy: files["one"] };
    const before = f.requests().length;
    machineOf(f);
    for (const [kind, { who, as }] of Object.entries(CALLERS)) {
      if (kind === "token") continue;
      if (["oauth", "proxy_token"].includes(kind))
        putMember(f.sql, { kind: "leaf", id: who, verifier: kind as Verifier, externalId: who, body: {} });
      f.share(TWO, { who });
      const answer = await (as ? f.as(as, "site.upload_read", input) : f.own(who, "site.upload_read", input));
      expect(answer.ok, kind).toBe(false);
    }
    for (const more of [{ preview: true }, { plugin: { name: "x", subject: null } }]) {
      f.share(TWO, { who: "bot" });
      const as = { ...CALLERS.token.as, memberId: "bot", ...more };
      expect((await f.as(as, "site.upload_read", input)).ok, JSON.stringify(more)).toBe(false);
    }
    expect(f.requests()).toHaveLength(before);
    // The caller of the copy still reads it, so each answer above is about who asked.
    expect(await f.as(CALLERS.token.as!, "site.upload_read", input)).toMatchObject(text("first"));
  });

  scenario(
    "gives another computer neither the files of a copy nor a value that the old one got",
    async (f) => {
      const { cardId } = await copied(f);
      machineOf(f);
      f.share(TWO, { who: "studio" });
      const as = (client: string) => (op: string, input: object) =>
        f.as({ verifier: "token", externalId: client }, op, input);
      const old = as("studio.access");
      const got = async (op: string, input: object) => {
        await both(f, (await old(op, input)).askId);
        const answer = await old(op, input);
        expect(answer, op).toMatchObject({ ok: true });
        return answer.data;
      };
      const key = { cardId: "api", key: "TOKEN" };
      expect(await f.op("owner", "secrets.set", { ...key, value: "x", preview: false })).toMatchObject({
        ok: true,
      });
      await got("secrets.read", key);
      const file = { cardId, id: "one", copy: (await got("site.export", { cardId })).files.one };
      for (const [op, input] of [
        ["secrets.read", key],
        ["site.upload_read", file],
      ] as const)
        expect(await old(op, input), op).toMatchObject({ ok: true });
      machineOf(f, "new.access");
      const next = as("new.access");
      expect(await next("secrets.read", key)).toMatchObject(asks);
      expect(await next("site.upload_read", file)).toMatchObject(no);
    },
  );

  scenario("opens no file of a copy once another token is the agent", async (f) => {
    const { read } = await copied(f);
    putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "other-client", body: {} });
    expect((await read("one")).ok).toBe(false);
  });

  scenario("looks at no Site before it knows that a share reaches it", async (f) => {
    const { cardId, files } = await copied(f);
    putRoom(f.sql, { id: "far", name: "Far", parentRoomId: null });
    putCard(f.sql, card("foreign", { roomId: "far", capabilities: { workload: { driver: "site" } } }));
    const looks = [
      vi.spyOn(SiteDO.prototype, "getUpload"),
      vi.spyOn(SiteDO.prototype, "uploadStats"),
      vi.spyOn(SiteDO.prototype, "runQuery"),
    ];
    f.unshare();
    for (const [op, more] of [
      ["site.export", {}],
      ["site.upload_read", { id: "one" }],
      ["site.upload_read", { id: "one", copy: files["one"] }],
      ["site.sql", { sql: "SELECT 1" }],
    ] as const) {
      const answers = [];
      for (const id of [cardId, "foreign"]) {
        const { error, askId } = await f.op("bot", op, { cardId: id, ...more });
        expect(askId, op).toBeUndefined();
        answers.push(JSON.stringify(error).replaceAll(id, "ID"));
      }
      expect(answers[0], op).toBe(answers[1]);
      // As every call on a Card that is not there, whoever sends it.
      const { error } = await f.op("bot", op, { cardId: "invented", ...more });
      expect(error, op).toEqual({ code: "not-found", message: "No card invented" });
    }
    for (const look of looks) expect(look).not.toHaveBeenCalled();
  });

  const breaks: Record<string, (f: Fixture, now: Awaited<ReturnType<typeof copied>>) => Promise<Answer>> = {
    "a file that came after the copy, also with an earlier time": async (_f, { add, files, read }) => {
      await add("late", "later");
      return read("late", { copy: files["one"] });
    },
    "another file under the ID of one that went": async (_f, { add, read, remove }) => {
      expect(await remove("one")).toMatchObject({ ok: true });
      await add("one", "other");
      return read("one");
    },
    "another file with the ticket of the first": (_f, { files, read }) => read("two", { copy: files["one"] }),
    "a file of another Site": async (f, { files, read }) => {
      const other = await copied(f);
      return read("one", { cardId: other.cardId, copy: files["one"] });
    },
    "a changed ticket": (_f, { files, read }) => read("one", { copy: files["one"]!.slice(0, -1) + "_" }),
    "another person": (f, { read }) => {
      f.grant("garden", "kim", { asks: "owner" });
      return read("one", {}, "kim");
    },
    "a day later": (f, { read }) => {
      f.advance(DAY + HOUR);
      return read("one");
    },
    "a share that is gone": (f, { read }) => {
      f.unshare();
      return read("one");
    },
    "a share that needs one approval by now": (f, { read }) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      return read("one");
    },
    "an approver who lost their access": (f, { read }) => {
      f.sql.exec("DELETE FROM wires WHERE id='jo'");
      return read("one");
    },
    "a request that nobody approved yet": async (f, { files, read, take }) => {
      const { askId } = await take();
      return read("one", { copy: askId + files["one"]!.slice(files["one"]!.indexOf(".")) });
    },
  };
  for (const [what, run] of Object.entries(breaks))
    scenario(`opens no file of a copy for ${what}`, async (f) => {
      const now = await copied(f);
      const before = f.requests().length;
      const answer = await run(f, now);
      // Whoever has no share any more reads what it takes, as for any other call.
      expect(answer).toMatchObject(
        what === "a share that is gone" ? { ok: false, error: { code: "refused" } } : no,
      );
      expect(f.requests().length - before).toBeLessThanOrEqual(1);
      expect(answer.askId).toBeUndefined();
    });

  scenario("opens no file of a copy during a pause", async (f) => {
    const { read } = await copied(f);
    f.pause(true);
    expect(await read("one")).toMatchObject({ ok: false, error: { code: "paused" } });
  });

  scenario("reads one file in all its parts, and again for a day, on one request", async (f) => {
    const { add, cardId, remove } = await copied(f);
    await add("three", "third");
    const read = (offset?: number) =>
      f.op("bot", "site.upload_read", { cardId, id: "three", ...(offset === undefined ? {} : { offset }) });
    const { askId } = await read();
    const seen = await f.view("jo", askId!);
    expect(seen!.effects).toEqual(expect.arrayContaining(["Name of the file: three.txt", "Size: 5 B"]));
    await both(f, askId);
    expect(await read()).toMatchObject(text("third"));
    expect(await read(2)).toMatchObject(text("ird"));
    expect(await f.op("bot", "site.upload_read", { cardId, id: "one" })).toMatchObject(asks);
    // Another file under the same ID is another request.
    expect(await remove("three")).toMatchObject({ ok: true });
    await add("three", "other");
    const next = await read();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(askId);
  });

  for (const [name, on, data] of [
    ["proxy.list_tokens", "gate", { tokens: [] }],
    ["backup.list", "app", { points: [] }],
  ] as const)
    scenario(`shows one list once: ${name}`, async (f) => {
      if (on === "gate")
        putCard(f.sql, card("gate", { roomId: "garden", capabilities: { proxy: { routes: [] } } }));
      const read = () => f.op("bot", name, { cardId: on });
      /** As a page that only looks. */
      const look = async () =>
        (
          await f.post("bot", "/op/" + name, JSON.stringify({ cardId: on }), { "x-kitshn-no-ask": "1" })
        ).json<Answer>();
      const needs = { ok: false, error: { code: "approval" } };
      expect(await look()).toMatchObject(needs);
      expect(f.requests()).toEqual([]);
      const { askId } = await read();
      expect(await look()).toMatchObject(needs);
      await both(f, askId);
      // Nor does it use up the approvals.
      expect(await look()).toMatchObject(needs);
      expect(await read()).toMatchObject({ ok: true, data });
      expect((await read()).askId).not.toBe(askId);
    });

  scenario("takes one uploaded file, lets a visitor back in, and deletes the files", async (f) => {
    const active = { uploads: { enabled: true, create: "use", read: "view" } };
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    const body = "hello";
    const file = {
      cardId,
      id: "a".repeat(32),
      filename: "a.txt",
      contentType: "text/plain",
      sizeBytes: body.length,
      sha256: await sha256(body),
    };
    await once(f, "site.upload_add", file, /Name of the file: a\.txt/, { body });
    const visitorId = "visitor-" + "0".repeat(40);
    await once(f, "site.block_visitor", { cardId, visitorId }, /block a visitor/);
    await once(f, "site.unblock_visitor", { cardId, visitorId }, /let a blocked visitor back/);
    await once(f, "files.delete", { cardId, path: null }, /Deletes every file of the app/);
  });

  scenario("sets Actions and a proxy once each", async (f) => {
    const actions = {
      ping: { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/", method: "GET" },
    };
    await once(f, "actions.configure", { cardId: "api", actions }, /Ping/);
    putCard(f.sql, card("weather", { roomId: "garden" }));
    const proxy = { baseUrl: "https://api.example.org" };
    await once(f, "proxy.configure", { cardId: "weather", proxy }, /api\.example\.org/);
    expect(await f.op("owner", "proxy.configure", { cardId: "weather", proxy })).toMatchObject({ ok: true });
  });

  scenario("opens a port, leaves a file for a machine, and gives and takes a proxy token", async (f) => {
    const place = { id: "box", roomId: "garden", capabilities: { place: { name: "box" } } };
    putCard(f.sql, card("box", place));
    const workload = { driver: "port", hostname: "mc.example.com" };
    putCard(f.sql, card("mc", { roomId: "garden", placeId: "box", capabilities: { workload } }));
    const ops = ["ports.set", "ports.remove"].map((name) => ({ name, mode: "call", level: "control" }));
    const plugin = { plugin: "ports", version: "3.0.0", external: false, ops };
    f.sites.plugins = [{ ...plugin, capability: { workload: ["port"] } }];
    const port = { hostname: "mc.example.com", port: 25565, protocol: "udp", srv: null, backup: null };
    await once(f, "ports.set", { cardId: "mc", ...port }, /Port: 25565 over UDP/);
    await once(f, "ports.remove", { cardId: "mc" }, /mc/);
    expect(f.sites.calls).toEqual(["ports.set", "ports.remove"]);

    const body = "hello";
    const file = { cardId: "box", filename: "a.txt", size: body.length, sha256: await sha256(body) };
    await once(f, "files.drop_offline", file, /offline file a\.txt/, { body });

    const config = { baseUrl: "https://api.example.org" };
    putCard(f.sql, card("weather", { roomId: "garden", capabilities: { proxy: config } }));
    // The token calls as the bot, so the bot must be able to call without an approval.
    const calls = { targetKind: "card", targetId: "weather", level: "use", ops: ["proxy.call"] };
    f.shareAll([{ id: "calls", ...calls, requirements: [] }]);
    const token = { cardId: "weather", name: "laptop" };
    const issued = await once(f, "proxy.issue_token", token, /The token works for: 30 days/);
    const { memberId, token: secret } = issued.data as { memberId: string; token: string };
    expect(secret).toMatch(/.{20}/);
    expect(kept(f)).not.toContain(secret);
    const revoke = { cardId: "weather", memberId };
    await once(f, "proxy.revoke_token", revoke, /Token: laptop/);
  });

  scenario("asks nobody for a setting that could not work after the approvals", async (f) => {
    putCard(f.sql, card("weather", { roomId: "garden" }));
    const command = { reboot: { title: "Reboot", level: "control", run: ["reboot"] } };
    const refused = {
      "actions.configure": [{ cardId: "app", actions: command }, "exec.run on the machine"],
      "proxy.configure": [{ cardId: "weather", proxy: { baseUrl: "https://" + settings.KITSHN_HOST } }, ""],
      "proxy.issue_token": [{ cardId: "weather", name: "laptop" }, "has no config"],
    } as const;
    for (const [name, [input, says]] of Object.entries(refused)) {
      const { error, askId } = await f.op("bot", name, input);
      expect(askId, name).toBeUndefined();
      expect(error?.message, name).toContain(says);
    }
    const proxy = { baseUrl: "https://api.example.org" };
    expect(await f.op("owner", "proxy.configure", { cardId: "weather", proxy })).toMatchObject({ ok: true });
    const issued = await f.op("bot", "proxy.issue_token", { cardId: "weather", name: "laptop" });
    expect(issued.error?.message).toContain("with no Ask or passkey");
    expect(f.requests()).toEqual([]);
  });

  scenario(
    "asks again when a part that the call works on changed, which its page does not show",
    async (f) => {
      const remove = () => f.op("bot", "files.delete", { cardId, path: "index.html" });
      const asked = await remove();
      const page = (await f.view("jo", asked.askId!))!.effects;
      await both(f, asked.askId);
      // The same files answer at an address now.
      const workload = { driver: "site", hostnames: ["shop.example.com"] };
      putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload } }));
      const next = await remove();
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(asked.askId);
      expect((await f.view("jo", next.askId!))!.effects).toEqual(page);
      await both(f, next.askId);
      // Another version is live, whose files nobody read about, and the card itself is as before.
      f.sql.exec("INSERT OR REPLACE INTO site_heads VALUES ('site','another')");
      const last = await remove();
      expect(last).toMatchObject(asks);
      expect(last.askId).not.toBe(next.askId);
    },
  );

  scenario("asks nobody for data that the Site does not keep", async (f) => {
    const visitorId = "visitor-" + "0".repeat(40);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "box" } } }));
    const onBox = { roomId: "garden", placeId: "box", capabilities: { workload: { driver: "site" } } };
    putCard(f.sql, card("lan", onBox));
    for (const [name, input, says] of [
      ["site.kv_set", { cardId, key: "score", value: 1 }, "does not turn on kv"],
      ["site.kv_patch", { cardId, key: "score", patch: {} }, "does not turn on kv"],
      ["site.kv_delete", { cardId, key: "score" }, "does not turn on kv"],
      ["site.rows_mutate", { cardId, collection: "x", action: "delete", id: "1" }, "no Active Site"],
      ["site.import", { cardId, snapshot: { version: 1, rows: [] } }, "no Active Site"],
      ["site.block_visitor", { cardId: "lan", visitorId }, "runs on a machine"],
      ["site.sql", { cardId, sql: "SELECT 1" }, "no Active Site"],
      ["github.link_repo", { cardId: "api", repo: "no name" }, "is not a GitHub owner/name"],
    ] as const) {
      if (name === "github.link_repo") f.share(TWO, { targetId: KITSHN_ROOM_ID });
      const { error, askId } = await f.op("bot", name, input);
      expect(askId, name).toBeUndefined();
      expect(error?.message, name).toContain(says);
    }
    expect(f.requests()).toEqual([]);
  });

  scenario("keeps no file for a machine when kitshn pauses while it arrives", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "box" } } }));
    const file = { cardId: "box", filename: "a.txt", size: 5, sha256: await sha256("hello") };
    const send = () => f.op("bot", "files.drop_offline", file, "hello");
    await both(f, (await send()).askId);
    // Its place is reserved before the first byte.
    f.sql.exec(`CREATE TRIGGER pauses AFTER INSERT ON offline_drops
      BEGIN INSERT OR REPLACE INTO meta (key, value) VALUES ('${PAUSE_MODE_KEY}', 'pause'); END`);
    expect((await send()).error?.message).toContain("before it was done");
    expect(f.sql.exec("SELECT 1 FROM offline_drops").toArray()).toEqual([]);
  });

  for (const [what, goesOn] of [
    ["the share is gone", false],
    // It only takes access away.
    ["kitshn pauses", true],
  ] as const)
    scenario(`${goesOn ? "goes on" : "stops"} deleting the files when ${what} meanwhile`, async (f) => {
      const bucket = settings.BUCKET!;
      const key = "files/site/keep.html";
      await bucket.put(key, "keep");
      const send = () => f.op("bot", "files.delete", { cardId, path: null });
      await both(f, (await send()).askId);
      const list = bucket.list.bind(bucket);
      const listed = vi.spyOn(bucket, "list").mockImplementationOnce(async (options) => {
        const page = await list(options);
        if (goesOn) f.pause(true);
        else f.unshare();
        return page;
      });
      expect((await send()).ok).toBe(goesOn);
      expect(listed).toHaveBeenCalled();
      expect((await bucket.head(key)) === null).toBe(goesOn);
      await bucket.delete(key);
    });

  scenario("says that kitshn is paused instead of asking", async (f) => {
    f.pause(true);
    // It only takes access away, so with a share of its own it would run now.
    const blocked = { cardId, visitorId: "visitor-" + "0".repeat(40) };
    const { error } = await f.op("bot", "site.block_visitor", blocked);
    expect(error).toMatchObject({ code: "paused", message: expect.stringContaining("no new Asks") });
    expect(f.requests()).toEqual([]);
  });
});

describe("the recipe of a deploy that people approved", () => {
  const save = (f: Fixture, run: string, cards: Record<string, string> = { app: "site" }) => {
    const apps = Object.fromEntries(
      Object.keys(cards).map((key) => [
        key,
        { compose: { file: "compose.yml", hostname: `${key}.example.com` } },
      ]),
    );
    return f.run(run, FILES, { name: "deploy.recipe_save", input: { ...RECIPE, apps, cards } });
  };
  const stored = (f: Fixture) =>
    f.sql.exec("SELECT 1 FROM plugin_kv WHERE scope_key='777'").toArray().length > 0;

  byRun("keeps the version before when the same recipe is stored again", async (f) => {
    await both(f, (await f.run("1")).askId);
    expect(await f.run("1")).toMatchObject({ ok: true });
    expect(await save(f, "1")).toMatchObject({ ok: true });
    const before = recipeByRepoId(f.sql, "777")!;
    f.restart();
    expect(await save(f, "1")).toMatchObject({ ok: true });
    expect(recipeByRepoId(f.sql, "777")!.previous).toEqual(before.previous);
  });

  byRun("keeps the configuration of an app that this deploy left out", async (f) => {
    const apps = {
      app: { compose: { file: "compose.yml", hostname: "app.example.com" } },
      sibling: { compose: { file: "sibling.yml", hostname: "sibling.example.com" } },
    };
    saveRecipe(f.storage, "777", "acme/shop", {
      at: 1,
      ...RECIPE,
      apps,
      cards: { app: "site", sibling: "api" },
    });
    await both(f, (await f.run("1")).askId);
    expect(await f.run("1")).toMatchObject({ ok: true });
    const changed = { ...apps, sibling: { ...apps.sibling, branch: "next" } };
    const answer = await f.run("1", FILES, {
      name: "deploy.recipe_save",
      input: { ...RECIPE, apps: changed, cards: { app: "site" } },
    });
    const result = recipeByRepoId(f.sql, "777")!;
    expect(result.current.cards.sibling).toBe("api");
    expect(result.current.apps.sibling, JSON.stringify(answer)).toEqual(apps.sibling);
  });

  for (const people of [TWO, [approval("owner")]])
    scenario(`is stored by the same run without another question (${people.length})`, async (f) => {
      const share = (more = {}) => f.share(people, { who: "shop", ...more });
      share();
      const asked = await f.run("1");
      expect(asked).toMatchObject(asks);
      expect((await save(f, "1")).ok).toBe(false);
      if (people.length === 2) await both(f, asked.askId);
      else
        await f.op("owner", "ask.answer", {
          askId: asked.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        });
      // They said yes, but nothing used it yet.
      expect((await save(f, "1")).ok).toBe(false);
      expect(await f.run("1")).toMatchObject({ ok: true });
      expect((await save(f, "2")).ok, "another run").toBe(false);
      expect((await save(f, "1", { app: "site", other: "api" })).ok, "another app").toBe(false);
      f.share(people, { who: "kim" });
      expect((await save(f, "1")).ok, "no share any more").toBe(false);
      expect(stored(f)).toBe(false);
      share();
      expect((await save(f, "1")).error).toBeUndefined();
      expect(stored(f)).toBe(true);
    });
});

describe("the preview of a pull request, whose app asks one person", () => {
  /** Each push is a run of its own. */
  const push = (oidcRunId: string) => ({
    ...REPO,
    preview: true,
    oidcPr: 12,
    oidcHeadRef: "fix/cart",
    oidcRunId,
    oidcRunAttempt: "1",
    oidcEvent: "pull_request",
    oidcRef: "refs/pull/12/merge",
  });
  const hostname = "pr-12.example.com";
  const NOBODY = "Nobody approved this run for the preview";
  /** The preview of this app that the owner approved for run 1. */
  const approved = async (f: Fixture, cardId: string) => {
    f.unshare();
    f.grant("garden", "shop", { asks: "owner" });
    f.shareWith("shop", { targetId: "zone-example_com" });
    f.changed();
    const ensure = () => f.as(push("1"), "deploy.preview_ensure", { cardId, pr: 12, hostname });
    const { askId } = await ensure();
    const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
    expect(await ensure()).toMatchObject({ ok: true });
  };

  scenario("a Compose app starts on its machine in that run only", async (f) => {
    machineOf(f);
    const workload = { driver: "compose", hostnames: ["shop.example.com"], status: "online" };
    putCard(f.sql, card("shopapp", { roomId: "garden", placeId: "box", capabilities: { workload } }));
    await approved(f, "shopapp");
    const start = (run: string) =>
      f.as(push(run), "deploy.start", {
        cardId: "shopapp-pr-12",
        key: f.thumbprint,
        hostnames: [hostname],
        bundle: {
          file: "compose.yaml",
          port: null,
          environment: "pr-12",
          recipeKey: "app",
          dump: null,
          files: { count: 1, digest: "a".repeat(64) },
          envNames: [],
        },
      });
    expect((await start("2")).error?.message).toContain(NOBODY);
    const { data } = await start("1");
    f.changed();
    expect(await f.opens(data)).toMatchObject({ ok: true, job: { spec: { cardId: "shopapp-pr-12" } } });
  });

  scenario(
    "a Worker uploads its files in that run only, and goes when the pull request closes",
    async (f) => {
      await approved(f, "api");
      const plan = { ...(await f.workerPlan(FILES)), cardId: "api-pr-12", hostnames: [hostname] };
      const send = (run: string) => f.as(push(run), "cf-app.deploy", plan);
      expect((await send("2")).error?.message).toContain(NOBODY);
      expect(await send("1")).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
      const closed = { ...push("3"), oidcPr: null, oidcRef: "refs/heads/main" };
      expect(await f.as(closed, "cf-app.teardown", { cardId: "api-pr-12" })).toMatchObject({ ok: true });
      expect(await f.as(closed, "deploy.preview_remove", { cardId: "api", pr: 12 })).toMatchObject({
        ok: true,
        data: { removed: true },
      });
    },
  );
});
