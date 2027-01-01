// What ends an open request of each kind: something that its page says, or that it replaces. Everything else that happens
// meanwhile leaves it open, so nobody has to ask twice. Shares are in `v3-waiting-shares` too.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { expect } from "vitest";
import { addMemberEdge, deleteWire, putCard, putMember, putRoom } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { approval, type Fixture, scenario } from "./two-approvals.ts";

const person = (f: Fixture, id: string) =>
  putMember(f.sql, {
    id,
    kind: "leaf",
    verifier: "person",
    externalId: `${id}@example.com`,
    body: { name: id },
  });
const opens = (targetKind: "card" | "room", targetId: string) => (f: Fixture) =>
  f.grant(targetId, "max", { id: `max-${targetId}`, targetKind, level: "view" });
const owner = (op: string, input: object) => async (f: Fixture) => {
  expect(await f.op("owner", op, input)).toMatchObject({ ok: true });
};
const MEANWHILE = {
  "max may open the card": opens("card", "app"),
  "max may open its Room": opens("room", "garden"),
  "max may open all": opens("room", KITSHN_ROOM_ID),
  "max may open another card": opens("card", "other"),
  "somebody can no longer open the card": (f: Fixture) => deleteWire(f.sql, "of-shop"),
  "a group that may open the card gets max": (f: Fixture) => addMemberEdge(f.sql, "team", "max"),
  "a new person": (f: Fixture) => person(f, "zed"),
  "another card in the Room": (f: Fixture) => putCard(f.sql, card("fresh", { roomId: "garden" })),
  "another card changes": owner("card.set_data", { cardId: "other", name: "Else" }),
  "the card gets another name": owner("card.set_data", { cardId: "app", name: "Else" }),
  "its Room gets another name": owner("room.rename", { roomId: "garden", name: "Else" }),
  // The last one, because nobody can delete a card that holds values.
  "a key of the card changes": owner("values.set", { cardId: "app", key: "Z", value: "v", preview: false }),
} as const;
type Meanwhile = keyof typeof MEANWHILE;

const team = (more: object) => ({ memberId: "team", kind: "set", name: "Team", ...more });
/** Their pages say who can open it then, or no longer. */
const WHO_OPENS: readonly Meanwhile[] = ["max may open its Room", "max may open all"];
const WHO_OPENS_IT: readonly Meanwhile[] = [
  ...WHO_OPENS,
  "max may open the card",
  "somebody can no longer open the card",
  "a group that may open the card gets max",
];
const REQUESTS: Readonly<Record<string, readonly [op: string, input: object, ends: readonly Meanwhile[]]>> = {
  "a move": [
    "card.move",
    { cardId: "app", toRoomId: "shed" },
    [...WHO_OPENS_IT, "the card gets another name"],
  ],
  "a deletion": ["card.delete", { cardId: "app" }, [...WHO_OPENS_IT, "the card gets another name"]],
  "a new name": ["card.set_data", { cardId: "app", name: "New" }, ["the card gets another name"]],
  "a new card": [
    "card.create",
    { name: "new", roomId: "garden", placeId: null, capabilities: {} },
    [...WHO_OPENS, "its Room gets another name"],
  ],
  "a value": [
    "values.set",
    { cardId: "app", key: "K", value: "v", preview: false },
    ["the card gets another name"],
  ],
  "a secret": [
    "secrets.set",
    { cardId: "app", key: "S", value: "v", preview: false },
    ["the card gets another name"],
  ],
  "a new name of a Room": ["room.rename", { roomId: "garden", name: "Yard" }, ["its Room gets another name"]],
  "a Room that goes": ["room.delete", { roomId: "empty" }, []],
  "a Room that becomes a Folder": [
    "room.move",
    { roomId: "empty", toParentRoomId: "garden" },
    [...WHO_OPENS, "its Room gets another name"],
  ],
  "a new Room": ["room.create", { name: "Attic", parentRoomId: null }, ["max may open all"]],
  "a new name of a group": [
    "member.set",
    team({ name: "Crew" }),
    ["a group that may open the card gets max"],
  ],
  // The page says what max gets that they did not have.
  "somebody into a group": [
    "member.set",
    team({ add: ["max"] }),
    [
      "max may open the card",
      ...WHO_OPENS,
      "max may open another card",
      "a group that may open the card gets max",
    ],
  ],
  "a person who goes": ["member.delete", { memberId: "lee" }, ["a group that may open the card gets max"]],
};

for (const [name, [op, input, ends]] of Object.entries(REQUESTS))
  scenario(`${name} (${op}) ends only with what its page says`, async (f) => {
    for (const id of ["lee", "max"]) person(f, id);
    putMember(f.sql, { id: "team", kind: "set", body: { name: "Team" } });
    addMemberEdge(f.sql, "team", "lee");
    putRoom(f.sql, { id: "empty", name: "Empty", parentRoomId: null });
    for (const id of ["app", "other"]) putCard(f.sql, card(id, { roomId: "garden" }));
    deleteWire(f.sql, "jo");
    f.unshare();
    f.grant(KITSHN_ROOM_ID, "jo", { id: "of-jo" });
    for (const who of ["team", "shop"])
      f.grant("app", who, { id: `of-${who}`, targetKind: "card", level: "view" });
    f.shareAll([{ id: "of-bot", targetId: KITSHN_ROOM_ID, requirements: [approval("jo")] }]);
    f.changed();
    const ended: string[] = [];
    for (const [what, change] of Object.entries(MEANWHILE)) {
      const { askId } = await f.op("bot", op, input);
      expect(await f.view("jo", askId!)).toMatchObject({ state: "pending" });
      await change(f);
      f.changed();
      if ((await f.view("jo", askId!))?.state !== "pending") ended.push(what);
    }
    expect(ended.toSorted()).toEqual(ends.toSorted());
  });
