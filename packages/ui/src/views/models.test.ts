// @vitest-environment node
// The models of the Activity view against the demo map, where `you` owns kitshn and sam holds a
// temporary control Wire on minecraft.
import {
  SITE_RELEASE_STATES,
  buildGraph,
  capabilityConfig,
  cardTarget,
  type CardHealth,
  type CardId,
  type Graph,
  type GraphInput,
  type JobId,
  type JobView,
  type MemberId,
} from "@kitshn/core/client";
import { readFileSync } from "node:fs";
import { execOpNames, JOB_KINDS, JOB_STATES, jobExecution, opNames } from "@kitshn/core";
import {
  CHANGE_WORDS,
  type HistoryAskItem,
  type HistoryChangeItem,
  type HistoryItem,
  type HistoryJobItem,
} from "@kitshn/core/history";
import { describe, expect, it } from "vitest";
import { statusTag } from "../panels/history.ts";
import { demoGraph } from "../rooms/demo.ts";
import { errorLineOf, foldEqual, plainText, sentenceOf } from "./activity.ts";
import { liveApps, siteRecoveryCommand } from "./releases.ts";
import { responsibilityFor } from "./responsibility.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const M = (id: string) => id as MemberId;
const C = (id: string) => id as CardId;
const demo = (): { input: GraphInput; graph: Graph } => {
  const input = demoGraph(NOW);
  return { input, graph: buildGraph(input) };
};

const job = (
  over: Partial<JobView> & Pick<JobView, "kind" | "state">,
  progress: object | null = null,
): HistoryJobItem => {
  const view = {
    jobId: "job-1",
    cardId: C("riffle"),
    placeId: C("studio"),
    caller: M("you"),
    callerName: "you",
    summary: null,
    exitCode: null,
    signal: null,
    createdAt: NOW - 60_000,
    endedAt: NOW,
    ...over,
  } as JobView;
  return {
    kind: "job",
    key: `job:${view.jobId}`,
    at: view.createdAt,
    actorId: "you",
    actorName: "you",
    cardId: view.cardId,
    roomId: null,
    job: { ...view, execution: jobExecution({ ...view, id: view.jobId, progress }), progress: null },
  };
};

const change = (over: Partial<HistoryChangeItem>): HistoryChangeItem => ({
  kind: "change",
  key: "change:c1",
  at: NOW,
  actorId: "you",
  actorName: "you",
  cardId: "riffle",
  roomId: null,
  changeId: "c1",
  op: "card.move",
  summary: "card.move riffle to Games",
  undoes: null,
  undoneBy: null,
  undoable: true,
  linkedAsk: null,
  ...over,
});

it("never says that a Job runs when its machine gave no answer", () => {
  const lost = job({ kind: "exec.run", state: "queued", endedAt: null }, { unconfirmed: true });
  expect(statusTag(lost)).toEqual({ text: "NOT CONFIRMED", tone: "warning" });
  expect(statusTag(job({ kind: "exec.run", state: "queued", endedAt: null }))?.text).toBe("QUEUED");
});

describe("responsibilityFor", () => {
  it("names the people with full control, and whether the viewer is one", () => {
    const { graph } = demo();
    const minecraft = responsibilityFor(graph, cardTarget(C("minecraft")), M("sam"), NOW, true);
    expect(minecraft.people.map((member) => member.name)).toEqual(["sam", "you"]);
    expect(minecraft.viewerCan).toBe(true);
    const riffle = responsibilityFor(graph, cardTarget(C("riffle")), M("sam"), NOW, true);
    expect(riffle.viewerCan).toBe(false);
    expect(riffle.people.map((member) => member.name)).toEqual(["you"]);
  });

  it("drops a control Wire once it ends", () => {
    const { graph } = demo();
    const later = responsibilityFor(graph, cardTarget(C("minecraft")), M("sam"), NOW + 2 * 3_600_000, true);
    expect(later.viewerCan).toBe(false);
  });
});

/** The sentence as a person reads it, with its pill. */
const said = (item: HistoryItem, graph = demo().graph, errorLine: string | null = null) => {
  const { who, parts, pill } = sentenceOf(item, graph, errorLine);
  return `${who} ${plainText(parts)}${pill === null ? "" : ` [${pill.text}]`}`;
};

