import type { HistoryResponse } from "@kitshn/core/history";
import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { LiveStatus } from "../lib/ws.ts";
import type { LiveEvent } from "../rooms/source.ts";
import { LIVE_GAP_MS } from "../panels/load.tsx";
import { LOOK_BACK, NOTHING_NEW } from "../panels/useHistoryFeed.ts";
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

/** The number on the Problems lane. */
const failed = (count: number) => screen.queryByRole("button", { name: `Problems ${count}` });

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
  expect(failed(1)).toBeTruthy();
  await advance(LIVE_GAP_MS);
  await act(async () => latest.resolve({ ...page, counts: { running: 0, failed: 2 } }));
  expect(failed(2)).toBeTruthy();
  expect(history).toHaveBeenCalledTimes(3);
});

it("reads Activity once for the Jobs of a build that come one after the other", async () => {
  const { history, push } = await openView("activity");
  for (let each = 0; each < 40; each++) {
    await push(job(each % 2 ? "succeeded" : "running", `card${each}`));
    await advance(100);
  }
  // One when it opened, and one soon after the first Job.
  expect(history).toHaveBeenCalledTimes(2);
  await advance(LIVE_GAP_MS);
  expect(history).toHaveBeenCalledTimes(3);
  await advance(10 * LIVE_GAP_MS);
  expect(history).toHaveBeenCalledTimes(3);
});

it("says that older entries can follow a page without one, and looks further back on request", async () => {
  const { history, page, push } = await openView("activity");
  history.mockResolvedValue({
    ...page,
    items: [],
    next: "5:1:x",
    counts: { running: 0, failed: 2, moreFailed: true },
  });
  await push(job("failed"));
  await advance(500);
  expect(screen.getByText(NOTHING_NEW)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Problems 2+" })).toBeTruthy();
  expect(screen.queryByText(/kitshn keeps changes/)).toBeNull();
  history.mockResolvedValue({ ...page, next: null, counts: null });
  await act(async () => screen.getByRole("button", { name: LOOK_BACK }).click());
  expect(history).toHaveBeenLastCalledWith(expect.objectContaining({ before: "5:1:x" }));
  expect(screen.queryByText(NOTHING_NEW)).toBeNull();
  expect(screen.getByText(/kitshn keeps changes/)).toBeTruthy();
});

it.each(["activity", "history"])(
  "keeps what a person looked back for while live events come, until they refresh (%s)",
  async (view) => {
    const { history, page, push } = await openView(view === "activity" ? "activity" : "map");
    const [old] = page.items;
    const empty = { ...page, items: [], next: "5:1:x", counts: { running: 0, failed: 0 } };
    history.mockResolvedValue(empty);
    if (view === "history") {
      await act(async () => screen.getByRole("button", { name: "Menu" }).click());
      await act(async () => screen.getByRole("menuitem", { name: "History" }).click());
    }
    // Without a second page, a live event still reads by itself.
    await push(job("running"));
    await advance(500);
    const reads = history.mock.calls.length;
    await push(job("failed"));
    await advance(LIVE_GAP_MS);
    expect(history).toHaveBeenCalledTimes(reads + 1);
    expect(screen.getByText(NOTHING_NEW)).toBeTruthy();

    // One read already waits when the person looks back, and more events come before and after the answer.
    const further = Promise.withResolvers<HistoryResponse>();
    history.mockReturnValueOnce(further.promise);
    await push(job("running", "docs"));
    await act(async () => screen.getByRole("button", { name: LOOK_BACK }).click());
    await advance(2 * LIVE_GAP_MS);
    await act(async () => further.resolve({ ...page, items: [old!], next: null, counts: null }));
    await push(job("failed", "docs"));
    await advance(2 * LIVE_GAP_MS);
    expect(history).toHaveBeenCalledTimes(reads + 2);
    expect(screen.queryByText(NOTHING_NEW)).toBeNull();
    expect(screen.queryByRole("button", { name: LOOK_BACK })).toBeNull();

    await act(async () => screen.getByRole("button", { name: "Refresh" }).click());
    expect(history).toHaveBeenCalledTimes(reads + 3);
    expect(history.mock.lastCall![0].before).toBeUndefined();
    expect(screen.getByText(NOTHING_NEW)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    // It starts again from the top, so a live event reads again.
    await push(job("running"));
    await advance(2 * LIVE_GAP_MS);
    expect(history).toHaveBeenCalledTimes(reads + 4);
  },
);

it("reads a new filter by itself although its first read hangs and somebody looked further back before", async () => {
  const { history, page, push } = await openView("activity");
  history.mockResolvedValue({ ...page, items: [], next: "5:1:x" });
  await push(job("running"));
  await advance(500);
  history.mockResolvedValue({ ...page, next: null, counts: null });
  await act(async () => screen.getByRole("button", { name: LOOK_BACK }).click());
  history.mockReturnValueOnce(Promise.withResolvers<HistoryResponse>().promise);
  await act(async () => screen.getByRole("button", { name: "Deploys" }).click());
  expect(screen.getByText("Loading activity…")).toBeTruthy();
  history.mockResolvedValue({ ...page, items: [], next: null });
  await push(job("failed"));
  await advance(LIVE_GAP_MS + 11_000);
  expect(screen.queryByText("Loading activity…")).toBeNull();
  expect(history.mock.lastCall![0]).toMatchObject({ category: "deploys" });
});

it("keeps a page that somebody asks for while a live read runs", async () => {
  const { history, page, push } = await openView("activity");
  history.mockResolvedValue({ ...page, items: [], next: "5:1:x" });
  await push(job("running"));
  await advance(500);
  const live = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(live.promise);
  await push(job("failed"));
  await advance(LIVE_GAP_MS);
  history.mockResolvedValue({ ...page, next: null, counts: null });
  await act(async () => screen.getByRole("button", { name: LOOK_BACK }).click());
  expect(screen.queryByText(NOTHING_NEW)).toBeNull();
  await act(async () => live.resolve({ ...page, items: [], next: "5:1:x" }));
  expect(screen.queryByText(NOTHING_NEW)).toBeNull();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
});

it("bypasses a stuck read and ignores its late reply", async () => {
  const { history, page, push } = await openView("activity");
  const stuck = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(stuck.promise);
  await push(job("running"));
  await advance(500);
  history.mockResolvedValue({ ...page, counts: { running: 0, failed: 2 } });
  await push(job("failed"));
  await advance(LIVE_GAP_MS + 11_000);
  expect(failed(2)).toBeTruthy();
  await act(async () => stuck.resolve({ ...page, counts: { running: 1, failed: 0 } }));
  expect(failed(2)).toBeTruthy();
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
  load.mockResolvedValue({ ...snapshot, viewer: "dana" as never, admin: false });
  await push({ type: "graph.changed", changeId: null });
  expect(screen.getByText("Only owners see all machines and Cloudflare.")).toBeTruthy();
  await advance(500);
  expect(diagnostics).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/the Worker docs-old holds it/)).toBeNull();
});

