import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import type { CardId, MemberId } from "@kitshn/core";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { pageAsk } from "../src/v3/kernel/page.ts";
import { shownGraph } from "../src/v3/kernel/shown-members.ts";
import { KERNEL_SETS, KITSHN_ROOM_ID, MEMBER_HEADER } from "@kitshn/core";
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
import { card } from "../src/v3/db/testkit.ts";
import { resolveContent } from "../src/v3/kernel/content.ts";
import { guestId } from "../src/v3/kernel/suggest.ts";
import type { AskView } from "../src/v3/kernel/asks.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";

/** `access/guest`: people whom sharing creates, the one change that does it, and how they leave. */

type Identity = { verifier: string; externalId: string; passkeyApp?: boolean };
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
        card(id, {
          roomId,

          name: `${id}.txt`,
          capabilities: { workload: { driver: "site", file: `${id}.txt`, hostname: `${id}.example.com` } },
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
        [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }),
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
  (await (
    await request(object, who, `/op/${who.passkeyApp ? "passkey/" : ""}${name}`, input)
  ).json()) as Answer;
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
/** A request from before an approved share took effect by itself: its caller sends the call again. */
const fromBefore = (object: string, askId: string | undefined) =>
  inDb(object, (sql) => {
    sql.exec("UPDATE asks SET spec=json_remove(spec,'$.applies') WHERE id=?", askId!);
  });
const readAsk = async (object: string, who: Identity, askId: string | undefined) =>
  (await op(object, who, "ask.read", { askId })).data;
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

it("says with a mark of its own that kitshn has nobody for this login, and only then", async () => {
  const object = await seed();
  const dana = { verifier: "person", externalId: "dana@example.com" };
  const reads = async (who: Identity) =>
    Promise.all(
      ["/api/state", "/api/asks/pending"].map(async (path) => {
        const answer = await request(object, who, path);
        return [answer.status, answer.headers.get(MEMBER_HEADER)];
      }),
    );
  const open = [
    [200, null],
    [200, null],
  ];
  const unknown = [
    [403, "none"],
    [403, "none"],
  ];
  expect(await reads(dana)).toEqual(unknown);
  const { wireId } = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")])));
  expect(await reads(dana)).toEqual(open);
  // Their last share ends.
  await done(object, ana, "wire.delete", { wireId });
  expect(await reads(dana)).toEqual(unknown);
  // A new share, and then somebody deletes the Member.
  await done(object, ana, "wire.share", share("menu", [address("dana")]));
  expect(await reads(dana)).toEqual(open);
  await done(object, ana, "member.delete", { memberId: await idOf(object, "dana") });
  expect(await reads(dana)).toEqual(unknown);
  // Another refusal of the same read has no mark: the map is not for agents.
  const refused = await request(object, agent, "/api/state");
  expect([refused.status, refused.headers.get(MEMBER_HEADER)]).toEqual([403, null]);
});

describe("who reads an email address (state/addresses)", () => {
  const post = async (object: string, who: Identity, path: string) =>
    (await (await request(object, who, path)).text()) as string;
  /** Everything that a Member reads about others: the map, `state.read`, the access of a card, Jobs, History. */
  const reads = async (object: string, who: Identity) =>
    [
      ...(who.verifier === "person" ? [await post(object, who, "/api/state")] : []),
      await post(object, who, "/api/history"),
      await post(object, who, "/api/notifications"),
      await post(object, who, "/api/asks/mine"),
      JSON.stringify(await op(object, who, "state.read", {})),
      JSON.stringify(await op(object, who, "state.access", { _passive: true, cardId: "menu" })),
      JSON.stringify(await op(object, who, "diagnostics.read", { cardId: "menu" })),
    ].join("\n");

  it("shows it to that person and to whoever manages all Members, also inside a name", async () => {
    const object = await seed();
    // A guest is named by the address. Bob controls the card, so he sees that somebody has it.
    const guest = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")])));
    const own = await reads(object, dana);
    expect(own).toContain("dana@example.com");
    expect(own).not.toMatch(/\b(ana|bob)@example\.com/);
    const bobs = await reads(object, bob);
    expect(bobs).toContain(guest.memberId);
    expect(bobs).toContain('"name":"dana"');
    expect(bobs).toContain("bob@example.com");
    expect(bobs).not.toContain("dana@example.com");
    expect(await reads(object, ana)).toContain("dana@example.com");
    // The agent only asks for the whole map. It never manages Members by itself.
    expect(await reads(object, agent)).not.toMatch(/@example\.com/);
  });

  it("answers a share with an address only to who typed it or manages Members", async () => {
    const object = await seed();
    const { memberId } = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")])));
    const byId = { ...share("menu", [{ memberId }]), endsAt: Date.now() + HOUR };
    expect(await done(object, bob, "wire.share", byId)).toMatchObject({
      wires: [{ memberId, address: null, invitation: null }],
    });
    expect(await done(object, ana, "wire.share", { ...byId, endsAt: byId.endsAt + 1 })).toMatchObject({
      wires: [{ address: "dana@example.com", invitation: expect.stringContaining("dana@example.com") }],
    });
    // Bob types an address that a Member holds. It asks as for a new person, so it confirms nothing.
    const typed = share("menu", [address("dana")], { level: "use" });
    const unknown = share("menu", [address("nobody")], { level: "use" });
    for (const input of [typed, unknown])
      expect(await op(object, bob, "wire.share", input)).toEqual({ ok: false, askId: expect.any(String) });
  });

  it("names the people of a request without their address, except to who manages Members", async () => {
    const object = await seed();
    const { memberId } = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")])));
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
    const { askId } = await op(object, bot, "wire.share", share("menu", [{ memberId }], { level: "use" }));
    const page = JSON.stringify(await viewAsk(object, bob, askId));
    expect(page).toContain("dana can use menu.txt");
    expect(page).not.toContain("dana@example.com");
    // The text is for Bob, and he can still answer it: what it is bound to did not change.
    expect(await approve(object, bob, askId)).toMatchObject({ ok: true });
    expect(await readAsk(object, bot, askId)).toMatchObject({ nextAction: { kind: "done" } });
  });

  it("keeps a request open whose approver reads no addresses", async () => {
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
    const tag = { cardId: "menu", tags: ["archived"] };
    const { askId } = await op(object, bot, "card.set_tags", tag);
    expect(await viewAsk(object, bob, askId)).toMatchObject({ state: "pending", changed: false });
    expect(await approve(object, bob, askId)).toMatchObject({ ok: true });
    expect(await op(object, bot, "card.set_tags", tag)).toMatchObject({ ok: true });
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
    expect(await readAsk(object, agent, asked.askId)).toMatchObject({
      state: "pending",
      nextAction: { kind: "wait", onApproval: "takesEffect" },
    });
    expect(await approve(object, ana, asked.askId)).toMatchObject({ ok: true });
    // The approval did it. The agent has not said a word since it asked.
    expect(await cardsOf(object, dana)).toEqual(["menu"]);
    const receipt = await readAsk(object, agent, asked.askId);
    expect(receipt).toMatchObject({ state: "approved", used: true, nextAction: { kind: "done" } });
    const data = await done(object, agent, "wire.share", input);
    expect(data).toMatchObject({ changeId: receipt.changeId });
    expect(wireOf(data)).toMatchObject({ address: "dana@example.com", created: true });
    expect(
      await inDb(object, (sql) => sql.exec("SELECT member FROM changes WHERE id=?", receipt.changeId).one()),
    ).toEqual({ member: "agent" });
    expect(await opens(object, dana, "menu")).toBe("objects");
    expect(await opens(object, dana, "plans")).toBe("private");
    expect(await opens(object, bob, "plans")).toBe("objects");
    // The approval ran once.
    await done(object, ana, "wire.delete", { wireId: wireOf(data).wireId });
    expect(await op(object, agent, "wire.share", input)).toMatchObject({
      ok: false,
      askId: expect.any(String),
    });
  });

  it("keeps a request from before the update working: its caller sends the call again", async () => {
    const object = await seed();
    const input = share("menu", [address("dana")]);
    const { askId } = await op(object, agent, "wire.share", input);
    await fromBefore(object, askId);
    expect(await approve(object, ana, askId)).toMatchObject({ ok: true });
    expect(await idOf(object, "dana")).toBeNull();
    expect(await readAsk(object, agent, askId)).toMatchObject({
      used: false,
      nextAction: { kind: "retryExact" },
    });
    expect(wireOf(await done(object, agent, "wire.share", input))).toMatchObject({ created: true });
    expect(await cardsOf(object, dana)).toEqual(["menu"]);
  });

  it("checks both sides when the answer comes, and a denied or refused share makes nothing", async () => {
    const object = await seed();
    const input = share("menu", [address("dana")]);
    const denied = await op(object, agent, "wire.share", input);
    await done(object, ana, "ask.answer", { askId: denied.askId, answer: "deny" });
    expect(await readAsk(object, agent, denied.askId)).toMatchObject({
      state: "denied",
      nextAction: { kind: "stop", reason: "denied" },
    });
    // The agent loses its Wire while the request waits, so nobody can say yes any more.
    const waiting = await op(object, agent, "wire.share", input);
    await done(object, ana, "wire.delete", { wireId: "w-agent" });
    expect(await approve(object, ana, waiting.askId)).toMatchObject({ ok: false });
    expect(await idOf(object, "dana")).toBeNull();
    expect(await readAsk(object, agent, waiting.askId)).toMatchObject({ state: "expired" });
  });

  it("writes the share and the answer together: a share that cannot be written leaves the request open", async () => {
    const object = await seed();
    const input = share("menu", [address("dana")]);
    const { askId } = await op(object, agent, "wire.share", input);
    await inDb(object, (sql) => {
      sql.exec("CREATE TRIGGER stop BEFORE INSERT ON wires BEGIN SELECT RAISE(ABORT,'stop'); END");
    });
    expect(await approve(object, ana, askId)).toMatchObject({ ok: false });
    expect(await readAsk(object, agent, askId)).toMatchObject({ state: "pending" });
    expect(await idOf(object, "dana")).toBeNull();
    await inDb(object, (sql) => {
      sql.exec("DROP TRIGGER stop");
    });
    expect(await approve(object, ana, askId)).toMatchObject({ ok: true });
    expect(await cardsOf(object, dana)).toEqual(["menu"]);
    // A second tap, or a second approver, decides nothing.
    expect(await approve(object, ana, askId)).toMatchObject({ ok: false });
  });

  it("takes the access back from the approval, and says so to the caller", async () => {
    const object = await seed();
    const { askId } = await op(object, agent, "wire.share", share("menu", [address("dana")]));
    await approve(object, ana, askId);
    await done(object, ana, "ask.answer", { askId, answer: "revoke" });
    // The guest leaves with the last share.
    expect(await idOf(object, "dana")).toBeNull();
    expect(await readAsk(object, agent, askId)).toMatchObject({
      nextAction: { kind: "stop", reason: "withdrawn" },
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

  it("lets a guest approve nothing but a request of their own", async () => {
    const object = await seed();
    const guestOf = async (name: string, target: object) => {
      const data = await done(object, ana, "wire.share", {
        ...share("menu", [address(name)], { level: "control" }),
        ...target,
      });
      return wireOf(data).memberId;
    };
    // A guest who controls the whole map comes first among its holders, and is still no approver.
    const boss = await guestOf("dana", { targetKind: "room", targetId: KITSHN_ROOM_ID });
    await guestOf("eli", {});
    const first = await op(object, bob, "wire.share", share("menu", [address("finn")]));
    expect(await viewAsk(object, ana, first.askId)).toMatchObject({ approver: "ana" });
    expect(await approve(object, dana, first.askId)).toMatchObject({ ok: false });

    // Everyone may answer the agent's request on the menu, if they control the menu.
    await inDb(object, (sql) => {
      sql.exec("DELETE FROM wires WHERE id='w-agent'");
      putWire(sql, wire("w-ask-all", onCard("menu", { who: "agent", asks: "everyone" })));
    });
    const open = await op(object, agent, "card.set_tags", { cardId: "menu", tags: ["archived"] });
    expect(open).toMatchObject({ askId: expect.any(String) });
    const eli = person("eli");
    for (const guest of [eli, dana]) {
      expect(await approve(object, guest, open.askId)).toMatchObject({ ok: false });
      expect(await op(object, guest, "ask.answer", { askId: open.askId, answer: "deny" })).toMatchObject({
        ok: false,
      });
    }
    expect(await approve(object, bob, open.askId)).toMatchObject({ ok: true });

    // The guest holds the whole map for good, and the real owner still cannot lose it.
    expect(await inDb(object, (sql) => leafIdOf(sql, "person", "dana@example.com"))).toBe(boss);
    expect(await op(object, ana, "wire.delete", { wireId: "w-owner" })).toMatchObject({
      ok: false,
      error: { code: "k105" },
    });
  });

  it("asks only somebody who can say yes to exactly this share", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, { id: "ops", kind: "leaf", ...person("ops"), body: { name: "ops" } });
      // Sorts before ana's Wire, runs every op, and holds no full level to pass on.
      putWire(sql, wire("a-ops", { who: "ops", ops: ["*"] }));
      putWire(sql, wire("w-ops-asks", { who: "agent", asks: "ops" }));
      sql.exec("DELETE FROM wires WHERE id='w-agent'");
    });
    const asked = await op(object, bob, "wire.share", share("menu", [address("dana")]));
    expect(await viewAsk(object, ana, asked.askId)).toMatchObject({ approver: "ana" });
    expect(await approve(object, ana, asked.askId)).toMatchObject({ ok: true });
    // The same for a share with somebody who is here, past the approver that the agent's own Wire names.
    const plain = await op(object, agent, "wire.share", share("menu", [{ memberId: "bob" }]));
    expect(await viewAsk(object, ana, plain.askId)).toMatchObject({ approver: "ana" });
    const narrow = share("menu", [{ memberId: "bob" }], { ops: ["card.set_tags"] });
    const small = await op(object, agent, "wire.share", narrow);
    expect(await viewAsk(object, person("ops"), small.askId)).toMatchObject({ approver: "ops" });
  });

  it("offers a passkey to who controls the card only with one", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob", onCard("menu", { who: "bob", needsPasskey: true }))),
    );
    const input = share("menu", [address("dana")]);
    expect(await op(object, bob, "wire.share", input)).toMatchObject({
      ok: false,
      error: { code: "passkey" },
    });
    const asked = await op(object, { ...bob, passkeyApp: true }, "wire.share", input);
    expect(await viewAsk(object, ana, asked.askId)).toMatchObject({ approver: "ana" });
    // A passkey helps nobody who holds nothing on the card.
    expect(await op(object, bob, "wire.share", share("recipes", [address("dana")]))).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
  });

  it("tells a caller with no access nothing about a hidden guest", async () => {
    const object = await seed();
    const guest = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")]))).memberId;
    await inDb(object, (sql) =>
      putMember(sql, { id: "eve", kind: "leaf", ...person("eve"), body: { name: "eve" } }),
    );
    const eve = person("eve");
    const input = (asks: string) => ({ ...wire("", onCard("menu", { who: "eve", asks })), wireId: null });
    const answers = async (id: string) =>
      JSON.stringify([
        await op(object, eve, "wire.set", input(id)),
        await op(object, eve, "wire.share", share("menu", [{ memberId: "eve" }], { asks: id })),
        await op(object, eve, "wire.share", share("menu", [{ memberId: id }])),
      ]);
    expect(await answers(guest)).toBe(await answers("bob"));
    // Who may share the card learns that this approver cannot be, and still not who it is.
    await inDb(object, (sql) =>
      putMember(sql, { id: "eli", kind: "leaf", ...person("eli"), body: { name: "eli", guest: true } }),
    );
    const { error } = await op(object, bob, "wire.set", { ...input("eli"), who: "ana" });
    expect(error).toMatchObject({ code: "invalid", message: expect.stringContaining("is a guest") });
    expect(error?.message).not.toContain("eli");

    // Nor does the answer to somebody else's request.
    const asked = await op(object, bob, "wire.share", share("menu", [address("finn")]));
    const before = await approve(object, eve, asked.askId);
    await done(object, ana, "member.set", {
      memberId: null,
      kind: "leaf",
      name: "Finn",
      verifier: "person",
      externalId: "finn@example.com",
    });
    expect(await approve(object, eve, asked.askId)).toEqual(before);
  });

  it("caps the share at what a caller without an approval holds", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob", onCard("menu", { who: "bob", endsAt: Date.now() + HOUR }))),
    );
    expect(await op(object, bob, "wire.share", share("menu", [{ memberId: "ana" }]))).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining("more access than you have") },
    });
  });
});