const ask = (over: Partial<HistoryAskItem> = {}): HistoryAskItem => ({
  kind: "ask",
  key: "ask:a1",
  at: NOW,
  actorId: "claude-laptop",
  actorName: "claude-laptop",
  cardId: "riffle",
  roomId: null,
  askId: "a1",
  state: "pending",
  canceled: false,
  readable: true,
  op: "deploy.start",
  text: "deploy",
  intent: null,
  approverId: "you",
  approverName: "you",
  answeredBy: null,
  answeredByName: null,
  requestedDuration: "once",
  chosenDuration: null,
  expiresAt: NOW + 60_000,
  ...over,
});

describe("sentenceOf", () => {
  it.each<readonly [HistoryItem, string]>([
    [job({ kind: "deploy", state: "succeeded" }), "you deployed riffle"],
    [job({ kind: "deploy", state: "running" }), "you started to deploy riffle [Running]"],
    [job({ kind: "deploy", state: "lost" }), "you started to deploy riffle [Result unknown]"],
    [
      job({ kind: "deploy", state: "failed", summary: "building\nthe health check failed\nmore" }),
      "you tried to deploy riffle: the health check failed [Failed]",
    ],
    [job({ kind: "exec.run", state: "succeeded", summary: "df", exitCode: 0 }), "you ran df on riffle"],
    [
      job({ kind: "exec.run", state: "running", summary: "/bin/sh" }),
      "you started a script on riffle [Running]",
    ],
    [
      job({ kind: "exec.run", state: "failed", summary: "df", exitCode: 1 }),
      "you tried to run df on riffle, and it failed [Failed]",
    ],
    [
      job({ kind: "exec.run", state: "failed", summary: "no such program: dff" }),
      "you tried to run a command on riffle: no such program: dff [Failed]",
    ],
    [
      job({
        kind: "exec.run",
        state: "failed",
        summary: "github.tagged: The build passed, but *.dmg found no file.",
        exitCode: 0,
      }),
      "you tried to run a command on riffle: github.tagged: The build passed, but *.dmg found no file. [Failed]",
    ],
    [
      job({ kind: "action", state: "failed", summary: "action.ping: the call was refused" }),
      "you tried to run an Action on riffle: the call was refused [Failed]",
    ],
    [ask(), "claude-laptop wants to deploy riffle"],
    [
      ask({ op: "exec.run", text: "run df -h in /srv on studio" }),
      "claude-laptop wants to run df -h on riffle",
    ],
    [ask({ op: "action.migrate" }), "claude-laptop wants to run Run migration on riffle"],
    [
      ask({ state: "denied", answeredBy: "dana", answeredByName: "dana" }),
      "claude-laptop wanted to deploy riffle [Denied by dana]",
    ],
    [ask({ state: "denied", canceled: true }), "claude-laptop wanted to deploy riffle [Withdrawn]"],
    [ask({ state: "expired" }), "claude-laptop wanted to deploy riffle [No answer]"],
    [change({}), "you moved riffle to Games"],
    [change({ undoneBy: "c2" }), "you moved riffle to Games [Undone]"],
    [
      change({ op: "oauth.connect", summary: "oauth.connect gone-id 1 Lunch helper" }),
      "you connected app Lunch helper with 1 card",
    ],
    [
      change({ op: "oauth.disconnect", summary: "oauth.disconnect gone-id Lunch helper" }),
      "you disconnected Lunch helper",
    ],
    [change({ op: "oauth.set", summary: "oauth.set off" }), "you turned connected apps off"],
    [change({ op: "wire.share", summary: "wire.share card:riffle 1 dana" }), "you shared riffle with dana"],
    [
      change({ op: "wire.share", summary: "wire.share card:riffle 1 somebody-hidden" }),
      "you shared riffle with 1 person",
    ],
    [ask({ op: "wire.set" }), "claude-laptop wants to share riffle"],
    [change({ op: "card.set_data", summary: "card.set_data riffle env,icon" }), "you edited riffle"],
    [
      change({ op: "machine.connect_again", summary: "machine.connect_again My Mac mac" }),
      "you connected My Mac again",
    ],
    [
      change({ op: "machine.cut_off", summary: "machine.cut_off My Mac mac" }),
      "you cut off the computer of My Mac",
    ],
    [
      change({ op: "machine.rekey", summary: "machine.rekey My Mac ab:cd" }),
      "you connected My Mac again with a new key",
    ],
    [
      change({ op: "address.take_over", summary: "address.take_over docs.example.com docs-old" }),
      "you let kitshn take docs.example.com over from the Worker docs-old",
    ],
    // What the share was then. Now sam has control there.
    ...(
      [
        [null, "view", "you gave Sam view on minecraft"],
        ["control", "use", "you changed what Sam can do on minecraft from control to use"],
        ["use", "use", "you changed what Sam can do on minecraft"],
        ["control", null, "you took control on minecraft away from Sam"],
      ] as const
    ).map(
      ([before, after, words]) =>
        [
          change({
            op: after ? "wire.set" : "wire.delete",
            summary: "wire.set w-mc-sam on card:minecraft",
            share: { whoName: "Sam", targetKind: "card", targetId: "minecraft", before, after },
          }),
          words,
        ] as const,
    ),
    [
      change({
        op: "wire.set",
        summary: "wire.set w on room:gone",
        share: { whoName: "Sam", targetKind: "room", targetId: "gone", before: null, after: "use" },
      }),
      "you gave Sam use on a Room that is gone",
    ],
    [
      change({ op: "wire.share", summary: "wire.share card:minecraft 1" }),
      "you shared minecraft with 1 person",
    ],
    [ask({ op: "wire.share" }), "claude-laptop wants to share riffle"],
    [
      change({ cardId: "gone", op: "card.set_tags", summary: "x" }),
      "you changed the tags of a card that is gone",
    ],
  ])("says %#", (item, words) => {
    expect(said(item)).toBe(words);
  });

  it("names the Ask that an approved change came from", () => {
    const linkedAsk = {
      askId: "a1",
      op: "deploy.start",
      text: "deploy",
      intent: "tidy up",
      callerId: "sam",
      callerName: "sam",
      duration: "once",
    };
    const item = change({ op: "ask.answer", actorId: "dana", actorName: "dana", linkedAsk });
    expect(said(item)).toBe("dana let sam deploy riffle");
  });

  it("uses the same caller as the map, or the recorded name outside the visible graph", () => {
    expect(said(change({ actorId: "ops-bot", actorName: "x" }))).toMatch(/^ops bot moved/);
    expect(said(change({ actorId: "gone", actorName: "Former owner" }))).toMatch(/^Former owner moved/);
  });

  it("never says the name of an operation", () => {
    const generated = readFileSync(
      new URL("../../../core/src/operations.generated.ts", import.meta.url),
      "utf8",
    );
    const adapterOps = [...generated.matchAll(/^  readonly "([^"]+)": \{$/gm)].map((match) => match[1]!);
    const ops = [...opNames, ...execOpNames, ...Object.keys(CHANGE_WORDS), ...adapterOps];
    expect(ops.length).toBeGreaterThan(80);
    for (const op of ops)
      for (const item of [
        ask({ op, text: op }),
        change({ op, summary: op }),
        change({ op, summary: `${op} riffle` }),
      ])
        expect(said(item), op).not.toContain(op);
    for (const kind of JOB_KINDS)
      for (const state of JOB_STATES)
        expect(said(job({ kind, state, summary: null })), kind).not.toMatch(/\w\.\w/);
  });

  it("finds the line that says why", () => {
    expect(errorLineOf("Traceback (most recent call last):\n  File x\nValueError: no feed\n")).toBe(
      "ValueError: no feed",
    );
    expect(errorLineOf("\u001b[31mfatal: no remote\u001b[0m")).toBe("fatal: no remote");
    expect(errorLineOf("it stopped\nbye")).toBe("it stopped");
    expect(errorLineOf(" \n")).toBeNull();
  });
});

