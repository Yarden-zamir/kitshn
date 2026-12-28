// Deploys, releases and pages where one approver is enough: who is asked, and what becomes of a request from before.
import type { MemberId } from "@kitshn/core";
import { describe, expect } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { addMemberEdge, putCard, putMember, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Answer, FILES, type Fixture, approval, byRun, scenario } from "./two-approvals.ts";

const turn = (f: Fixture, on: boolean) => {
  putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: on ? "on" : "off" }));
  f.flags.enabled = on;
  f.changed();
};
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
  for (const on of [false, true])
    scenario(
      `a group approves, and one of its people can give the zone (${on ? "on" : "off"})`,
      async (f) => {
        f.unshare();
        putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
        for (const who of ["owner", "kim"]) addMemberEdge(f.sql, "team", who);
        f.grant("garden", "kim");
        f.grant("garden", "bot", { asks: "team" });
        turn(f, on);
        const asked = await ensure(f, "site", ZONE);
        expect(asked.askId).toBeDefined();
        expect(await yes(f, "owner", asked.askId)).toMatchObject({ ok: true });
        expect(await ensure(f, "site", ZONE)).toMatchObject({ ok: true, data: { created: true } });
      },
    );
  for (const on of [false, true])
    for (const [first, second] of [
      ["kim", "owner"],
      ["owner", "kim"],
    ])
      scenario(
        `two shares, one asks ${first} and one ${second}, and only the owner can give the zone (${on ? "on" : "off"})`,
        async (f) => {
          f.unshare();
          f.grant("garden", "kim");
          f.grant("garden", "bot", { id: "a", asks: first });
          f.grant("garden", "bot", { id: "b", asks: second });
          turn(f, on);
          const asked = await ensure(f, "site", ZONE);
          const kim = await yes(f, "kim", asked.askId);
          const after = kim.ok ? await ensure(f, "site", ZONE) : null;
          // Kim cannot give the zone, so the yes of kim alone makes no app there.
          expect(after?.ok ?? false).toBe(false);
          expect(asked.askId).toBeDefined();
        },
      );
  for (const on of [false, true])
    scenario(
      `the owner can give all, and another share of the machine asks kim (${on ? "on" : "off"})`,
      async (f) => {
        machines(f, "box");
        f.unshare();
        f.grant("garden", "bot", { asks: "owner" });
        f.grant("box", "kim", { targetKind: "card" });
        f.grant("box", "bot", { targetKind: "card", asks: "kim" });
        turn(f, on);
        const asked = await ensure(f, "compose");
        const said = await yes(f, "owner", asked.askId, on ? {} : { placeId: "box" });
        expect(said).toMatchObject({ ok: true });
        const made = await ensure(f, "compose");
        expect(made).toMatchObject({ ok: true, data: { created: true } });
      },
    );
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
  turn(f, true);
  const asked = await ensure(f, "compose", ZONE);
  expect(await sees(f, asked.askId)).toEqual(["jo"]);
  expect(await yes(f, "jo", asked.askId)).toMatchObject({ ok: true });
  expect(await ensure(f, "compose", ZONE)).toMatchObject({ ok: true, data: { created: true } });
});

describe("a new app that somebody asked for before the start", () => {
  const CALLS: Record<string, object> = {
    "with nothing else": {},
    "with a share": { suggest: { room: "Garden", wires: [{ who: { kind: "everyone" }, level: "view" }] } },
    "with an address": ZONE,
  };
  for (const who of ["bot", "kim"])
    for (const [what, more] of Object.entries(CALLS))
      for (const approved of [false, true])
        scenario(`${who}, ${what}: ${approved ? "goes on" : "is the same request"}`, async (f) => {
          f.unshare();
          f.grant("garden", who, { asks: "owner" });
          turn(f, false);
          const { askId } = await ensure(f, "site", more, who);
          if (approved) expect(await yes(f, "owner", askId)).toMatchObject({ ok: true });
          f.advance(1000);
          turn(f, true);
          const again = await ensure(f, "site", more, who);
          if (approved) expect(again).toMatchObject({ ok: true, data: { created: true } });
          else expect([again.askId, again.identityRequest]).toEqual([askId, undefined]);
        });
  scenario("another app asks for itself", async (f) => {
    f.unshare();
    f.grant("garden", "bot", { asks: "owner" });
    turn(f, false);
    await ensure(f);
    f.advance(1000);
    turn(f, true);
    expect(await ensure(f, "site", { cardId: "other", key: "other" })).toMatchObject({
      identityRequest: true,
    });
  });
});

