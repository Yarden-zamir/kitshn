// The Map, the List and Health say the same about a card.
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { buildGraph, type CardId } from "@kitshn/core/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { UI_PREFS_KEY } from "../lib/prefs.ts";
import { DEMO_SCREEN, demoRoomsSource } from "./demo.ts";
import { cardLevels, type CardIssue } from "./card-level.ts";
import { HIDDEN_PLACE } from "./placement.ts";
import type { RoomsSnapshot } from "./source.ts";
import { useEnvChecks } from "./use-env-checks.ts";

const C = (id: string) => id as CardId;
const none = new Map<never, never>();
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

const advise = ({ kind }: CardIssue) => ({ steps: [kind], command: null, plugin: null });
const levels = async (issues: readonly CardIssue[], change: Partial<RoomsSnapshot> = {}) => {
  const snapshot = { ...(await demoRoomsSource({ latencyMs: 0, live: false }).load()), ...change };
  return cardLevels({
    graph: buildGraph(snapshot.graph),
    snapshot,
    machines: none,
    issues,
    advise,
  });
};

describe("cardLevels", () => {
  it("counts an offline machine once: its apps are only worth a look", async () => {
    const found = await levels([
      {
        kind: "machine_offline",
        when: "now",
        text: "Offline for 2 hours. photos runs there.",
        cardId: C("pi"),
      },
      { kind: "key_expiring", when: "later", text: "1 key expires soon.", cardId: C("photos") },
    ]);
    expect(found.get(C("pi"))).toEqual({
      level: "problem",
      words: "Offline",
      advice: advise({ kind: "machine_offline" } as CardIssue),
    });
    expect(found.get(C("photos"))).toEqual({
      level: "attention",
      words: "Its machine is offline",
      // Somebody repairs it there, so only the machine has the "!".
      advice: null,
      down: true,
    });
  });

  it("takes the worst issue of a card, and says nothing about a card that nothing watches", async () => {
    const found = await levels([
      { kind: "app_health", when: "now", text: "Keeps crashing.", cardId: C("riffle") },
      { kind: "app_drift", when: "later", text: "Still runs with old “Flags”.", cardId: C("riffle") },
      { kind: "app_drift", when: "later", text: "Still runs with old “Flags”.", cardId: C("jellyfin") },
    ]);
    expect(found.get(C("riffle"))).toEqual({
      level: "problem",
      words: "Keeps crashing",
      advice: advise({ kind: "app_health" } as CardIssue),
    });
    expect(found.get(C("jellyfin"))).toMatchObject({ level: "attention", words: "Runs with old settings" });
    expect(found.get(C("trek-site"))).toEqual({ level: "unknown", words: null, advice: null });
  });

  it("raises no alarm for a machine that the viewer does not see", async () => {
    const record = { deployed: true, busy: false, hidden: true, lastDeploy: null };
    const found = await levels([], { placements: { jellyfin: record } } as Partial<RoomsSnapshot>);
    expect(found.get(C("jellyfin"))).toEqual({ level: "unknown", words: HIDDEN_PLACE, advice: null });
  });
});

describe("the page", () => {
  const WORD: Readonly<Record<string, string>> = { offline: "problem", unknown: "attention", stopped: "off" };
  const shown = async (view: "map" | "list") => {
    localStorage.setItem(
      UI_PREFS_KEY,
      JSON.stringify({ roomsViews: { [DEMO_SCREEN]: view }, knowsViews: true }),
    );
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Games" });
    const card = (id: string) =>
      document.querySelector<HTMLElement>(`${view === "map" ? ".world" : ".list-view"} [data-card="${id}"]`);
    // The env of the apps comes last.
    await waitFor(() =>
      expect(card("notes-api")?.getAttribute("aria-label")).toMatch(/stops? the next deploy/),
    );
    const found = [...document.querySelectorAll<HTMLElement>("[data-card]")].map((each): [string, string] => {
      const mark = each.querySelector(view === "map" ? ".dot" : ".list-led");
      const kind = mark === null ? "unknown" : [...mark.classList].at(-1)!;
      return [each.dataset["card"]!, view === "map" && mark ? (WORD[kind] ?? "ok") : kind];
    });
    cleanup();
    return new Map(found);
  };

  it("marks the same cards on the Map and in the List", async () => {
    const map = await shown("map");
    const list = await shown("list");
    const both = [...map].filter(([id]) => list.has(id));
    expect(both.length).toBeGreaterThan(15);
    expect(both).toEqual(both.map(([id]) => [id, list.get(id)]));
    expect(new Set(map.values())).toEqual(new Set(["ok", "attention", "problem", "unknown"]));
  });
});

