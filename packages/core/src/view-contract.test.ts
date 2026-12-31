import { describe, expect, it } from "vitest";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import { VIEW_ASKS, VIEW_REQUESTS } from "./view-asks.ts";
import { SCREEN_LEVELS } from "./view-contract.ts";

describe("VIEW_REQUESTS", () => {
  const names = Object.entries(VIEW_REQUESTS);
  it.each(names)("gives %s names that somebody can share", (_ask, all) => {
    for (const name of all) {
      if (name.startsWith("screen.")) expect(Object.hasOwn(SCREEN_LEVELS, name), name).toBe(true);
      else if (name !== "action.*") expect(Object.hasOwn(OPERATION_LEVELS, name), name).toBe(true);
    }
  });

  it("keeps the search text apart from the selection", () => {
    const search = names
      .filter(([, all]) => (all as readonly string[]).includes("screen.search"))
      .map(([ask]) => ask);
    expect(search).toEqual(["search"]);
  });
});

// Views that people made ask for these. A new row or field goes in here. One that goes away or changes breaks them, so it
// needs a new `VIEW_CONTRACT` and a pull request that is marked as breaking.
it("keeps each request with its fields and what its share needs", () => {
  const now = Object.entries(VIEW_ASKS).map(([ask, { names, checks }]) => [
    ask,
    `${Object.keys(checks).join(" ")} | ${names.join(" ")}`,
  ]);
  expect(Object.fromEntries(now)).toEqual({
    knows: "things | screen.read",
    select: "cardIds | screen.select",
    lens: "lens show | screen.select",
    highlight: "memberId | screen.select",
    "open-card": "cardId | screen.open",
    "open-member": "memberId | screen.open",
    "open-history": "of | screen.open",
    "open-icons": "cardId | screen.open",
    "what-to-do": "cardId | screen.open",
    visit: "cardId | screen.open",
    "open-request": "askId | screen.open",
    menu: "of at entries also nameHere | screen.open",
    share: "of at | screen.open",
    "edit-name": "of here | screen.open",
    "choose-room": "cardIds | screen.open",
    new: "what roomId | screen.open",
    search: "text | screen.search",
    "place-tiles": "tiles all | screen.arrange",
    "read-pages": "cardIds | state.read",
    "show-previews": "previews | state.read",
    "run-action": "cardId | action.*",
    "move-cards": "cardIds roomId reason slots | card.move",
    "move-room": "roomId toRoomId slot | room.move",
    "turn-into-room": "folderId | room.turn_into_room",
    "rename-card": "cardId name | card.set_data",
    "rename-room": "roomId name | room.rename",
    "new-folder": "roomId | room.create",
    "make-folder": "cardIds roomId slot | room.create card.move",
    "make-room": "cardId wiresOf | room.create card.move wire.set",
    "delete-card": "cardId | card.delete",
    "delete-room": "roomId | room.delete",
    "give-access": "of memberId level | wire.set",
  });
});
