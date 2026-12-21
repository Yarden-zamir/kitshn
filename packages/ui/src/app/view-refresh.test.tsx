import type { HistoryResponse } from "@kitshn/core/history";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { LiveStatus } from "../lib/ws.ts";
import type { LiveEvent } from "../rooms/source.ts";
import { App } from "./App.tsx";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

const job = (state: string, cardId = "riffle"): LiveEvent => ({
  type: "job.updated",
  jobId: cardId + "-deploy",
  kind: "deploy",
  cardId,
  state,
  progress: null,
});

async function openView(hash: string) {
  window.history.replaceState(null, "", "/#" + hash);
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const page = await source.panels.history({ category: "deploys" });
  const snapshot = await source.load();
  const history = vi.spyOn(source.panels, "history").mockResolvedValue({
    ...page,
    items: [],
    counts: { running: 0, failed: 0 },
  });
  const diagnostics = vi.spyOn(source.panels, "diagnostics");
  const jobs = vi.spyOn(source.jobs, "list").mockResolvedValue({ ok: true, data: { jobs: [] } });
  const subscribe = vi.spyOn(source, "subscribe");
  const inbox = vi.spyOn(source, "inbox");
  const load = vi.spyOn(source, "load");
  render(<App demo source={source} />);
  await screen.findByRole("region", { name: "Room Games" });
  const [send, status] = subscribe.mock.calls[0]!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    snapshot,
    page,
    history,
    diagnostics,
    jobs,
    inbox,
    load,
    push: (event: LiveEvent) => act(async () => send(event)),
    status: (next: LiveStatus) => act(async () => status!(next)),
  };
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it("groups job transitions but still renders slow Activity replies during a sustained stream", async () => {
  const { history, page, push } = await openView("activity");
  expect(history).toHaveBeenCalledExactlyOnceWith({ category: "all", cardId: null, limit: 50 });
  const slow = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(slow.promise);
  for (const state of ["queued", "running", "failed"]) {
    await push(job(state));
    await advance(100);
  }
  expect(history).toHaveBeenCalledTimes(2);
  await push(job("running", "docs"));
  await advance(500);
  expect(history).toHaveBeenCalledTimes(2);
  const latest = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(latest.promise);
  await act(async () => slow.resolve({ ...page, counts: { running: 1, failed: 1 } }));
  expect(screen.getByText("1 failed")).toBeTruthy();
  await act(async () => latest.resolve({ ...page, counts: { running: 0, failed: 2 } }));
  expect(screen.getByText("2 failed")).toBeTruthy();
  expect(history).toHaveBeenCalledTimes(3);
});

it("bypasses a stuck read and ignores its late reply", async () => {
  const { history, page, push } = await openView("activity");
  const stuck = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(stuck.promise);
  await push(job("running"));
  await advance(500);
  history.mockResolvedValue({ ...page, counts: { running: 0, failed: 2 } });
  await push(job("failed"));
  await advance(11_000);
  expect(screen.getByText("2 failed")).toBeTruthy();
  await act(async () => stuck.resolve({ ...page, counts: { running: 1, failed: 0 } }));
  expect(screen.getByText("2 failed")).toBeTruthy();
});

it("refreshes the deploy list once for a burst and only reads jobs for the affected app", async () => {
  const { history, page, push, jobs } = await openView("releases/riffle");
  expect(history).toHaveBeenCalledExactlyOnceWith({ category: "deploys", limit: 120, counts: false });
  const detail = within(screen.getByRole("region", { name: "Release detail" }));
  history.mockResolvedValue({ ...page, counts: null });
  for (const state of ["queued", "running", "running", "failed"]) await push(job(state, "docs"));
  await advance(500);
  expect(history).toHaveBeenCalledTimes(2);
  expect(jobs).toHaveBeenCalledTimes(1);
  expect(detail.getByText("Open the waiting Ask")).toBeTruthy();
  await push(job("running"));
  await push(job("failed"));
  await advance(500);
  expect(jobs).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(history).toHaveBeenCalledTimes(4);
  expect(jobs).toHaveBeenCalledTimes(3);
  await advance(500);
  expect(history).toHaveBeenCalledTimes(4);
});

