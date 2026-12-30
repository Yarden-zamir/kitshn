// The operations section of the card panel: Problems from `diagnostics.read`, the Action buttons, the Jobs of
// `jobs.list` with their output, Attach and Stop, Remove and Tear down with their confirm, and the warning of
// `card.delete` on an app card whose app may still run.
import { capabilityCard, type CardSpec } from "./capability-card.ts";
import {
  buildGraph,
  type AskId,
  type Card,
  type CardId,
  type JobId,
  type JobView,
  type MemberId,
  type WireId,
} from "@kitshn/core/client";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { App } from "../app/App.tsx";
import { BACKGROUND, PluginOpRefused } from "../lib/plugin-op.ts";
import type { PluginOpResult } from "../lib/op.ts";
import type { SessionTransport } from "../lib/stream.ts";
import type { ActionSchedule, ActionSchedulesSource, RunAction } from "./actions.ts";
import { mayRemoveWithCard, type AppOpsSource, type CardDiagnostics } from "./app-ops.ts";
import { AppDeleteDialog, CardOps, type CardOpsProps } from "./AppOps.tsx";
import { demoJob, RIFFLE_ACTIONS } from "./demo-exec.ts";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import type { JobsSource } from "./jobs.ts";
import { BY_MAP } from "../map-views/view-fixture.ts";

beforeEach(() => localStorage.clear());

const card = (
  id: string,
  capabilities: NonNullable<CardSpec["capabilities"]>,
  extra: Omit<CardSpec, "id" | "roomId" | "capabilities"> & { readonly roomId?: string } = {},
): Card => capabilityCard({ id, roomId: "home", ...extra, capabilities });
const COMPOSE = { workload: { driver: "compose" } } as const;

const diagnostics = (patch: Partial<CardDiagnostics> = {}) =>
  ({
    scope: "card",
    cloudflare: [
      {
        kind: "dns",
        key: "riffle:riffle.example.com",
        state: "applied",
        error: null,
        attempts: 0,
        retryAt: null,
      },
      {
        kind: "worker-route",
        key: "riffle:riffle.example.com",
        state: "error",
        error: "zone not found (10020)",
        attempts: 3,
        retryAt: Date.UTC(2026, 11, 1, 12),
      },
    ],
    jobs: [],
    ...patch,
  }) as unknown as CardDiagnostics;

function fakeSource(read: AppOpsSource["diagnostics"] = async () => diagnostics()) {
  return {
    diagnostics: vi.fn(read),
    remove: vi.fn<AppOpsSource["remove"]>(async () => ({ ok: true, data: null })),
    cardStays: vi.fn<AppOpsSource["cardStays"]>(async () => null),
    removeService: vi.fn<AppOpsSource["removeService"]>(async () => ({ ok: true, data: {} })),
    removeSite: vi.fn<AppOpsSource["removeSite"]>(async () => ({ ok: true, data: {} })),
    teardown: vi.fn<AppOpsSource["teardown"]>(async () => ({ ok: true, data: {} })),
    restart: vi.fn<AppOpsSource["restart"]>(async () => ({ ok: true, data: { restarted: true } })),
    rollback: vi.fn<AppOpsSource["rollback"]>(async () => ({ ok: true, data: {} })),
    redeploy: vi.fn<AppOpsSource["redeploy"]>(async () => ({ ok: true, data: { mode: "machine" } })),
  } satisfies AppOpsSource;
}

const YOU = "you" as MemberId;
const job = (id: string, patch: Partial<JobView> & Pick<JobView, "kind" | "state">): JobView =>
  demoJob({
    jobId: id as JobId,
    cardId: "riffle" as CardId,
    placeId: "studio" as CardId,
    caller: YOU,
    callerName: "you",
    summary: null,
    exitCode: null,
    signal: null,
    createdAt: Date.UTC(2026, 11, 1, 10),
    endedAt: null,
    ...patch,
  });

/** A Session that never opens: these tests read the calls, not the bytes. */
const idleSessions: SessionTransport = { thumbprint: async () => "key-1", open: () => () => {} };

function fakeJobs(rows: readonly JobView[] = []) {
  return {
    list: vi.fn<JobsSource["list"]>(async () => ({ ok: true, data: { jobs: rows } })),
    get: vi.fn<JobsSource["get"]>(async () => ({
      ok: true,
      data: job("old", { kind: "exec.run", state: "failed", exitCode: 1 }),
    })),
    ofRun: vi.fn<JobsSource["ofRun"]>(),
    output: vi.fn<JobsSource["output"]>(async () => ({
      ok: true,
      data: { out: "", err: "", next: { out: 0, err: 0 }, done: true },
    })),
    attach: vi.fn<JobsSource["attach"]>(async (_cardId, jobId) => ({
      ok: true,
      data: {
        kind: "session",
        jobId,
        placeId: "studio" as CardId,
        pass: "p".repeat(43),
        expiresAt: 0,
        direct: "",
        relay: "",
      } as never,
    })),
    stop: vi.fn<JobsSource["stop"]>(async () => ({ ok: true, data: {} })),
    update: vi.fn<JobsSource["update"]>(async () => ({ ok: true, data: { closed: 1 } })),
    sessions: idleSessions,
  } satisfies JobsSource;
}

const VALHEIM_ACTIONS = {
  save: { title: "Save world", level: "use", run: ["valheim-cli", "save"], service: "server" },
};
/** The demo map: you hold Home lab outright, and Games asks dana; plus an app with Actions in Games. */
const demo = demoGraph(Date.UTC(2026, 11, 1, 12));
const graph = buildGraph({
  ...demo,
  cards: [
    ...demo.cards,
    card("valheim", { ...COMPOSE, actions: VALHEIM_ACTIONS }, { roomId: "games", placeId: "studio" }),
  ],
});

function renderOps(props: Partial<CardOpsProps> = {}) {
  const all: CardOpsProps = {
    card: card("riffle", COMPOSE),
    source: fakeSource(),
    jobs: fakeJobs(),
    runAction: vi.fn<RunAction>(async () => ({ ok: true, data: { kind: "started", jobId: "run-1" } })),
    actionSchedules: vi.fn<ActionSchedulesSource>(async () => []),
    mutes: { mute: vi.fn(async () => {}) },
    graph,
    viewer: YOU,
    now: Date.UTC(2026, 11, 1, 12),
    gateOptions: { complete: true, pauseMode: "off" },
    refreshKey: "",
    ...props,
  };
  const view = render(<CardOps {...all} />);
  return { ...all, ...view };
}