describe("useEnvChecks", () => {
  it("says that a read failed, and reads again when asked", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    const graph = buildGraph(snapshot.graph);
    const read = vi.spyOn(source.stores, "checkMany").mockRejectedValueOnce(new Error("no answer"));
    const now = Date.now();
    const { result } = renderHook(() => useEnvChecks(graph, snapshot, now, source.stores.checkMany));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.checks.size).toBe(0);
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.checks.size).toBe(2));
    expect(result.current.failed).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shows a few changes at once, then waits, and still reads the last one", async () => {
    vi.useFakeTimers();
    try {
      const source = demoRoomsSource({ latencyMs: 0, live: false });
      const loading = source.load();
      await vi.advanceTimersByTimeAsync(10);
      const snapshot = await loading;
      const graph = buildGraph(snapshot.graph);
      const read = vi.fn(async () => []);
      const now = Date.now();
      const page = renderHook(
        ({ revision }) => useEnvChecks(graph, { ...snapshot, storesRevision: revision }, now, read),
        { initialProps: { revision: "0" } },
      );
      const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      for (let n = 1; n <= 60; n += 1) {
        await pass(1000);
        page.rerender({ revision: String(n) });
      }
      expect(read).toHaveBeenCalledTimes(5);
      // Revisions 0 to 4 took the five reads, so number 5 is the first change that waits.
      const since = now + 5000;
      expect(page.result.current.missesSince).toBe(since);
      // The same inputs again start nothing, and what changed last is read once, without another change.
      page.rerender({ revision: "60" });
      await pass(15 * 60_000);
      expect(read).toHaveBeenCalledTimes(6);
      expect(page.result.current.missesSince).toBeNull();
      await pass(3 * 3_600_000);
      expect(read).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("misses nothing after somebody took the change back, and reads at once on Retry", async () => {
    vi.useFakeTimers();
    try {
      const source = demoRoomsSource({ latencyMs: 0, live: false });
      const loading = source.load();
      await vi.advanceTimersByTimeAsync(10);
      const snapshot = await loading;
      const graph = buildGraph(snapshot.graph);
      const read = vi.fn(async () => []);
      const now = Date.now();
      const page = renderHook(
        ({ revision }) => useEnvChecks(graph, { ...snapshot, storesRevision: revision }, now, read),
        { initialProps: { revision: "0" } },
      );
      const missing = () => page.result.current.missesSince;
      const change = async (revision: string) => {
        page.rerender({ revision });
        await act(() => vi.advanceTimersByTimeAsync(1000));
      };
      await change("0");
      for (const revision of ["1", "2", "3", "4"]) {
        await change(revision);
        expect(missing()).toBeNull();
      }
      const first = Date.now();
      await change("5");
      expect(missing()).toBe(first);
      await change("4");
      expect(missing()).toBeNull();
      const second = Date.now();
      await change("6");
      await change("7");
      expect(missing()).toBe(second);
      expect(read).toHaveBeenCalledTimes(5);
      act(() => page.result.current.retry());
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(read).toHaveBeenCalledTimes(6);
      expect(missing()).toBeNull();
      // A failed read is a gap of its own, with no old answer to call old.
      read.mockRejectedValueOnce(new Error("no answer"));
      await change("8");
      act(() => page.result.current.retry());
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(page.result.current.failed).toBe(true);
      expect(missing()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
