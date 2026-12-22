import { runInDurableObject } from "cloudflare:test";
import { KERNEL_SETS } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  getWire,
  leafIdOf,
  membersOf,
  putCard,
  putMember,
  putRoom,
  putWire,
  recentChanges,
  type Wire,
} from "../src/v3/db/store.ts";
import { card, legacyCard } from "../src/v3/db/testkit.ts";
import { resolveContent } from "../src/v3/kernel/content.ts";
import type { AskView } from "../src/v3/kernel/asks.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";

/** `access/guest`: people whom sharing creates, the one change that does it, and how they leave. */

type Identity = { verifier: string; externalId: string };
const person = (name: string): Identity => ({ verifier: "person", externalId: `${name}@example.com` });
const ana = person("ana");
const bob = person("bob");
const dana = person("dana");
const agent: Identity = { verifier: "token", externalId: "agent.access" };
const HOUR = 60 * 60 * 1000;

const onCard = (targetId: string, fields: Partial<Wire>) => ({
  targetKind: "card" as const,
  targetId,
  ...fields,
});

/**
 * ana controls all of kitshn. bob controls only the card `menu`. The agent controls everything after ana answers. The
 * card `plans` is open to All people, and the group `crew` views the Room `office`, which holds `plans`.
 */
async function seed() {
  const name = crypto.randomUUID();
  await inDb(name, (sql) => {
    for (const id of ["office", "home"]) putRoom(sql, { id, parentRoomId: null, name: id });
    for (const [id, roomId] of [
      ["menu", "home"],
      ["recipes", "home"],
      ["plans", "office"],
    ] as const)
      putCard(
        sql,
        legacyCard({
          id,
          kind: "file",
          placeId: null,
          roomId,
          body: { hostname: `${id}.example.com`, name: `${id}.txt` },
        }),
      );
    for (const [id, who] of Object.entries({ ana, bob, agent }))
      putMember(sql, { id, kind: "leaf", ...who, body: { name: id } });
    putMember(sql, { id: "crew", kind: "set", body: { name: "Crew" } });
    addMemberEdge(sql, "crew", "bob");
    putWire(sql, wire("w-owner", {}));
    putWire(sql, wire("w-agent", { who: "agent", asks: "ana" }));
    putWire(sql, wire("w-bob", onCard("menu", { who: "bob" })));
    putWire(sql, wire("w-people", onCard("plans", { who: KERNEL_SETS.people.id, level: "view" })));
    putWire(sql, wire("w-crew", { targetId: "office", who: "crew", level: "view" }));
  });
  return name;
}

const request = (object: string, who: Identity, path: string, body?: unknown) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
interface Answer {
  ok: boolean;
  data: Record<string, unknown> & { changeId: string };
  askId?: string;
  error?: { code: string; message: string };
}
const op = async (object: string, who: Identity, name: string, input: unknown) =>
  (await (await request(object, who, `/op/${name}`, input)).json()) as Answer;
/** The answer of an op that must work. */
async function done(object: string, who: Identity, name: string, input: unknown) {
  const answer = await op(object, who, name, input);
  expect(answer).toMatchObject({ ok: true });
  return answer.data;
}

const address = (name: string) => ({
  create: { verifier: "person", externalId: name.includes("@") ? name : `${name}@example.com` },
});
const share = (cardId: string, who: readonly unknown[], fields: Record<string, unknown> = {}) => ({
  targetKind: "card",
  targetId: cardId,
  who,
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});
const approve = (object: string, who: Identity, askId: string | undefined) =>
  op(object, who, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });
const viewAsk = async (object: string, who: Identity, askId: string | undefined) =>
  (await (await request(object, who, `/api/asks/${askId}`)).json()) as AskView;

const idOf = (object: string, name: string) =>
  inDb(object, (sql) => leafIdOf(sql, "person", `${name}@example.com`));
const inPeople = (object: string, id: string | null) =>
  inDb(object, (sql) => membersOf(sql, KERNEL_SETS.people.id).includes(id ?? ""));