describe("the same share again", () => {
  const history = (object: string) => inDb(object, (sql) => recentChanges(sql, 100).length);

  it("writes nothing and names the Wire that exists", async () => {
    const object = await seed();
    const endsAt = Date.now() + HOUR;
    const input = share("menu", [address("dana")], { endsAt });
    const first = await done(object, ana, "wire.share", input);
    const count = await history(object);
    const again = await done(object, ana, "wire.share", share("menu", [address("DANA")], { endsAt }));
    expect(again).toMatchObject({
      changeId: "0",
      wires: [{ ...wireOf(first), created: false, existing: true }],
    });
    expect(await history(object)).toBe(count);

    // Only the new person is written, so Undo takes only them back.
    const both = await done(
      object,
      ana,
      "wire.share",
      share("menu", [address("dana"), address("eli")], { endsAt }),
    );
    expect(both["wires"]).toMatchObject([
      { wireId: wireOf(first).wireId, existing: true },
      { created: true, existing: false },
    ]);
    await done(object, ana, "change.undo", { changeId: both.changeId });
    expect(await idOf(object, "eli")).toBeNull();
    expect(await cardsOf(object, dana)).toEqual(["menu"]);

    // Another level, end or condition is another share.
    for (const fields of [{ level: "use", endsAt }, { endsAt: null }, { endsAt, needsPasskey: true }])
      expect(
        wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")], fields))),
      ).toMatchObject({ existing: false });
  });

  it("asks nobody again after an approval, and makes one Ask of two spellings", async () => {
    const object = await seed();
    const asked = await op(object, agent, "wire.share", share("menu", [address("Dana")]));
    const input = share("menu", [address("dana")]);
    expect((await op(object, agent, "wire.share", input)).askId).toBe(asked.askId);
    expect(await approve(object, ana, asked.askId)).toMatchObject({ ok: true });
    // The answer of the change that the approval made, as often as the agent asks.
    const data = await done(object, agent, "wire.share", input);
    expect(await done(object, agent, "wire.share", input)).toEqual(data);
    expect(wireOf(data)).toMatchObject({ created: true, existing: false });
    await done(object, ana, "wire.share", input);
    expect(await done(object, ana, "wire.share", input)).toMatchObject({
      changeId: "0",
      wires: [{ wireId: wireOf(data).wireId, existing: true }],
    });

    // The agent does not see who else can open a card, so an equal share by somebody else asks as before.
    await done(object, ana, "wire.share", share("recipes", [address("dana")]));
    expect(await op(object, agent, "wire.share", share("recipes", [address("dana")]))).toMatchObject({
      ok: false,
      askId: expect.any(String),
    });
  });

  it("gives one person one Wire, by address and by Member", async () => {
    const object = await seed();
    const data = await done(
      object,
      ana,
      "wire.share",
      share("menu", [{ memberId: "bob" }, address("bob")], { level: "view" }),
    );
    expect(wireOf(data, 1)).toMatchObject({ wireId: wireOf(data).wireId, existing: true });
  });
});

