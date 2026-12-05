import { buildGraph, type AskId, type CardId, type RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import type { AskView } from "../ask/model.ts";
import { demoMoveAsks } from "../ask/demo.ts";
import { demoGraph } from "./demo.ts";
import { layoutRoomsFrom } from "./model.ts";
import { connectorPath, placeMoves } from "./PendingMoves.tsx";
import { ghostCounts, moveInput, pendingMoves } from "./pending-moves.ts";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const graph = buildGraph(demoGraph(NOW));
const { toAnswer, mine } = demoMoveAsks(NOW);
const [docs] = toAnswer;
const [minecraft] = mine;
if (!docs || !minecraft) throw new Error("the demo has no pending moves");

const withCommand = (ask: AskView, op: string, command: string): AskView => ({ ...ask, op, command });

describe("moveInput", () => {
  it("reads the card or Folder and the destination from the exact Ask text", () => {
    expect(moveInput(docs)).toEqual({ kind: "card", id: "docs", to: "home-lab" });
    expect(
      moveInput(withCommand(docs, "room.move", 'room.move {"roomId":"media","toParentRoomId":"games"}')),
    ).toEqual({ kind: "folder", id: "media", to: "games" });
  });

  it("is null for another op, a text that does not parse, or missing fields", () => {
    expect(moveInput({ op: "compose.deploy", command: "compose.deploy riffle" })).toBeNull();
    expect(moveInput({ op: "card.move", command: "card.move {not json" })).toBeNull();
    expect(moveInput({ op: "card.move", command: 'card.move {"cardId":"docs"}' })).toBeNull();
    expect(moveInput({ op: "card.move", command: 'room.move {"cardId":"docs","toRoomId":"x"}' })).toBeNull();
  });
});

describe("pendingMoves", () => {
  it("draws the Asks to answer and the viewer's own, once each, with where they start and land", () => {
    const moves = pendingMoves(graph, [docs, minecraft], [minecraft], NOW);
    expect(moves.map((move) => [move.ask.id, move.mine, move.from.id, move.to.id])).toEqual([
      ["ask-move-docs", false, "sites", "home-lab"],
      ["ask-move-minecraft", false, "games", "sites"],
    ]);
    expect(pendingMoves(graph, [], [minecraft], NOW)[0]?.mine).toBe(true);
  });

  it("drops an expired or answered Ask, a gone card or Room, and a move that already landed", () => {
    const expired = { ...docs, expiresAt: NOW - 1 };
    const denied: AskView = { ...docs, state: { status: "denied", by: "you", byYou: true } };
    const goneCard = withCommand(docs, "card.move", 'card.move {"cardId":"nope","toRoomId":"home-lab"}');
    const goneRoom = withCommand(docs, "card.move", 'card.move {"cardId":"docs","toRoomId":"nope"}');
    const landed = withCommand(docs, "card.move", 'card.move {"cardId":"docs","toRoomId":"sites"}');
    expect(pendingMoves(graph, [expired, denied, goneCard, goneRoom, landed], [], NOW)).toEqual([]);
  });

  it("counts the ghosts of a move into a Folder in the Folder's Room", () => {
    const intoMedia = withCommand(
      { ...docs, id: "ask-into-media" as AskId },
      "card.move",
      'card.move {"cardId":"docs","toRoomId":"media"}',
    );
    const moves = pendingMoves(graph, [docs, intoMedia], [], NOW);
    expect([...ghostCounts(moves)]).toEqual([["home-lab" as RoomId, 2]]);
  });
});

describe("placeMoves", () => {
  it("puts each ghost on a new row of its Room and starts the connector at the origin tile", () => {
    const moves = pendingMoves(graph, [docs], [minecraft], NOW);
    const boxes = layoutRoomsFrom(graph, {}, {}, ghostCounts(moves));
    const { places, extraRows } = placeMoves(graph, boxes, moves);
    const home = boxes.find((box) => box.room.id === "home-lab");
    const docsPlace = places.find((place) => place.move.ask.id === docs.id);
    if (!home || !docsPlace) throw new Error("no Home lab or no docs move");
    expect(extraRows.get("home-lab" as RoomId)).toBe(1);
    // The ghost sits below the last row of cards, inside the grown frame.
    expect(docsPlace.ghost.y).toBeGreaterThan(home.y + home.height - docsPlace.ghost.height - 20);
    expect(docsPlace.ghost.y + docsPlace.ghost.height).toBeLessThanOrEqual(home.y + home.height);
    expect(docsPlace.path.startsWith("M ")).toBe(true);
    expect(places.map((place) => place.move.subject.kind === "card" && place.move.subject.card.id)).toEqual([
      "docs" as CardId,
      "minecraft" as CardId,
    ]);
  });

  it("bends the connector along the axis where the boxes are farther apart", () => {
    const from = { x: 0, y: 0, width: 100, height: 50 };
    expect(connectorPath(from, { x: 400, y: 0, width: 100, height: 50 })).toBe(
      "M 100 25 C 250 25, 250 25, 400 25",
    );
    expect(connectorPath(from, { x: 0, y: 400, width: 100, height: 50 })).toBe(
      "M 50 50 C 50 225, 50 225, 50 400",
    );
  });
});