describe("a repeated call whose older request ended with the start", () => {
  const bundle = {
    file: "compose.yaml",
    port: null,
    environment: "production",
    recipeKey: "app",
    dump: null,
    files: { count: 1, digest: "a".repeat(64) },
    envNames: ["TOKEN"],
  };
  const CALLS: Record<string, object> = {
    "deploy.ensure_card": {
      cardId: "web",
      key: "app",
      driver: "site",
      hostnames: [],
      suggest: { room: "Garden" },
    },
    "deploy.start": { cardId: "app", hostnames: ["app.example.com"], bundle },
  };
  for (const [op, input] of Object.entries(CALLS))
    scenario(`${op}: finds the one new request, runs after its yes, and may be sent again`, async (f) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      f.grant("shed", "bot", { id: "machine", asks: "owner" });
      turn(f, false);
      const key = f.thumbprint;
      const id = crypto.randomUUID();
      const send = async () =>
        (
          await f.post(
            "bot",
            "/op/" + op,
            JSON.stringify(op === "deploy.start" ? { ...input, key } : input),
            {
              "x-kitshn-request-id": id,
            },
          )
        ).json<Answer>();
      const old = await send();
      expect(old.askId, JSON.stringify(old)).toBeDefined();
      expect((await send()).askId).toBe(old.askId);
      turn(f, true);
      expect((await send()).askId).toBe(old.askId);
      // Something that the older request names is another one now.
      await f.op("owner", "card.set_data", { cardId: "app", name: "Other" });
      f.grant("garden", "kim", { id: "kims", level: "view" });
      f.changed();
      const next = await send();
      expect(next, JSON.stringify(next)).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(next.askId).not.toBe(old.askId);
      expect((await send()).askId).toBe(next.askId);
      const open = () =>
        f.sql.exec("SELECT id FROM request_parents").toArray().length +
        f.sql.exec("SELECT id FROM asks WHERE state='pending'").toArray().length;
      expect(open()).toBe(1);
      expect(await yes(f, "owner", next.askId)).toMatchObject({ ok: true });
      const ran = await send();
      expect(ran, JSON.stringify(ran)).toMatchObject({ ok: true });
      const again = await send();
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
      expect(open()).toBe(1);
    });
});
for (const approved of [false, true])
  scenario(
    `another new app of the same Room leaves a request alone${approved ? " that has its yes" : ""}`,
    async (f) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      turn(f, false);
      const { askId } = await ensure(f);
      if (approved) expect(await yes(f, "owner", askId)).toMatchObject({ ok: true });
      f.advance(1000);
      turn(f, true);
      const other = await ensure(f, "site", { cardId: "other", key: "other" });
      expect(other).toMatchObject({ identityRequest: true });
      if (!approved) expect(await yes(f, "owner", askId)).toMatchObject({ ok: true });
      expect(await ensure(f)).toMatchObject({ ok: true, data: { created: true } });
    },
  );
