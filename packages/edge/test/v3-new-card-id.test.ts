// A machine keeps the data of an app under the ID of its card. So a new card never gets the ID of a deleted one.
import { describe, expect } from "vitest";
import { addMemberEdge, appsDeleted, getCard, putMember } from "../src/v3/db/store.ts";
import { type Fixture, scenario } from "./two-approvals.ts";

const WORK = { key: "docs", hostnames: [], claim: { repo: "Acme/Shop" } };
const setUp = (f: Fixture) => {
  f.unshare();
  putMember(f.sql, {
    kind: "leaf",
    id: "m-box",
    verifier: "place",
    externalId: "box",
    body: { name: "studio" },
  });
  addMemberEdge(f.sql, "label:deploy", "m-box");
  f.awake.add("box");
  f.changed();
};
const deploy = (f: Fixture, driver: string, room: string) =>
  f.op("owner", "deploy.ensure_card", { ...WORK, driver, suggest: { room } });

describe("the ID of a new app card", () => {
  for (const before of ["compose", "service"])
    scenario(`is not the one of a deleted card (${before}, then compose in another Room)`, async (f) => {
      setUp(f);
      const one = await deploy(f, before, "garden");
      expect(one).toMatchObject({ ok: true, data: { created: true, placeId: "box" } });
      const { cardId } = one.data;
      // While the card is there, the same call finds it.
      expect(await deploy(f, before, "garden")).toMatchObject({ data: { created: false, cardId } });
      const gone = await f.op("owner", "card.delete", { cardId });
      const two = await deploy(f, "compose", "private");
      expect(two).toMatchObject({ ok: true, data: { created: true, roomId: "private" } });
      expect(two.data.cardId).not.toBe(cardId);
      // Undo brings the old card back beside it, with its own ID and so its own data.
      expect(await f.op("owner", "change.undo", { changeId: gone.data.changeId })).toMatchObject({
        ok: true,
      });
      expect([getCard(f.sql, cardId)?.roomId, getCard(f.sql, two.data.cardId)?.roomId]).toEqual([
        "garden",
        "private",
      ]);
    });

  scenario("stays the same for a preview, and other cards change nothing", async (f) => {
    setUp(f);
    const { cardId } = (await deploy(f, "compose", "garden")).data;
    const count = appsDeleted(f.sql);
    const ensure = { cardId, pr: 7, hostname: "pr-7.example.com" };
    const preview = await f.op("owner", "deploy.preview_ensure", ensure);
    expect(preview).toMatchObject({ ok: true, data: { cardId: expect.stringMatching(/-pr-7$/) } });
    expect(await f.op("owner", "card.delete", { cardId: preview.data.cardId })).toMatchObject({ ok: true });
    expect(await f.op("owner", "card.delete", { cardId: "api" })).toMatchObject({ ok: true });
    expect(appsDeleted(f.sql)).toBe(count);
    expect((await f.op("owner", "deploy.preview_ensure", ensure)).data.cardId).toBe(preview.data.cardId);
  });
});