it("keeps Inbox and access changes immediate while Health batches job events", async () => {
  const { snapshot, history, diagnostics, inbox, load, push } = await openView("health");
  expect(history).toHaveBeenCalledExactlyOnceWith({ status: "failed", limit: 50, counts: false });
  await push(job("running"));
  await push(job("failed"));
  await advance(500);
  expect(diagnostics).toHaveBeenCalledTimes(1);
  expect(history).toHaveBeenCalledTimes(2);
  await push({ type: "ask.created", askId: "ask-deploy" });
  expect(inbox).toHaveBeenCalledTimes(2);
  load.mockClear();
  await push({ type: "ask.used", askId: "ask-deploy" });
  expect(inbox).toHaveBeenCalledTimes(3);
  expect(load).not.toHaveBeenCalled();
  load.mockResolvedValue({ ...snapshot, admin: false });
  await push({ type: "graph.changed", changeId: null });
  expect(screen.getByText("Only owners can see all machines and system diagnostics.")).toBeTruthy();
  await advance(500);
  expect(diagnostics).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/Cloudflare: zone example.com/)).toBeNull();
});

it("clears Activity immediately when a partial map loses a card", async () => {
  const { snapshot, page, history, load, push } = await openView("activity");
  const partial = { ...snapshot, admin: false };
  load.mockResolvedValue(partial);
  history.mockResolvedValue({ ...page, includeChanges: false, counts: { running: 1, failed: 3 } });
  await push({ type: "graph.changed", changeId: null });
  expect(screen.getByText("3 failed")).toBeTruthy();
  const next = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(next.promise);
  load.mockResolvedValue({
    ...partial,
    graph: { ...partial.graph, cards: partial.graph.cards.filter((card) => card.id !== "docs") },
  });
  await push({ type: "graph.changed", changeId: null });
  expect(screen.queryByText("3 failed")).toBeNull();
  expect(screen.getByText("Loading activity…")).toBeTruthy();
  await act(async () =>
    next.resolve({ ...page, items: [], includeChanges: false, counts: { running: 0, failed: 0 } }),
  );
  expect(screen.getByText("0 failed")).toBeTruthy();
});

it("drops old Activity results when change.read is withdrawn without hiding any cards", async () => {
  const { snapshot, history, page, push, load } = await openView("activity");
  const held = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(held.promise);
  await push(job("running"));
  await advance(300);
  load.mockResolvedValue({
    ...snapshot,
    graph: {
      ...snapshot.graph,
      wires: snapshot.graph.wires.map((w) => (w.id === "w-owner" ? { ...w, ops: ["state.read"] } : w)),
    },
  });
  const fresh = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(fresh.promise);
  await push({ type: "graph.changed", changeId: null });
  await act(async () => held.resolve({ ...page, counts: { running: 0, failed: 7 } }));
  expect(screen.queryByText("7 failed")).toBeNull();
  expect(history).toHaveBeenCalledTimes(3);
  await act(async () =>
    fresh.resolve({ ...page, items: [], includeChanges: false, counts: { running: 0, failed: 0 } }),
  );
  expect(screen.getByText("0 failed")).toBeTruthy();
});

it.each(["activity", "health", "releases/riffle"])(
  "reads nothing for 100 changes while the tab is hidden, and once when it returns (%s)",
  async (hash) => {
    const { history, diagnostics, jobs, inbox, load, push } = await openView(hash);
    const reads = [history, diagnostics, jobs, inbox, load];
    const counts = () => reads.map((read) => read.mock.calls.length);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const before = counts();
    for (let turn = 0; turn < 20; turn += 1) {
      await push({ type: "graph.changed", changeId: null });
      await push(job("running", "riffle"));
      await push(job("failed", "docs"));
      await push({ type: "ask.created", askId: "ask-deploy" });
      await push({ type: "ask.used", askId: "ask-deploy" });
    }
    await advance(60_000);
    expect(counts()).toEqual(before);
    visibility.mockReturnValue("visible");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await advance(1_000);
    const extra = counts().map((count, index) => count - before[index]!);
    expect(extra.at(-1)).toBe(1);
    expect(extra.at(-2)).toBe(1);
    expect(Math.max(...extra)).toBe(1);
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await advance(1_000);
    expect(counts().map((count, index) => count - before[index]!)).toEqual(extra);
  },
);

it.each([
  ["activity", ["history"]],
  ["health", ["history", "diagnostics"]],
  ["releases/riffle", ["history", "jobs"]],
] as const)(
  "reads everything once after the socket dropped, when the tab is visible (%s)",
  async (hash, views) => {
    const view = await openView(hash);
    const reads = ["load", "inbox", ...views] as const;
    const counts = () => reads.map((name) => view[name].mock.calls.length);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const before = counts();
    await view.status("closed");
    await view.status("connecting");
    await view.status("open");
    await advance(1_000);
    expect(counts()).toEqual(before);
    visibility.mockReturnValue("visible");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await advance(1_000);
    expect(counts()).toEqual(before.map((count) => count + 1));
    await view.status("open");
    await advance(1_000);
    expect(counts()).toEqual(before.map((count) => count + 1));
  },
);