const contentLogin = ({ externalId }: Identity) => ({
  email: externalId,
  passkey: false,
  token: "token",
  issuedAt: Math.floor(Date.now() / 1000),
  expiresAt: Math.floor((Date.now() + HOUR) / 1000),
});
/** What a signed-in person gets at the address of a card: the page, or no access. */
const opens = (object: string, who: Identity, cardId: string) =>
  inDb(
    object,
    (sql) =>
      resolveContent(
        sql,
        { kind: "host", hostname: `${cardId}.example.com`, pathname: `/${cardId}.txt` },
        { login: contentLogin(who), now: Date.now() },
      ).kind,
  );
const cardsOf = async (object: string, who: Identity) => {
  const state = (await (await request(object, who, "/api/state")).json()) as {
    cards: { id: string }[];
  };
  return state.cards.map((card) => card.id);
};
const wireOf = (data: Record<string, unknown>, index = 0) =>
  (data["wires"] as { wireId: string; memberId: string }[])[index]!;

describe("sharing with an address that nobody has", () => {
  it("creates the guest and the Wire in one change, with an invitation, and Undo takes both back", async () => {
    const object = await seed();
    const endsAt = Date.parse("2099-12-25T22:59:00Z");
    const data = await done(object, ana, "wire.share", {
      ...share("menu", [address("Dana"), address("eli"), { memberId: "bob" }]),
      endsAt,
      timeZone: "Europe/Amsterdam",
    });
    expect(data).toMatchObject({
      link: "https://menu.example.com/",
      endsAt,
      timeZone: "Europe/Amsterdam",
      wires: [
        {
          address: "dana@example.com",
          created: true,
          invitation: expect.stringMatching(
            /https:\/\/menu\.example\.com\/\nSign in with dana@example\.com\. You can open it until Friday 25 December 2099, 23:59 \(Europe\/Amsterdam\)\.$/,
          ),
        },
        { address: "eli@example.com", created: true },
        { address: "bob@example.com", memberId: "bob", created: false },
      ],
    });
    expect(await inDb(object, (sql) => getWire(sql, wireOf(data).wireId))).toMatchObject({
      who: await idOf(object, "dana"),
      level: "view",
      endsAt,
    });
    expect(await cardsOf(object, dana)).toEqual(["menu"]);

    await done(object, ana, "change.undo", { changeId: data.changeId });
    expect(await idOf(object, "dana")).toBeNull();
    expect(await idOf(object, "eli")).toBeNull();
    expect(await idOf(object, "bob")).toBe("bob");
    expect(await inDb(object, (sql) => getWire(sql, wireOf(data).wireId))).toBeNull();
  });

  it("gives a guest nothing through All people, and a full Member still gets it", async () => {
    const object = await seed();
    await done(object, ana, "wire.share", share("menu", [address("dana")]));
    const guest = await idOf(object, "dana");
    expect(await inPeople(object, guest)).toBe(false);
    expect(await cardsOf(object, dana)).toEqual(["menu"]);
    expect(await cardsOf(object, bob)).toContain("plans");

    // A later change of what All people open, or of the guest itself, changes nothing.
    await done(object, ana, "wire.set", {
      ...wire("", onCard("recipes", { who: KERNEL_SETS.people.id, level: "view" })),
      wireId: null,
    });
    await done(object, ana, "member.set", {
      memberId: guest,
      kind: "leaf",
      name: "Dana",
      verifier: "person",
      externalId: "dana@example.com",
    });
    expect(await inPeople(object, guest)).toBe(false);
    expect(await cardsOf(object, dana)).toEqual(["menu"]);
    expect(await cardsOf(object, bob)).toContain("recipes");
  });

  it("puts a guest in no group or account, and asks no guest for approval", async () => {
    const object = await seed();
    await done(object, ana, "wire.share", share("menu", [address("dana")]));
    const guest = (await idOf(object, "dana"))!;
    const refused = { ok: false, error: { code: "invalid", message: expect.stringContaining("is a guest") } };
    for (const input of [
      { memberId: "crew", kind: "set", name: "Crew", memberIds: ["bob", guest] },
      { memberId: null, kind: "identity", name: "Dana", leafIds: [guest] },
    ])
      expect(await op(object, ana, "member.set", input)).toMatchObject(refused);
    expect(
      await op(object, ana, "wire.set", {
        ...wire("", onCard("menu", { who: "bob", asks: guest })),
        wireId: null,
      }),
    ).toMatchObject(refused);
    expect(
      await op(object, ana, "wire.share", share("menu", [{ memberId: "bob" }], { asks: guest })),
    ).toMatchObject(refused);
    await inDb(object, (sql) => {
      expect(() => addMemberEdge(sql, "crew", guest)).toThrow("a guest joins no set or identity");
    });
  });

  it("refuses an address that reads like another one, a repeated one and one that is no address", async () => {
    const object = await seed();
    for (const bad of ["dana\u200b@example.com", "da\u202ena@example.com", "dana"])
      expect(
        await op(
          object,
          ana,
          "wire.share",
          share("menu", [{ create: { verifier: "person", externalId: bad } }]),
        ),
      ).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(
      await op(object, ana, "wire.share", share("menu", [address("dana"), address("DANA")])),
    ).toMatchObject({ ok: false, error: { message: expect.stringContaining("twice") } });
  });
});

