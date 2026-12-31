// The page of a request is short, and still nobody says yes to something that its words leave out. These are the cases
// of `v3-reviews-hide-nothing`, for a request of somebody whose changes wait for the owner.
import { KERNEL_SETS } from "@kitshn/core";
import { describe, expect } from "vitest";
import { addMemberEdge, putWire } from "../src/v3/db/store.ts";
import { owner, scenario, verification, type Fixture } from "./identity-login.ts";
import { at, has, person, start } from "./sites-and-people.ts";

const HOUR = 3_600_000;
async function lines(f: Fixture, op: string, input: object) {
  putWire(f.sql, { ...owner, id: "sam-top", who: "sam", asks: "owner" } as never);
  const sam = await f.login("sam");
  const answer = await (await sam.op(op, input, undefined, crypto.randomUUID())).json<{ askId: string }>();
  const view = (await f.admin.inbox(answer.askId)).find(({ id }) => id === answer.askId);
  expect(view, JSON.stringify(answer)).toBeDefined();
  return view!.decision!.lines;
}
const says = async (f: Fixture, op: string, input: object) =>
  (await lines(f, op, input)).flatMap(({ kind, text }) => (kind === "detail" ? [] : [text]));
const share = (who: string, targetId: string, more: object = {}) => {
  const { id: _, ...wire } = at("", who, targetId, more);
  return { asks: null, needsPasskey: false, wireId: null, ...wire };
};
const give = (f: Fixture, ...args: Parameters<typeof share>) => says(f, "wire.set", share(...args));
const end = (f: Fixture, wireId: string) => says(f, "wire.delete", { wireId });
const move = (f: Fixture, cardId: string, toRoomId: string) => says(f, "card.move", { cardId, toRoomId });

describe("a request leaves out nobody", () => {
  scenario("who had only some operations until now", async (f) => {
    start(f);
    has(f, "x", "ann", "one", { level: "control", ops: ["secrets.read"] });
    const page = await give(f, "team", "one", { level: "control" });
    expect(page).toContain('ann goes from some operations to control on "Site one".');
    expect(page).toContain('ben gains control on "Site one".');
    expect(page).toContain("Later members of Team get this access too.");
  });
  scenario("who had it only after a yes, only with a passkey or only for a time", async (f) => {
    start(f);
    person(f, "cleo");
    addMemberEdge(f.sql, "team", "cleo");
    has(f, "x", "ann", "one", { level: "use", asks: "owner" });
    has(f, "y", "ben", "one", { level: "use", needsPasskey: true });
    has(f, "z", "cleo", "one", { level: "use", endsAt: Date.now() + HOUR });
    const page = await give(f, "team", "one", { level: "use" });
    for (const [who, limit] of [
      ["ann", "after a yes"],
      ["ben", "with a passkey"],
      ["cleo", "for a time"],
    ])
      expect(page).toContain(`${who} has use on "Site one" already, but only ${limit}. That limit goes.`);
  });
  scenario("but says nothing of somebody who keeps the same", async (f) => {
    start(f);
    has(f, "x", "ann", "one", { level: "use" });
    expect((await give(f, "team", "one", { level: "use" })).join()).not.toContain("ann");
  });
});

const LEFT = {
  "some operations": [
    { ops: ["secrets.read"] },
    'ann goes from control to some operations on "Site one".',
    null,
  ],
  "a share that needs a yes": [{ asks: "owner" }, "control", "after a yes"],
  "a share with a passkey": [{ needsPasskey: true }, "control", "with a passkey"],
  "all of it": [{}, "control", ""],
} as const;
describe("whoever still has something", () => {
  for (const [name, [more, text, limit]] of Object.entries(LEFT)) {
    scenario(`has exactly ${name} after a share goes`, async (f) => {
      start(f);
      has(f, "all", "ann", "one", { level: "control" });
      has(f, "rest", "ann", "one", { level: "control", ...more });
      expect(await end(f, "all")).toContain(
        limit === null
          ? text
          : `ann still has ${text} on "Site one" through another share${limit && `, ${limit}`}.`,
      );
    });
    scenario(`has exactly ${name} after the card moves away`, async (f) => {
      start(f);
      has(f, "all", "ann", "garden", { level: "control" });
      has(f, "rest", "ann", "one", { level: "control", ...more });
      const page = await move(f, "one", "shed");
      // Whoever keeps all of it reads nothing.
      if (limit === "") expect(page.join()).not.toContain("ann");
      else expect(page).toContain(limit === null ? text : `ann still has ${text} on "Site one", ${limit}.`);
    });
  }
});

