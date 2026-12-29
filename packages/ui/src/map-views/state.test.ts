// What crosses the contract of a view: plain data, in one order, with no name of anything else in a line.
import { buildGraph, type CardId, type RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { cardLevels } from "../rooms/card-level.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { PendingAction } from "../rooms/pending-actions.ts";
import type { Issue } from "../views/health.ts";
import { roomsAndCards, searchOf } from "./state.ts";

const NOW = Date.now();
const drawn = async (
  issues: readonly Pick<Issue, "kind" | "when" | "text" | "cardId">[] = [],
  actions: readonly PendingAction[] = [],
) => {
  const snapshot = await demoRoomsSource({ latencyMs: 0, live: false }).load();
  const graph = buildGraph(snapshot.graph);
  const none = new Map<never, never>();
  return roomsAndCards({
    graph,
    snapshot,
    now: NOW,
    activity: none,
    actions,
    pending: [],
    levels: cardLevels({ graph, snapshot, machines: none, issues }),
  });
};

describe("searchOf", () => {
  it("finds a Room by its name, also an empty one", async () => {
    const { graph } = await demoRoomsSource({ latencyMs: 0, live: false }).load();
    const attic = { id: "attic-room" as RoomId, name: "Attic things", parentRoomId: null };
    const found = searchOf(buildGraph({ ...graph, rooms: [...graph.rooms, attic] }), " attic THINGS ");
    expect(found).toEqual({ text: "attic THINGS", cards: [], rooms: ["attic-room"] });
  });
});

describe("roomsAndCards", () => {
  it("is plain data that a message can carry", async () => {
    const state = await drawn();
    expect(structuredClone(state)).toEqual(state);
  });

  it("puts Private first, then the Rooms by name with their Folders after them", async () => {
    const { rooms } = await drawn();
    const top = rooms.filter((room) => room.parentId === null).map((room) => room.name);
    expect(top).toEqual(["Private", ...top.slice(1).toSorted((a, b) => a.localeCompare(b))]);
    for (const [index, room] of rooms.entries())
      if (room.parentId !== null) {
        const before = rooms[index - 1]!;
        expect([before.id, before.parentId]).toContain(room.parentId);
      }
  });

  it("names no other card in the line of an issue that does", async () => {
    const { cards } = await drawn([
      {
        kind: "machine_offline",
        when: "now",
        text: "Offline, so photos is down. Turn it on.",
        cardId: "pi" as CardId,
      },
    ]);
    const pi = cards.find((card) => card.id === "pi")!;
    expect([pi.health, pi.line]).toEqual(["problem", "Offline"]);
    const photos = cards.find((card) => card.id === "photos")!;
    expect([photos.health, photos.line, photos.on?.name]).toEqual([
      "attention",
      "Its machine is offline",
      "pi",
    ]);
  });

  it("shows a Room that this tab makes, and that nobody can open yet", async () => {
    const { rooms } = await drawn(
      [],
      [
        {
          id: 7,
          passkey: false,
          created: [],
          steps: [{ kind: "create-room", name: "Garden", parentRoomId: null, cardIds: [] }],
        },
      ],
    );
    const made = rooms.find((room) => room.name === "Garden");
    expect(made?.id.startsWith("pending:")).toBe(true);
    expect(made?.pending).toMatchObject({ kind: "new", waits: "kitshn" });
  });
});
