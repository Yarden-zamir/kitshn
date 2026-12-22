// @vitest-environment node
// The models of the Activity, Releases and Health views against the demo map, where `you` owns kitshn and sam holds a
// temporary control Wire on minecraft.
import {
  SITE_RELEASE_STATES,
  buildGraph,
  cardTarget,
  type CardId,
  type Graph,
  type GraphInput,
  type JobId,
  type JobView,
  type MemberId,
} from "@kitshn/core/client";
import type { HistoryAskItem, HistoryChangeItem, HistoryJobItem } from "@kitshn/core/history";
import { describe, expect, it } from "vitest";
import type { PluginsList } from "../panels/source.ts";
import { demoGraph } from "../rooms/demo.ts";
import { causeOf, recoveryOf } from "./activity.ts";
import { healthIssues, type HealthInput } from "./health.ts";
import { releaseRows, releaseStanding, siteRecoveryCommand } from "./releases.ts";
import { responsibilityFor } from "./responsibility.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const M = (id: string) => id as MemberId;
const C = (id: string) => id as CardId;
const demo = (): { input: GraphInput; graph: Graph } => {
  const input = demoGraph(NOW);
  return { input, graph: buildGraph(input) };
};

const job = (over: Partial<JobView> & Pick<JobView, "kind" | "state">): HistoryJobItem => {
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
    job: { ...view, progress: null },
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

describe("recoveryOf", () => {
  it("gives each kind of entry its recovery class", () => {
    expect(recoveryOf(change({})).kind).toBe("reversible");
    expect(recoveryOf(change({ undoable: false })).kind).toBe("irreversible");
    expect(recoveryOf(change({ op: "release.deploy", undoable: false }))).toMatchObject({
      kind: "compensatable",
      label: "Redeploy",
    });
    expect(recoveryOf(change({ undoneBy: "c2" })).kind).toBe("undone");
    expect(recoveryOf(job({ kind: "deploy", state: "failed" }))).toMatchObject({
      kind: "compensatable",
      label: "Check release",
    });
    expect(recoveryOf(job({ kind: "deploy", state: "lost" }))).toMatchObject({
      label: "Outcome unknown",
      tone: "warning",
    });
    expect(recoveryOf(job({ kind: "exec.run", state: "failed" })).kind).toBe("irreversible");
    expect(recoveryOf(job({ kind: "exec.run", state: "lost" })).label).toBe("Outcome unknown");
    expect(recoveryOf(job({ kind: "teardown", state: "succeeded" })).kind).toBe("irreversible");
  });

  it("uses the same caller as the map, or the recorded name outside the visible graph", () => {
    const { graph } = demo();
    const run = job({ kind: "exec.run", state: "succeeded", caller: M("ops-bot"), callerName: "ops-bot" });
    expect(causeOf(run, graph)).toBe("ops bot started it");
    expect(causeOf(change({ actorId: "gone", actorName: "Former owner" }), graph)).toBe(
      "Former owner changed the map",
    );
  });

  it("names the Ask that an approved change came from", () => {
    const item = change({
      actorId: "dana",
      actorName: "dana",
      linkedAsk: {
        askId: "a1",
        op: "card.move",
        text: "move",
        intent: "tidy up",
        callerId: "sam",
        callerName: "sam",
        duration: "once",
      },
    });
    expect(causeOf(item, demo().graph)).toBe("dana approved sam's Ask: “tidy up”");
  });
});

describe("releaseStanding", () => {
  it.each([
    ["pi", "placement"],
    [null, "placement"],
    ["studio", "active"],
  ])("checks the reported place %s before claiming Active", (lastDeploy, kind) => {
    const { graph } = demo();
    const row = releaseRows(graph, [], {}, {}, { riffle: { busy: false, deployed: true, lastDeploy } }).find(
      (r) => r.card.id === "riffle",
    )!;
    expect(releaseStanding({ ...row, drift: null }).kind).toBe(kind);
  });
  it.each(SITE_RELEASE_STATES)("reports Site state %s independently of an old Compose deploy", (state) => {
    const { graph } = demo();
    const site = {
      state,
      revision: "new",
      active: state === "staging" || state === "activating" ? "old" : "new",
    };
    const rows = releaseRows(
      graph,
      [job({ kind: "deploy", state: "failed" })],
      {},
      { riffle: site, hidden: site },
    );
    expect(rows.some((row) => row.card.id === "hidden")).toBe(false);
    const row = rows.find((row) => row.card.id === "riffle")!;
    expect(row.site).toEqual(site);
    const standing = releaseStanding(row);
    expect(standing.label.toLowerCase()).toBe(state);
    expect(standing.kind).toBe(state === "confirmed" ? "active" : "deploying");
    expect(standing.text).not.toMatch(/runs|running/);
    expect(siteRecoveryCommand(row.card.id, site)).toBe(
      state === "routing" || state === "cleanup"
        ? `kitshn op release.activate '{"cardId":"riffle","revision":"new"}'`
        : null,
    );
  });

  it("keeps the reported release after a failed deploy, and never invents one", () => {
    const { graph } = demo();
    const failed = job({ kind: "deploy", state: "failed", jobId: "job-9" as JobId });
    const rows = releaseRows(graph, [failed], {});
    const riffle = rows.find((row) => row.card.id === "riffle")!;
    expect(rows[0]?.card.id).toBe("riffle");
    const standing = releaseStanding(riffle);
    expect(standing.kind).toBe("failed");
    expect(riffle.deploy?.activeRelease).toBeTruthy();
    expect(releaseStanding({ ...riffle, lastJob: job({ kind: "deploy", state: "lost" }) })).toMatchObject({
      tone: "warning",
      text: "The outcome is unknown. Check which version serves traffic before you retry.",
    });
    expect(standing.text).toBe("Check the app and its logs. Fix the cause before you retry.");
    const notes = releaseRows(graph, [job({ kind: "deploy", state: "failed", cardId: C("notes") })], {}).find(
      (row) => row.card.id === "notes",
    )!;
    expect(releaseStanding(notes).text).toBe("No release on record. " + standing.text);
  });

  it("says whose answer a waiting deploy needs", () => {
    const { graph } = demo();
    const ask: HistoryAskItem = {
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
      op: "compose.deploy",
      text: "deploy",
      intent: null,
      approverId: "you",
      approverName: "you",
      answeredBy: null,
      answeredByName: null,
      requestedDuration: "once",
      chosenDuration: null,
      expiresAt: NOW + 60_000,
    };
    const row = releaseRows(graph, [ask], {}).find((each) => each.card.id === "riffle")!;
    expect(releaseStanding(row, "you").text).toMatch(/^A compose\.deploy waits for your answer\./);
    expect(releaseStanding(row, "sam").text).toMatch(/^A compose\.deploy waits for you's answer\./);
  });
});

describe("healthIssues", () => {
  const base = (graph: Graph): HealthInput => ({
    graph,
    now: NOW,
    pauseMode: "off",
    cardHealth: {},
    cardAlerts: {},
    liveMachines: undefined,
    machines: null,
    diagnostics: null,
    failures: [],
    waitingRuns: [],
  });

  it("finds the offline machine, the apps, keys and Wires of the map, critical first", () => {
    const { graph } = demo();
    const issues = healthIssues({
      ...base(graph),
      cardHealth: {
        riffle: { state: "crash-loop", since: NOW, service: "web", restarts: 4, exitCode: 1 },
      },
      cardAlerts: { secrets: { expiring: 1, expired: 0, failing: 0 } },
    });
    expect(issues.map((issue) => `${issue.severity} ${issue.title}`)).toEqual([
      "critical pi is offline",
      "critical riffle: CrashLoop in web",
      "warning secrets: Key expiring",
      "warning family's use on Games ends in 3h",
      "warning sam's control on minecraft ends in 45m",
      "warning t3 on studio's control on Machines ends in 50m",
      "warning dana's view on trip.mp4 ends in 24h",
    ]);
  });

  it("flags a Wire of everyone above view as critical", () => {
    const { input } = demo();
    const wire = input.wires.find((each) => each.who === "everyone")!;
    const graph = buildGraph({
      ...input,
      wires: input.wires.map((each) => (each.id === wire.id ? { ...each, level: "use" as const } : each)),
    });
    const exposed = healthIssues(base(graph)).find((issue) => issue.id === `exposed:${wire.id}`);
    expect(exposed?.severity).toBe("critical");
  });

  it("reports the integrations that an owner sees, and one issue per failing Action", () => {
    const { graph } = demo();
    const plugins: PluginsList = {
      edgePlugins: [{ name: "github", scope: "edge", enabled: false, looks: [], ops: [] }],
      machines: [],
      runtime: {
        version: "3",
        host: null,
        zone: null,
        reconcileEnabled: true,
        daemonUpgradeEnabled: true,
        storesConfigured: true,
        backupConfigured: false,
        githubAppConfigured: true,
        cloudflareApiConfigured: true,
        connectedMachines: 1,
        totalMachines: 1,
      },
    };
    const failures = [
      job({ kind: "action", state: "failed", jobId: "j1" as JobId, createdAt: NOW - 1000 }),
      job({ kind: "action", state: "failed", jobId: "j2" as JobId, createdAt: NOW - 500 }),
    ];
    const issues = healthIssues({
      ...base(graph),
      diagnostics: {
        plugins,
        problems: [
          {
            kind: "dns",
            key: "docs.example.com",
            state: "error",
            error: "Worker docs holds this address.",
            attempts: 79,
            retryAt: NOW,
          },
        ],
      },
      failures,
      pauseMode: "lockdown",
    });
    expect(issues.find((issue) => issue.kind === "cloudflare_problem")?.detail).toMatch(
      /^Worker docs holds this address\. 79 attempts\. Next retry at [^{}]+$/,
    );
    const titles = issues.filter((issue) => issue.area !== "machines" && issue.area !== "permissions");
    expect(titles.map((issue) => issue.title)).toEqual([
      "kitshn is in lockdown",
      "Cloudflare dns · docs.example.com",
      "Backup storage is not set up",
      "The github plugin is off",
      "An Action failed on riffle",
    ]);
    expect(issues.find((issue) => issue.area === "actions")?.id).toBe("job:j2");
  });
});
