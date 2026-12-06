// The pure rules of the History panel: day groups, durations, the categories shared with the Worker, and the access
// diff of one change that MatrixDiff shows.
import { buildGraph, type Card, type CardId, type Wire, type WireId } from "@kitshn/core/client";
import { categoriesOf, hasStatus, type ChangeDetail, type HistoryItem } from "@kitshn/edge/history";
import { describe, expect, it } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
import { changeDiff, dayLabel, duration, groupByDay } from "./history.ts";

const NOW = new Date(2026, 11, 6, 0, 30).getTime();
const graph = buildGraph(demoGraph(NOW));

const detail = (entries: ChangeDetail["entries"]): ChangeDetail => ({
  id: "1",
  at: NOW,
  member: "you",
  memberName: "you",
  summary: "x",
  undoes: null,
  undoneBy: null,
  undoable: true,
  undoBlockedReason: null,
  isLatestForRows: true,
  entries,
});

const job = (
  state: "failed" | "lost" | "running",
  kind: "deploy" | "exec.run" = "exec.run",
): HistoryItem => ({
  kind: "job",
  key: `job:${state}`,
  at: NOW,
  actorId: "you",
  actorName: "you",
  cardId: null,
  roomId: null,
  job: {
    jobId: state as never,
    kind,
    state,
    cardId: null,
    placeId: null,
    caller: "you" as never,
    callerName: "you",
    summary: null,
    exitCode: null,
    signal: null,
    createdAt: NOW,
    endedAt: null,
    progress: null,
  },
});

describe("days and durations", () => {
  it("names local days across midnight and the year", () => {
    expect(dayLabel(NOW - 20 * 60_000, NOW)).toBe("Today");
    expect(dayLabel(NOW - 40 * 60_000, NOW)).toBe("Yesterday");
    expect(dayLabel(new Date(2025, 11, 31).getTime(), NOW)).toContain("2025");
    expect(dayLabel(new Date(2026, 0, 2).getTime(), NOW)).not.toContain("2026");
    const groups = groupByDay([job("running"), { ...job("failed"), at: NOW - 40 * 60_000 }], NOW);
    expect(groups.map((group) => [group.label, group.items.length])).toEqual([
      ["Today", 1],
      ["Yesterday", 1],
    ]);
  });

  it("formats durations", () => {
    expect([duration(850), duration(14_200), duration(68_000), duration(7_500_000)]).toEqual([
      "850ms",
      "14.2s",
      "1m 08s",
      "2h 05m",
    ]);
  });
});

describe("categories", () => {
  it("files jobs and Asks under their facets, and a canceled Ask under no failure", () => {
    expect([...categoriesOf(job("lost"))].sort()).toEqual(["executions", "failures"]);
    expect([...categoriesOf(job("failed", "deploy"))].sort()).toEqual(["deploys", "failures"]);
    const ask = {
      kind: "ask",
      key: "ask:a",
      at: NOW,
      actorId: "x",
      actorName: "x",
      cardId: null,
      roomId: null,
      askId: "a",
      state: "denied",
      canceled: true,
      op: "compose.deploy",
      text: "",
      intent: null,
      approverId: "you",
      approverName: "you",
      answeredBy: null,
      answeredByName: null,
      requestedDuration: "once",
      chosenDuration: null,
      expiresAt: NOW,
    } as const;
    expect([...categoriesOf(ask)].sort()).toEqual(["access", "deploys"]);
    expect(hasStatus(ask, "failed")).toBe(false);
    expect(hasStatus({ ...ask, canceled: false }, "failed")).toBe(true);
  });
});

describe("changeDiff", () => {
  const riffle = graph.cards.get("riffle" as CardId) as Card;

  it("shows who gains a tier through a new Wire", () => {
    const wire: Wire = {
      id: "w-new" as WireId,
      targetKind: "card",
      targetId: riffle.id,
      who: "sam" as never,
      level: "use",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    };
    const diff = changeDiff(graph, detail([{ table: "wires", id: wire.id, before: null, after: wire }]));
    expect(diff?.diff.tiers.use.find((chip) => chip.member.id === "sam")?.tone).toBe("gain");
    // An Undo reads the other way: sam loses the tier.
    const undo = changeDiff(
      graph,
      detail([{ table: "wires", id: wire.id, before: null, after: wire }]),
      "undo",
    );
    expect(undo?.diff.tiers.use.find((chip) => chip.member.id === "sam")?.tone).toBe("lose");
  });

  it("shows the access of a card that moved Rooms, and nothing for a change of its data", () => {
    const moved = { ...riffle, roomId: "games" as never };
    const diff = changeDiff(graph, detail([{ table: "cards", id: riffle.id, before: riffle, after: moved }]));
    expect(diff?.diff.total).toBe(1);
    expect(
      Object.values(diff?.diff.tiers ?? {})
        .flat()
        .some((chip) => chip.tone !== "same"),
    ).toBe(true);
    const edited = { ...riffle, body: { title: "riffle 2" } };
    expect(
      changeDiff(graph, detail([{ table: "cards", id: riffle.id, before: riffle, after: edited }])),
    ).toBeNull();
  });
});
