// The page of a request is short, and still nobody says yes to something that its words leave out. These are the cases
// of `v3-reviews-hide-nothing`, for a request of somebody whose changes wait for the owner.
import { KERNEL_SETS } from "@kitshn/core";
import { describe, expect } from "vitest";
import { addMemberEdge, putCard, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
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

/** What jo reads, who controls only the two Rooms and approves there for sam. */
async function forJo(f: Fixture, op: string, input: object) {
  for (const room of ["garden", "shed"]) {
    has(f, "jo-" + room, "jo", room, { level: "control" });
    has(f, "sam-" + room, "sam", room, { level: "control", asks: "jo" });
  }
  const sam = await f.login("sam");
  const { askId } = await (await sam.op(op, input, undefined, crypto.randomUUID())).json<{ askId: string }>();
  const view = (await (await f.login("jo")).inbox(askId)).find(({ id }) => id === askId);
  return view!.decision!.lines;
}
const open = (page: readonly { readonly kind: string; readonly text: string }[]) =>
  page.flatMap(({ kind, text }) => (kind === "detail" ? [] : [text]));
const MAY_STILL = "Whoever loses this may still have access in a way that you cannot see.";
describe("somebody who does not see every share", () => {
  const HIDDEN = {
    "all of kitshn": { level: "control" },
    "all of kitshn after a yes": { level: "control", asks: "owner" },
    "some operations everywhere": { level: "control", ops: ["secrets.read"] },
  };
  const CHANGES = {
    "a share goes": ["wire.delete", { wireId: "team" }],
    "a share gets another level": [
      "wire.set",
      { ...share("team", "garden", { asks: "jo" }), wireId: "team" },
    ],
    "a card moves away": ["card.move", { cardId: "one", toRoomId: "shed" }],
  } as const;
  for (const [change, [op, input]] of Object.entries(CHANGES))
    for (const [what, more] of Object.entries(HIDDEN))
      scenario(`reads the same with and without a share for ${what}: ${change}`, async (f) => {
        start(f);
        has(f, "team", "team", "garden", { level: "use" });
        const without = await forJo(f, op, input);
        putWire(f.sql, {
          ...owner,
          id: "hidden",
          who: "ann",
          asks: null,
          needsPasskey: false,
          ...more,
        } as never);
        expect(await forJo(f, op, input)).toEqual(without);
        expect(open(without)).toContain(MAY_STILL);
      });
  scenario("reads each loss on the first screen", async (f) => {
    start(f);
    has(f, "g", "ann", "garden", { level: "control" });
    putWire(f.sql, { ...owner, id: "top", who: "ann", asks: null, needsPasskey: true } as never);
    const page = open(await forJo(f, "card.move", { cardId: "one", toRoomId: "shed" }));
    expect(page).toContain('ann loses control on "Site one".');
    expect(page).toContain(MAY_STILL);
  });
  scenario("reads which share is left where they see it", async (f) => {
    start(f);
    has(f, "team", "team", "garden", { level: "use" });
    has(f, "own", "ann", "garden", { level: "use", needsPasskey: true });
    const page = open(await forJo(f, "wire.delete", { wireId: "team" }));
    expect(page).toContain(
      "ann still has use on the Room Garden and all in it through another share, with a passkey.",
    );
  });
  scenario("reads nothing of it where nobody loses anything", async (f) => {
    start(f);
    expect(open(await forJo(f, "wire.set", share("team", "garden")))).not.toContain(MAY_STILL);
  });
  scenario("keeps a request that waits when a share comes that they do not see", async (f) => {
    start(f);
    has(f, "team", "team", "garden", { level: "use" });
    const gone = await f.admin.op("wire.delete", { wireId: "team" }, undefined, crypto.randomUUID());
    const { data } = await gone.json<{ data: { changeId: string } }>();
    const before = await forJo(f, "change.undo", { changeId: data.changeId });
    const jo = await f.login("jo");
    const { id } = (await jo.inbox())[0]!;
    putWire(f.sql, { ...owner, id: "hidden", who: "ann", asks: null, needsPasskey: false } as never);
    const same = (await jo.inbox(id)).find((each) => each.id === id);
    expect(same?.state).toBe("pending");
    expect(same?.decision?.lines).toEqual(before);
  });
  scenario("does not read it with all shares in sight", async (f) => {
    start(f);
    has(f, "team", "team", "garden", { level: "use" });
    expect(await end(f, "team")).not.toContain(MAY_STILL);
  });
});

describe("a request that brings a share back", () => {
  const GARDEN = "the Room Garden and all in it";
  /** What ann has beside the share that comes back, and the line that says so. */
  const BESIDE = {
    nothing: [{}, null, `ann gains use on ${GARDEN}.`],
    "the same": [{}, {}, `ann gets use on ${GARDEN}, without an end.`],
    more: [{}, { level: "control" }, `ann gets use on ${GARDEN}, without an end.`],
    "the same after a yes": [
      {},
      { asks: "owner" },
      `ann has use on ${GARDEN} already, but only after a yes. That limit goes.`,
    ],
    "the same with another condition": [
      { asks: "owner" },
      { needsPasskey: true },
      `ann gets use on ${GARDEN}, without an end.`,
    ],
    "the same operations": [
      { ops: ["secrets.read"] },
      { ops: ["secrets.read"] },
      `ann gets use on ${GARDEN}, secrets.read, without an end.`,
    ],
  } as const;
  for (const [name, [share, beside, text]] of Object.entries(BESIDE))
    scenario(`always says who gets what: beside ${name}`, async (f) => {
      start(f);
      has(f, "back", "ann", "garden", { level: "use", ...share });
      if (beside) has(f, "beside", "ann", "garden", { level: "use", ...beside });
      const gone = await f.admin.op("wire.delete", { wireId: "back" }, undefined, crypto.randomUUID());
      const { data } = await gone.json<{ data: { changeId: string } }>();
      const page = await says(f, "change.undo", { changeId: data.changeId });
      expect(page.filter((line) => /^ann (gets|gains|has) /.test(line))).toEqual([text]);
    });
});

scenario("a card that comes back says what somebody keeps after a limit ends", async (f) => {
  start(f);
  has(f, "view", "ann", "one", { level: "view" });
  has(f, "use", "ann", "one", { level: "use", endsAt: Date.now() + HOUR });
  has(f, "yes", "ben", "one", { level: "use", asks: "owner" });
  const gone = await f.admin.op("card.delete", { cardId: "one" }, undefined, crypto.randomUUID());
  const { data } = await gone.json<{ data: { changeId: string } }>();
  const page = await says(f, "change.undo", { changeId: data.changeId });
  const [ann] = page.filter((text) => text.startsWith("ann "));
  expect(ann).toMatch(/^ann gains use on "Site one", until .* UTC, and view without that limit\.$/);
  expect(page).toContain('ben gains use on "Site one", after a yes.');
});

describe("a request that waits", () => {
  const own = (f: Fixture, op: string, input: object) =>
    f.admin.op(op, input, undefined, crypto.randomUUID());
  /** Whether jo or the owner can still answer it after this. */
  async function waits(f: Fixture, op: string, input: object, meanwhile: () => unknown) {
    putWire(f.sql, { ...owner, id: "sam-top", who: "sam", asks: "owner" } as never);
    const sam = await f.login("sam");
    const { askId } = await (
      await sam.op(op, input, undefined, crypto.randomUUID())
    ).json<{ askId: string }>();
    const there = async () =>
      (await f.admin.inbox(askId)).some(({ id, state }) => id === askId && state === "pending");
    expect(await there()).toBe(true);
    await meanwhile();
    return there();
  }
  /** The owner took the share of everybody on the Garden away, and sam asks to undo that. */
  async function undo(f: Fixture) {
    start(f);
    putCard(f.sql, {
      ...card("three", {
        roomId: "shed",
        capabilities: { workload: { driver: "site", hostname: "three.example.com" } },
      }),
      name: "Site three",
    });
    has(f, "all", "everyone", "garden");
    const { data } = await (
      await own(f, "wire.delete", { wireId: "all" })
    ).json<{ data: { changeId: string } }>();
    return { changeId: data.changeId };
  }
  scenario("ends when the change opens one more website", async (f) => {
    const input = await undo(f);
    const move = () => own(f, "card.move", { cardId: "three", toRoomId: "garden" });
    expect(await waits(f, "change.undo", input, move)).toBe(false);
  });
  scenario("goes on when somebody changes another card", async (f) => {
    const input = await undo(f);
    const other = async () => {
      await own(f, "card.create", { name: "Else", roomId: "shed", placeId: null, capabilities: {} });
      has(f, "else", "ben", "three", { level: "use" });
    };
    expect(await waits(f, "change.undo", input, other)).toBe(true);
  });
  scenario("ends when one more share follows the time that it changes", async (f) => {
    start(f);
    has(f, "x", "ann", "one", { needsPasskey: true });
    const share = () => has(f, "y", "ben", "two", { needsPasskey: true });
    expect(await waits(f, "verification.set", { defaultAgeMs: HOUR }, share)).toBe(false);
  });
  scenario("goes on when somebody gets a share that does not follow that time", async (f) => {
    start(f);
    has(f, "x", "ann", "one", { needsPasskey: true });
    const share = () => has(f, "y", "ben", "two");
    expect(await waits(f, "verification.set", { defaultAgeMs: HOUR }, share)).toBe(true);
  });
  scenario("ends when a Site becomes another kind of app at the same address", async (f) => {
    start(f);
    has(f, "open", "everyone", "one");
    has(f, "login", KERNEL_SETS.signedIn.id, "one");
    const gone = await own(f, "wire.delete", { wireId: "open" });
    const { data } = await gone.json<{ data: { changeId: string } }>();
    const back = await own(f, "change.undo", { changeId: data.changeId });
    expect(await back.json()).toMatchObject({ ok: true });
    expect(await end(f, "open")).toContain(
      "Anyone on the internet can no longer open one.example.com. Anyone who signs in still can.",
    );
    // Only a Site on Cloudflare knows a login of anybody.
    const worker = () =>
      putCard(f.sql, {
        ...card("one", {
          roomId: "garden",
          capabilities: { workload: { driver: "cf-worker", script: "one", hostnames: ["one.example.com"] } },
        }),
        name: "Site one",
      });
    expect(await waits(f, "wire.delete", { wireId: "open" }, worker)).toBe(false);
  });
  /** What happens while sam waits to bring the share of Team on the Garden back, and whether the request goes on. */
  const MEANWHILE: Readonly<Record<string, readonly [goesOn: boolean, change: (f: Fixture) => unknown]>> = {
    "somebody joins the group": [false, (f) => addMemberEdge(f.sql, "team", "cleo")],
    "somebody of the group gets more there": [
      false,
      (f) => has(f, "more", "ann", "one", { level: "control" }),
    ],
    "their other share there gets a condition": [
      false,
      (f) => has(f, "beside", "ben", "garden", { asks: "owner" }),
    ],
    "their other share there goes": [false, (f) => own(f, "wire.delete", { wireId: "beside" })],
    "somebody else gets a share there": [true, (f) => has(f, "other", "cleo", "one", { level: "control" })],
    "somebody of the group gets a share elsewhere": [true, (f) => has(f, "more", "ann", "shed")],
    "a card there gets another icon": [
      true,
      (f) => own(f, "card.set_data", { cardId: "one", icon: "builtin" }),
    ],
  };
  for (const [what, [goesOn, change]] of Object.entries(MEANWHILE))
    scenario(`${goesOn ? "goes on" : "ends"} when ${what}`, async (f) => {
      start(f);
      person(f, "cleo");
      has(f, "beside", "ben", "garden");
      has(f, "team", "team", "garden", { level: "use" });
      const gone = await own(f, "wire.delete", { wireId: "team" });
      const { data } = await gone.json<{ data: { changeId: string } }>();
      expect(await waits(f, "change.undo", { changeId: data.changeId }, () => change(f))).toBe(goesOn);
    });
  scenario("goes on when somebody gets a share somewhere else", async (f) => {
    start(f);
    person(f, "cleo");
    has(f, "team", "team", "garden", { level: "use" });
    expect(await waits(f, "wire.delete", { wireId: "team" }, () => has(f, "c", "cleo", "shed"))).toBe(true);
  });
});

describe("addresses", () => {
  scenario("whoever could open a port loses nothing where everybody can now", async (f) => {
    start(f);
    has(f, "x", "ann", "server", { level: "use" });
    const page = await give(f, "everyone", "server");
    expect(page).toContain("Anyone on the internet can open the port of Server.");
    expect(page.join()).not.toMatch(/\bann\b|owner can/);
  });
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
