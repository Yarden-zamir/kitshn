// What an agent asks for a card that is not on the map yet: a new one, or one that an Undo brings back. The page of the
// request compares the map before and after the change, and the card is only in one of them.
import { describe, expect } from "vitest";
import { putMember } from "../src/v3/db/store.ts";
import { approval, type Fixture, scenario } from "./two-approvals.ts";

const KEYS_LINE =
  "The code of pull requests of Builds can also read keys of: Keys. A card can keep its keys out of previews.";
const CARDS: Record<string, object> = {
  "without capabilities": {},
  "with a place for keys": { values_meta: {} },
  "with keys that no preview gets": { values_meta: { allowInPreviews: false } },
  "with a Site": { workload: { driver: "site", hostnames: [] } },
};
/** An agent asks the owner for everything, and a repository has all of `reaches`. */
const start = (f: Fixture, reaches: string | null) => {
  f.shareAll([{ id: "agent", targetId: "kitshn", who: "bot", requirements: [approval("owner")] }]);
  if (reaches !== null) {
    putMember(f.sql, {
      kind: "leaf",
      id: "builds",
      verifier: "repo",
      externalId: "9",
      body: { name: "Builds" },
    });
    f.grant(reaches, "builds");
  }
  f.changed();
};
/** The owner says yes, and then it happens. Answers the line about the keys. */
const goesThrough = async (f: Fixture, op: string, input: object) => {
  const asked = await f.op("bot", op, input);
  expect(asked, JSON.stringify(asked.error)).toMatchObject({ askId: expect.any(String) });
  const { lines } = (await f.view("owner", asked.askId!))!.decision!;
  await f.approve("owner", asked.askId);
  expect(await f.op("bot", op, input)).toMatchObject({ ok: true });
  return lines.map(({ text }) => text).filter((text) => text.includes("can also read keys"));
};

describe.each([null, "kitshn", "shed"])("a repository has %s", (reaches) => {
  for (const roomId of ["private", "shed", "garden"]) {
    const reached = reaches === "kitshn" || reaches === roomId;
    for (const [what, capabilities] of Object.entries(CARDS))
      scenario(`an agent asks for a card in ${roomId} ${what}`, async (f) => {
        start(f, reaches);
        const input = { name: "Keys", roomId, placeId: null, capabilities };
        const open = reached && what === "with a place for keys";
        expect(await goesThrough(f, "card.create", input)).toEqual(open ? [KEYS_LINE] : []);
      });
    scenario(`an agent asks for the Undo of a deleted card in ${roomId}`, async (f) => {
      start(f, reaches);
      const input = { name: "Keys", roomId, placeId: null, capabilities: { values_meta: {} } };
      const { data: made } = await f.own("owner", "card.create", input);
      const { data: gone } = await f.own("owner", "card.delete", { cardId: made.cardId });
      const changeId = { changeId: gone.changeId };
      expect(await goesThrough(f, "change.undo", changeId)).toEqual(reached ? [KEYS_LINE] : []);
    });
  }
});