describe("CardOps", () => {
  it("shows the failed Cloudflare rows as Problems", async () => {
    const { source } = renderOps();
    const problems = await screen.findByRole("region", { name: "Problems" });
    expect(source.diagnostics).toHaveBeenCalledWith("riffle", BACKGROUND);
    expect(within(problems).getAllByRole("listitem")).toHaveLength(1);
    expect(within(problems).getByText("ERROR")).toBeTruthy();
    expect(within(problems).getByText("zone not found (10020)")).toBeTruthy();
  });

  it("lists the Jobs of jobs.list with their exit code, and says what a lost Job means", async () => {
    const jobs = fakeJobs([
      job("j3", { kind: "exec.run", state: "lost", summary: "rsync -a /srv/ backup:/" }),
      job("j2", { kind: "exec.run", state: "failed", exitCode: 3 }),
      job("j1", { kind: "deploy", state: "succeeded" }),
    ]);
    renderOps({ jobs });
    const list = await screen.findByRole("region", { name: "Deploys / Jobs" });
    expect(jobs.list).toHaveBeenCalledWith("riffle", BACKGROUND);
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.getAttribute("aria-label")),
    ).toEqual(["rsync -a /srv/ backup:/ command lost", "command failed"]);
    expect(within(list).getByText(/exit code is unknown/)).toBeTruthy();
    expect(within(list).getByText("exit 3")).toBeTruthy();
    // Ended runs offer their output, never Attach or Stop.
    expect(within(list).getAllByRole("button", { name: "Output" })).toHaveLength(2);
    // An app card lists its deploy under Deployments; it has no spool, so it offers no output.
    const deployments = screen.getByRole("region", { name: "Deployments" });
    expect(within(deployments).getByRole("listitem", { name: "deploy succeeded" })).toBeTruthy();
    expect(within(deployments).queryByRole("button", { name: "Output" })).toBeNull();
    expect(within(list).queryByRole("button", { name: /^(Attach|Stop)/ })).toBeNull();
  });

  it("shows the log of the run that a link names, also of one that the list left out", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return new DOMRect(0, this.className === "job-output" ? 300 : 20, 0, 0);
    });
    onTestFinished(() => void vi.restoreAllMocks());
    document.body.className = "panel-body";
    onTestFinished(() => void (document.body.className = ""));
    const jobs = fakeJobs([job("j1", { kind: "deploy", state: "succeeded" })]);
    renderOps({ jobs, linked: "old" as JobId });
    await waitFor(() =>
      expect(jobs.output).toHaveBeenCalledWith("riffle", "old", { out: 0, err: 0 }, expect.anything()),
    );
    expect(jobs.get).toHaveBeenCalledWith("riffle", "old", expect.anything());
    expect(jobs.attach).not.toHaveBeenCalled();
    // The panel moves to the output, and nothing around it.
    expect(document.body.scrollTop).toBe(280);
  });

  it("reads and stops a run on GitHub Actions, which nothing attaches to", async () => {
    const jobs = fakeJobs([
      job("g1", { kind: "exec.run", state: "running", placeId: "place-edge" as CardId }),
      job("h1", { kind: "action", state: "running", placeId: "place-edge" as CardId }),
    ]);
    jobs.output.mockResolvedValue({
      ok: true,
      data: { out: "Runs on GitHub Actions\n", err: "", next: { out: 23, err: 0 }, done: false },
    });
    renderOps({ jobs });
    // Only one of the two: the call of an Action ran in kitshn itself.
    await userEvent.click(await screen.findByRole("button", { name: "Output" }));
    expect(await screen.findByText(/GitHub Actions keeps the log of this run/)).toBeTruthy();
    expect(jobs.attach).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(jobs.stop).toHaveBeenCalledWith("riffle", "g1", expect.anything());
  });

  it("reads the log of a run of an event that goes on, and attaches to nothing", async () => {
    const run = job("d1_1", { kind: "exec.run", state: "running" });
    const jobs = fakeJobs([{ ...run, execution: { ...run.execution, origin: "event" } }]);
    jobs.output.mockResolvedValue({
      ok: true,
      data: { out: "", err: "", next: { out: 0, err: 0 }, done: false },
    });
    renderOps({ jobs });
    await userEvent.click(await screen.findByRole("button", { name: "Output" }));
    const viewer = await screen.findByRole("region", { name: "Output of d1_1" });
    expect(await within(viewer).findByText("LIVE")).toBeTruthy();
    expect(within(viewer).getByText("Waiting for output.")).toBeTruthy();
    expect(jobs.attach).not.toHaveBeenCalled();
  });

  it("attaches to a running Job of the viewer and stops it, with no gate", async () => {
    const jobs = fakeJobs([job("j1", { kind: "action", state: "running" })]);
    renderOps({ jobs });
    const list = await screen.findByRole("region", { name: "Deploys / Jobs" });
    await userEvent.click(within(list).getByRole("button", { name: "Attach" }));
    await waitFor(() => expect(jobs.attach).toHaveBeenCalledWith("riffle", "j1", "key-1", {}));
    await userEvent.click(within(list).getByRole("button", { name: "Stop" }));
    expect(jobs.stop).toHaveBeenCalledWith("riffle", "j1", { passkey: false, intent: undefined });
  });

  it("offers neither Attach nor Stop on a Job of another caller to a viewer without control", async () => {
    const jobs = fakeJobs([
      job("j1", { kind: "action", state: "running", caller: "claude-laptop" as MemberId }),
    ]);
    // dana views Sites only: riffle in Home lab gives her nothing beyond the family Wire (use).
    renderOps({ jobs, viewer: "dana" as MemberId });
    const list = await screen.findByRole("region", { name: "Deploys / Jobs" });
    expect(within(list).queryByRole("button", { name: /^(Attach|Stop)/ })).toBeNull();
  });

  it("names what a run builds, and hides its output with the button that showed it", async () => {
    const sha = "1ed30780f89e6efaf029f618b4a18df7a8d77e00";
    const run = (id: string, builds: JobView["builds"]) =>
      job(id, { kind: "exec.run", state: "succeeded", exitCode: 0, summary: "checks", builds: builds! });
    renderOps({ jobs: fakeJobs([run("a", { sha, pr: 1254 }), run("b", { sha, branch: "main" })]) });
    const list = await screen.findByRole("region", { name: "Deploys / Jobs" });
    expect(within(list).getAllByText("build · succeeded")).toHaveLength(2);
    const row = within(within(list).getByRole("listitem", { name: /^#1254 · 1ed3078 · checks/ }));
    expect(within(list).getByRole("listitem", { name: /^main · 1ed3078 · checks/ })).toBeTruthy();
    await userEvent.click(row.getByRole("button", { name: "Output" }));
    expect(await screen.findByRole("region", { name: "Output of #1254 · 1ed3078 · checks" })).toBeTruthy();
    await userEvent.click(row.getByRole("button", { name: "Hide output" }));
    expect(screen.queryByRole("region", { name: /^Output of/ })).toBeNull();
  });

  it("reads the output of an ended Job of another caller only after the passkey that jobs.output needs", async () => {
    const jobs = fakeJobs([
      job("j1", { kind: "exec.run", state: "succeeded", exitCode: 0, caller: "t3-studio" as MemberId }),
    ]);
    // You hold control on Machines through a passkey Wire.
    renderOps({ card: graph.cards.get("studio" as CardId)!, jobs });
    const list = await screen.findByRole("region", { name: "Deploys / Jobs" });
    await userEvent.click(within(list).getByRole("button", { name: "Output" }));
    const viewer = await screen.findByRole("region", { name: "Output of j1" });
    expect(within(viewer).getByText("NOT STARTED")).toBeTruthy();
    expect(jobs.output).not.toHaveBeenCalled();
    await userEvent.click(within(viewer).getByRole("button", { name: "Open the output Passkey" }));
    await waitFor(() =>
      expect(jobs.output).toHaveBeenCalledWith("studio", "j1", { out: 0, err: 0 }, { passkey: true }),
    );
  });

  it("asks Why before it attaches to a running Job of another caller that needs an approval", async () => {
    const jobs = fakeJobs([
      job("j1", { kind: "action", state: "running", caller: "claude-laptop" as MemberId }),
    ]);
    // Games asks dana before your control Wire runs.
    renderOps({ card: graph.cards.get("valheim" as CardId)!, jobs });
    const list = await screen.findByRole("region", { name: "Deploys / Jobs" });
    await userEvent.click(within(list).getByRole("button", { name: "Attach" }));
    const viewer = await screen.findByRole("region", { name: "Output of j1" });
    expect(jobs.attach).not.toHaveBeenCalled();
    await userEvent.click(within(viewer).getByRole("button", { name: "Open the output Approval" }));
    const why = await screen.findByRole("dialog", { name: "Ask dana" });
    await userEvent.type(within(why).getByRole("textbox", { name: "Why? · optional" }), "Check the save");
    await userEvent.click(within(why).getByRole("button", { name: "Send request" }));
    await waitFor(() =>
      expect(jobs.attach).toHaveBeenCalledWith("valheim", "j1", "key-1", { intent: "Check the save" }),
    );
  });

  it("offers the output of an ended Job on a Wire of jobs.output alone, which attach would refuse", async () => {
    const outputOnly = buildGraph({
      ...demo,
      wires: [
        ...demo.wires,
        {
          id: "w-riffle-sam" as WireId,
          targetKind: "card",
          targetId: "riffle" as CardId,
          who: "sam" as MemberId,
          level: "control",
          ops: ["jobs.output"],
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    });
    const jobs = fakeJobs([
      job("j1", { kind: "exec.run", state: "failed", exitCode: 1 }),
      job("j2", { kind: "exec.run", state: "running" }),
    ]);
    renderOps({ graph: outputOnly, viewer: "sam" as MemberId, jobs });
    const list = await screen.findByRole("region", { name: "Deploys / Jobs" });
    expect(within(list).queryByRole("button", { name: "Attach" })).toBeNull();
    await userEvent.click(within(list).getByRole("button", { name: "Output" }));
    await waitFor(() => expect(jobs.output).toHaveBeenCalledWith("riffle", "j1", { out: 0, err: 0 }, {}));
  });

  it("says the stop is under way only while the Job is still active", async () => {
    const running = job("j1", { kind: "action", state: "running" });
    const jobs = fakeJobs([running]);
    const props = renderOps({ jobs });
    const list = await screen.findByRole("region", { name: "Deploys / Jobs" });
    await userEvent.click(within(list).getByRole("button", { name: "Stop" }));
    expect(await within(list).findByText("Stopping the Job.")).toBeTruthy();
    jobs.list.mockResolvedValue({
      ok: true,
      data: { jobs: [{ ...running, state: "canceled", signal: "TERM" }] },
    });
    props.rerender(<CardOps {...props} refreshKey="j1 canceled" />);
    expect(await within(list).findByRole("listitem", { name: "action canceled" })).toBeTruthy();
    expect(within(list).queryByText("Stopping the Job.")).toBeNull();
  });

  it("hides the refused jobs read in plain text and keeps the lifecycle action", async () => {
    const source = fakeSource(async () => {
      throw new PluginOpRefused("You do not reach this card.");
    });
    const jobs = fakeJobs();
    jobs.list.mockResolvedValueOnce({ ok: false, error: { code: "refused", message: "No Wire." } });
    renderOps({ source, jobs });
    expect(await screen.findByText("Problems are hidden: You do not reach this card.")).toBeTruthy();
    expect(await screen.findByText("Jobs are hidden: No Wire.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    // The action stays: the kernel decides whether the caller may run it.
    expect(screen.getByRole("button", { name: "Remove app…" })).toBeTruthy();
  });

  it("loads the jobs again when the refresh key moves", async () => {
    const jobs = fakeJobs();
    const props = renderOps({
      card: card("notes", { workload: { driver: "site", file: "notes.html" } }),
      jobs,
    });
    expect(await screen.findByText("No job ran on this card yet.")).toBeTruthy();
    // A file card runs no app, so it has no lifecycle action and no Actions.
    expect(screen.queryByRole("region", { name: "App" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Actions" })).toBeNull();
    props.rerender(<CardOps {...props} refreshKey="job-1 running" />);
    await waitFor(() => expect(jobs.list).toHaveBeenCalledTimes(2));
  });

  it("runs an Action with no params at once and attaches to the Job it started", async () => {
    const jobs = fakeJobs();
    const riffle = card(
      "riffle",
      { ...COMPOSE, actions: RIFFLE_ACTIONS },
      { roomId: "home-lab", placeId: "studio" },
    );
    const { runAction } = renderOps({ card: riffle, jobs });
    const actions = await screen.findByRole("region", { name: "Actions" });
    // Every Action runs under the viewer's Wires on riffle and its stores (a host Action needs no machine control
    // at manual run time; defining it did). The hidden `test_token` gets no button.
    expect(
      within(actions)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Restart web", "Run migration", "Flush cache", "Snapshot media", "Check feed API"]);
    expect(within(actions).queryByRole("button", { name: "Test API token" })).toBeNull();
    // Hidden scheduled Actions still show their schedule row (without a button).
    expect(within(actions).getByRole("listitem", { name: "Test API token" })).toBeTruthy();
    await userEvent.click(within(actions).getByRole("button", { name: "Restart web" }));
    expect(runAction).toHaveBeenCalledWith(
      "riffle",
      expect.objectContaining({ name: "restart" }),
      {},
      { passkey: false, intent: undefined },
    );
    await waitFor(() => expect(jobs.attach).toHaveBeenCalledWith("riffle", "run-1", "key-1", {}));
  });

  it("checks the params of an Action before it sends them, as the Worker would", async () => {
    const riffle = card("riffle", { ...COMPOSE, actions: RIFFLE_ACTIONS }, { roomId: "home-lab" });
    const { runAction } = renderOps({ card: riffle });
    await userEvent.click(await screen.findByRole("button", { name: "Run migration" }));
    const dialog = await screen.findByRole("dialog", { name: "Run migration" });
    const step = within(dialog).getByRole("textbox", { name: "step · 1 to 40" });
    await userEvent.type(step, "41");
    await userEvent.click(within(dialog).getByRole("button", { name: "Run" }));
    expect(within(dialog).getByText("A whole number from 1 to 40.")).toBeTruthy();
    expect(runAction).not.toHaveBeenCalled();
    await userEvent.clear(step);
    await userEvent.type(step, "14");
    await userEvent.click(within(dialog).getByRole("button", { name: "Run" }));
    expect(runAction).toHaveBeenCalledWith(
      "riffle",
      expect.objectContaining({ name: "migrate" }),
      { step: 14 },
      {
        passkey: false,
        intent: undefined,
      },
    );
  });

  it("keeps a typed Action behind the current approval gate after a rerender", async () => {
    const valheim = card(
      "valheim",
      { ...COMPOSE, actions: { migrate: RIFFLE_ACTIONS.migrate } },
      { roomId: "games" },
    );
    const { rerender, ...props } = renderOps({ card: valheim });
    fireEvent.click(await screen.findByRole("button", { name: "Run migration Approval" }));
    const ask = within(await screen.findByRole("dialog", { name: "Ask dana" }));
    fireEvent.change(ask.getByLabelText(/step/), { target: { value: "4" } });
    fireEvent.change(ask.getByLabelText(/Why/), { target: { value: "New level" } });
    rerender(<CardOps {...props} now={props.now + 1} />);
    expect(props.runAction).not.toHaveBeenCalled();
    fireEvent.click(ask.getByRole("button", { name: "Send request" }));
    expect(props.runAction).toHaveBeenCalledExactlyOnceWith(
      "valheim",
      expect.objectContaining({ name: "migrate" }),
      { step: 4 },
      { passkey: false, intent: "New level" },
    );
  });

  it("drops the draft when the selected Action is reconfigured", async () => {
    const riffle = card("riffle", { ...COMPOSE, actions: RIFFLE_ACTIONS }, { roomId: "home-lab" });
    const { rerender, ...props } = renderOps({ card: riffle });
    fireEvent.click(await screen.findByRole("button", { name: "Run migration" }));
    fireEvent.change(screen.getByLabelText(/step/), { target: { value: "4" } });
    const capabilities = { ...riffle.capabilities, actions: { ...riffle.capabilities.actions!, version: 2 } };
    rerender(<CardOps {...props} card={{ ...riffle, capabilities }} />);
    expect(await screen.findByRole("dialog", { name: "Action unavailable" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
    expect(props.runAction).not.toHaveBeenCalled();
  });

  it("asks Why before an Action that makes an Ask, sends it as the intent, and links the Ask", async () => {
    const valheim = card(
      "valheim",
      { ...COMPOSE, actions: VALHEIM_ACTIONS },
      { roomId: "games", placeId: "studio" },
    );
    const runAction = vi.fn<RunAction>(async () => ({ ok: false, askId: "ask-9" as AskId }));
    const { rerender, ...props } = renderOps({ card: valheim, runAction });
    await userEvent.click(await screen.findByRole("button", { name: "Save world Approval" }));
    const why = await screen.findByRole("dialog", { name: "Ask dana" });
    await userEvent.type(
      within(why).getByRole("textbox", { name: "Why? · optional" }),
      "Backup before the patch",
    );
    await userEvent.click(within(why).getByRole("button", { name: "Send request" }));
    expect(runAction).toHaveBeenCalledWith(
      "valheim",
      expect.objectContaining({ name: "save" }),
      {},
      {
        passkey: false,
        intent: "Backup before the patch",
      },
    );
    expect((await screen.findByRole("link", { name: "Open the request ↗" })).getAttribute("href")).toBe(
      "/ask/ask-9",
    );
    rerender(
      <CardOps
        {...props}
        card={{ ...valheim, capabilities: { workload: valheim.capabilities.workload! } }}
      />,
    );
    expect(screen.getByRole("link", { name: "Open the request ↗" }).getAttribute("href")).toBe("/ask/ask-9");
  });

  it("removes a Compose app with its volumes only after the confirm", async () => {
    const { source } = renderOps();
    await userEvent.click(screen.getByRole("button", { name: "Remove app…" }));
    const confirm = await screen.findByRole("dialog", { name: "Remove riffle?" });
    expect(source.remove).not.toHaveBeenCalled();
    await userEvent.click(within(confirm).getByRole("checkbox", { name: /volumes and data folder/ }));
    await userEvent.click(within(confirm).getByRole("button", { name: "Remove app and data" }));
    expect(source.remove).toHaveBeenCalledWith("riffle", true);
    expect((await screen.findByText(/Removed the app/)).textContent).not.toMatch(/data stay/);
  });

  it("removes a service from its card, and a Site only with the tick for its data", async () => {
    const at = (id: string, driver: string) => ({
      ...card(id, { workload: { driver } }),
      placeId: "studio" as CardId,
    });
    const source = fakeSource();
    const first = renderOps({ card: at("bot", "service"), source });
    await userEvent.click(screen.getByRole("button", { name: "Remove app…" }));
    let confirm = within(await screen.findByRole("dialog", { name: "Remove bot?" }));
    expect(confirm.queryByRole("checkbox")).toBeNull();
    await userEvent.click(confirm.getByRole("button", { name: "Remove app" }));
    expect(source.removeService).toHaveBeenCalledWith("bot");
    expect(await screen.findByText(/Its data and its logs stay on the machine/)).toBeTruthy();
    first.unmount();

    renderOps({ card: at("pages", "site"), source });
    await userEvent.click(screen.getByRole("button", { name: "Remove app…" }));
    confirm = within(await screen.findByRole("dialog", { name: "Remove pages?" }));
    expect(confirm.getByRole<HTMLButtonElement>("button", { name: "Remove app" }).disabled).toBe(true);
    await userEvent.click(confirm.getByRole("checkbox"));
    await userEvent.click(confirm.getByRole("button", { name: "Remove app and data" }));
    expect(source.removeSite).toHaveBeenCalledWith("pages");
  });

  it("offers no removal for a Site at Cloudflare", () => {
    renderOps({
      card: { ...card("web", { workload: { driver: "site" } }), placeId: "place-edge" as CardId },
    });
    expect(screen.queryByRole("button", { name: "Remove app…" })).toBeNull();
  });

  it("tears down a Worker, and links the Ask when the teardown waits on one", async () => {
    const source = fakeSource();
    source.teardown.mockResolvedValueOnce({ ok: false, askId: "ask-3" as AskId });
    renderOps({ card: card("docs", { workload: { driver: "cf-worker" } }), source });
    await userEvent.click(screen.getByRole("button", { name: "Tear down Worker…" }));
    const confirm = await screen.findByRole("dialog", { name: "Tear down docs?" });
    await userEvent.click(within(confirm).getByRole("button", { name: "Tear down" }));
    expect(source.teardown).toHaveBeenCalledWith("docs");
    const link = await screen.findByRole("link", { name: "Open the request ↗" });
    expect(link.getAttribute("href")).toBe("/ask/ask-3");
  });

  it("shows the refusal text of a Remove", async () => {
    const source = fakeSource();
    source.remove.mockResolvedValueOnce({
      ok: false,
      error: { code: "refused", message: "No Wire gives you CONTROL on riffle." },
    });
    renderOps({ source });
    await userEvent.click(screen.getByRole("button", { name: "Remove app…" }));
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "Remove riffle?" })).getByRole("button", {
        name: "Remove app",
      }),
    );
    expect(source.remove).toHaveBeenCalledWith("riffle", false);
    expect(await screen.findByText("No Wire gives you CONTROL on riffle.")).toBeTruthy();
  });
});

describe("scheduled Actions", () => {
  const NOW = Date.UTC(2026, 11, 1, 12);
  const NIGHTLY = {
    title: "Back up",
    level: "control",
    run: ["restic", "backup", "media"],
    schedule: "0 3 * * *",
    notify: "on-fail",
    cwd: "/srv/media",
    secrets: ["restic-7c2e"],
    grantedBy: "you",
  };
  const RESTART = { title: "Restart", level: "use", run: ["systemctl", "restart", "nas"] };
  /** A machine in Home lab, where you hold control with no passkey: its Actions run on its host. */
  const nas = card(
    "nas",
    { place: { kind: "machine" }, actions: { restart: RESTART, nightly: NIGHTLY } },
    { roomId: "home-lab" },
  );
  const withNas = buildGraph({
    ...demo,
    cards: [
      ...demo.cards,
      nas,
      card("restic-7c2e", { values_meta: {} }, { roomId: "home-lab", name: "Restic keys" }),
    ],
  });
  const row = (patch: Partial<ActionSchedule> = {}): ActionSchedule => ({
    actionName: "nightly",
    schedule: "0 3 * * *",
    nextRunAt: Date.UTC(2026, 11, 2, 3),
    lastRunAt: Date.UTC(2026, 11, 1, 3),
    lastJobId: "job-9",
    lastOutcome: "started",
    lastStatus: "ok",
    lastCheckedAt: Date.UTC(2026, 11, 1, 3, 5),
    consecutiveFailures: 0,
    lastError: null,
    ...patch,
  });
  const schedulesOf = (read: ActionSchedulesSource) => vi.fn<ActionSchedulesSource>(read);

  it("shows the Actions of a machine card, with the cron, notify policy, folder and store names", async () => {
    const actionSchedules = schedulesOf(async () => [row()]);
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules });
    const actions = await screen.findByRole("region", { name: "Actions" });
    const nightly = within(actions).getByRole("listitem", { name: "Back up" });
    expect(within(nightly).getByText("0 3 * * * UTC")).toBeTruthy();
    expect(within(nightly).getByText("Notify on fail")).toBeTruthy();
    expect(within(nightly).getByText("in /srv/media")).toBeTruthy();
    expect(within(nightly).getByText("Stores: Restic keys")).toBeTruthy();
    expect(await within(nightly).findByText(/^Next run .* · last run .* started$/)).toBeTruthy();
    expect(actionSchedules).toHaveBeenCalledWith("nas", BACKGROUND);
    // An Action with nothing more to say keeps its plain button.
    expect(within(actions).getByRole("button", { name: "Restart" })).toBeTruthy();
  });

  const sentTo = (sent: { mock: { calls: Parameters<typeof fetch>[] } }, path: string): unknown => {
    const call = sent.mock.calls.find(([to]) => (to as string).includes(path));
    return JSON.parse(call![1]!.body as string);
  };

  it("says who approved that it runs by itself, and ends it", async () => {
    const approval = {
      request: "req-1",
      at: Date.UTC(2026, 10, 25, 12),
      by: ["you" as MemberId],
      people: 1,
      ended: null,
    };
    const sent = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ ok: true, data: { changeId: "c1" } }));
    onTestFinished(() => sent.mockRestore());
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules: async () => [row({ approval })] });
    const nightly = await screen.findByRole("listitem", { name: "Back up" });
    expect(await within(nightly).findByText(/^Runs by itself, approved by .+ on .*25/)).toBeTruthy();
    await userEvent.click(within(nightly).getByRole("button", { name: "End" }));
    expect(sentTo(sent, "/op/card.look_end")).toEqual({ cardId: "nas", request: "req-1", action: "nightly" });
    expect(await screen.findByText(/does not run by itself any more/)).toBeTruthy();
  });

  it("says why it stopped, promises no next run, and asks again with the same definition", async () => {
    const ended = { at: Date.UTC(2026, 10, 30, 12), why: "share", by: null };
    const approval = { request: "req-1", at: 1, by: ["ghost" as MemberId], people: 1, ended };
    const sent = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ ok: false, identityRequest: true, askId: "a1" }, { status: 202 }));
    onTestFinished(() => sent.mockRestore());
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules: async () => [row({ approval })] });
    const nightly = await screen.findByRole("listitem", { name: "Back up" });
    expect(await within(nightly).findByText(/a share that it rests on changed or ended/)).toBeTruthy();
    expect(within(nightly).queryByText(/^Next run/)).toBeNull();
    await userEvent.click(within(nightly).getByRole("button", { name: "Ask again" }));
    // kitshn takes what it stored. The map can hide the name of a key in it.
    expect(sentTo(sent, "/op/actions.configure")).toEqual({ cardId: "nas", again: "nightly" });
  });

  it("says that it rests on a passkey, where nobody else was asked", async () => {
    const approval = { request: "req-1", at: Date.UTC(2026, 10, 25, 12), by: [], people: 0, ended: null };
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules: async () => [row({ approval })] });
    const nightly = await screen.findByRole("listitem", { name: "Back up" });
    expect(await within(nightly).findByText(/^Runs by itself, with the passkey given on .*25/)).toBeTruthy();
    expect(within(nightly).getByRole("button", { name: "End" })).toBeTruthy();
  });

  it("offers one button for an Action that stopped without a request", async () => {
    const approval = { request: "", at: 0, by: [], people: 0, ended: { at: 0, why: "share", by: null } };
    const lastError =
      "It does not run by itself: whoever set it up lost a right for it, or has it only with a passkey.";
    const failing = row({ approval, lastStatus: "failing", consecutiveFailures: 2, lastError });
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules: async () => [failing] });
    const nightly = await screen.findByRole("listitem", { name: "Back up" });
    // One line says why, not two.
    expect(await within(nightly).findByText(/^It does not run by itself.*only with a passkey/)).toBeTruthy();
    expect(within(nightly).queryByText(/1970|^Next run/)).toBeNull();
    expect(within(nightly).getByRole("button", { name: "Ask again" })).toBeTruthy();
  });

  it("says after a return from a copy that the approvals are not in it", async () => {
    const ended = { at: 0, why: "copy", by: null };
    const approval = { request: "req-1", at: 0, by: [], people: 0, ended };
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules: async () => [row({ approval })] });
    const nightly = await screen.findByRole("listitem", { name: "Back up" });
    expect(await within(nightly).findByText(/^Its approvals are not in this copy\./)).toBeTruthy();
    expect(within(nightly).getByRole("button", { name: "Ask again" })).toBeTruthy();
  });

  it("shows a failing http Action with its reason and its host, and nothing for a healthy one", async () => {
    const riffle = card("riffle", { ...COMPOSE, actions: RIFFLE_ACTIONS }, { roomId: "home-lab" });
    const actionSchedules = schedulesOf(async () => [
      row({
        actionName: "check_api",
        schedule: "*/30 * * * *",
        lastStatus: "failing",
        consecutiveFailures: 2,
        lastError: "HTTP 502, expected 200 to 299.",
      }),
      row({ actionName: "snapshot", schedule: "30 2 * * *" }),
    ]);
    renderOps({ card: riffle, now: NOW, actionSchedules });
    const check = await screen.findByRole("listitem", { name: "Check feed API" });
    expect(await within(check).findByText("Failing · 2 in a row")).toBeTruthy();
    expect(within(check).getByText("HTTP 502, expected 200 to 299.")).toBeTruthy();
    expect(within(check).getByText("GET api.riffle.example.com")).toBeTruthy();
    const snapshot = screen.getByRole("listitem", { name: "Snapshot media" });
    expect(within(snapshot).queryByText(/Failing/)).toBeNull();
  });

  it("says who hears of a failure before one, and mutes it for the viewer", async () => {
    const mutes = { mute: vi.fn(async () => {}) };
    let you: "hears" | "muted" | "muted-everywhere" = "hears";
    const actionSchedules = schedulesOf(async () => [row({ tells: { anybody: true, you } })]);
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules, mutes });
    expect(await screen.findByText(/whoever controls this card gets a push\.$/)).toBeTruthy();
    you = "muted";
    await userEvent.click(screen.getByRole("button", { name: "Mute for me" }));
    expect(mutes.mute).toHaveBeenLastCalledWith("action_failing", "nas", "forever");
    expect(await screen.findByText(/You muted this\.$/)).toBeTruthy();
    you = "muted-everywhere";
    await userEvent.click(screen.getByRole("button", { name: "Unmute" }));
    expect(mutes.mute).toHaveBeenLastCalledWith("action_failing", "nas", null);
    // One button for one card would not end this one.
    expect(await screen.findByText(/You muted this for every card/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Unmute" })).toBeNull();
  });

  it("says when a failure would reach nobody, by choice or for want of a device", async () => {
    const silent = card(
      "silent",
      { place: { kind: "machine" }, actions: { nightly: { ...NIGHTLY, notify: "never", secrets: [] } } },
      { roomId: "home-lab" },
    );
    const map = buildGraph({ ...demo, cards: [...demo.cards, silent] });
    const view = renderOps({
      card: silent,
      graph: map,
      now: NOW,
      actionSchedules: async () => [row({ tells: null })],
    });
    expect(await screen.findByText("No push if it fails")).toBeTruthy();
    expect(screen.queryByText(/gets a push/)).toBeNull();
    view.unmount();
    renderOps({
      card: nas,
      graph: withNas,
      now: NOW,
      actionSchedules: async () => [row({ tells: { anybody: false, you: "hears" } })],
    });
    expect(await screen.findByText(/nobody gets a push: nobody who controls this card/)).toBeTruthy();
  });

  it("runs a scheduled Action by hand like any other", async () => {
    const { runAction } = renderOps({ card: nas, graph: withNas, now: NOW });
    await userEvent.click(await screen.findByRole("button", { name: "Back up" }));
    expect(runAction).toHaveBeenCalledWith(
      "nas",
      expect.objectContaining({ name: "nightly", schedule: "0 3 * * *" }),
      {},
      { passkey: false, intent: undefined },
    );
  });

  it("says in plain text when the schedules do not load", async () => {
    const actionSchedules = schedulesOf(async () => {
      throw new PluginOpRefused("kitshn is busy.");
    });
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules });
    expect(await screen.findByText("Next runs are hidden: kitshn is busy.")).toBeTruthy();
  });

  it("gives no time for a skipped tick, whose last run time belongs to an earlier run", async () => {
    const actionSchedules = schedulesOf(async () => [row({ lastOutcome: "skipped:offline" })]);
    renderOps({ card: nas, graph: withNas, now: NOW, actionSchedules });
    expect(await screen.findByText(/^Next run .* · last run skipped, the machine was offline$/)).toBeTruthy();
  });

  it("formats skipped:running cleanly and shows a host Action for a caller with card use only", async () => {
    const actionSchedules = schedulesOf(async () => [
      row({ actionName: "backup", lastOutcome: "skipped:running" }),
    ]);
    const hostCard = card(
      "leases",
      {
        "external:t3": { type: "t3-app" },
        actions: {
          backup: {
            title: "Back up",
            level: "use",
            run: ["restic", "backup"],
            schedule: "0 3 * * *",
            notify: "on-fail",
          },
        },
      },
      { roomId: "home-lab", placeId: "nas" },
    );
    const limited = buildGraph({
      ...demo,
      cards: [...demo.cards, nas, hostCard],
      members: [
        ...demo.members,
        {
          id: "erin" as MemberId,
          name: "Erin",
          kind: "leaf",
          verifier: "person",
          externalId: "erin@example.com",
        },
      ],
      wires: [
        ...demo.wires,
        {
          id: "w-erin-leases" as WireId,
          targetKind: "card",
          targetId: "leases" as CardId,
          who: "erin" as MemberId,
          level: "use",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    });
    renderOps({ card: hostCard, graph: limited, viewer: "erin" as MemberId, now: NOW, actionSchedules });
    expect(
      await screen.findByText(/^Next run .* · last run skipped, previous run still active$/),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back up" })).toBeTruthy();
  });

  it("reads no schedules for a card whose Actions have none", async () => {
    const actionSchedules = schedulesOf(async () => []);
    const plain = card(
      "nas",
      { place: { kind: "machine" }, actions: { restart: RESTART } },
      { roomId: "home-lab" },
    );
    renderOps({ card: plain, graph: withNas, now: NOW, actionSchedules });
    expect(await screen.findByRole("button", { name: "Restart" })).toBeTruthy();
    expect(actionSchedules).not.toHaveBeenCalled();
  });
});

describe("card.delete of an app card", () => {
  function renderApp() {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const call = vi.spyOn(source, "call");
    const remove = vi.spyOn(source.apps, "remove");
    render(<App demo source={source} />);
    return { call, remove };
  }
  const tile = (name: RegExp) => screen.getByRole("button", { name });

  const open = async (name: string) => {
    await screen.findByRole("region", { name: "Room Home lab" });
    fireEvent.contextMenu(tile(new RegExp(`^${name}`)), { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete card" }));
    return within(await screen.findByRole("dialog", { name: `Delete ${name}?` }));
  };
  const deletes = (call: { mock: { calls: readonly (readonly unknown[])[] } }) =>
    call.mock.calls.filter(([name]) => name === "card.delete");

  it("says what stays, and can delete only the card", async () => {
    const { call, remove } = renderApp();
    const warn = await open("riffle");
    expect(warn.getByRole("alert").textContent).toMatch(
      /removes nothing on studio\. Its containers stay as they are, running or stopped.*apps\/riffle/,
    );
    expect(deletes(call)).toEqual([]);
    await userEvent.click(warn.getByRole("button", { name: "Delete only the card" }));
    expect(deletes(call)).toEqual([["card.delete", { cardId: "riffle" }, BY_MAP]]);
    expect(remove).not.toHaveBeenCalled();
  });

  it("removes the app first and then the card, and keeps the data without a tick", async () => {
    const { call, remove } = renderApp();
    let answer!: (result: PluginOpResult) => void;
    remove.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const warn = await open("riffle");
    expect(warn.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
    await userEvent.click(warn.getByRole("button", { name: "Remove app and delete card" }));
    expect(remove).toHaveBeenCalledWith("riffle", false);
    expect(deletes(call)).toEqual([]);
    await act(async () => answer({ ok: true, data: null }));
    expect(
      await screen.findByText(/Removed the app and deleted riffle\. Undo brings back only the card/),
    ).toBeTruthy();
    expect(deletes(call)).toHaveLength(1);
  });

  it("deletes the data of a Compose app only with the tick", async () => {
    const { remove } = renderApp();
    const warn = await open("riffle");
    await userEvent.click(warn.getByRole("checkbox", { name: /volumes and data folder/ }));
    await userEvent.click(warn.getByRole("button", { name: "Remove app and data, delete card" }));
    expect(remove).toHaveBeenCalledWith("riffle", true);
  });

  it.each([
    [
      "is refused",
      { ok: false, error: { code: "offline", message: "studio is not connected." } },
      /studio is not connected/,
    ],
    [
      "waits for an approval",
      { ok: false, askId: "ask-7", identityRequest: true },
      /waits for an approval.*Delete the card once the app is gone/,
    ],
    ["gets no answer", new Error("fetch failed"), /the app can be gone or not.*fetch failed/],
  ])("keeps the card when the removal %s", async (_name, answer, says) => {
    const { call, remove } = renderApp();
    if (answer instanceof Error) remove.mockRejectedValueOnce(answer);
    else remove.mockResolvedValueOnce(answer as PluginOpResult);
    const warn = await open("riffle");
    await userEvent.click(warn.getByRole("button", { name: "Remove app and delete card" }));
    const said = (await warn.findByRole("status")).textContent;
    expect(said).toMatch(/^The card stays\./);
    expect(said).toMatch(says);
    expect(deletes(call)).toEqual([]);
    // A second press would only find the same request.
    const again = warn.queryByRole("button", { name: "Remove app and delete card" });
    expect(again === null).toBe("identityRequest" in answer);
  });

  it.each([
    [
      "has to stay",
      async () => "Card app holds values. Delete them first.",
      /^Nothing was removed\. Card app holds values/,
    ],
    [
      "cannot be checked",
      async () => Promise.reject(new Error("fetch failed")),
      /^Nothing was removed\. kitshn could not check.*fetch failed/,
    ],
  ])("removes nothing when the card %s", async (_name, answer, says) => {
    const source = fakeSource();
    source.cardStays.mockImplementationOnce(answer);
    const onDelete = vi.fn();
    render(<AppDeleteDialog {...ofApp("compose", source)} onDelete={onDelete} />);
    const press = () => userEvent.click(screen.getByRole("button", { name: "Remove app and delete card" }));
    await press();
    expect((await screen.findByRole("status")).textContent).toMatch(says);
    expect(source.remove).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();
    // Once nothing keeps the card, the same button goes on.
    await press();
    expect(source.remove).toHaveBeenCalledWith("app", false);
    expect(onDelete).toHaveBeenCalledWith("app");
  });

  it("keeps the card when somebody closes the dialog before the answer", async () => {
    const source = fakeSource();
    let answer!: (result: PluginOpResult) => void;
    source.remove.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const onDelete = vi.fn();
    const { unmount } = render(<AppDeleteDialog {...ofApp("compose", source)} onDelete={onDelete} />);
    await userEvent.click(screen.getByRole("button", { name: "Remove app and delete card" }));
    unmount();
    await act(async () => answer({ ok: true, data: null }));
    expect(onDelete).not.toHaveBeenCalled();
  });

  it.each([
    [
      false,
      /^Removed the app of riffle\. Its data stays on the machine\. The card is still there: .*holds values/,
    ],
    [true, /^Removed the app of riffle and its data\. The card is still there: .*holds values/],
  ])("says what is gone and what is left when kitshn then keeps the card (data: %s)", async (data, says) => {
    const { call } = renderApp();
    const warn = await open("riffle");
    if (data) await userEvent.click(warn.getByRole("checkbox", { name: /volumes and data folder/ }));
    const answer = call.getMockImplementation()!;
    call.mockImplementation((async (...args: Parameters<typeof answer>) =>
      args[0] === "card.delete"
        ? { ok: false, error: { code: "invalid", message: "Card riffle holds values. Delete them first." } }
        : await answer(...args)) as never);
    await userEvent.click(warn.getByRole("button", { name: /^Remove app/ }));
    expect(await screen.findByText(says)).toBeTruthy();
  });

  it.each([
    ["everything", null, true],
    ["only the deletion of the card", ["card.delete"], false],
    ["only the removal of the app", ["compose.remove"], false],
    ["both", ["card.delete", "compose.remove"], true],
  ])("offers to remove both to somebody who may do %s", (_name, ops, may) => {
    const now = Date.UTC(2026, 11, 1, 12);
    const input = demoGraph(now);
    const sam = "sam" as MemberId;
    const wire = {
      ...input.wires[0]!,
      id: "w-sam-riffle" as WireId,
      targetKind: "card" as const,
      targetId: "riffle" as CardId,
      who: sam,
      level: "control" as const,
      ops,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    };
    const map = buildGraph({ ...input, wires: [wire] as never });
    const allowed = (pauseMode: "off" | "pause") =>
      mayRemoveWithCard(map, sam, map.cards.get("riffle" as CardId)!, now, { complete: true, pauseMode });
    expect(allowed("off")).toBe(may);
    // A Pause still removes apps, and deletes no card.
    expect(allowed("pause")).toBe(false);
  });

  const ofApp = (driver: string, source: AppOpsSource) => {
    const nothing = () => {};
    return {
      card: {
        ...card("app", { workload: { driver } }),
        placeId: (driver === "cf-worker" ? "place-edge" : "box") as CardId,
      },
      app: driver === "compose" ? "compose" : driver === "cf-worker" ? "worker" : null,
      machine: "box",
      source,
      mayRemove: true,
      onOpenCard: nothing,
      onDelete: nothing,
      onClose: nothing,
    } as const;
  };

  it("removes a Site only with the tick for its data", async () => {
    const source = fakeSource();
    const onDelete = vi.fn();
    render(<AppDeleteDialog {...ofApp("site", source)} onDelete={onDelete} />);
    const button = () => screen.getByRole<HTMLButtonElement>("button", { name: /^Remove app/ });
    expect(button().disabled).toBe(true);
    await userEvent.click(screen.getByRole("checkbox", { name: /goes only together with its data/ }));
    await userEvent.click(button());
    expect(source.removeSite).toHaveBeenCalledWith("app");
    expect(onDelete).toHaveBeenCalledWith("data");
  });

  it("removes a service and says that its data stays", async () => {
    const source = fakeSource();
    render(<AppDeleteDialog {...ofApp("service", source)} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(
      "Its data and its logs stay in that folder even then.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove app and delete card" }));
    expect(source.removeService).toHaveBeenCalledWith("app");
  });

  it.each(["compose", "service", "site"])(
    "offers only the deletion of the card to somebody who may not remove the %s app",
    (driver) => {
      render(<AppDeleteDialog {...ofApp(driver, fakeSource())} mayRemove={false} />);
      expect(screen.getAllByRole("button").map(({ textContent }) => textContent)).toEqual([
        "Cancel",
        "Delete only the card",
      ]);
      expect(screen.queryByRole("checkbox")).toBeNull();
    },
  );

  it("offers the card of a Worker, whose removal is there", () => {
    render(<AppDeleteDialog {...ofApp("cf-worker", fakeSource())} mayRemove={false} />);
    expect(screen.getByRole("alert").textContent).toMatch(/Worker script keeps running on Cloudflare/);
    expect(screen.getByRole("button", { name: "Open card" })).toBeTruthy();
  });

  it("says that it cannot stop what it does not know", () => {
    const card = { id: "odd", name: "Odd", capabilities: { workload: { config: { driver: "future" } } } };
    const nothing = () => {};
    render(
      <AppDeleteDialog
        card={card as never}
        app={null}
        machine="box"
        source={fakeSource()}
        mayRemove={false}
        onOpenCard={nothing}
        onDelete={nothing}
        onClose={nothing}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "kitshn does not know what runs here, so it cannot stop it.",
    );
  });

  it("asks before it deletes the card, also after this tab removed the app, because it can run again", async () => {
    const { call, remove } = renderApp();
    await screen.findByRole("region", { name: "Room Home lab" });
    fireEvent.keyDown(tile(/^riffle/), { key: "Enter" });
    const panel = await screen.findByRole("dialog", { name: "riffle" });
    await userEvent.click(within(panel).getByRole("button", { name: "Remove app…" }));
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "Remove riffle?" })).getByRole("button", {
        name: "Remove app",
      }),
    );
    expect(remove).toHaveBeenCalledWith("riffle", false);
    await within(panel).findByText(/Removed the app\. Its volumes and its data stay on the machine/);

    fireEvent.contextMenu(tile(/^riffle/), { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete card" }));
    expect(await screen.findByRole("dialog", { name: "Delete riffle?" })).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith("card.delete", expect.anything(), expect.anything());
  });
});
