import { describe, expect, it } from "vitest";
import { OP_WORDS, opWords, wantWords } from "./op-words.ts";

const card = { kind: "card" } as const;
const room = { kind: "room" } as const;

describe("wantWords", () => {
  it("says the action before the name of the target", () => {
    expect(wantWords("compose.deploy", card)).toBe("deploy");
    expect(wantWords("wire.set", room)).toBe("change who can use");
  });

  it("does not say that a Room or a machine itself is deployed or moved", () => {
    expect(wantWords("release.deploy", room)).toBe("deploy an app to");
    expect(wantWords("compose.deploy", { ...card, part: true })).toBe("deploy an app to");
    expect(wantWords("card.move", room)).toBe("move a card to");
    expect(wantWords("card.create", room)).toBe("create a card in");
    expect(wantWords("card.create", { ...card, part: true })).toBe("create a card on");
    expect(wantWords("room.move", room)).toBe("move");
    expect(wantWords("room.move", { ...room, part: true })).toBe("move a Folder to");
  });

  it("never shows the name of an operation that it does not know", () => {
    expect(wantWords("acme.frobnicate", card)).toBe("change");
    expect(opWords("toString")).toEqual(opWords("acme.frobnicate"));
    expect(wantWords("action.migrate", card)).toBe("run an Action on");
  });

  it("holds words and no operation name", () => {
    for (const [op, words] of Object.entries(OP_WORDS))
      for (const text of words) expect(`${op}: ${text}`).not.toMatch(/: .*[._:]/);
  });
});
