// Deploys, releases and pages where one approver is enough: who is asked.
import { describe, expect } from "vitest";
import { addMemberEdge, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { FILES, type Fixture, approval, scenario } from "./two-approvals.ts";

const ensure = (f: Fixture, driver = "site", more: object = {}, who = "bot") =>
  f.op(who, "deploy.ensure_card", {
    cardId: "web",
    key: "app",
    driver,
    hostnames: [],
    suggest: { room: "Garden" },
    ...more,
  });
const yes = (f: Fixture, who: string, askId: string | undefined, more: object = {}) =>
  f.op(who, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...more,
  });
const machines = (f: Fixture, ...ids: string[]) => {
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } });
  for (const id of ids) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    putMember(f.sql, { kind: "leaf", id: "m-" + id, verifier: "place", externalId: id, body: { name: id } });
    addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
};
const sees = async (f: Fixture, id: string | undefined) => {
  const all: string[] = [];
  for (const who of ["owner", "jo", "kim"])
    if ((await f.view(who, id!))?.rows.some(({ actions }) => actions.includes("approve"))) all.push(who);
  return all;
};
const ZONE = { hostnames: ["web.example.com"] };

describe("who can give a new app", () => {
  scenario("a group approves, and one of its people can give the zone (on)", async (f) => {
    f.unshare();
    putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
    for (const who of ["owner", "kim"]) addMemberEdge(f.sql, "team", who);
    f.grant("garden", "kim");
    f.grant("garden", "bot", { asks: "team" });
    f.changed();
    const asked = await ensure(f, "site", ZONE);
    expect(asked.askId).toBeDefined();
    expect(await yes(f, "owner", asked.askId)).toMatchObject({ ok: true });
    expect(await ensure(f, "site", ZONE)).toMatchObject({ ok: true, data: { created: true } });
  });
  for (const [first, second] of [
    ["kim", "owner"],
    ["owner", "kim"],
  ])
    scenario(
      `two shares, one asks ${first} and one ${second}, and only the owner can give the zone (on)`,
      async (f) => {
        f.unshare();
        f.grant("garden", "kim");
        f.grant("garden", "bot", { id: "a", asks: first });
        f.grant("garden", "bot", { id: "b", asks: second });
        f.changed();
        const asked = await ensure(f, "site", ZONE);
        const kim = await yes(f, "kim", asked.askId);
        const after = kim.ok ? await ensure(f, "site", ZONE) : null;
        // Kim cannot give the zone, so the yes of kim alone makes no app there.
        expect(after?.ok ?? false).toBe(false);
        expect(asked.askId).toBeDefined();
      },
    );
  scenario("the owner can give all, and another share of the machine asks kim (on)", async (f) => {
    machines(f, "box");
    f.unshare();
    f.grant("garden", "bot", { asks: "owner" });
    f.grant("box", "kim", { targetKind: "card" });
    f.grant("box", "bot", { targetKind: "card", asks: "kim" });
    f.changed();
    const asked = await ensure(f, "compose");
    const said = await yes(f, "owner", asked.askId, {});
    expect(said).toMatchObject({ ok: true });
    const made = await ensure(f, "compose");
    expect(made).toMatchObject({ ok: true, data: { created: true } });
  });
});

describe("a page with a new address", () => {
  const TWO = [approval("owner"), approval("jo")];
  for (const [what, share] of Object.entries({
    "that several others share": (f: Fixture) => {
      f.shareWith("jo", { targetId: "zone-example_com" });
      f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
    },
    "that another share asks kim for": (f: Fixture) => {
      f.shareWith("kim", { targetId: "zone-example_com" });
      f.grant("zone-example_com", "bot", { targetKind: "card", level: "use", asks: "kim" });
    },
    "that nobody shared": () => {},
  }))
    scenario(`the owner can give both, so nobody else is asked for one ${what}`, async (f) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      share(f);
      f.changed();
      // Its key makes it a page, and no app of a recipe.
      const page = f.releaseOf("site", { key: "site", hostnames: ["site.example.com"] });
      const asked = await page.deploy();
      expect(asked).toMatchObject({ ok: false, identityRequest: true });
      expect(await sees(f, asked.askId)).toEqual(["owner"]);
      await f.everybody(asked.askId);
      const { revision } = (await page.deploy()).data;
      await page.upload(revision);
      expect(await page.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
      page.route();
      expect(await page.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    });
});

describe("a passkey that is enough", () => {
  const kim = (f: Fixture, name: string, input: object) =>
    f.as(
      {
        verifier: "person",
        externalId: "kim@example.com",
        passkey: true,
        issuedAt: Math.floor(Date.now() / 1000),
      },
      name,
      input,
    );
  const shares = (f: Fixture) => {
    f.unshare();
    f.grant("garden", "kim", { id: "with-passkey", needsPasskey: true });
    f.grant("garden", "kim", { id: "with-owner", asks: "owner" });
    f.changed();
  };
  scenario("a new app of somebody who verified asks nobody", async (f) => {
    shares(f);
    const input = { cardId: "web", key: "app", driver: "site", hostnames: [], suggest: { room: "Garden" } };
    const made = await kim(f, "deploy.ensure_card", input);
    expect(made).toMatchObject({ ok: true, data: { created: true } });
  });
  scenario("a release of somebody who verified asks nobody", async (f) => {
    shares(f);
    const manifest = await (await import("./site.ts")).manifestOf(FILES, { hostnames: [] });
    const made = await kim(f, "release.deploy", { cardId: "site", manifest });
    expect(made).toMatchObject({ ok: true });
  });
  scenario("control: another change of somebody who verified asks nobody", async (f) => {
    shares(f);
    const made = await kim(f, "room.rename", { roomId: "garden", name: "Yard" });
    expect(made).toMatchObject({ ok: true });
  });
});

scenario("whoever the shares ask for everything comes before somebody who would lend a part", async (f) => {
  // Set 2123 of the random ones. The owner was asked, for two parts, and lent the machine. One yes is enough in both.
  machines(f, "box");
  f.unshare();
  f.grant("kitshn", "bot", { id: "all", asks: "jo" });
  f.grant("zone-example_com", "bot", { id: "zone", targetKind: "card", asks: "owner" });
  f.grant("garden", "bot", { id: "room", asks: "owner" });
  f.grant("kitshn", "jo", { id: "jo" });
  f.changed();
  const asked = await ensure(f, "compose", ZONE);
  expect(await sees(f, asked.askId)).toEqual(["jo"]);
  expect(await yes(f, "jo", asked.askId)).toMatchObject({ ok: true });
  expect(await ensure(f, "compose", ZONE)).toMatchObject({ ok: true, data: { created: true } });
});

scenario("a page that more people can open since its start goes live", async (f) => {
  f.unshare();
  f.grant("garden", "bot", { asks: "owner" });
  f.changed();
  const { askId } = await f.deploy();
  expect(await yes(f, "owner", askId)).toMatchObject({ ok: true });
  const { revision } = (await f.deploy()).data;
  await f.upload(revision);
  f.shareWith("everyone", { level: "view" });
  f.changed();
  const live = await f.activate(revision);
  expect(live.ok).toBe(true);
});
