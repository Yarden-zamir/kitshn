// The page of a move says only what changes, also to somebody who may not read the logins of others.
import { describe, expect } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { getAsk, putMember, putMeta, putRoom } from "../src/v3/db/store.ts";
import { type Fixture, approval, scenario } from "./two-approvals.ts";

const CALLS = {
  "card.move": { cardId: "app", toRoomId: "shed" },
  "room.move": { roomId: "folder", toParentRoomId: "shed" },
};
/** jo and kim control both Rooms. The owner and lee reach everything through kitshn, before and after. */
const begin = (f: Fixture, on: boolean, people: readonly string[]) => {
  f.unshare();
  const lee = { kind: "leaf", verifier: "person", externalId: "lee@secret.example", body: { name: "Lee" } };
  putMember(f.sql, { id: "lee", ...lee } as never);
  putRoom(f.sql, { id: "folder", name: "Folder", parentRoomId: "garden" });
  f.grant("kitshn", "lee", { level: "use" });
  for (const room of ["garden", "shed"]) for (const who of ["jo", "kim"]) f.grant(room, who);
  putMeta(
    f.sql,
    IDENTITY_SWITCH_KEY,
    JSON.stringify(on ? { state: "on", since: Date.now() + 1 } : { state: "off" }),
  );
  f.flags.enabled = on;
  if (people.length === 1) for (const room of ["garden", "shed"]) f.grant(room, "bot", { asks: people[0] });
  else
    f.shareAll(
      ["garden", "shed"].map((id) => ({
        id: "bot-" + id,
        targetId: id,
        targetKind: "room",
        who: "bot",
        requirements: people.map((who) => approval(who)),
      })),
    );
  f.changed();
};
describe("who keeps their access does not lose it and get it back", () => {
  for (const [how, on, people] of [
    ["off", false, ["jo"]],
    ["one approver", true, ["jo"]],
    ["several approvers", true, ["jo", "kim"]],
  ] as const)
    for (const [op, input] of Object.entries(CALLS))
      scenario(`${how}: ${op}`, async (f) => {
        begin(f, on, people);
        const { askId } = await f.op("bot", op, input);
        const effects = getAsk(f.sql, askId as never)
          ? (await (await f.page("jo", askId!)).json<{ effects: string[] }>()).effects
          : (await f.view("jo", askId!))!.effects;
        expect(effects[0]).toMatch(/^Move /);
        expect(effects.filter((line) => /^(owner|Lee|lee) /.test(line))).toEqual([]);
        // The new place gives the caller what the old one gave, so no line names them either.
        expect(effects.filter((line) => line.startsWith("bot "))).toEqual([]);
        expect(effects.join()).not.toContain("secret.example");
      });
});