describe("a card that moves", () => {
  const both = (f: Fixture, garden: object, shed: object) => {
    start(f);
    has(f, "g", "ann", "garden", { level: "control", ...garden });
    has(f, "s", "ann", "shed", { level: "control", ...shed });
  };
  scenario("loses the limit of its old Room", async (f) => {
    both(f, { asks: "owner" }, {});
    expect(await move(f, "one", "shed")).toContain(
      'ann has control on "Site one" already, but only after a yes. That limit goes.',
    );
  });
  scenario("gives a part of it without the limit that the whole keeps", async (f) => {
    start(f);
    has(f, "c", "ann", "one", { level: "control", asks: "owner" });
    has(f, "s", "ann", "shed", { level: "use" });
    expect(await move(f, "one", "shed")).toContain(
      'ann has use on "Site one" already, but only after a yes. That limit goes.',
    );
  });
  scenario("takes a part of it that had no limit", async (f) => {
    start(f);
    has(f, "c", "ann", "one", { level: "control", asks: "owner" });
    has(f, "g", "ann", "garden", { level: "use" });
    expect(await move(f, "one", "shed")).toContain('ann still has control on "Site one", after a yes.');
  });
  scenario("gets the limit of its new Room", async (f) => {
    both(f, {}, { needsPasskey: true });
    expect(await move(f, "one", "shed")).toContain('ann still has control on "Site one", with a passkey.');
  });
  scenario("says nothing where both Rooms give the same", async (f) => {
    both(f, {}, {});
    expect((await move(f, "one", "shed")).join()).not.toContain("ann");
  });
  /** A new Room called Lab for one card, with these shares on it. */
  const lab = (f: Fixture, ...wires: object[]) =>
    says(f, "organize.createRoomAndMove", {
      requestId: crypto.randomUUID(),
      name: "Lab",
      parentRoomId: null,
      cards: [{ cardId: "one", fromRoomId: "garden" }],
      wires: wires.map((wire) => ({ ops: null, needsPasskey: false, asks: null, endsAt: null, ...wire })),
      promoteWireIds: [],
    });
  scenario("into a new Room takes nothing from whoever gets the same there", async (f) => {
    start(f);
    has(f, "g", "ann", "garden", { level: "view", asks: "owner" });
    has(f, "h", "ben", "garden", { level: "view" });
    const page = await lab(f, { who: "ann", level: "view", asks: "owner" });
    expect(page.filter((text) => text.includes("Site one") && text.includes("ann"))).toEqual([]);
    expect(page.some((text) => /^ann (gains|can) view .*Lab/.test(text))).toBe(true);
    expect(page).toContain('ben loses view on "Site one".');
  });
  scenario("into a new Room says what somebody really loses", async (f) => {
    start(f);
    has(f, "g", "ann", "garden", { level: "control", asks: "owner" });
    expect(await lab(f, { who: "ann", level: "view", asks: "owner" })).toContain(
      'ann goes from control to view on "Site one", after a yes.',
    );
  });
  scenario("says what limits a gain", async (f) => {
    start(f);
    has(f, "s", "ann", "shed", { level: "control", asks: "owner" });
    expect(await move(f, "one", "shed")).toContain('ann gains control on "Site one", after a yes.');
  });
  scenario("names the single operations that somebody gets, also beside a level", async (f) => {
    start(f);
    has(f, "v", "ann", "one", { level: "view" });
    has(f, "s", "ann", "shed", { level: "control", ops: ["secrets.read"] });
    const page = await move(f, "one", "shed");
    expect(page.filter((text) => /^ann can now .*Site one/.test(text))).toHaveLength(1);
  });
  scenario("names each website that opens to the internet, and says that a port closes", async (f) => {
    start(f);
    has(f, "open", "everyone", "shed");
    has(f, "x", "ann", "garden", { level: "use" });
    const page = await lines(f, "card.move", { cardId: "one", toRoomId: "shed" });
    expect(page).toContainEqual({ kind: "public", text: "Anyone on the internet can open one.example.com." });
    const server = await says(f, "card.move", { cardId: "server", toRoomId: "shed" });
    expect(server).toContain("ann loses use on Server.");
  });
});

describe("another time for a passkey", () => {
  /** A share that needs a passkey of Cloudflare, and follows the setting. */
  const given = async (f: Fixture, who: string, card: string) => {
    const { revision } = await f.snapshot();
    const requirements = [{ ...verification, methods: ["access-passkey"] }];
    const wires = [{ ...at(crypto.randomUUID(), who, card), requirements }];
    const asked = { viewer: "owner", revision, requestId: crypto.randomUUID(), wires };
    const review = await (await f.admin.post("sharing/review", asked)).json();
    expect(await f.admin.confirm(review)).toMatchObject({ state: "committed" });
  };
  scenario("says who can open a website now, and each only what they get", async (f) => {
    start(f);
    await given(f, "ann", "one");
    await given(f, "ben", "two");
    const page = await says(f, "verification.set", { defaultAgeMs: 24 * HOUR });
    expect(page).toContain('ann can now open the website of "Site one".');
    expect(page).toContain('ben can now open the website of "Site two".');
  });
  scenario("says who cannot any more", async (f) => {
    start(f);
    await given(f, "ann", "one");
    f.sql.exec("UPDATE trust_settings SET default_age_ms=?", 24 * HOUR);
    const page = await says(f, "verification.set", { defaultAgeMs: HOUR });
    expect(page.join()).toMatch(
      /ann cannot open one\.example\.com with this share: a website cannot ask for a passkey more than once a day/,
    );
  });
});

describe("addresses", () => {
  scenario("a port closes too, also of a card without a website", async (f) => {
    start(f);
    has(f, "x", "ann", "server", { level: "use" });
    const page = await says(f, "wire.set", {
      ...share("ann", "server", { level: "use", asks: "owner" }),
      wireId: "x",
    });
    expect(page).toContain("ann can no longer reach Server on its machine.");
    expect(page).toContain("ann can no longer open the port of Server.");
  });
  scenario("from everybody to those who sign in is less, and not something that opens", async (f) => {
    start(f);
    has(f, "open", "everyone", "one");
    has(f, "login", KERNEL_SETS.signedIn.id, "one");
    expect(await end(f, "open")).toContain(
      "Anyone on the internet can no longer open one.example.com. Anyone who signs in still can.",
    );
  });
});
