import { buildGraph, cardTarget, type AskId, type CardId, type RoomId } from "@kitshn/core/client";
import { describe, expect, it, vi } from "vitest";
import { OpTransportError } from "../lib/op.ts";
import { decodeAsk } from "../lib/kernel.ts";
import { toAskView, type AskSource } from "../ask/source.ts";
import type { AskView } from "../ask/model.ts";
import { demoMoveAsks } from "../ask/demo.ts";
import { demoGraph } from "./demo.ts";
import { layoutRoomsFrom } from "./model.ts";
import { answerMove, connectorPath, itemBox, placeMoves } from "./PendingMoves.tsx";
import { flightMoves, ghostCounts, pendingMoves, requestedMoves } from "./pending-moves.ts";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const graph = buildGraph(demoGraph(NOW));
const { toAnswer, mine } = demoMoveAsks(NOW);
const [docs] = toAnswer;
const [minecraft] = mine;
if (!docs || !minecraft) throw new Error("the demo has no pending moves");

const goes = (ask: AskView, cardId: string, toRoomId: string): AskView => ({
  ...ask,
  moves: { what: cardTarget(cardId as CardId), toRoomId: toRoomId as RoomId },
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

  it("draws a request of the kernel, whose words are for people only", () => {
    // As `/api/asks/pending` sends it.
    const sent = decodeAsk({
      id: "ask-cli",
      caller: "claude-laptop",
      callerName: "claude-laptop",
      callerVerifier: "token",
      approver: "you",
      approverName: "you",
      op: "card.move",
      text: "move the card docs to the Room home-lab",
      requirements: [
        { targetKind: "card", targetId: "docs", level: "control", op: null },
        { targetKind: "room", targetId: "home-lab", level: "control", op: null },
      ],
      pending: [
        {
          requirement: { targetKind: "room", targetId: "home-lab", level: "control", op: null },
          needsPasskey: false,
        },
      ],
      state: "pending",
      cardId: null,
      cardName: null,
      roomId: "home-lab",
      roomName: "Home lab",
      intent: null,
      answeredBy: null,
      answeredByName: null,
      requestedDuration: "once",
      chosenDuration: null,
      needsPasskey: false,
      createdAt: NOW,
      expiresAt: NOW + 1000,
      usedAt: null,
      answeredAt: null,
      choices: null,
      chosenPlaceId: null,
      deploy: null,
      placeRunsOn: null,
    });
    const [move] = pendingMoves(graph, [toAskView(sent)], [], NOW);
    expect([move?.subject.kind, move?.from.id, move?.to.id]).toEqual(["card", "sites", "home-lab"]);
  });

  it("drops an expired or answered Ask, a gone card or Room, and a move that already landed", () => {
    const expired = { ...docs, expiresAt: NOW - 1 };
    const denied: AskView = { ...docs, state: { status: "denied", by: "you", byYou: true } };
    const goneCard = goes(docs, "nope", "home-lab");
    const goneRoom = goes(docs, "docs", "nope");
    const landed = goes(docs, "docs", "sites");
    expect(pendingMoves(graph, [expired, denied, goneCard, goneRoom, landed], [], NOW)).toEqual([]);
  });

  it("counts the ghosts of a move into a Folder in the Folder's Room", () => {
    const intoMedia = goes({ ...docs, id: "ask-into-media" as AskId }, "docs", "media");
    const moves = pendingMoves(graph, [docs, intoMedia], [], NOW);
    expect([...ghostCounts(moves)]).toEqual([["home-lab" as RoomId, { count: 2, bottom: 0 }]]);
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

  it("puts a dropped card's ghost in a free dropped slot, falls back below the grid when occupied, and never overlaps unslotted ghosts", () => {
    const docsCard = graph.cards.get("docs" as CardId);
    const notesCard = graph.cards.get("notes" as CardId);
    if (!docsCard || !notesCard) throw new Error("no demo cards");
    // One column more than its cards need.
    const wide = { "home-lab": { x: 0, y: 0, cols: 3 } };
    const plain = layoutRoomsFrom(graph, wide, {});
    const plainHome = plain.find((box) => box.room.id === "home-lab");
    if (!plainHome) throw new Error("no Home lab");
    // Find a genuinely free cell inside Home lab's existing grid, and an occupied one.
    const freeSlot = (() => {
      for (let row = 0; row < plainHome.rows; row += 1)
        for (let col = 0; col < plainHome.cols; col += 1)
          if (
            !plainHome.items.some(
              ({ rect }) =>
                col >= rect.col && col < rect.col + rect.w && row >= rect.row && row < rect.row + rect.h,
            )
          )
            return { col, row, w: 1, h: 1 };
      throw new Error("no free slot in Home lab");
    })();
    const occupiedSlot = { col: plainHome.items[0]!.rect.col, row: plainHome.items[0]!.rect.row, w: 1, h: 1 };
    let id = 0;
    const flight = (cardId: CardId, slot?: { col: number; row: number; w: number; h: number }) => ({
      id: (id += 1),
      steps: [{ kind: "card.move" as const, cardId, toRoomId: "home-lab" as RoomId, slot }],
      passkey: true,
      created: [],
    });
    const inside = flightMoves(graph, [flight(docsCard.id, freeSlot)]);
    const boxes = layoutRoomsFrom(graph, wide, {}, ghostCounts(inside));
    const home = boxes.find((box) => box.room.id === "home-lab");
    if (!home) throw new Error("no Home lab");
    // A free slot inside the grid: no extra row, so the Room does not bounce.
    expect(home.height).toBe(plainHome.height);
    const { places, extraRows } = placeMoves(graph, boxes, inside);
    expect(extraRows.has("home-lab" as RoomId)).toBe(false);
    expect(places[0]?.ghost).toEqual(itemBox(home, freeSlot));

    // An occupied slot falls back below the grid instead of covering the existing tile.
    const occupied = flightMoves(graph, [flight(docsCard.id, occupiedSlot)]);
    const occPlaced = placeMoves(graph, plain, occupied);
    expect(occPlaced.extraRows.get("home-lab" as RoomId)).toBe(1);
    expect(occPlaced.places[0]?.ghost.y).toBeGreaterThanOrEqual(
      itemBox(plainHome, { col: 0, row: plainHome.rows, w: 1, h: 1 }).y,
    );

    // A slotted ghost below the grid + an unslotted ghost in the same Room must never overlap.
    const mixed = flightMoves(graph, [
      flight(docsCard.id, { col: 0, row: plainHome.rows, w: 1, h: 1 }),
      flight(notesCard.id),
    ]);
    const mixedBoxes = layoutRoomsFrom(graph, wide, {}, ghostCounts(mixed));
    const mixedPlaced = placeMoves(graph, mixedBoxes, mixed);
    expect(mixedPlaced.extraRows.get("home-lab" as RoomId)).toBe(2);
    expect(mixedPlaced.places[0]?.ghost).not.toEqual(mixedPlaced.places[1]?.ghost);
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

describe("answerMove", () => {
  const [move] = pendingMoves(graph, [docs], [], NOW);
  if (!move) throw new Error("no pending move");
  const keyed = { ...move, view: { ...docs, needsPasskey: true } };
  const approve = {
    askId: move.ask.id,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  } as const;
  const sourceWith = (preparePasskey: AskSource["preparePasskey"]) => {
    const answer = vi.fn<AskSource["answer"]>(async () => ({ ok: true, data: {} }) as never);
    return { answer, source: { answer, preparePasskey } as unknown as AskSource };
  };

  it("opens the passkey login on the click of an approval that needs it, before it sends", async () => {
    let finish: () => void = () => {};
    const login = new Promise<void>((resolve) => (finish = resolve));
    const prepare = vi.fn(() => login);
    const { answer, source } = sourceWith(prepare);
    const done = answerMove(source, keyed, approve);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(answer).not.toHaveBeenCalled();
    finish();
    expect(await done).toMatch(/^Approved the move of /);
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ answer: "approve" }), {
      passkey: true,
      keepalive: false,
    });
  });

  it("sends nothing when the passkey login is cancelled, and opens no login for a deny", async () => {
    const prepare = vi.fn(() => Promise.reject(new OpTransportError(401, "Passkey confirmation cancelled.")));
    const { answer, source } = sourceWith(prepare);
    expect(await answerMove(source, keyed, approve)).toBe(
      "Could not answer the request: Passkey confirmation cancelled.",
    );
    expect(answer).not.toHaveBeenCalled();
    await answerMove(source, keyed, { askId: move.ask.id, answer: "deny" });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(
      { askId: move.ask.id, answer: "deny" },
      { passkey: false, keepalive: false },
    );
  });
});

describe("requestedMoves", () => {
  const row = { kind: "approval", label: "Dana", answered: false };
  const request = (id: string, more: object) =>
    ({
      id,
      caller: "claude",
      names: { caller: "claude-laptop" },
      rows: [row],
      expiresAt: NOW + 1,
      ...more,
    }) as never;
  const card = request("r1", { target: "card:docs", movesTo: "home-lab" });

  it("draws the move of a card and of a Folder, once each, and has no answer of its own", () => {
    const folder = request("r2", {
      target: "room:media",
      movesTo: "sites",
      rows: [row, { ...row, label: "Sam" }],
    });
    const moves = requestedMoves(graph, [card, folder], [card], NOW);
    expect(moves.map(({ ask, view, mine, from, to }) => [ask.id, view, mine, from.id, to.id])).toEqual([
      ["r1", null, true, "sites", "home-lab"],
      ["r2", null, false, expect.any(String), "sites"],
    ]);
    expect(moves[1]!.ask).toMatchObject({ approver: "Dana and Sam", caller: { name: "claude-laptop" } });
  });

  it("draws nothing for another request, or for a card or Room that this map does not have", () => {
    const others = [
      request("r3", { target: "card:docs" }),
      request("r4", { target: "card:nope", movesTo: "home-lab" }),
      request("r5", { target: "card:docs", movesTo: "nope" }),
      request("r6", { target: "card:docs", movesTo: "sites" }),
    ];
    expect(requestedMoves(graph, others, [], NOW)).toEqual([]);
    // Its time is over, for whoever made it and for whoever could answer it.
    const over = request("r7", { target: "card:docs", movesTo: "home-lab", expiresAt: NOW });
    expect(requestedMoves(graph, [over], [], NOW)).toEqual([]);
    expect(requestedMoves(graph, [], [over], NOW)).toEqual([]);
  });
});
