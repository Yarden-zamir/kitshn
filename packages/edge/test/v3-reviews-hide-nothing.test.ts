// A review is short, and still nobody says yes to something that its words leave out.
import { KERNEL_SETS } from "@kitshn/core";
import { describe, expect } from "vitest";
import { addMemberEdge, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { approval, scenario, second, verification, type Fixture, type Login } from "./identity-login.ts";

const DAY = 86_400_000;
// The ordinary call keeps a plain passkey share in its old form, which opens a website with every time.
const onlyPasskey = { ...verification, methods: ["access-passkey"] };
const passkey = { ...verification, methods: ["access-passkey", "trusted-device"] };
const at = (id: string, who: string, targetId: string, more: object = {}) => ({
  id,
  who,
  targetKind: targetId === "garden" ? "room" : "card",
  targetId,
  level: "view",
  ops: null,
  endsAt: null,
  ...more,
});
const sent = (id: string, who: string, targetId: string, more: object = {}) => ({
  wires: [{ requirements: [], ...at(id, who, targetId, more) }],
});
const fresh = () => crypto.randomUUID();
const ends = (id: string) => ({ wires: [{ id, delete: true }] });
const passkeyFor = (defaultAgeMs: number) => ({ trust: { defaultAgeMs, providers: [] } });

/** Two sites, a server without a website, and the group Team of ann and ben. */
function start(f: Fixture) {
  for (const id of ["one", "two"])
    putCard(f.sql, {
      ...card(id, {
        roomId: "garden",
        capabilities: { workload: { driver: "site", hostname: id + ".example.com" } },
      }),
      name: "Site " + id,
    });
  putCard(f.sql, card("machine", { capabilities: { place: {} } }));
  putCard(f.sql, {
    ...card("server", {
      placeId: "machine",
      roomId: "garden",
      capabilities: { workload: { driver: "compose", mesh: { port: 8080 } } },
    }),
    name: "Server",
  });
  for (const id of ["ann", "ben"]) person(f, id);
  putMember(f.sql, { id: "team", kind: "set", body: { name: "Team" } });
  for (const id of ["ann", "ben"]) addMemberEdge(f.sql, "team", id);
}
const person = (f: Fixture, id: string) =>
  putMember(f.sql, {
    id,
    kind: "leaf",
    verifier: "person",
    externalId: id + "@example.com",
    body: { name: id },
  });
const has = (f: Fixture, id: string, who: string, targetId: string, more: object = {}) =>
  putWire(f.sql, { ...at(id, who, targetId), asks: null, needsPasskey: false, ...more } as never);
async function propose(f: Fixture, change: object, by: Login = f.admin) {
  const { revision } = await f.snapshot();
  const answer = await by.post("sharing/review", {
    viewer: "owner",
    revision,
    requestId: crypto.randomUUID(),
    ...change,
  });
  const body = await answer.json<{ effects: string[]; details?: Record<string, string> }>();
  expect(answer.status, JSON.stringify(body)).toBe(200);
  return body;
}
const says = async (f: Fixture, change: object, by?: Login) => (await propose(f, change, by)).effects;
async function save(f: Fixture, change: object) {
  expect(await f.admin.confirm(await propose(f, change))).toMatchObject({ state: "committed" });
}

describe("a review leaves out nobody", () => {
  scenario("who had only some operations until now", async (f) => {
    start(f);
    has(f, "x", "ann", "one", { level: "control", ops: ["secrets.read"] });
    expect(await says(f, sent(fresh(), "team", "one", { level: "control" }))).toEqual([
      'Team gets control on "Site one", without an end.',
      "Later members of Team get this access too.",
      'ann goes from some operations to control on "Site one".',
      'ben gains control on "Site one".',
    ]);
  });
  scenario("who had it only after a yes, only with a passkey or only for a time", async (f) => {
    start(f);
    person(f, "cleo");
    addMemberEdge(f.sql, "team", "cleo");
    has(f, "x", "ann", "one", { level: "use", asks: "owner" });
    has(f, "y", "ben", "one", { level: "use", needsPasskey: true });
    has(f, "z", "cleo", "one", { level: "use", endsAt: Date.now() + 3_600_000 });
    const effects = await says(f, sent(fresh(), "team", "one", { level: "use" }));
    for (const [who, limit] of [
      ["ann", "after a yes"],
      ["ben", "with a passkey"],
      ["cleo", "for a time"],
    ])
      expect(effects).toContain(`${who} has use on "Site one" already, but only ${limit}. That limit goes.`);
  });
  scenario("who had more with a limit, and gets a part of it without one", async (f) => {
    start(f);
    has(f, "x", "ann", "one", { level: "control", asks: "owner" });
    expect(await says(f, sent(fresh(), "team", "one", { level: "use" }))).toContain(
      'ann has use on "Site one" already, but only after a yes. That limit goes.',
    );
  });
  scenario("but says nothing of somebody who has more, with the same limit or without one", async (f) => {
    start(f);
    has(f, "x", "ann", "one", { level: "control" });
    has(f, "y", "ben", "one", { level: "control", asks: "owner" });
    const effects = await says(f, sent(fresh(), "team", "one", { level: "use", requirements: [approval] }));
    expect(effects.join()).not.toMatch(/\b(ann|ben)\b/);
  });
  scenario("but says nothing of somebody who keeps the same", async (f) => {
    start(f);
    has(f, "x", "ann", "one", { level: "use" });
    expect((await says(f, sent(fresh(), "team", "one", { level: "use" }))).join()).not.toContain("ann");
  });
});

describe("whoever still has something", () => {
  const LEFT = {
    "some operations": [{ ops: ["secrets.read"] }, 'ann goes from control to some operations on "Site one".'],
    "a share that needs a yes": [
      { asks: "owner" },
      'ann still has control on "Site one" through another share, after a yes.',
    ],
    "a share with a passkey": [
      { needsPasskey: true },
      'ann still has control on "Site one" through another share, with a passkey.',
    ],
    "all of it": [{}, 'ann still has control on "Site one" through another share.'],
  } as const;
  for (const [name, [more, text]] of Object.entries(LEFT))
    scenario(`has exactly ${name}`, async (f) => {
      start(f);
      has(f, "all", "ann", "one", { level: "control" });
      has(f, "rest", "ann", "one", { level: "control", ...more });
      expect(await says(f, ends("all"))).toContain(text);
    });
});

describe("addresses", () => {
  scenario("a port closes too, also of a card without a website", async (f) => {
    start(f);
    has(f, "x", "ann", "server", { level: "use" });
    const effects = await says(f, sent("x", "ann", "server", { level: "use", requirements: [approval] }));
    expect(effects).toContain("ann can no longer reach Server on its machine.");
    expect(effects).toContain("ann can no longer open the port of Server.");
  });
  scenario("from everybody to those who sign in is less, and not something that opens", async (f) => {
    start(f);
    has(f, "open", "everyone", "one");
    has(f, "login", KERNEL_SETS.signedIn.id, "one");
    expect(await says(f, ends("open"))).toContain(
      "Anyone on the internet can no longer open one.example.com. Anyone who signs in still can.",
    );
  });
  scenario("nobody gets a website in the words that they do not get", async (f) => {
    start(f);
    await save(f, sent(fresh(), "ann", "one", { requirements: [onlyPasskey] }));
    await save(f, sent(fresh(), "ben", "two", { requirements: [onlyPasskey] }));
    const effects = await says(f, passkeyFor(DAY));
    expect(effects).toContain('ann can now open the website of "Site one".');
    expect(effects).toContain('ben can now open the website of "Site two".');
  });
  scenario("many shares that open less are one line, with each behind it", async (f) => {
    start(f);
    for (let n = 0; n < 6; n++) {
      person(f, "guest-" + n);
      await save(f, sent(fresh(), "guest-" + n, n % 2 ? "one" : "two", { requirements: [onlyPasskey] }));
    }
    const longer = await propose(f, passkeyFor(DAY));
    // Three of them each at one website: two lines with their names say it exactly.
    expect(longer.effects.filter((each) => each.includes("can now open"))).toHaveLength(2);
    f.sql.exec("UPDATE trust_settings SET default_age_ms=?", DAY);
    const shorter = await propose(f, passkeyFor(3_600_000));
    const line = shorter.effects.findIndex((each) => each.startsWith("6 shares do not open their websites"));
    expect(line).toBeGreaterThan(0);
    for (let n = 0; n < 6; n++) expect(shorter.details?.[line]).toContain("guest-" + n);
    expect(shorter.effects.length).toBeLessThanOrEqual(6);
  });
});

describe("conditions", () => {
  scenario("that read the same in short still say what changes", async (f) => {
    start(f);
    has(f, "x", "ann", "app", { needsPasskey: true });
    const [first] = await says(
      f,
      sent("x", "ann", "app", { requirements: [{ ...passkey, maxAgeMs: 600_000 }] }),
    );
    expect(first).toMatch(
      /^What ann needs for view on app changes\. Before: .*Installation default.* From now on: /,
    );
  });
});

describe("a new time for a passkey", () => {
  for (const needsPasskey of [false, true])
    scenario(
      `${needsPasskey ? "ends" : "keeps"} a request ${needsPasskey ? "with" : "without"} one`,
      async (f) => {
        start(f);
        has(f, "jo", "jo", "garden", { level: "control", needsPasskey });
        await f.grant([second]);
        const sam = await f.login("sam", true);
        const rename = { roomId: "garden", name: "Yard" };
        const { askId } = await (await sam.op("room.rename", rename)).json<{ askId: string }>();
        const change = passkeyFor(3_600_000);
        expect(await says(f, change)).toContain(
          "Requests that wait for an answer end if a share with a passkey counts for them. Whoever asked has to send them again.",
        );
        await save(f, change);
        const jo = await f.login("jo", true);
        expect((await jo.inbox(askId)).some(({ id }) => id === askId)).toBe(!needsPasskey);
        if (needsPasskey) return;
        await jo.post("respond", { response: await jo.action(askId, "approve") });
        expect(
          await (await (await f.login("sam", true)).op("room.rename", rename, askId)).json(),
        ).toMatchObject({
          ok: true,
        });
      },
    );
});