describe("who approves a share", () => {
  it("asks the owner once for an agent, who then shares and the person opens the card", async () => {
    const object = await seed();
    const endsAt = Date.now() + 48 * HOUR;
    const input = { ...share("menu", [address("dana")]), endsAt, timeZone: "Asia/Tokyo" };
    const asked = await op(object, agent, "wire.share", input);
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(await idOf(object, "dana")).toBeNull();
    const view = await viewAsk(object, ana, asked.askId);
    expect(view).toMatchObject({
      callerName: "agent",
      oneUse: true,
      share: {
        endsAt,
        level: "view",
        timeZone: "Asia/Tokyo",
        people: [{ address: "dana@example.com", name: null, state: "new-guest" }],
      },
    });
    expect(view.text).toContain("dana@example.com");
    expect(view.text).toContain("(Asia/Tokyo)");
    expect(await approve(object, ana, asked.askId)).toMatchObject({ ok: true });
    const data = await done(object, agent, "wire.share", input);
    expect(wireOf(data)).toMatchObject({ address: "dana@example.com", created: true });
    expect(await cardsOf(object, dana)).toEqual(["menu"]);
    expect(await opens(object, dana, "menu")).toBe("objects");
    expect(await opens(object, dana, "plans")).toBe("private");
    expect(await opens(object, bob, "plans")).toBe("objects");
    // The approval ran once.
    expect(await op(object, agent, "wire.share", input)).toMatchObject({
      ok: false,
      askId: expect.any(String),
    });
  });

  it("lets who controls only the card share it with a Member, and asks the owner for a new person", async () => {
    const object = await seed();
    await done(object, ana, "member.set", {
      memberId: null,
      kind: "leaf",
      name: "Eli",
      verifier: "person",
      externalId: "eli@example.com",
    });
    await done(object, bob, "wire.share", share("menu", [{ memberId: "ana" }]));
    const input = share("menu", [address("dana")]);
    const asked = await op(object, bob, "wire.share", input);
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(await idOf(object, "dana")).toBeNull();
    expect(await viewAsk(object, ana, asked.askId)).toMatchObject({ approver: "ana", callerName: "bob" });
    expect(await approve(object, bob, asked.askId)).toMatchObject({ ok: false });
    expect(await approve(object, ana, asked.askId)).toMatchObject({ ok: true });
    await done(object, bob, "wire.share", input);
    expect(await cardsOf(object, dana)).toEqual(["menu"]);

    // An address that somebody holds asks too, and the caller does not read why.
    const known = await op(object, bob, "wire.share", share("menu", [address("eli")]));
    expect(known).toMatchObject({ ok: false, askId: expect.any(String) });
    expect((await viewAsk(object, bob, known.askId)).share).toMatchObject({ people: null });
    expect((await viewAsk(object, ana, known.askId)).share?.people).toMatchObject([
      { address: "eli@example.com", name: "Eli", state: "member", notes: [] },
    ]);
    // Without control of the card there is nothing to ask for.
    expect(await op(object, bob, "wire.share", share("recipes", [address("dana")]))).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
  });

  it("goes past an approver of the card who may not create people", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, {
        id: "bot",
        kind: "leaf",
        verifier: "token",
        externalId: "bot",
        body: { name: "bot" },
      });
      putWire(sql, wire("w-bot", onCard("menu", { who: "bot", asks: "bob" })));
    });
    const bot = { verifier: "token", externalId: "bot" };
    const asked = await op(object, bot, "wire.share", share("menu", [address("dana")]));
    expect(await viewAsk(object, ana, asked.askId)).toMatchObject({ approver: "ana" });
    // A share with a Member needs no new person, so the approver of the card answers it.
    const plain = await op(object, bot, "wire.share", share("menu", [{ memberId: "ana" }]));
    expect(await viewAsk(object, bob, plain.askId)).toMatchObject({ approver: "bob" });
  });

  it("warns the approver about a look-alike and a new domain, and drops an approval that no longer fits", async () => {
    const object = await seed();
    await done(object, ana, "member.set", {
      memberId: null,
      kind: "leaf",
      name: "Dana",
      verifier: "person",
      externalId: "dana@example.com",
    });
    const asked = await op(object, agent, "wire.share", share("menu", [address("dana@examp1e.com")]));
    const view = await viewAsk(object, ana, asked.askId);
    expect(view.share?.people?.[0]?.notes).toEqual([
      { kind: "lookalike", address: "dana@example.com" },
      { kind: "new-domain", domain: "examp1e.com" },
    ]);
    expect(view.effects.join("\n")).toContain("dana@example.com already exists, this is dana@examp1e.com.");

    // The address gets a Member while the Ask waits: the approver saw a new guest, so they must look again.
    const input = share("menu", [address("eli")]);
    const waiting = await op(object, agent, "wire.share", input);
    await done(object, ana, "member.set", {
      memberId: null,
      kind: "leaf",
      name: "Eli",
      verifier: "person",
      externalId: "eli@example.com",
    });
    expect(await approve(object, ana, waiting.askId)).toMatchObject({ ok: false });
  });

  it("caps the share at what a caller without an approval holds", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob", onCard("menu", { who: "bob", endsAt: Date.now() + HOUR }))),
    );
    expect(await op(object, bob, "wire.share", share("menu", [{ memberId: "ana" }]))).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining("more than you hold") },
    });
  });
});