describe("a request from before, and a newer push", () => {
  const TWO_FILES = { "index.html": "two" };
  const worker = async (f: Fixture, id: string, files = FILES) =>
    f.run(id, files, { name: "cf-app.deploy", input: await f.workerPlan(files) });
  const app = (f: Fixture, id: string, digest: string) =>
    f.run(id, FILES, {
      name: "deploy.ensure_card",
      input: {
        key: "app",
        driver: "site",
        hostnames: [],
        suggest: { room: "Garden" },
        releaseDigest: digest.repeat(64),
      },
    });
  const KINDS: Record<string, [(f: Fixture) => Promise<Answer>, (f: Fixture) => Promise<Answer>]> = {
    "a Site": [(f) => f.run("1"), (f) => f.run("2", TWO_FILES)],
    "a Worker": [(f) => worker(f, "1"), (f) => worker(f, "2", TWO_FILES)],
    "a new app": [(f) => app(f, "1", "a"), (f) => app(f, "2", "b")],
  };
  for (const [what, [old, next]] of Object.entries(KINDS))
    for (const start of [false, true])
      byRun(
        `${what}: the newer push ends the older request${start ? ", with the start in between" : ""}`,
        async (f) => {
          f.unshare();
          f.grant("garden", "shop", { asks: "owner" });
          turn(f, false);
          const first = await old(f);
          expect(first.askId, JSON.stringify(first)).toBeDefined();
          if (start) turn(f, true);
          const second = await next(f);
          const late = await yes(f, "owner", first.askId);
          await f.settle();
          expect(second.askId, JSON.stringify(second)).toBeDefined();
          // Without the start in between, the old system keeps an older request for a Site or a Worker.
          if (!start && what !== "a new app") return;
          expect(late.ok).toBe(false);
          expect(f.github.started).toEqual([]);
          if (!start) return;
          expect(second).toMatchObject({ identityRequest: true });
          const page = await (await f.page("owner", first.askId!)).json<{ state: string; newer: string }>();
          expect(page).toMatchObject({ state: "expired", newer: second.askId });
          expect(await yes(f, "owner", second.askId)).toMatchObject({ ok: true });
          await f.settle();
          expect(f.github.started).toEqual(["2"]);
        },
      );
  for (const [what, [old, next]] of Object.entries(KINDS))
    byRun(
      `${what}: an older run does not end the request of a newer one from before the start`,
      async (f) => {
        f.unshare();
        f.grant("garden", "shop", { asks: "owner" });
        turn(f, false);
        const newer = await next(f);
        turn(f, true);
        const late = await old(f);
        expect(late, JSON.stringify(late)).toMatchObject({ ok: false, error: { code: "refused" } });
        expect(await yes(f, "owner", newer.askId)).toMatchObject({ ok: true });
        await f.settle();
        expect(f.github.started).toEqual(["2"]);
        expect((await next(f)).askId).toBeUndefined();
      },
    );
  for (const what of Object.keys(KINDS))
    byRun(`${what}: an older request goes on by itself after the start`, async (f) => {
      f.unshare();
      f.grant("garden", "shop", { asks: "owner" });
      turn(f, false);
      const [old] = KINDS[what]!;
      const first = await old(f);
      turn(f, true);
      expect(await yes(f, "owner", first.askId)).toMatchObject({ ok: true });
      await f.settle();
      const done = await old(f);
      expect(f.github.started).toEqual(["1"]);
      expect(done.askId).toBeUndefined();
    });
  for (const what of Object.keys(KINDS))
    byRun(`${what}: asks once with the system on, goes on by itself, and a newer push ends it`, async (f) => {
      f.unshare();
      f.grant("garden", "shop", { asks: "owner" });
      f.changed();
      const [old, next] = KINDS[what]!;
      const first = await old(f);
      expect(first).toMatchObject({ identityRequest: true });
      const second = await next(f);
      expect(second.askId).not.toBe(first.askId);
      expect(await yes(f, "owner", first.askId)).toMatchObject({ ok: false });
      expect(await yes(f, "owner", second.askId)).toMatchObject({ ok: true });
      await f.settle();
      const done = await next(f);
      expect(f.github.started).toEqual(["2"]);
      expect(done.askId).toBeUndefined();
    });
});
void (null as unknown as MemberId);
for (const on of [false, true])
  scenario(
    `a page that more people can open since its start goes live as before #1132 (${on ? "on" : "off"})`,
    async (f) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      turn(f, on);
      const { askId } = await f.deploy();
      expect(await yes(f, "owner", askId)).toMatchObject({ ok: true });
      const { revision } = (await f.deploy()).data;
      await f.upload(revision);
      f.shareWith("everyone", { level: "view" });
      f.changed();
      const live = await f.activate(revision);
      expect(live.ok).toBe(true);
    },
  );