describe("sharing with a machine", () => {
  /** Three machines, each with its own Member, and an agent on the first. bob sees two of the cards and no Member. */
  async function machines() {
    const object = await seed();
    await inDb(object, (sql) => {
      for (const [id, name] of [
        ["box-1", "Attic"],
        ["box-2", "Cellar"],
        ["box-3", "Hidden"],
      ] as const) {
        putCard(sql, card(id, { roomId: "office", name, capabilities: { place: { machine: {} } } }));
        putMember(sql, { id: `leaf-${id}`, kind: "leaf", verifier: "place", externalId: id, body: { name } });
      }
      putMember(sql, {
        id: "agent-on-1",
        kind: "leaf",
        verifier: "place",
        externalId: "box-1/t3:thread-1",
        body: { name: "agent on Attic", parentPlaceId: "box-1" },
      });
      // Without the Room that shows him all three.
      putWire(sql, wire("w-crew", { targetId: "home", who: "crew", level: "view" }));
      for (const id of ["box-1", "box-2"])
        putWire(sql, wire(`w-bob-${id}`, onCard(id, { who: "bob", level: "view" })));
    });
    return object;
  }
  const on = (...ids: string[]) => ids.map((machine) => ({ machine }));
  const holders = (object: string) =>
    inDb(object, (sql) =>
      sql
        .exec<{ who: string }>("SELECT who FROM wires WHERE target_id = 'menu' AND who LIKE '%box%'")
        .toArray()
        .map(({ who }) => who)
        .toSorted(),
    );
  const checks = (object: string, who: Identity, machine: string, level = "use") =>
    op(object, who, "state.readiness", {
      _passive: true,
      call: { op: "wire.set", input: { ...share("menu", [], { level }), who: { machine }, wireId: null } },
    });

  it("refuses a recipient naming both a machine and a different Member", async () => {
    const object = await machines();
    const result = await op(
      object,
      bob,
      "wire.share",
      share("menu", [{ machine: "box-1", memberId: "crew" }]),
    );
    expect({ ok: result.ok, recipient: result.ok ? wireOf(result.data).memberId : null }).toEqual({
      ok: false,
      recipient: null,
    });
    const other = { memberId: "crew", ...address("dana") };
    expect((await op(object, bob, "wire.share", share("menu", [other]))).error?.message).toBe(
      "Name each recipient in one way: memberId, machine or create.",
    );
  });

  it("refuses both spellings of a duplicate without writing any Wire", async () => {
    const object = await machines();
    for (const who of [on("box-1", "box-1"), [...on("box-1"), { memberId: "leaf-box-1" }]]) {
      const result = await op(object, ana, "wire.share", share("menu", who));
      expect(result).toMatchObject({ ok: false, error: { code: "invalid" } });
      expect(await holders(object)).toEqual([]);
    }
  });

  it("grants a Room to the exact machine even with an equal name, and undoes that Wire", async () => {
    const object = await machines();
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("box-2", { roomId: "office", name: "Attic", capabilities: { place: { machine: {} } } }),
      );
    });
    const data = await done(
      object,
      ana,
      "wire.share",
      share("home", on("box-2"), { targetKind: "room", level: "use" }),
    );
    const { wireId } = wireOf(data);
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toMatchObject({
      targetKind: "room",
      targetId: "home",
      who: "leaf-box-2",
      level: "use",
    });
    await done(object, ana, "change.undo", { changeId: data.changeId });
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toBeNull();
  });

  it("keeps a removed recipient from an outstanding request", async () => {
    const object = await machines();
    const input = share("menu", on("box-1", "box-2"));
    const asked = await op(object, agent, "wire.share", input);
    expect(asked.askId).toBeTruthy();
    await done(object, ana, "card.delete", { cardId: "box-1" });
    const answer = await approve(object, ana, asked.askId);
    expect((await op(object, agent, "wire.share", input)).ok).toBe(false);
    expect(await holders(object)).toEqual([]);
    const replay = await op(
      object,
      agent,
      "wire.share",
      share("menu", [{ memberId: "leaf-box-1" }, { memberId: "leaf-box-2" }]),
    );
    expect({ approved: answer.ok, replay, who: await holders(object) }).toMatchObject({
      approved: false,
      replay: { ok: false },
      who: [],
    });
  });

  it("keeps the unseen machine title out of an access preview for an existing Member", async () => {
    const object = await machines();
    await done(object, ana, "card.set_data", { cardId: "box-3", name: "PrivateLoft" });
    await done(object, ana, "wire.share", share("menu", on("box-3")));
    expect(await cardsOf(object, bob)).not.toContain("box-3");
    const result = await done(object, bob, "state.access", {
      _passive: true,
      call: {
        op: "wire.set",
        input: { ...share("menu", [], { level: "use" }), who: "leaf-box-3", wireId: null },
      },
    });
    expect(result["effects"]).toBeDefined();
    expect(JSON.stringify(result["effects"])).not.toContain("PrivateLoft");
  });

  it("keeps the hidden machine's new title out of a limited approver's request and History", async () => {
    const object = await machines();
    await done(object, ana, "card.set_data", { cardId: "box-3", name: "PrivateLoft" });
    await inDb(object, (sql) => {
      putWire(sql, wire("w-agent", onCard("menu", { who: "agent", asks: "bob" })));
      putWire(sql, wire("w-machine", onCard("box-3", { who: "agent", level: "view" })));
    });
    expect(await cardsOf(object, bob)).not.toContain("box-3");
    const asked = await op(object, agent, "wire.share", share("menu", on("box-3")));
    const view = await viewAsk(object, bob, asked.askId);
    expect(view.approver).toEqual("bob");
    expect(JSON.stringify(view)).toContain("Whoever can run commands on this machine gets this access too.");
    const history = await (await request(object, bob, "/api/history")).text();
    expect({ request: view.effects, history: history.includes("PrivateLoft") }).toSatisfy(
      (v) => !JSON.stringify(v.request).includes("PrivateLoft") && !v.history,
    );
  });

  it("gives the access to the Member of the machine itself, for a caller who sees only its card", async () => {
    const object = await machines();
    expect((await op(object, bob, "state.read", {})).data["members"]).not.toContainEqual(
      expect.objectContaining({ id: "leaf-box-1" }),
    );
    expect((await checks(object, bob, "box-1")).data).toMatchObject({ decision: "ready" });
    expect(await holders(object)).toEqual([]);
    const data = await done(object, bob, "wire.share", share("menu", on("box-1", "box-2"), { level: "use" }));
    expect(data["wires"]).toMatchObject([
      { memberId: "leaf-box-1", address: null, created: false, invitation: null },
      { memberId: "leaf-box-2" },
    ]);
    expect(await holders(object)).toEqual(["leaf-box-1", "leaf-box-2"]);
    // The same as by its Member, so nothing new is written.
    const again = await done(
      object,
      ana,
      "wire.share",
      share("menu", [{ memberId: "leaf-box-1" }], { level: "use" }),
    );
    expect(again).toMatchObject({ changeId: "0", wires: [{ existing: true }] });
  });

  it("asks once for several machines, and the page says who gets the access with each", async () => {
    const object = await machines();
    const input = share("menu", on("box-1", "box-2"), { level: "use" });
    expect((await checks(object, agent, "box-1")).data).toMatchObject({ decision: "approval" });
    const asked = await op(object, agent, "wire.share", input);
    const text = JSON.stringify(await viewAsk(object, ana, asked.askId));
    expect(text).toContain("Cellar can use ");
    for (const name of ["Attic", "Cellar"])
      expect(text).toContain(`Whoever can run commands on ${name} gets this access too.`);
    expect(await approve(object, ana, asked.askId)).toMatchObject({ ok: true });
    await done(object, agent, "wire.share", input);
    expect(await holders(object)).toEqual(["leaf-box-1", "leaf-box-2"]);
  });

  it("says the same for a machine that somebody picks by its Member, with the present name of its card", async () => {
    const object = await machines();
    await done(object, ana, "card.set_data", { cardId: "box-1", name: "Loft" });
    const { who: _, ...grant } = share("menu", []);
    const asked = await op(object, agent, "wire.set", { ...grant, wireId: null, who: "leaf-box-1" });
    expect(JSON.stringify(await viewAsk(object, ana, asked.askId))).toContain(
      "Whoever can run commands on Loft gets this access too.",
    );
  });

  it("answers for a machine that the caller does not see as for one that does not exist", async () => {
    const object = await machines();
    const said = async (id: string) => {
      const { error } = await op(object, bob, "wire.share", share("menu", on("box-1", id)));
      const { data } = await checks(object, bob, id);
      return JSON.stringify([error, { ...data, checkedAt: 0 }]).replaceAll(id, "<id>");
    };
    expect(await said("box-3")).toBe(await said("no-such-card"));
    expect(await said("box-3")).toContain("No card <id>.");
    expect(await holders(object)).toEqual([]);
  });

  it.each([
    ["a card that is no machine", "recipes", "recipes.txt is no machine."],
    ["the built-in edge", "place-edge", "is no machine."],
    ["an agent on the machine", "box-1/t3:thread-1", "Expected a string matching"],
    ["the ID of the Member", "leaf-box-1", "No card leaf-box-1."],
  ])("refuses %s", async (_, id, message) => {
    const object = await machines();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("place-edge", { roomId: "home", capabilities: { place: { kind: "edge", ingress: "tunnel" } } }),
      ),
    );
    const { error } = await op(object, ana, "wire.share", share("menu", on(id)));
    expect(error?.message).toContain(message);
    expect((await checks(object, ana, id)).data?.["decision"]).not.toBe("ready");
  });

  it("writes nothing for a machine that went after the approval, also when its name is back", async () => {
    const object = await machines();
    const input = share("menu", on("box-1"));
    const asked = await op(object, agent, "wire.share", input);
    await fromBefore(object, asked.askId);
    expect(await approve(object, ana, asked.askId)).toMatchObject({ ok: true });
    await done(object, ana, "card.delete", { cardId: "box-1" });
    // The same computer joined again: a new card and a new Member with the old name.
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("box-9", { roomId: "office", name: "Attic", capabilities: { place: { machine: {} } } }),
      );
      putMember(sql, {
        id: "leaf-box-9",
        kind: "leaf",
        verifier: "place",
        externalId: "box-9",
        body: { name: "Attic" },
      });
    });
    expect((await op(object, agent, "wire.share", input)).error?.message).toBe("No card box-1.");
    expect(await op(object, agent, "wire.share", share("menu", on("box-9")))).toMatchObject({
      askId: expect.any(String),
    });
    expect(await holders(object)).toEqual([]);
  });

  it("refuses a removed machine and its agents, whichever way the call names them", async () => {
    const object = await machines();
    await done(object, ana, "wire.share", share("recipes", [{ memberId: "agent-on-1" }]));
    await done(object, ana, "card.delete", { cardId: "box-1" });
    for (const memberId of ["leaf-box-1", "agent-on-1"])
      expect((await op(object, ana, "wire.share", share("menu", [{ memberId }]))).error?.message).toBe(
        "A machine in this share is no longer here.",
      );
  });

  it("changes nothing about who may share", async () => {
    const object = await machines();
    const shared = await op(object, bob, "wire.share", share("recipes", on("box-1")));
    const named = await op(object, bob, "wire.share", share("recipes", [{ memberId: "leaf-box-1" }]));
    expect(shared).toEqual(named);
    expect(shared.error?.code).toBe("refused");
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

  it("gives a guest who comes back the ID from before, which nobody can compute from the address", async () => {
    const object = await seed();
    const once = async () => {
      const data = await done(object, ana, "wire.share", share("menu", [address("dana")]));
      await done(object, ana, "wire.delete", { wireId: wireOf(data).wireId });
      expect(await idOf(object, "dana")).toBeNull();
      return wireOf(data).memberId;
    };
    const guest = await once();
    expect(await once()).toBe(guest);
    // Another installation has another key, so its ID of this address says nothing about this one.
    const ids = [0, 1].map((byte) => guestId(new Uint8Array(32).fill(byte), "dana@example.com"));
    expect(new Set([guest, ...ids]).size).toBe(3);
    // Somebody who took the ID along to another address keeps it. The next guest here has one of their own, each time.
    await done(object, ana, "wire.share", share("menu", [address("dana")]));
    await done(object, ana, "member.set", {
      memberId: guest,
      kind: "leaf",
      name: "Dana",
      verifier: "person",
      externalId: "dana@example.org",
      guest: false,
    });
    const next = await once();
    expect(next).not.toBe(guest);
    expect(await once()).toBe(next);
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

const agentOf = async (object: string, asks: string, fields: Partial<Wire> = {}) => {
  await inDb(object, (sql) => {
    putMember(sql, { id: "bot", kind: "leaf", verifier: "token", externalId: "bot", body: { name: "bot" } });
    putWire(sql, wire("w-bot", { ...onCard("menu", { who: "bot", asks }), ...fields }));
  });
  return { verifier: "token", externalId: "bot" } as Identity;
};
const quietly = async (object: string, who: Identity, name: string, input: unknown) =>
  (await (
    await worker.fetch(
      new Request(`https://kit.example.com/op/${name}`, {
        method: "POST",
        body: JSON.stringify(input),
        headers: {
          [TEST_OBJECT_HEADER]: object,
          [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }),
          "x-kitshn-no-ask": "1",
        },
      }),
      testEnv,
    )
  ).json()) as Answer;

describe("what readers tried with addresses", () => {
  it("a controller of one card cannot test an address without anybody noticing", async () => {
    const object = await seed();
    await done(object, ana, "wire.share", share("menu", [address("dana")]));
    const guess = (name: string) => quietly(object, bob, "wire.share", share("menu", [address(name)]));
    const hit = await guess("dana");
    const miss = await guess("nobody");
    expect(hit).toEqual(miss);
  });

  it("a page for a group does not call a full Member new", async () => {
    const object = await seed();
    await done(object, ana, "member.set", {
      memberId: null,
      kind: "leaf",
      name: "Dana",
      verifier: "person",
      externalId: "dana@example.com",
    });
    await inDb(object, (sql) => {
      putMember(sql, { id: "homies", kind: "set", body: { name: "Home" } });
      addMemberEdge(sql, "homies", "ana");
      addMemberEdge(sql, "homies", "bob");
    });
    const bot = await agentOf(object, "homies");
    const asked = await op(object, bot, "wire.share", share("menu", [address("dana")]));
    const page = await viewAsk(object, ana, asked.askId);
    expect(asked.askId).toBeTruthy();
    expect(page.effects.join("\n")).not.toContain("is new here");
  });

  it("two people whose addresses begin alike read as two people", async () => {
    const object = await seed();
    const all = await done(
      object,
      ana,
      "wire.share",
      share("menu", [address("dana"), address("dana@evil.example")]),
    );
    const bot = await agentOf(object, "bob");
    const pages = [];
    for (const index of [0, 1]) {
      const input = share("menu", [{ memberId: wireOf(all, index).memberId }], { level: "control" });
      const { askId } = await op(object, bot, "wire.share", input);
      const view = await viewAsk(object, bob, askId);
      pages.push({ text: view.text, effects: view.effects, share: view.share });
    }
    expect(pages[0]!.effects).not.toEqual(pages[1]!.effects);
  });

  it("an auditor who reads the map and History reads no address", async () => {
    const object = await seed();
    const carl = person("carl");
    await inDb(object, (sql) => {
      putMember(sql, { id: "carl", kind: "leaf", ...carl, body: { name: "carl" } });
      putWire(sql, wire("w-carl", { who: "carl", ops: ["state.read", "change.read", "ask.read"] }));
    });
    const { askId } = await op(object, agent, "wire.share", share("menu", [address("dana")]));
    await approve(object, ana, askId);
    const gone = await done(object, ana, "member.delete", { memberId: await idOf(object, "dana") });
    await done(object, ana, "wire.share", share("recipes", [address("dana")]));
    const history = await (await request(object, carl, "/api/history")).text();
    const changes = await (await request(object, carl, `/api/changes/${gone.changeId}`)).text();
    const read = JSON.stringify(await op(object, carl, "ask.read", { askId }));
    const found = (text: string) =>
      [...text.matchAll(/.{0,60}(?:dana|ana|bob)@example\.com.{0,20}/g)].map(([each]) => each);
    expect([...found(history), ...found(changes), ...found(read)]).toEqual([]);
  });

  it("the page of an Undo names nobody by address to an approver who reads only History", async () => {
    const object = await seed();
    const carl = person("carl");
    await inDb(object, (sql) => {
      putMember(sql, { id: "carl", kind: "leaf", ...carl, body: { name: "carl" } });
      putWire(sql, wire("w-carl", { who: "carl", ops: ["change.*"] }));
      // They hold what the Undo gives, or an owner would be asked.
      const menu = { targetKind: "card", targetId: "menu", level: "view" } as const;
      putWire(sql, wire("w-carl-menu", { who: "carl", ...menu }));
      putMember(sql, {
        id: "bot",
        kind: "leaf",
        verifier: "token",
        externalId: "bot",
        body: { name: "bot" },
      });
      putWire(sql, wire("w-bot", { who: "bot", asks: "carl", ops: ["change.undo"] }));
    });
    const shared = await done(object, ana, "wire.share", share("menu", [address("dana")]));
    const gone = await done(object, ana, "member.delete", { memberId: wireOf(shared).memberId });
    const bot = { verifier: "token", externalId: "bot" };
    for (const { changeId } of [gone, shared]) {
      const asked = await op(object, bot, "change.undo", { changeId });
      if (asked.askId === undefined) continue;
      const page = JSON.stringify(await viewAsk(object, carl, asked.askId));
      expect(page).toContain("made this change");
      expect(page).not.toMatch(/@example\.com/);
    }
    const { askId } = await op(object, bot, "change.undo", { changeId: gone.changeId });
    expect(askId).toBeTruthy();
  });

  it("a move, a deletion, a Pause or a lost right between the page and the approval", async () => {
    const out: Record<string, unknown> = {};
    for (const [what, act] of Object.entries({
      move: (o: string) => done(o, ana, "card.move", { cardId: "menu", toRoomId: "office" }),
      delete: (o: string) => done(o, ana, "card.delete", { cardId: "menu" }),
      pause: (o: string) => done(o, ana, "pause.set", { paused: true }),
      demote: (o: string) =>
        inDb(o, (sql) => {
          putMember(sql, { id: "eve", kind: "leaf", ...person("eve"), body: { name: "eve" } });
          putWire(sql, wire("w-eve", { who: "eve" }));
          putWire(sql, wire("w-owner", { ops: ["state.read"] }));
        }),
    })) {
      const object = await seed();
      const { askId } = await op(object, agent, "wire.share", share("menu", [address("dana")]));
      await act(object);
      const answer = await approve(object, ana, askId);
      const read = await op(object, agent, "ask.read", { askId });
      out[what] = {
        answer: answer.error ?? answer,
        state: read.data?.["state"],
        next: read.data?.["nextAction"],
        dana: await idOf(object, "dana"),
      };
    }
    for (const each of Object.values(out)) expect(each).toMatchObject({ dana: null });
  });

  it("approvals at once make one share, and a share that was taken away asks anew", async () => {
    const object = await seed();
    const { askId } = await op(object, agent, "wire.share", share("menu", [address("dana")]));
    const answers = await Promise.all([1, 2, 3].map(() => approve(object, ana, askId)));
    expect(answers.filter(({ ok }) => ok)).toHaveLength(1);
    const wires = await inDb(object, (sql) =>
      sql.exec("SELECT count(*) AS n FROM wires WHERE target_id='menu' AND level='view'").one(),
    );
    expect(wires).toEqual({ n: 1 });
    const again = await op(object, agent, "wire.share", share("menu", [address("dana")]));
    expect(again.ok).toBe(true);
    await done(object, ana, "wire.delete", { wireId: wireOf(again.data).wireId });
    const anew = await op(object, agent, "wire.share", share("menu", [address("dana")]));
    const read = await op(object, agent, "ask.read", { askId });
    expect(anew).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(anew.askId).not.toBe(askId);
    // The old request still says that it was answered.
    expect(read.data).toMatchObject({ state: "approved" });
  });
});

describe("the diagnosis of a card", () => {
  it("whoever controls one card does not read the address of a deleted guest in its diagnosis", async () => {
    const object = await seed();
    const { memberId } = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")])));
    await done(object, ana, "member.delete", { memberId });
    const read = JSON.stringify(await op(object, bob, "diagnostics.read", { cardId: "menu" }));
    expect(read).not.toContain("dana@example.com");
  });
});

it("renames a person whose address the caller leaves out, and a new one still needs an address", async () => {
  const object = await seed();
  const { memberId } = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")])));
  const rename = { memberId, kind: "leaf", name: "Dana", verifier: "person" };
  await done(object, ana, "member.set", rename);
  expect(await idOf(object, "dana")).toBe(memberId);
  expect(await inDb(object, (sql) => loadGraph(sql).members.get(memberId as MemberId))).toMatchObject({
    name: "Dana",
    externalId: "dana@example.com",
    guest: true,
  });
  await inDb(object, (sql) => putWire(sql, wire("w-manages", { who: "agent", asks: "ana" })));
  // Nobody is asked for one that cannot work.
  for (const who of [ana, agent]) {
    const answer = await op(object, who, "member.set", { ...rename, memberId: null });
    expect(answer).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("needs externalId") },
    });
    expect(answer.askId).toBeUndefined();
  }
});