describe("a guest leaves with the last share", () => {
  const twoShares = async () => {
    const object = await seed();
    const first = await done(object, ana, "wire.share", share("menu", [address("dana")]));
    const second = await done(
      object,
      ana,
      "wire.share",
      share("recipes", [{ memberId: wireOf(first).memberId }]),
    );
    return { object, first, second, guest: wireOf(first).memberId };
  };

  it("keeps the guest while another share holds, and Undo of the removal brings guest and Wire back", async () => {
    const { object, first, second, guest } = await twoShares();
    await done(object, ana, "wire.delete", { wireId: wireOf(first).wireId });
    expect(await idOf(object, "dana")).toBe(guest);
    const last = await done(object, ana, "wire.delete", { wireId: wireOf(second).wireId });
    expect(await idOf(object, "dana")).toBeNull();
    await done(object, ana, "change.undo", { changeId: last.changeId });
    expect(await idOf(object, "dana")).toBe(guest);
    expect(await inPeople(object, guest)).toBe(false);
    expect(await cardsOf(object, dana)).toEqual(["recipes"]);
  });

  it("undoes only its own Wire when the guest has another share", async () => {
    const { object, first, guest } = await twoShares();
    await done(object, ana, "change.undo", { changeId: first.changeId });
    expect(await idOf(object, "dana")).toBe(guest);
    expect(await cardsOf(object, dana)).toEqual(["recipes"]);
  });

  const endings: Record<string, (object: string, wireId: string) => Promise<unknown>> = {
    "the Card goes": (object) => done(object, ana, "card.delete", { cardId: "menu" }),
    "the Card moves to Private": (object) =>
      done(object, ana, "card.move", { cardId: "menu", toRoomId: "private" }),
    "the Wire goes to somebody else": (object, wireId) =>
      done(object, ana, "wire.set", { ...wire("", onCard("menu", { who: "bob" })), wireId }),
    "time runs out": (object, wireId) =>
      runInDurableObject(stub(object), async (instance, state) => {
        state.storage.sql.exec("UPDATE wires SET ends_at=? WHERE id=?", Date.now() - 1, wireId);
        await instance.alarm();
      }),
  };
  for (const [name, end] of Object.entries(endings))
    it(`leaves when ${name}`, async () => {
      const object = await seed();
      const data = await done(object, ana, "wire.share", share("menu", [address("dana")]));
      await end(object, wireOf(data).wireId);
      expect(await idOf(object, "dana")).toBeNull();
      expect(await idOf(object, "bob")).toBe("bob");
    });

  it("leaves when the preview that was shared goes", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("menu-pr-7", {
          roomId: "home",
          links: [{ relation: "preview_of", toCardId: "menu", config: {} }],
        }),
      ),
    );
    await done(object, ana, "wire.share", share("menu-pr-7", [address("dana")]));
    expect(await idOf(object, "dana")).not.toBeNull();
    await done(object, ana, "deploy.preview_remove", { cardId: "menu", pr: 7 });
    expect(await idOf(object, "dana")).toBeNull();
  });

  it("leaves when the Room of the share goes", async () => {
    const object = await seed();
    await done(object, ana, "room.create", { name: "Party", parentRoomId: null });
    const room = await inDb(object, (sql) =>
      String(sql.exec<{ id: string }>("SELECT id FROM rooms WHERE name='Party'").one().id),
    );
    await done(object, ana, "wire.share", {
      ...share("menu", [address("dana")]),
      targetKind: "room",
      targetId: room,
    });
    expect(await idOf(object, "dana")).not.toBeNull();
    await done(object, ana, "room.delete", { roomId: room });
    expect(await idOf(object, "dana")).toBeNull();
  });

  it("stays after its shares end once it is a full Member, also when the first share is undone", async () => {
    const { object, first, second, guest } = await twoShares();
    const promoted = await done(object, ana, "member.set", {
      memberId: guest,
      kind: "leaf",
      name: "Dana",
      verifier: "person",
      externalId: "dana@example.com",
      guest: false,
    });
    expect(await inPeople(object, guest)).toBe(true);
    expect(await cardsOf(object, dana)).toContain("plans");
    await done(object, ana, "change.undo", { changeId: first.changeId });
    await done(object, ana, "wire.delete", { wireId: wireOf(second).wireId });
    expect(await idOf(object, "dana")).toBe(guest);

    // Undo makes them a guest again, who has no share and so leaves.
    await done(object, ana, "change.undo", { changeId: promoted.changeId });
    expect(await idOf(object, "dana")).toBeNull();
  });

  it("does not make a guest again of somebody who joined a group since", async () => {
    const { object, guest } = await twoShares();
    const promoted = await done(object, ana, "member.set", {
      memberId: guest,
      kind: "leaf",
      name: "Dana",
      verifier: "person",
      externalId: "dana@example.com",
      guest: false,
    });
    await done(object, ana, "member.set", {
      memberId: "crew",
      kind: "set",
      name: "Crew",
      memberIds: ["bob", guest],
    });
    expect(await op(object, ana, "change.undo", { changeId: promoted.changeId })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("in the group Crew") },
    });
  });

  it("lets a guest who controls a card end their own share", async () => {
    const object = await seed();
    const data = await done(
      object,
      ana,
      "wire.share",
      share("menu", [address("dana")], { level: "control" }),
    );
    await done(object, dana, "wire.delete", { wireId: wireOf(data).wireId });
    expect(await idOf(object, "dana")).toBeNull();
    expect(await inDb(object, (sql) => recentChanges(sql, 1)[0]?.member)).toBe(wireOf(data).memberId);
  });
});