it("folds equal neighbors, and nothing across a different one", () => {
  const { graph } = demo();
  const again = (id: number) =>
    change({ key: `change:${id}`, op: "machine.rekey", summary: "machine.rekey Mac ab" });
  const items = [...Array.from({ length: 14 }, (_, id) => again(id)), change({}), again(20)];
  expect(foldEqual(items, graph).map((group) => group.length)).toEqual([14, 1, 1]);
});

describe("liveApps", () => {
  const riffleOf = (rows: ReturnType<typeof liveApps>) => rows.find((row) => row.card.id === "riffle")!;
  /** The demo map, with riffle on the newest values. */
  const steady = () => {
    const { input } = demo();
    for (const card of input.cards)
      if (card.id === "riffle")
        delete (capabilityConfig(card, "workload") as Record<string, unknown>)["configDrift"];
    return buildGraph(input);
  };

  it.each([
    ["pi", "Place differs from last deployment"],
    [null, "Deployment place unknown"],
    ["studio", undefined],
  ])("checks the reported place %s before it says that all is well", (lastDeploy, label) => {
    const placements = { riffle: { busy: false, deployed: true, lastDeploy } };
    expect(riffleOf(liveApps(steady(), [], {}, {}, placements)).off?.label).toBe(label);
  });

  it("finds no fault in a place that only this person does not see", () => {
    const riffle = { busy: false, deployed: true, lastDeploy: null, hidden: true };
    expect(riffleOf(liveApps(steady(), [], {}, {}, { riffle })).off).toBeNull();
  });

  it.each(SITE_RELEASE_STATES)("reports Site state %s independently of an old Compose deploy", (state) => {
    const site = {
      state,
      revision: "new",
      active: state === "staging" || state === "activating" ? "old" : "new",
    };
    const rows = liveApps(
      steady(),
      [job({ kind: "deploy", state: "failed" })],
      {},
      { riffle: site, hidden: site },
    );
    expect(rows.some((row) => row.card.id === "hidden")).toBe(false);
    const row = riffleOf(rows);
    expect(row.site).toEqual(site);
    expect(row.off === null).toBe(state === "confirmed");
    expect(siteRecoveryCommand(row.card.id, site)).toBe(
      state === "routing" || state === "cleanup"
        ? `kitshn op release.activate '{"cardId":"riffle","revision":"new"}'`
        : null,
    );
  });

  it("keeps the reported release after a failed deploy, and never invents one", () => {
    const failed = job({ kind: "deploy", state: "failed", jobId: "job-9" as JobId });
    const rows = liveApps(steady(), [failed], {});
    const riffle = riffleOf(rows);
    // People still reach the version before, so it can wait.
    expect(riffle.off).toMatchObject({ label: "Last deploy failed", tone: "warning" });
    expect(riffle.deploy?.activeRelease).toBeTruthy();
    const lost = liveApps(steady(), [job({ kind: "deploy", state: "lost" })], {});
    expect(riffleOf(lost).off).toMatchObject({ label: "Last deploy unknown", tone: "warning" });
    const notes = liveApps(steady(), [job({ kind: "deploy", state: "failed", cardId: C("notes") })], {});
    expect(notes.find((row) => row.card.id === "notes")).toMatchObject({ deploy: null });
  });

  it("drops an app that was taken down, and says what a sick one does", () => {
    const gone = job({ kind: "teardown", state: "succeeded" });
    expect(liveApps(steady(), [gone], {}).some((row) => row.card.id === "riffle")).toBe(false);
    const sick = { state: "oom-killed", service: "web", at: NOW } as unknown as CardHealth;
    expect(riffleOf(liveApps(steady(), [], { riffle: sick }))).toMatchObject({
      down: true,
      off: { label: "Out of memory", tone: "coral" },
    });
    const slow = { ...sick, state: "unhealthy" } as CardHealth;
    expect(riffleOf(liveApps(steady(), [], { riffle: slow }))).toMatchObject({
      down: false,
      off: { label: "Fails its check", tone: "warning" },
    });
    expect(riffleOf(liveApps(steady(), [ask()], {}))).toMatchObject({ off: { label: "Waits for approval" } });
  });
});

it("Activity does not describe an unconfirmed start as Running", () => {
  const item = job({ kind: "exec.run", state: "queued", summary: "df" });
  const execution = jobExecution({
    ...item.job,
    id: item.job.jobId,
    progress: { unconfirmed: true },
  });
  expect(execution.state).toBe("unconfirmed");
  const view = { ...item, job: { ...item.job, execution } };
  expect(sentenceOf(view, demo().graph).pill?.text).toMatch(/not confirmed/i);
});