it("binds a page to everybody who can open it, also for a reader who sees no address", async () => {
  const object = await seed();
  await inDb(object, (sql) => {
    const graph = loadGraph(sql);
    const page = {
      name: "Menu",
      cardId: "menu" as CardId,
      requestId: "r",
      roomId: "recipes" as never,
      addresses: [],
      files: [],
    };
    const seen = pageAsk(
      graph,
      shownGraph(graph, "bob" as MemberId, Date.now()),
      "agent" as MemberId,
      page,
      Date.now(),
    );
    const whole = pageAsk(graph, graph, "agent" as MemberId, page, Date.now());
    expect(whole.publish.viewers.length).toBeGreaterThan(1);
    expect(seen.publish).toEqual(whole.publish);
    expect(JSON.stringify(seen.lines)).not.toContain("@");
  });
});

describe("what can happen between a request and its answer", () => {
  it("a request between page and approval cannot reach somebody else", async () => {
    // The address gets a Member, the Member gets another login, the caller loses the right, the caller goes.
    const cases: Record<string, (o: string) => Promise<unknown>> = {
      "address taken": (o) =>
        op(o, ana, "member.set", {
          memberId: null,
          kind: "leaf",
          name: "Dana",
          verifier: "person",
          externalId: "dana@example.com",
        }),
      "caller lost its Wire": (o) => op(o, ana, "wire.delete", { wireId: "w-agent" }),
      "caller may only look": (o) =>
        inDb(o, (sql) => putWire(sql, wire("w-agent", { who: "agent", asks: "ana", level: "view" }))),
      "caller deleted": (o) => op(o, ana, "device.revoke", { memberId: "agent" }),
    };
    for (const [what, act] of Object.entries(cases)) {
      const object = await seed();
      const { askId } = await op(object, agent, "wire.share", share("menu", [address("dana")]));
      await act(object);
      const mid = await inDb(object, (sql) => sql.exec("SELECT count(*) AS n FROM wires").one()["n"]);
      const answer = await approve(object, ana, askId);
      const after = await inDb(object, (sql) => sql.exec("SELECT count(*) AS n FROM wires").one()["n"]);
      expect(answer.ok, what).toBe(false);
      expect(after, what).toBe(mid);
    }
  });

  it("the Member of a share gets another login before the approval", async () => {
    const object = await seed();
    const { memberId } = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")])));
    const { askId } = await op(object, agent, "wire.share", share("recipes", [{ memberId }]));
    await done(object, ana, "member.set", {
      memberId,
      kind: "leaf",
      name: "dana",
      verifier: "person",
      externalId: "eve@example.com",
    });
    const answer = await approve(object, ana, askId);
    expect(answer.ok).toBe(false);
  });

  it("half of a share taken away and asked again gives only the missing half", async () => {
    const object = await seed();
    const input = share("menu", [address("dana"), address("eli")]);
    const first = await op(object, agent, "wire.share", input);
    await approve(object, ana, first.askId);
    const made = await done(object, agent, "wire.share", input);
    await done(object, ana, "wire.delete", { wireId: wireOf(made, 0).wireId });
    const again = await op(object, agent, "wire.share", input);
    expect(again.askId).toBeTruthy();
    expect(again.askId).not.toBe(first.askId);
    expect(await approve(object, ana, again.askId)).toMatchObject({ ok: true });
    const wires = await inDb(object, (sql) =>
      sql.exec("SELECT who FROM wires WHERE target_id='menu' AND level='view'").toArray(),
    );
    expect(wires).toHaveLength(2);
    expect(new Set(wires.map(({ who }) => who)).size).toBe(2);
  });

  it("the same call five times while and after it is approved, with one request", async () => {
    const object = await seed();
    const input = share("menu", [address("dana")]);
    const { askId } = await op(object, agent, "wire.share", input);
    const answers = await Promise.all([
      approve(object, ana, askId),
      ...[1, 2, 3, 4].map(() => op(object, agent, "wire.share", input)),
    ]);
    const rows = await inDb(object, (sql) => ({
      wires: sql.exec("SELECT count(*) AS n FROM wires WHERE target_id='menu' AND level='view'").one()["n"],
      asks: sql.exec("SELECT count(*) AS n FROM asks").one()["n"],
    }));
    expect(answers[0]).toMatchObject({ ok: true });
    expect(rows).toEqual({ wires: 1, asks: 1 });
  });

  it("an agent that asks cannot test an address with member.set", async () => {
    const object = await seed();
    await done(object, ana, "wire.share", share("menu", [address("dana")]));
    const make = (name: string) =>
      op(object, agent, "member.set", {
        memberId: null,
        kind: "leaf",
        name: "X",
        verifier: "person",
        externalId: `${name}@example.com`,
      });
    const hit = await make("dana");
    const miss = await make("nobody");
    expect(hit.ok).toBe(miss.ok);
    expect(typeof hit.askId).toBe(typeof miss.askId);
  });

  it("after the answer, an approver who manages no Members reads no typed address", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, { id: "homies", kind: "set", body: { name: "Home" } });
      addMemberEdge(sql, "homies", "ana");
      addMemberEdge(sql, "homies", "bob");
    });
    const bot = await agentOf(object, "homies");
    const { askId } = await op(object, bot, "wire.share", share("menu", [address("dana")]));
    const look = async () => ({
      page: await (await request(object, bob, `/api/asks/${askId}`)).text(),
      read: JSON.stringify(await op(object, bob, "ask.read", { askId })),
      history: await (await request(object, bob, "/api/history")).text(),
    });
    const waits = await look();
    expect(await approve(object, ana, askId)).toMatchObject({ ok: true });
    const over = await look();
    const has = (all: Record<string, string>) =>
      Object.fromEntries(Object.entries(all).map(([key, text]) => [key, text.includes("dana@example.com")]));
    // Bob is in the group, and cannot approve a new person: he may only deny it.
    expect(has(waits)).toEqual({ page: false, read: false, history: false });
    expect(has(over)).toEqual({ page: false, read: false, history: false });
  });

  it("an agent that asks for an Undo reads no address in its refusal", async () => {
    const object = await seed();
    const { memberId } = wireOf(await done(object, ana, "wire.share", share("menu", [address("dana")])));
    const gone = await done(object, ana, "member.delete", { memberId });
    await done(object, ana, "member.set", {
      memberId: null,
      kind: "leaf",
      name: "Other",
      verifier: "person",
      externalId: "dana@example.com",
    });
    const answer = JSON.stringify(await op(object, agent, "change.undo", { changeId: gone.changeId }));
    expect(answer).not.toContain("@example.com");
  });
});
