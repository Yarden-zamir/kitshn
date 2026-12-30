import { describe, expect, it } from "vitest";
import { viewNeeds } from "./card-view.ts";
import type { Target } from "./model.ts";
import { mayDo, OP_WORDS, opWords, wantWords } from "./op-words.ts";

const card = { kind: "card" } as const;
const room = { kind: "room" } as const;

describe("wantWords", () => {
  it("says the action before the name of the target", () => {
    expect(wantWords("deploy.start", card)).toBe("deploy");
    expect(wantWords("wire.set", room)).toBe("share");
    expect(wantWords("wire.set", { ...room, several: true })).toBe("change who can use");
  });

  it("does not say that a Room or a machine itself is deployed or moved", () => {
    expect(wantWords("release.deploy", room)).toBe("deploy an app to");
    expect(wantWords("deploy.start", { ...card, part: true })).toBe("deploy an app to");
    expect(wantWords("card.move", room)).toBe("move a card to");
    expect(wantWords("card.create", room)).toBe("create a card in");
    expect(wantWords("card.create", { ...card, part: true })).toBe("create a card on");
    expect(wantWords("machine.join", room)).toBe("add a machine to");
    expect(wantWords("machine.join", card)).toBe("let another computer take over");
    expect(wantWords("room.move", room)).toBe("move");
    expect(wantWords("room.move", { ...room, part: true })).toBe("move a Folder to");
  });

  it("does not say that a vault, a second card or a domain is what the operation acts on", () => {
    const part = { ...card, part: true };
    expect(wantWords("exec.run", part)).toBe("run a command with the values in");
    expect(wantWords("action.migrate", part)).toBe("run an Action with the values in");
    expect(wantWords("site.configure", part)).toBe("use");
    expect(wantWords("card.set_capability", part)).toBe("use");
    expect(wantWords("wire.share", room)).toBe("share");
    expect(wantWords("wire.share", { ...room, part: true })).toBe("add someone to");
    expect(wantWords("organize.createRoomAndMove", room)).toBe("create a Room in");
    expect(wantWords("organize.createRoomAndMove", part)).toBe("create a Room with");
    // Each of these cards is one that the operation acts on.
    for (const op of ["client.grant", "wire.set", "change.undo", "deploy.recipe_save", "github.link_repo"])
      expect(wantWords(op, part)).toBe(opWords(op)[0]);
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

describe("mayDo", () => {
  const all = { kind: "room", name: "all of kitshn", whole: true } as const;
  const room = { kind: "room", name: "Garden" } as const;
  it("says how far a share on a Room and on all of kitshn goes", () => {
    expect(mayDo("card.move", room)).toBe("move each card in Garden, and move a card to it");
    expect(mayDo("room.move", room)).toBe("move Garden, and each Folder in it");
    expect(mayDo("wire.set", room)).toBe("share Garden, and each card and Folder in it");
    expect(mayDo("card.move", all)).toBe("move every card");
    expect(mayDo("room.move", all)).toBe("move every Room and Folder");
    expect(mayDo("wire.set", all)).toBe("share every Room and card");
    expect(mayDo("room.create", all)).toBe("create a Room in all of kitshn");
    expect(mayDo("state.read", all)).toBe("see every Room, card, person and share");
  });
});

it("reads the whole map only with the level that its holder needs", () => {
  const on = { targetKind: "room", targetId: "kitshn" } as Target;
  expect(viewNeeds({ on, may: "state.read" }, (at) => at)).toEqual([
    { on, level: "control", ops: ["state.read"], asks: false },
  ]);
});
