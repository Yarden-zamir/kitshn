import { describe, expect, expectTypeOf, it } from "vitest";
import type { CardId, Level, MemberId, RoomId, Wire } from "./model.ts";
import { CARD_BODY_MAX_CHARS, decodeOpInput, isOpName, opNames, type OpInput, type OpName } from "./ops.ts";

/** One valid input per kernel op. A new op fails to compile here until it has a sample. */
const samples = {
  "card.move": { cardId: "c1", toRoomId: "r1" },
  "card.set_public": { cardId: "c1", public: true },
  "card.create": { kind: "secret-store", roomId: "r1", placeId: null, body: { name: "Keys" } },
  "card.set_data": { cardId: "c1", data: { allowInPreviews: false } },
  "card.delete": { cardId: "c1" },
  "room.rename": { roomId: "r1", name: "Games" },
  "room.set_public": { roomId: "r1", public: true },
  "room.delete": { roomId: "r1" },
  "room.create": { name: "Games", parentRoomId: null, public: false },
  "room.move": { roomId: "f1", toParentRoomId: "r2" },
  "room.turn_into_room": { roomId: "f1" },
  "wire.set": {
    wireId: null,
    targetKind: "card",
    targetId: "c1",
    who: "alice",
    level: "use",
    ops: ["exec.run"],
    needsPasskey: true,
    asks: "bob",
    endsAt: 1_700_000_000_000,
  },
  "wire.delete": { wireId: "w1" },
  "member.set": {
    memberId: null,
    name: "Alice",
    kind: "leaf",
    verifier: "person",
    externalId: "a@example.com",
  },
  "ask.answer": { askId: "a1", answer: "approve", duration: "1h", targetScope: "card", opScope: "op" },
  "ask.cancel": { askId: "a1" },
  "change.undo": { changeId: "ch1" },
  "pause.set": { paused: true },
} satisfies Record<OpName, unknown>;

describe("OpRegistry", () => {
  it("decodes a valid input of every kernel op", () => {
    expect(opNames.toSorted()).toEqual(Object.keys(samples).toSorted());
    for (const name of opNames) expect(decodeOpInput(name, samples[name])).toEqual(samples[name]);
  });

  it("accepts imported v2 Room, Wire, and Member ids (colons, slashes, emails) while rejecting '..' and slashes in CardId", () => {
    expect(decodeOpInput("card.move", { cardId: "c1", toRoomId: "circle:c-6e0c7a11" })).toEqual({
      cardId: "c1",
      toRoomId: "circle:c-6e0c7a11",
    });
    expect(
      decodeOpInput("wire.set", {
        ...samples["wire.set"],
        wireId: "w:p-7431c6da5e2f345c:agents",
        targetKind: "room",
        targetId: "circle:c-5ee2607f",
        who: "a-ayelet/login/ayeletamir30@gmail.com",
        asks: "repo:yarden-zamir/kitshn",
      }),
    ).toMatchObject({
      wireId: "w:p-7431c6da5e2f345c:agents",
      targetId: "circle:c-5ee2607f",
      who: "a-ayelet/login/ayeletamir30@gmail.com",
    });
    expect(decodeOpInput("wire.delete", { wireId: "w:room:owner" })).toEqual({ wireId: "w:room:owner" });
    expect(() => decodeOpInput("card.move", { cardId: "a/b", toRoomId: "r1" })).toThrow();
    expect(() => decodeOpInput("card.move", { cardId: "c1", toRoomId: "circle:..bad" })).toThrow();
    expect(() => decodeOpInput("wire.set", { ...samples["wire.set"], who: "a-ayelet/../evil" })).toThrow();
  });

  it("rejects input that breaks a schema", () => {
    const bad: [OpName, unknown][] = [
      ["card.move", { cardId: "has space", toRoomId: "r1" }],
      ["card.move", { cardId: "c1" }],
      ["wire.set", { ...samples["wire.set"], ops: [] }],
      ["wire.set", { ...samples["wire.set"], ops: ["NoNamespace"] }],
      ["wire.set", { ...samples["wire.set"], level: "owner" }],
      ["wire.set", { ...samples["wire.set"], endsAt: 1.5 }],
      ["wire.set", { ...samples["wire.set"], targetKind: "room", targetId: "" }],
      ["member.set", { ...samples["member.set"], verifier: "sso" }],
      ["member.set", { ...samples["member.set"], serviceTokenId: "has space" }],
      ["card.create", { ...samples["card.create"], kind: "Secret Store" }],
      ["card.create", { ...samples["card.create"], body: [1] }],
      ["card.create", { ...samples["card.create"], body: { blob: "x".repeat(CARD_BODY_MAX_CHARS) } }],
      ["card.set_data", { cardId: "c1", data: {} }],
      ["room.rename", { roomId: "r1", name: "" }],
      ["ask.answer", { askId: "a1", answer: "approve" }],
    ];
    for (const [name, input] of bad)
      expect(() => decodeOpInput(name, input), JSON.stringify(input)).toThrow();
  });

  it("knows its op names", () => {
    expect(isOpName("card.move")).toBe(true);
    expect(isOpName("toString")).toBe(false);
  });

  it("types inputs with the model's branded ids", () => {
    expectTypeOf<OpInput<"card.move">>().toEqualTypeOf<{
      readonly cardId: CardId;
      readonly toRoomId: RoomId;
    }>();
    expectTypeOf<OpInput<"wire.set">["who"]>().toEqualTypeOf<MemberId>();
    expectTypeOf<OpInput<"wire.set">["level"]>().toEqualTypeOf<Level>();
    expectTypeOf<Omit<OpInput<"wire.set">, "wireId">>().toExtend<Omit<Wire, "id">>();
  });
});