it("clears Activity immediately when a partial map loses a card", async () => {
  const { snapshot, page, history, load, push } = await openView("activity");
  const partial = { ...snapshot, admin: false };
  load.mockResolvedValue(partial);
  history.mockResolvedValue({ ...page, includeChanges: false, counts: { running: 1, failed: 3 } });
  await push({ type: "graph.changed", changeId: null });
  expect(failed(3)).toBeTruthy();
  const next = Promise.withResolvers<HistoryResponse>();
  history.mockReturnValueOnce(next.promise);
  load.mockResolvedValue({
    ...partial,
    graph: { ...partial.graph, cards: partial.graph.cards.filter((card) => card.id !== "docs") },
  });
  await push({ type: "graph.changed", changeId: null });
  expect(failed(3)).toBeNull();
  expect(screen.getByText("Loading activity…")).toBeTruthy();
  await act(async () =>
    next.resolve({ ...page, items: [], includeChanges: false, counts: { running: 0, failed: 0 } }),
  );
  expect(screen.getByRole("button", { name: "Problems" })).toBeTruthy();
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
  expect(failed(7)).toBeNull();
  expect(history).toHaveBeenCalledTimes(3);
  await act(async () =>
    fresh.resolve({ ...page, items: [], includeChanges: false, counts: { running: 0, failed: 0 } }),
  );
  expect(screen.getByRole("button", { name: "Problems" })).toBeTruthy();
});

it.each(["activity", "health", "activity/riffle"])(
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
  ["activity/riffle", ["history"]],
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
