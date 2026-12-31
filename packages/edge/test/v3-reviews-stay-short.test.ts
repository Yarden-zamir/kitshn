// What people read before they say yes to a change of a share or a setting, on a map as large as a real one: a few short
// lines, and nobody for whom nothing changes. A share of a whole Room once named every card below it for each person.
import { KERNEL_SETS, type Level } from "@kitshn/core";
import { describe, expect } from "vitest";
import { addMemberEdge, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { approval, owner, scenario, second, verification, type Fixture } from "./identity-login.ts";
import { cardId, fillLargeMap, personId, roomId } from "./large-map.ts";

interface Review {
  readonly effects: readonly string[];
  readonly details?: Readonly<Record<string, string>>;
}
type Share = Partial<{
  id: string;
  who: string;
  on: string;
  level: Level;
  ops: string[] | null;
  requirements: unknown[];
}>;
/** `kitshn`, a Room or a card. */
const share = ({ id = crypto.randomUUID(), on = owner.targetId, ...rest }: Share) => ({
  wires: [
    {
      id,
      targetKind: on.startsWith("card") ? "card" : "room",
      targetId: on,
      who: "all",
      level: "view",
      ops: null,
      endsAt: null,
      requirements: [],
      ...rest,
    },
  ],
});
const ends = (id: string) => ({ wires: [{ id, delete: true }] });
const passkeyFor = (defaultAgeMs: number) => ({ trust: { defaultAgeMs, providers: [] } });
const HOUR = 3_600_000;

interface Row {
  readonly change: object;
  /** Every line that shows without a press. */
  readonly says: readonly string[];
  /** For whom something changes. Nobody else has a name, also not behind a press. */
  readonly people?: (n: number) => boolean;
  readonly before?: (f: Fixture) => Promise<unknown> | void;
}
const all = (n: number) => n < 200;
const ROWS: Readonly<Record<string, Row>> = {
  "a passkey counts longer": {
    change: passkeyFor(HOUR),
    says: [
      "A passkey counts for 1 hour instead of 10 minutes, for each share that does not name its own time.",
      "Every login ends. Whoever uses a terminal or Kitshn Desktop signs in again, and other open pages in a browser have to be loaded again.",
    ],
  },
  "a passkey counts shorter than a website can ask, with a request that waits": {
    change: passkeyFor(60_000),
    says: [
      "A passkey counts for 1 minute instead of 10 minutes, for each share that does not name its own time.",
      "That is too short for a passkey login. Whoever verifies only with that cannot use the shares that follow it.",
      "Every login ends. Whoever uses a terminal or Kitshn Desktop signs in again, and other open pages in a browser have to be loaded again.",
      "Requests that wait for an answer end if a share with a passkey counts for them. Whoever asked has to send them again.",
      "Owners of this kitshn afterwards: owner.",
    ],
    before: async (f) => {
      await f.grant([approval]);
      const sam = await f.login("sam");
      await sam.op("room.rename", { roomId: "garden", name: "Yard" });
    },
  },
  "one person gets everything": {
    change: share({ who: personId(5) }),
    says: [
      '"Guest 5" gets view on everything in kitshn, without an end.',
      "This also covers what somebody puts there later.",
    ],
    people: (n) => n === 5,
  },
  "a group gets a Room": {
    change: share({ on: roomId(3), level: "use" }),
    says: [
      '"Everybody here" gets use on the Room "Place 3" and all in it, without an end.',
      "This also covers what somebody puts there later.",
      'Later members of "Everybody here" get this access too.',
      '200 people gain use on the Room "Place 3" and all in it.',
    ],
    people: all,
  },
  "a group gets a card where some have more already": {
    change: share({ on: cardId(1), level: "use" }),
    says: [
      '"Everybody here" gets use on "Thing 1", without an end.',
      'Later members of "Everybody here" get this access too.',
      '170 people gain use on "Thing 1".',
    ],
    people: all,
  },
  "one of a group gains more than the others": {
    change: share({ on: roomId(3), level: "control" }),
    says: [
      '"Everybody here" gets control on the Room "Place 3" and all in it, without an end.',
      "This also covers what somebody puts there later.",
      'Later members of "Everybody here" get this access too.',
      '199 people gain control on the Room "Place 3" and all in it.',
      '"Guest 7" goes from use to control on the Room "Place 3" and all in it.',
    ],
    people: all,
    before: (f) =>
      putWire(f.sql, { ...owner, id: "one", targetId: roomId(3), who: personId(7), level: "use" } as never),
  },
  "people and agents": {
    change: share({ who: "mixed", on: roomId(3) }),
    says: [
      'Mixed gets view on the Room "Place 3" and all in it, without an end.',
      "This also covers what somebody puts there later.",
      "Later members of Mixed get this access too.",
      '12 people and 5 agents gain view on the Room "Place 3" and all in it.',
    ],
    people: all,
    before: (f) => {
      putMember(f.sql, { id: "mixed", kind: "set", body: { name: "Mixed" } });
      for (let n = 0; n < 12; n++) addMemberEdge(f.sql, "mixed", personId(n));
      for (let n = 0; n < 5; n++) {
        putMember(f.sql, {
          id: "bot-" + n,
          kind: "leaf",
          verifier: "token",
          externalId: "bot-" + n,
          body: { name: "Bot " + n },
        });
        addMemberEdge(f.sql, "mixed", "bot-" + n);
      }
    },
  },
  "a repository gets everything, with the keys of many cards": {
    before: (f) => {
      putMember(f.sql, {
        id: "repo",
        kind: "leaf",
        verifier: "repo",
        externalId: "acme/shop",
        body: { name: "Shop builds" },
      });
      for (let n = 0; n < 40; n += 2)
        putCard(f.sql, {
          ...card(cardId(n), { roomId: roomId(n % 21), capabilities: { values_meta: {} } }),
          name: `Thing ${n}`,
        });
    },
    change: share({ who: "repo", level: "control" }),
    says: [
      '"Shop builds" gets control on everything in kitshn, without an end.',
      "This also covers what somebody puts there later.",
      'The code of pull requests of "Shop builds" can also read keys of: "Thing 0", "Thing 2", "Thing 4" and 17 more. A card can keep its keys out of previews.',
    ],
  },
  "everyone gets a card": {
    change: share({ who: "everyone", on: cardId(1) }),
    says: [
      'Anyone on the internet gets view on "Thing 1", without an end.',
      "Anyone on the internet can open app-1.example.com.",
    ],
  },
  "everyone gets a Room": {
    change: share({ who: "everyone", on: roomId(1) }),
    says: [
      'Anyone on the internet gets view on the Room "Place 1" and all in it, without an end.',
      "This also covers what somebody puts there later.",
      "Anyone on the internet can open app-1.example.com, app-23.example.com, app-43.example.com, app-65.example.com, app-85.example.com, app-107.example.com, app-127.example.com.",
    ],
  },
  "anyone who signs in gets a card": {
    change: share({ who: KERNEL_SETS.signedIn.id, on: cardId(1) }),
    says: [
      '"Anyone who signs in" gets view on "Thing 1", without an end.',
      "Anyone who proves an email address can sign in and receives this access. Each new person takes one of the 50 sign-in seats of your Cloudflare account. New sign-ins stop at 40.",
      "Anyone who signs in can open app-1.example.com.",
    ],
  },
  "everyone loses a Room": {
    change: ends("open"),
    says: [
      'Anyone on the internet loses this share: view on the Room "Place 1" and all in it.',
      "Anyone on the internet can no longer open app-1.example.com, app-23.example.com, app-43.example.com and 4 more.",
    ],
    before: (f) =>
      putWire(f.sql, { ...owner, id: "open", targetId: roomId(1), who: "everyone", level: "view" } as never),
  },
  "a group goes to a higher level": {
    change: share({ id: "all-0", on: roomId(0), level: "use" }),
    says: [
      '"Everybody here" on the Room "Place 0" and all in it: view → use.',
      '200 people go from view to use on the Room "Place 0" and all in it.',
    ],
    people: all,
  },
  "a group needs a passkey from now on": {
    change: share({ id: "all-0", on: roomId(0), requirements: [verification] }),
    says: [
      'From now on "Everybody here" needs a passkey of the last 10 minutes for view on the Room "Place 0" and all in it. Before: nothing.',
      '"Everybody here" cannot open app-21.example.com, app-63.example.com and app-105.example.com with this share: a website cannot ask for a passkey more than once a day. Everything in kitshn works.',
    ],
    people: all,
  },
  "a share gets easier": {
    change: share({ id: "jo-top", who: "jo", level: "control" }),
    says: [
      "From now on jo needs nothing besides this share for control on everything in kitshn. Before: a passkey or a trusted device of the last 10 minutes.",
    ],
  },
  "a share needs an approval from now on": {
    change: share({ id: "jo-top", who: "jo", level: "control", requirements: [approval] }),
    says: [
      "From now on jo needs a yes of owner for control on everything in kitshn. Before: a passkey or a trusted device of the last 10 minutes.",
      "jo cannot open app-1.example.com, app-3.example.com, app-5.example.com and 67 more with this share: a website cannot wait for approvals. Everything in kitshn works.",
      "Owners of this kitshn afterwards: owner.",
    ],
  },
  "two people approve from now on": {
    change: share({ who: personId(5), on: roomId(3), level: "control", requirements: [second, approval] }),
    says: [
      '"Guest 5" gets control on the Room "Place 3" and all in it, without an end.',
      '"Guest 5" needs a yes of jo and a yes of owner for it.',
      "This also covers what somebody puts there later.",
      "With these requirements, kitshn refuses a few things without asking anyone.",
      '"Guest 5" cannot open app-3.example.com, app-45.example.com, app-87.example.com and 1 more with this share: a website cannot wait for approvals. Everything in kitshn works.',
    ],
    people: (n) => n === 5,
  },
  "a group loses a Room": {
    change: ends("all-0"),
    says: [
      '"Everybody here" loses this share: view on the Room "Place 0" and all in it.',
      '200 people lose view on the Room "Place 0" and all in it.',
      '"Guest 0" still has control on "Thing 0" through another share.',
      '"Guest 21" still has control on "Thing 21" through another share.',
    ],
    people: all,
  },
  "a group loses everything, and many keep a card of their own": {
    change: ends("wide"),
    says: [
      '"Everybody here" loses this share: control on everything in kitshn.',
      "200 people lose control on everything in kitshn.",
      '200 people still have access through other shares, on "Thing 0", "Thing 1", "Thing 2" and 55 more.',
      "Owners of this kitshn afterwards: jo, owner.",
    ],
    people: all,
    before: (f) => putWire(f.sql, { ...owner, id: "wide", who: "all", level: "control" } as never),
  },
  "an owner goes": {
    change: ends("jo-top"),
    says: [
      "jo loses this share: control on everything in kitshn.",
      "Owners of this kitshn afterwards: owner.",
    ],
  },
};

async function map(f: Fixture) {
  fillLargeMap(f.sql);
  putWire(f.sql, { ...owner, id: "jo-top", who: "jo", needsPasskey: true } as never);
}
async function review(f: Fixture, change: object): Promise<Review> {
  const { revision } = await f.snapshot();
  const requestId = crypto.randomUUID();
  const answer = await f.admin.post("sharing/review", { viewer: "owner", revision, requestId, ...change });
  const body = await answer.json<Review>();
  expect(answer.status, JSON.stringify(body)).toBe(200);
  return body;
}

describe("on a map with 226 Members and 140 cards", () => {
  for (const [name, { change, says, people = () => false, before }] of Object.entries(ROWS))
    scenario(name, async (f) => {
      await map(f);
      await before?.(f);
      const { effects, details = {} } = await review(f, change);
      expect(effects).toEqual(says);
      expect(effects.length).toBeLessThanOrEqual(6);
      // What opens to strangers has its name, however many there are.
      for (const line of effects)
        if (!line.startsWith("Anyone on the internet can open")) expect(line.length, line).toBeLessThan(260);
      // A number has all its names behind it, and no one else.
      for (const [, n] of [...effects, ...Object.values(details)].join("\n").matchAll(/Guest (\d+)/g))
        expect(people(Number(n)), `Guest ${n}`).toBe(true);
      for (const [at, text] of Object.entries(details)) {
        const counted = /^(\d+) people/.exec(effects[Number(at)]!)?.[1];
        if (counted) expect(new Set(text.match(/Guest \d+/g)).size).toBe(Number(counted));
      }
    });
});

/** A request of somebody whose changes wait for the owner. */
interface Asked {
  /** `undo`: what the owner did before, which the request takes back. */
  readonly call: readonly [op: string, input: object];
  readonly undo?: true;
  readonly says: readonly string[];
  readonly people?: (n: number) => boolean;
}
const plain = { wireId: null, ops: null, endsAt: null, asks: null, needsPasskey: false };
const group = { memberId: "all", kind: "set", name: "Everybody here" };
const REQUESTS: Readonly<Record<string, Asked>> = {
  "a share of a Room for a group": {
    call: ["wire.set", { ...plain, targetKind: "room", targetId: roomId(3), who: "all", level: "use" }],
    says: [
      '"Everybody here" gets use on the Room "Place 3" and all in it, without an end.',
      "This also covers what somebody puts there later.",
      'Later members of "Everybody here" get this access too.',
      '200 people gain use on the Room "Place 3" and all in it.',
      "Nobody approves what this share allows later. It is easier than the one that asks you.",
    ],
    people: all,
  },
  "a card goes where many can see it": {
    call: ["card.move", { cardId: cardId(3), toRoomId: roomId(0) }],
    says: ['Move "Thing 3" → "Place 0"', '199 people gain view on "Thing 3".'],
    // One of them has the card already.
    people: (n) => all(n) && n !== 3,
  },
  "a card goes where they cannot see it": {
    call: ["card.move", { cardId: cardId(0), toRoomId: roomId(3) }],
    says: ['Move "Thing 0" → "Place 3"', '199 people lose view on "Thing 0".'],
    people: (n) => all(n) && n !== 0,
  },
  "a card with one person goes away": {
    call: ["card.delete", { cardId: cardId(0) }],
    says: ['Delete "Thing 0" and its direct Wires.', '"Guest 0" loses control on "Thing 0".'],
    people: (n) => n === 0,
  },
  "a Room goes into another one": {
    call: ["room.move", { roomId: roomId(2), toParentRoomId: roomId(0) }],
    says: [
      'Move "Place 2" → "Place 0"',
      '170 people gain view on the Room "Place 2" and all in it.',
      '30 people go from use to view on the Room "Place 2" and all in it.',
      '"Guest 2" still has control on "Thing 2".',
      '"Guest 23" still has control on "Thing 23".',
      'Also affects "Thing 2", "Thing 23", "Thing 44" and 4 more',
    ],
    people: all,
  },
  "a Folder becomes a Room of its own": {
    call: ["room.turn_into_room", { roomId: roomId(2) }],
    says: [
      'Move "Place 2" → top level',
      '30 people lose use on the Room "Place 2" and all in it.',
      '"Guest 2" still has control on "Thing 2".',
      '"Guest 23" still has control on "Thing 23".',
      'Also affects "Thing 2", "Thing 23", "Thing 44" and 4 more',
    ],
    people: (n) => n < 30,
  },
  "a new card in a Room that many see": {
    call: ["card.create", { name: "Made", roomId: roomId(0), placeId: null, capabilities: {} }],
    says: [
      "owner gains control on Made.",
      "jo gains control on Made, with a passkey.",
      "sam gains control on Made, after a yes.",
      "200 people gain view on Made.",
    ],
    people: all,
  },
  "two people join": {
    call: ["member.set", { ...group, add: [personId(210), personId(211)] }],
    says: ['"Guest 210", "Guest 211" get: "Place 0" (view)'],
    people: (n) => n === 210 || n === 211,
  },
  "forty people leave": {
    call: ["member.set", { ...group, remove: Array.from({ length: 40 }, (_, i) => personId(i + 100)) }],
    says: ['40 people lose: "Place 0" (view)'],
    people: (n) => n >= 100 && n < 140,
  },
  "a group ends": {
    call: ["member.delete", { memberId: "all" }],
    says: ['200 people lose: "Place 0" (view)'],
    people: all,
  },
  "a share comes back": {
    call: ["wire.delete", { wireId: "all-0" }],
    undo: true,
    says: [
      '200 people gain view on the Room "Place 0" and all in it.',
      '"Everybody here" gets view on the Room "Place 0" and all in it, without an end.',
      "This also covers what somebody puts there later.",
      'Later members of "Everybody here" get this access too.',
    ],
    people: all,
  },
  "a group comes back": {
    call: ["member.delete", { memberId: "friends" }],
    undo: true,
    says: [
      '30 people gain use on the Room "Place 1" and all in it.',
      'Friends gets use on the Room "Place 1" and all in it, without an end.',
      "This also covers what somebody puts there later.",
      "Later members of Friends get this access too.",
      "Bring back Friends",
      "Add to Friends: 30 people",
    ],
    people: (n) => n < 30,
  },
};
const AT = /^owner made this change: /;
describe("the page of a request on that map", () => {
  for (const [name, { call, undo, says, people = () => false }] of Object.entries(REQUESTS))
    scenario(name, async (f) => {
      await map(f);
      putWire(f.sql, { ...owner, id: "sam-top", who: "sam", asks: "owner" } as never);
      const sam = await f.login("sam");
      const did = undo && (await (await f.admin.op(...call)).json<{ data: { changeId: string } }>()).data;
      const asks = did ? (["change.undo", { changeId: did.changeId }] as const) : call;
      const { askId } = await (await sam.op(...asks, undefined, "r")).json<{ askId: string }>();
      const view = (await f.admin.inbox(askId)).find(({ id }) => id === askId)!;
      const lines = view.decision!.lines.filter(({ text }) => !AT.test(text));
      expect(lines.filter(({ kind }) => kind !== "detail").map(({ text }) => text)).toEqual(says);
      const text = lines.map((each) => each.text).join("\n");
      for (const [, n] of text.matchAll(/Guest (\d+)/g)) expect(people(Number(n)), `Guest ${n}`).toBe(true);
      // Each number of people has as many names in the details.
      const named = lines.flatMap((each) =>
        each.kind === "detail" ? [new Set(each.text.match(/Guest \d+/g)).size] : [],
      );
      for (const line of says) {
        const counted = /(\d+) people/.exec(line)?.[1];
        if (counted) expect(named).toContain(Number(counted));
      }
    });
});
