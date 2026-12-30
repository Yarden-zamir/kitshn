// The pure rules of the History panel: day groups, durations, the categories shared with the Worker, and the access
// diff of one change that MatrixDiff shows.
import { demoJob } from "../rooms/demo-exec.ts";
import { buildGraph, type Card, type CardId, type Wire, type WireId } from "@kitshn/core/client";
import {
  CHANGE_WORDS,
  categoriesOf,
  hasStatus,
  type ChangeDetail,
  type HistoryItem,
} from "@kitshn/core/history";
import { describe, expect, it } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
import { formatChangeText } from "../rooms/EntityText.tsx";
import { askHref, changeDiff, fieldChanges, dayLabel, duration, groupByDay, requestHref } from "./history.ts";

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
  job: demoJob({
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
  }),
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
      readable: true,
      op: "deploy.start",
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

  it("keeps a deleted card's name in the heading and the row ID for copying", () => {
    const before = { ...riffle, name: "Team notes" };
    const [row] = fieldChanges(detail([{ table: "cards", id: riffle.id, before, after: null }]), graph);
    expect(row).toMatchObject({ label: "Card Team notes deleted", id: "riffle" });
    expect(row?.fields).toContainEqual({ field: "roomId", before: riffle.roomId, after: null });
  });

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
    const added = detail([{ table: "wires", id: wire.id, before: null, after: wire }]);
    expect(fieldChanges(added, graph)[0]?.label).toBe("sam → use Wire on riffle created");
    const diff = changeDiff(graph, added);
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

describe("CHANGE_WORDS", () => {
  it("holds the first word of the text that the panel shows for each change op", () => {
    const samples: Readonly<Record<string, string>> = {
      "card.move": "card.move riffle to games",
      "card.create": "card.create file notes in home-lab",
      "card.delete": "card.delete file notes",
      "card.set_data": "card.set_data riffle note",
      "card.set_capability": "card.set_capability riffle workload",
      "card.remove_capability": "card.remove_capability riffle workload",
      "card.look": "card.look riffle 1798200000000",
      "card.look_end": "card.look_end riffle",
      "card.set_tags": "card.set_tags riffle tools",
      "site.configure": "site.configure riffle",
      "site.block_visitor": `site.block_visitor riffle visitor-${"0".repeat(40)}`,
      "site.unblock_visitor": `site.unblock_visitor riffle visitor-${"0".repeat(40)}`,
      "site.go_back": "site.go_back riffle 2026-01-31T10:05:00.000Z",
      "site.undo_go_back": "site.undo_go_back riffle 2026-01-31T10:15:00.000Z",
      "site.went_back": "site.went_back riffle 2026-01-31T10:05:00.000Z",
      "site.undid_go_back": "site.undid_go_back riffle",
      "site.go_back_failed": "site.go_back_failed riffle",
      "proxy.configure": "proxy.configure riffle",
      "proxy.issue_token": "proxy.issue_token anthropic-7f3a1b CI",
      "proxy.revoke_token": "proxy.revoke_token anthropic-7f3a1b CI",
      "actions.configure": "actions.configure riffle",
      "device.revoke": "device.revoke My phone phone",
      "deploy.ask_again": "deploy.ask_again riffle-repo api",
      "diagnostics.set_history": "diagnostics.set_history 90 to 30 days, Jobs 30 to 7 days",
      "machine.join": "machine.join My computer studio",
      "machine.connect_again": "machine.connect_again My computer studio",
      "machine.cut_off": "machine.cut_off My computer studio",
      "member.attest": "member.attest Project Atlas · T3 on Studio",
      "oauth.connect": "oauth.connect gone-id 2 Lunch helper",
      "oauth.disconnect": "oauth.disconnect gone-id Lunch helper",
      "oauth.set": "oauth.set on",
      "place.set_ingress": "place.set_ingress studio lan",
      "place.set_mesh": "place.set_mesh studio off",
      "place.set_local_network": "place.set_local_network studio off",
      "place.set_build_cache": "place.set_build_cache studio 20",
      "routes.configure": "routes.configure app studio",
      "card.set_place": "card.set_place app place-edge",
      "room.create": "room.create Games",
      "organize.createRoomAndMove": "organize.createRoomAndMove games 2 1",
      "room.rename": "room.rename games",
      "room.delete": "room.delete Old games",
      "room.move": "room.move media into sites",
      "room.turn_into_room": "room.turn_into_room media",
      "wire.set": "wire.set w-mc-sam on card:minecraft",
      "wire.share": "wire.share card:minecraft 2",
      "wire.delete": "wire.delete w-mc-sam",
      "member.set": "member.set sam",
      "member.delete": "member.delete gone-id Old friend",
      "pause.set": "pause.set lockdown jo",
      "sharing.update": "sharing.update",
      "identity.trust": "identity.trust",
      "login.sign_out": "login.sign_out",
      "login.sign_out_all": "login.sign_out_all",
      "login.untrust_device": "login.untrust_device",
      "request.disown": "request.disown 3f2c",
      "request.cancel": "request.cancel sam card:minecraft 3f2c",
      "ask.answer": "ask.answer a1 1h",
      "ask.revoke": "ask.revoke a1",
      "change.undo": "change.undo 4",
      "subscriptions.create": "subscriptions.create s1 job.ended card:riffle",
      "subscriptions.update": "subscriptions.update s1 job.ended card:riffle",
      "subscriptions.delete": "subscriptions.delete s1 job.ended room:games",
      "subscriptions.end": "subscriptions.end s1 job.ended room:games",
    };
    expect(Object.keys(samples).sort()).toEqual(Object.keys(CHANGE_WORDS).sort());
    for (const [op, summary] of Object.entries(samples)) {
      const first = formatChangeText(summary, graph).split(" ")[0] ?? "";
      expect(CHANGE_WORDS[op]?.split(" "), op).toContain(first);
    }
  });
});

describe("askHref", () => {
  it("keeps ?demo=1 on the approval link, so the demo never calls the Worker", () => {
    expect(askHref("ask 1", "?demo=1")).toBe("/ask/ask%201?demo=1");
    expect(askHref("ask-1", "")).toBe("/ask/ask-1");
    const several = { askId: "ask-1", several: true } as const;
    expect(requestHref(several, "")).toBe("/ask/ask-1?request=1");
    expect(requestHref(several, "?demo=1")).toBe("/ask/ask-1?demo=1&request=1");
    expect(requestHref({ askId: "ask-1" }, "")).toBe("/ask/ask-1");
  });
});
