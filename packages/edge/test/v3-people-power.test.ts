// Who gets power by a change of people: everybody has a name on the page, and nobody approves it for themselves.
import { describe, expect } from "vitest";
import { addMemberEdge, getMember, putMember, putRoom } from "../src/v3/db/store.ts";
import { type Fixture, TWO, approval, both, plainScenario as scenario } from "./two-approvals.ts";

const person = (f: Fixture, id: string, name: string, verifier = "person") =>
  putMember(f.sql, {
    kind: "leaf",
    id,
    verifier: verifier as "person",
    externalId: verifier === "person" ? id + "@example.com" : id + ".access",
    body: { name },
  });
const group = (f: Fixture, id: string, name: string, ...ids: string[]) => {
  putMember(f.sql, { kind: "set", id, body: { name } } as never);
  for (const each of ids) addMemberEdge(f.sql, id, each);
};
const account = (f: Fixture, id: string, name: string, ...ids: string[]) => {
  putMember(f.sql, { kind: "identity", id, body: { name } } as never);
  for (const each of ids) addMemberEdge(f.sql, id, each);
};
const setUp = (f: Fixture) => {
  person(f, "sam", "Sam");
  group(f, "owners", "Owners", "owner");
  group(f, "judges", "Judges", "owner");
  putRoom(f.sql, { id: "yard", name: "Yard", parentRoomId: null });
  f.grant("kitshn", "owners");
  f.grant("kitshn", "jo");
  f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO }]);
};
const set = (memberId: string, name: string, memberIds: string[]) => ({
  kind: "set",
  memberId,
  name,
  memberIds,
});
/** All that the page says, also in the details. */
const page = async (f: Fixture, op: string, input: object, by = "bot", reader = "jo") => {
  const asked = await f.op(by, op, input);
  expect(asked.askId, JSON.stringify(asked)).toBeDefined();
  // The request of one person is no request of the Inbox.
  const [own] = f.sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id=?", asked.askId!).toArray();
  if (own) {
    const { headline, effects, kinds } = JSON.parse(own.spec);
    const lines = [headline, ...effects.map((text: string, at: number) => `${kinds?.[at]}: ${text}`)];
    return { askId: asked.askId!, lines, text: lines.join("\n") };
  }
  const { decision } = (await f.view(reader, asked.askId!))!;
  const lines = [decision!.headline, ...decision!.lines.map(({ kind, text }) => `${kind}: ${text}`)];
  return { askId: asked.askId!, lines, text: lines.join("\n") };
};
const answer = (f: Fixture, who: string, askId: string | undefined) =>
  f.op(who, "ask.answer", { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" });

describe("who can no longer approve", () => {
  /** Kim asks two people for the Yard: one of the Judges, and jo. */
  const duty = (f: Fixture, ...judges: string[]) => {
    setUp(f);
    for (const id of judges) addMemberEdge(f.sql, "judges", id);
    f.shareAll([
      { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
      {
        id: "kims",
        targetKind: "room",
        targetId: "yard",
        who: "kim",
        requirements: [approval("judges"), approval("jo")],
      },
    ]);
    f.changed();
  };
  const stops = [
    "power: Sam can no longer approve requests for: Yard",
    "power: In Judges, these can still approve them: owner",
  ];
  scenario("somebody who is taken out of the group", async (f) => {
    duty(f, "sam");
    expect((await page(f, "member.set", set("judges", "Judges", ["owner"]))).lines).toEqual([
      "Take Sam out of Judges",
      ...stops,
      "detail: No longer approves for Yard: requests of kim",
    ]);
  });
  scenario("somebody who is deleted", async (f) => {
    duty(f, "sam");
    const { lines } = await page(f, "member.delete", { memberId: "sam" });
    expect(lines).toEqual(expect.arrayContaining(stops));
    expect(lines.join()).not.toContain("loses nothing");
  });
  scenario("an Undo that takes them out again", async (f) => {
    setUp(f);
    f.unshare();
    f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
    f.grant("yard", "kim", { id: "kims", asks: "judges" });
    f.changed();
    const { data } = await f.op("jo", "member.set", set("judges", "Judges", ["owner", "sam"]));
    const { lines } = await page(f, "change.undo", { changeId: data.changeId });
    expect(lines).toEqual(expect.arrayContaining(stops));
  });
  scenario("nobody, while they are still in it another way", async (f) => {
    duty(f, "sam");
    group(f, "more", "More", "sam");
    addMemberEdge(f.sql, "judges", "more");
    f.changed();
    const { lines } = await page(f, "member.set", set("judges", "Judges", ["owner", "more"]));
    expect(lines.join()).not.toContain("no longer");
    expect(lines).toContain("change: Sam loses nothing.");
  });
});

describe("who can still approve", () => {
  /** Kim asks for the Yard: these groups and people decide. */
  const duty = (f: Fixture, ...requirements: object[]) => {
    setUp(f);
    person(f, "weak", "Weak");
    f.shareAll([
      { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
      { id: "kims", targetKind: "room", targetId: "yard", who: "kim", requirements } as never,
    ]);
    f.grant("yard", "sam", { id: "sams" });
  };
  scenario("only somebody who controls the place, as the request itself says it", async (f) => {
    duty(f, approval("judges"), approval("jo"));
    for (const id of ["sam", "weak"]) addMemberEdge(f.sql, "judges", id);
    f.changed();
    const asked = await f.op("kim", "room.rename", { roomId: "yard", name: "Lawn" });
    const may = async (who: string) =>
      (await f.view(who, asked.askId!))?.rows.some(({ actions }) => actions.includes("approve")) ?? false;
    expect([await may("sam"), await may("weak"), await may("owner")]).toEqual([true, false, true]);
    const left = await page(f, "member.set", set("judges", "Judges", ["owner", "weak"]));
    expect(left.lines).toContain("power: In Judges, these can still approve them: owner");
    const weak = await page(f, "member.set", set("judges", "Judges", ["weak"]));
    expect(weak.lines).toContain("power: Nobody else in Judges can approve them.");
    // Weak holds a part of what Kim can ask for.
    f.grant("yard", "weak", { id: "weaks", ops: ["room.rename"] });
    f.changed();
    const some = await page(f, "member.set", set("judges", "Judges", ["weak"]));
    expect(some.lines).toContain("power: Nobody else in Judges can approve all of them.");
  });
  scenario("not the one who asks, where nobody approves for themselves", async (f) => {
    duty(f, { ...approval("judges"), self: false }, approval("jo"));
    for (const id of ["sam", "kim"]) addMemberEdge(f.sql, "judges", id);
    f.grant("yard", "kim", { id: "kim-too", asks: "jo" });
    f.changed();
    const { lines } = await page(f, "member.set", set("judges", "Judges", ["owner", "kim"]));
    expect(lines).toContain("power: In Judges, these can still approve them: owner");
  });
  scenario("somebody in two groups of one share: the group has one person less", async (f) => {
    person(f, "sam", "Sam");
    group(f, "jury", "Jury", "jo", "sam");
    duty(f, approval("judges"), approval("jury"));
    addMemberEdge(f.sql, "judges", "sam");
    f.changed();
    const { lines } = await page(f, "member.set", set("judges", "Judges", ["owner"]));
    expect(lines).toEqual([
      "Take Sam out of Judges",
      "power: Judges has 1 person less to approve requests for: Yard",
      "power: In Judges, these can still approve them: owner",
    ]);
  });
});

scenario(
  "who can no longer approve, and who still can, without an address for whoever may not read it",
  async (f) => {
    setUp(f);
    // Nobody gave them a name, so their address stands for it.
    for (const id of ["sam", "ann"]) person(f, id, id + "@example.com");
    for (const id of ["sam", "ann"]) addMemberEdge(f.sql, "judges", id);
    f.grant("yard", "ann", { id: "anns" });
    f.sql.exec("DELETE FROM wires WHERE who='jo'");
    f.grant("kitshn", "jo", { id: "jos", ops: ["member.delete"] });
    f.shareAll([
      { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
      { id: "kims", targetKind: "room", targetId: "yard", who: "kim", requirements: [approval("judges")] },
    ]);
    f.changed();
    const { text } = await page(f, "member.delete", { memberId: "sam" });
    expect(text).toContain("power: sam can no longer approve requests for");
    expect(text).toMatch(/power: In judges, these can still approve them: ann, owner/);
    expect(text).not.toContain("@example.com");
  },
);

describe("what the page names", () => {
  scenario("five people join the owners: each is named", async (f) => {
    setUp(f);
    const ids = ["ann", "ben", "cleo", "dan", "evil"];
    for (const id of ids) person(f, id, id[0]!.toUpperCase() + id.slice(1));
    f.changed();
    const { text } = await page(f, "member.set", set("owners", "Owners", ["owner", ...ids]));
    for (const id of ids) expect(text.toLowerCase()).toContain(id);
    expect(text).toMatch(/^Add 5 people to Owners\n/);
  });
  scenario("a group joins the owners: its people are named", async (f) => {
    setUp(f);
    person(f, "evil", "Evil");
    group(f, "crew", "Crew", "evil");
    f.changed();
    expect((await page(f, "member.set", set("owners", "Owners", ["owner", "crew"]))).text).toContain("Evil");
  });
  scenario("six places to approve for: each is named", async (f) => {
    setUp(f);
    for (const n of [1, 2, 3, 4, 5, 6]) {
      putRoom(f.sql, { id: "r" + n, name: "Place" + n, parentRoomId: null });
      f.grant("r" + n, "kim", { asks: "judges" });
    }
    f.changed();
    const { text } = await page(f, "member.set", set("judges", "Judges", ["owner", "sam"]));
    for (const n of [1, 2, 3, 4, 5, 6]) expect(text).toContain("Place" + n);
  });
  scenario("another Access token for a token shows", async (f) => {
    setUp(f);
    person(f, "tablet", "Tablet", "token");
    f.changed();
    const { text } = await page(f, "member.set", {
      kind: "leaf",
      memberId: "tablet",
      name: "Tablet",
      verifier: "token",
      externalId: "tablet.access",
      serviceTokenId: "evil-token-id",
    });
    expect(text).toContain("evil-token-id");
  });
  scenario("and the call stores the other Access token", async (f) => {
    setUp(f);
    person(f, "tablet", "Tablet", "token");
    f.changed();
    const input = {
      kind: "leaf",
      memberId: "tablet",
      name: "Tablet",
      verifier: "token",
      externalId: "tablet.access",
      serviceTokenId: "evil-token-id",
    };
    const { askId, lines } = await page(f, "member.set", input);
    await both(f, askId);
    expect(await f.op("bot", "member.set", input)).toMatchObject({ ok: true });
    const stored = JSON.stringify(getMember(f.sql, "tablet"));
    expect(stored.includes("evil-token-id") && !lines.join().includes("evil-token-id"), lines.join()).toBe(
      false,
    );
  });
  scenario("deleting somebody counts their request that several people decide", async (f) => {
    setUp(f);
    f.shareAll([
      { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
      { id: "sams", targetId: "garden", who: "sam", requirements: TWO },
    ]);
    f.changed();
    const open = await f.op("sam", "room.rename", { roomId: "garden", name: "Orchard" });
    expect(open.askId, JSON.stringify(open)).toBeDefined();
    expect((await page(f, "member.delete", { memberId: "sam" })).text).toMatch(/1 open request/);
  });
  scenario("somebody new with the name of another one", async (f) => {
    setUp(f);
    f.changed();
    const leaf = { kind: "leaf", memberId: null, verifier: "person", externalId: "sam2@example.com" };
    const { text } = await page(f, "member.set", { ...leaf, name: "Sam" });
    expect(text).toMatch(/Add Sam \(sam2@example\.com\)/);
  });
  scenario("a member that is not there is refused before anybody is asked", async (f) => {
    setUp(f);
    f.changed();
    const asked = await f.op("bot", "member.set", set("owners", "Owners", ["owner", "ghost"]));
    expect(asked.askId, JSON.stringify(asked)).toBeUndefined();
  });
  scenario("what the page costs with a long History", async (f) => {
    setUp(f);
    // Only a page with an open line reads History.
    f.grant("yard", "kim", { asks: "judges" });
    f.changed();
    const cost = async () =>
      (await f.costOf(() => f.op("bot", "member.set", set("judges", "Judges", ["owner", "sam"])))).rowsRead;
    const few = await cost();
    f.sql.exec("DELETE FROM asks");
    const patch = JSON.stringify(
      Array.from({ length: 10 }, (_, n) => ({ table: "wires", id: "w" + n, before: null, after: null })),
    );
    for (let n = 0; n < 5000; n++)
      f.sql.exec("INSERT INTO changes(at,member,summary,patch) VALUES(?,'bot','x',?)", Date.now(), patch);
    f.changed();
    const input = set("judges", "Judges", ["owner", "sam", "kim"]);
    const many = (await f.costOf(() => f.op("bot", "member.set", input))).rowsRead;
    f.sql.exec("DELETE FROM asks");
    // The same call without anybody who joins, so without this look at History.
    const rename = (await f.costOf(() => f.op("bot", "member.set", set("judges", "Judging", ["owner"]))))
      .rowsRead;
    expect(many - rename, `${few} rows, then ${many}, and ${rename} for a new name`).toBeLessThan(5000);
  });
  for (const name of ["you", "owner@example.com", "jo,kim"])
    scenario(`somebody called ${name} joins the owners`, async (f) => {
      setUp(f);
      person(f, "evil", name);
      f.changed();
      const { text } = await page(f, "member.set", set("owners", "Owners", ["owner", "evil"]));
      // Quoted, or with the address that is theirs.
      expect(text.includes(`"${name}"`) || text.includes("evil@example.com"), text).toBe(true);
    });
  scenario("the page says which kind of login somebody new has", async (f) => {
    setUp(f);
    f.changed();
    const { text } = await page(f, "member.set", {
      kind: "leaf",
      memberId: null,
      name: "Kim",
      verifier: "repo",
      externalId: "acme/site",
    });
    expect(text).toMatch(/repo|GitHub|workflow/i);
  });
  scenario("a second approver of the same share is a new right to approve", async (f) => {
    setUp(f);
    group(f, "crew", "Crew", "sam", "kim");
    f.shareAll([
      { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
      { id: "bots", targetId: "garden", who: "bot", requirements: [approval("judges"), approval("crew")] },
    ]);
    f.changed();
    const { text } = await page(f, "member.set", set("judges", "Judges", ["owner", "sam"]));
    expect(text).toContain("can then approve requests");
  });
  scenario("part of the rights on all of kitshn that includes adding owners stands apart", async (f) => {
    setUp(f);
    group(f, "helpers", "Helpers");
    f.grant("kitshn", "helpers", { ops: ["*"] });
    f.changed();
    const { text } = await page(f, "member.set", set("helpers", "Helpers", ["sam"]));
    expect(text).toMatch(/^power: /m);
  });
});

describe("more people than fit in the open", () => {
  scenario("the page says how many, and the details name each one", async (f) => {
    setUp(f);
    const ids = Array.from({ length: 12 }, (_, at) => "p" + at);
    for (const id of ids) person(f, id, "Person " + id);
    group(f, "crew", "Crew", ...ids);
    f.changed();
    const { lines } = await page(f, "member.set", set("owners", "Owners", ["owner", ...ids]));
    expect(lines).toContain("power: These 12 can then do everything here.");
    expect(lines).toContain("power: The details name each one.");
    for (const id of ids) expect(lines).toContain(`detail: Joins: "Person ${id}" (${id}@example.com)`);
    const crew = await page(f, "member.set", set("owners", "Owners", ["owner", "crew"]));
    expect(crew.lines).toContain("power: In Crew now are 12 people. The details name each one.");
    for (const id of ids) expect(crew.lines).toContain(`detail: Joins: "Person ${id}" (${id}@example.com)`);
  });
});

describe("what ends with somebody", () => {
  scenario("a person: the apps that they connected", async (f) => {
    setUp(f);
    const now = Date.now();
    f.sql.exec(
      `INSERT INTO oauth_connections(id,client_id,client_name,redirect_host,granted_by,state,generation,refresh_hash,renewed_at,created_at,expires_at)
       VALUES('c1','app','App','app.example','sam','connected',1,?,?,?,?)`,
      "b".repeat(64),
      now,
      now,
      now + 3_600_000,
    );
    f.changed();
    const { lines } = await page(f, "member.delete", { memberId: "sam" });
    expect(lines).toContain("final: Ends for good: 1 connected app of theirs.");
    const edit = { memberId: "sam", kind: "leaf", verifier: "person", name: "Sam" };
    const moved = await page(f, "member.set", { ...edit, externalId: "eve@example.com" });
    expect(moved.lines).toContain("final: Ends for good: 1 connected app of theirs.");
    const renamed = await page(f, "member.set", { ...edit, name: "Samuel" });
    expect(renamed.text).not.toContain("connected app");
  });
  scenario("a device: its shares, its open requests, and what it set up", async (f) => {
    setUp(f);
    person(f, "tablet", "Tablet", "token");
    f.grant("garden", "tablet", { asks: "jo" });
    f.changed();
    const open = await f.as({ verifier: "token", externalId: "tablet.access" }, "room.rename", {
      roomId: "garden",
      name: "Orchard",
    });
    expect(open.askId, JSON.stringify(open)).toBeDefined();
    const { lines } = await page(f, "device.revoke", { memberId: "tablet" });
    expect(lines).toContain("change: Tablet loses: Garden (control, with approvals)");
    expect(lines).toContain("final: 1 open request of theirs end. Undo does not bring them back.");
  });
});

describe("a login that leaves its account", () => {
  scenario(
    "whose own requests the others can then approve: the page says it for whoever stays",
    async (f) => {
      setUp(f);
      person(f, "max-web", "Max on the web");
      person(f, "max-agent", "Helper", "token");
      account(f, "max", "Max", "max-web", "max-agent");
      addMemberEdge(f.sql, "judges", "max");
      f.grant("yard", "max-agent", { asks: "judges" });
      f.changed();
      const input = { kind: "identity", memberId: "max", name: "Max", leafIds: ["max-web"] };
      const { lines } = await page(f, "member.set", input);
      expect(lines.filter((each) => each!.startsWith("power: "))).toEqual([
        'power: "Max on the web" (max-web@example.com) then counts as somebody else than Helper, and can approve requests of Helper for: Yard',
      ]);
    },
  );
  scenario(
    "that approves nothing for the others: the page says that it counts as somebody else",
    async (f) => {
      setUp(f);
      person(f, "max-web", "Max on the web");
      person(f, "max-agent", "Helper", "token");
      account(f, "max", "Max", "max-web", "max-agent");
      f.changed();
      const { lines } = await page(f, "member.set", {
        kind: "identity",
        memberId: "max",
        name: "Max",
        leafIds: ["max-web"],
      });
      expect(lines).toEqual([
        "Take Helper out of Max",
        "change: Helper then counts as somebody else.",
        "change: Helper loses nothing.",
      ]);
    },
  );
  // Two agents of one person. A token never approves for its own person (`isApprover`).
  const max = (f: Fixture) => {
    setUp(f);
    person(f, "max-agent", "Other agent", "token");
    account(f, "max", "Max", "bot", "max-agent");
    addMemberEdge(f.sql, "judges", "max-agent");
    f.unshare();
    f.grant("kitshn", "bot", { id: "bots", ops: ["member.*"], asks: "jo" });
    f.grant("garden", "bot", { id: "bot-garden", asks: "judges" });
    f.grant("garden", "max-agent");
    f.changed();
  };
  const leaves = { kind: "identity", memberId: "max", name: "Max", leafIds: ["bot"] };
  const rename = (f: Fixture, name: string) => f.op("bot", "room.rename", { roomId: "garden", name });
  const agentSays = async (f: Fixture, askId: string | undefined) =>
    (
      await f.as({ verifier: "token", externalId: "max-agent.access" }, "ask.answer", {
        askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      })
    ).ok;
  for (const [what, op, input] of [
    ["taken out", "member.set", leaves],
    ["the account is deleted", "member.delete", { memberId: "max" }],
  ] as const) {
    scenario(`${what}: the page says that they can then approve for bot`, async (f) => {
      max(f);
      expect((await page(f, op, input)).text).toMatch(/approve requests/);
    });
    // An agent approves only where combined approvals are off.
    scenario(`${what}: who may approve then`, async (f) => {
      max(f);
      f.flags.enabled = false;
      const before = await rename(f, "Orchard");
      expect(before.askId, JSON.stringify(before)).toBeDefined();
      const early = await agentSays(f, before.askId);
      const asked = await f.op("bot", op, input);
      expect(await answer(f, "jo", asked.askId)).toMatchObject({ ok: true });
      expect(await f.op("bot", op, input)).toMatchObject({ ok: true });
      const old = await agentSays(f, before.askId);
      const after = await rename(f, "Meadow");
      const fresh = await agentSays(f, after.askId);
      // A new request may count them, because the page of the split says so (B1). One from before may not.
      expect({ early, old, fresh }).toEqual({ early: false, old: false, fresh: true });
    });
  }
});
scenario("several: a request from before still cannot be approved by the same person", async (f) => {
  setUp(f);
  person(f, "max-web", "Max on the web");
  account(f, "max", "Max", "bot", "max-web");
  addMemberEdge(f.sql, "judges", "max-web");
  const NOT_SELF = { ...approval("judges"), self: false };
  f.shareAll([
    { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", ops: ["member.*"], requirements: TWO },
    { id: "bots", targetId: "garden", who: "bot", requirements: [NOT_SELF, approval("jo")] },
  ]);
  f.grant("garden", "max-web");
  f.changed();
  const before = await f.op("bot", "room.rename", { roomId: "garden", name: "Orchard" });
  expect(before.askId, JSON.stringify(before)).toBeDefined();
  const can = async () =>
    (await f.view("max-web", before.askId!))?.rows.some((row) => row.actions.includes("approve")) ?? false;
  expect(await can()).toBe(false);
  const input = { kind: "identity", memberId: "max", name: "Max", leafIds: ["bot"] };
  const asked = await f.op("bot", "member.set", input);
  await both(f, asked.askId);
  expect(await f.op("bot", "member.set", input)).toMatchObject({ ok: true });
  expect(await can()).toBe(false);
});
scenario("who brought somebody in stays true after a deletion and its Undo", async (f) => {
  setUp(f);
  f.grant("yard", "kim", { asks: "judges" });
  f.unshare();
  f.grant("kitshn", "bot", { id: "bots" });
  f.changed();
  // jo adds Zoe. bot deletes Zoe, and somebody undoes that.
  const zoe = {
    kind: "leaf",
    memberId: null,
    name: "Zoe",
    verifier: "person",
    externalId: "zoe@example.com",
  };
  const added = await f.op("jo", "member.set", zoe);
  const { memberId } = added.data;
  const gone = await f.op("bot", "member.delete", { memberId });
  expect(await f.op("bot", "change.undo", { changeId: gone.data.changeId })).toMatchObject({ ok: true });
  f.sql.exec("DELETE FROM wires WHERE id='bots'");
  f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
  f.changed();
  const { text } = await page(f, "member.set", set("judges", "Judges", ["owner", memberId]));
  expect(text).not.toContain("came here on a request of bot");
});

describe("nobody approves what gives them more", () => {
  scenario("an owner with a second login can approve for that login", async (f) => {
    setUp(f);
    person(f, "jo-phone", "Jo on the phone");
    account(f, "jos", "Jo", "jo", "jo-phone");
    group(f, "family", "Family");
    f.grant("garden", "family");
    f.unshare();
    f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
    f.changed();
    const asked = await f.op("bot", "member.set", set("family", "Family", ["jo-phone"]));
    expect(asked.error?.message ?? "").toBe("");
    expect(asked.askId).toBeDefined();
  });
  scenario("for an hour is less than for good", async (f) => {
    setUp(f);
    group(f, "family", "Family");
    f.grant("garden", "family");
    f.grant("garden", "sam", { endsAt: Date.now() + 3_600_000 });
    f.grant("kitshn", "sam", { ops: ["member.*"] });
    f.unshare();
    f.grant("kitshn", "bot", { id: "bots", asks: "sam" });
    f.changed();
    const asked = await f.op("bot", "member.set", set("family", "Family", ["sam"]));
    expect((await answer(f, "sam", asked.askId)).ok).toBe(false);
    expect(await answer(f, "owner", asked.askId)).toMatchObject({ ok: true });
  });
  scenario("an invite for a device of their own", async (f) => {
    setUp(f);
    f.sites.cloudflare = (async () => []) as never;
    (f.site() as unknown as { deviceApp(): boolean }).deviceApp = () => true;
    person(f, "sam-agent", "Agent of Sam", "token");
    account(f, "sams", "Sam and agent", "sam", "sam-agent");
    f.grant("kitshn", "sam", { ops: ["device.*"] });
    f.unshare();
    f.grant("kitshn", "sam-agent", { id: "agents", asks: "sam" });
    f.changed();
    const asked = await f.as({ verifier: "token", externalId: "sam-agent.access" }, "device.invite", {
      name: "Pixel",
      memberSetId: "owners",
    });
    expect((await answer(f, "sam", asked.askId)).ok).toBe(false);
    expect(await answer(f, "owner", asked.askId)).toMatchObject({ ok: true });
  });
});

describe("while Cloudflare is slow", () => {
  type Kind = "nobody" | "one approver" | "several";
  const events: Record<string, (f: Fixture, askId?: string) => Promise<unknown>> = {
    "Sign out everywhere": (f) => f.post("owner", "/api/sessions/sign-out-all", "{}"),
    "taken back": async (f, askId) => askId && f.op("bot", "ask.cancel", { askId }),
    "a Pause and Resume": async (f) => {
      await f.op("owner", "pause.set", { paused: true });
      await f.op("owner", "pause.set", { paused: false });
    },
  };
  for (const kind of ["nobody", "one approver", "several"] as const satisfies readonly Kind[])
    for (const [why, event] of Object.entries(events))
      for (const fails of [false, true]) {
        // A code that needed nobody has no request, and waits through a Pause.
        if (kind === "nobody" && why !== "Sign out everywhere") continue;
        scenario(
          `${kind}: ${why}, ${fails ? "and Cloudflare fails" : "then Cloudflare answers"}`,
          async (f) => {
            setUp(f);
            group(f, "family", "Family");
            let during: (() => Promise<unknown>) | null = null;
            let broken = false;
            const made: string[] = [];
            f.sites.cloudflare = (async (method: string, path: string) => {
              if (method === "GET") return [];
              if (method === "POST" && path.endsWith("/service_tokens")) {
                const run = during;
                during = null;
                await run?.();
                if (broken) {
                  broken = false;
                  throw new Error("Cloudflare is down");
                }
                made.push("token");
                return { id: "cf", client_id: "pixel.access", client_secret: "SECRET" };
              }
              return {};
            }) as never;
            if (kind !== "several") {
              f.unshare();
              f.grant("kitshn", "bot", { id: "bots", ...(kind === "nobody" ? {} : { asks: "jo" }) });
            }
            f.changed();
            const site = f.site() as unknown as {
              deviceApp(): boolean;
              publicJoin(request: Request): Promise<Response>;
            };
            site.deviceApp = () => true;
            const invite = () => f.op("bot", "device.invite", { name: "Pixel", memberSetId: "family" });
            let got = await invite();
            const { askId } = got;
            if (kind !== "nobody") {
              if (kind === "several") await both(f, askId);
              else expect(await answer(f, "jo", askId)).toMatchObject({ ok: true });
              got = await invite();
            }
            expect(got, JSON.stringify(got)).toMatchObject({ ok: true });
            const pair = () =>
              site.publicJoin(
                new Request("https://home.example.com/join/device", {
                  method: "POST",
                  body: JSON.stringify({ code: got.data.code, device: "Pixel 9" }),
                }),
              );
            let said: unknown;
            during = async () => (said = await event(f, askId));
            broken = fails;
            const first = await pair();
            const second = await pair();
            const told = said instanceof Response ? said.status : JSON.stringify(said);
            const joined = f.sql
              .exec("SELECT id FROM members WHERE external_id='pixel.access'")
              .toArray().length;
            expect(
              { first: first.status === 200, second: second.status === 200, joined },
              `event said ${told}`,
            ).toEqual({
              first: false,
              second: false,
              joined: 0,
            });
            if (askId !== undefined && why === "taken back") expect(said).toMatchObject({ ok: true });
          },
        );
      }
});

describe("an Undo", () => {
  const leaf = (id: string, name: string, more: object = {}) => ({
    kind: "leaf",
    memberId: id,
    name,
    verifier: "person",
    externalId: id + "@example.com",
    ...more,
  });
  /** `before` stands, jo changes it, and bot asks to undo that. */
  const undo = async (f: Fixture, op: string, input: object) => {
    f.unshare();
    f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
    f.changed();
    const done = await f.op("jo", op, input);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    const call = { changeId: done.data.changeId };
    const { lines, askId } = await page(f, "change.undo", call);
    return { call, askId, lines: lines.filter((each) => each && !each.startsWith("detail: ")) };
  };
  const cases: Record<
    string,
    { title: string; before: (f: Fixture) => void; op?: string; input: object; says: readonly string[] }
  > = {
    "makes somebody an approver again": {
      title: "Undo: Took Sam out of Judges",
      before: (f) => {
        f.grant("yard", "kim", { asks: "judges" });
        addMemberEdge(f.sql, "judges", "sam");
      },
      input: set("judges", "Judges", ["owner"]),
      says: [
        "power: Sam (sam@example.com) can then approve requests for: Yard",
        "change: Add to Judges: Sam",
      ],
    },
    "makes somebody an owner again": {
      title: "Undo: Took Sam out of Owners",
      before: (f) => addMemberEdge(f.sql, "owners", "sam"),
      input: set("owners", "Owners", ["owner"]),
      says: ["power: Sam (sam@example.com) can then do everything here.", "change: Add to Owners: Sam"],
    },
    "puts a login back into its account": {
      title: "Undo: Took Helper out of Sam",
      before: (f) => {
        person(f, "helper", "Helper", "token");
        account(f, "sams", "Sam", "sam", "helper");
      },
      input: { kind: "identity", memberId: "sams", name: "Sam", leafIds: ["sam"] },
      says: ["power: Helper (an agent or a device) then acts as Sam.", "change: Add to Sam: Helper"],
    },
    "takes a login out of its account again": {
      title: "Undo: Added Helper to Sam",
      before: (f) => {
        person(f, "helper", "Helper", "token");
        account(f, "sams", "Sam", "sam");
        addMemberEdge(f.sql, "judges", "helper");
        f.grant("yard", "sam", { asks: "judges" });
      },
      input: { kind: "identity", memberId: "sams", name: "Sam", leafIds: ["sam", "helper"] },
      says: [
        "power: Helper (an agent or a device) then counts as somebody else than Sam, and can approve requests of Sam for: Yard",
        "change: Take out of Sam: Helper",
      ],
    },
    "brings an address back": {
      title: "Undo: Changed the sign-in of Sam",
      before: () => {},
      input: leaf("sam", "Sam", { externalId: "new@example.com" }),
      says: [
        "power: Whoever signs in as sam@example.com then acts as Sam, and new@example.com no longer does.",
      ],
    },
    "brings somebody back": {
      title: "Undo: Deleted Sam",
      before: (f) => addMemberEdge(f.sql, "owners", "sam"),
      op: "member.delete",
      input: { memberId: "sam" },
      says: [
        "power: Sam (sam@example.com) can then do everything here.",
        "change: Bring back Sam",
        "change: Add to Owners: Sam",
      ],
    },
    "gives a name back": {
      title: "Undo: Renamed Sam to Samuel",
      before: () => {},
      input: leaf("sam", "Samuel"),
      says: ["change: Rename Samuel to Sam"],
    },
  };
  for (const [what, { title, before, op = "member.set", input, says }] of Object.entries(cases))
    scenario(`that ${what}`, async (f) => {
      setUp(f);
      before(f);
      const { lines, askId, call } = await undo(f, op, input);
      for (const each of says) expect(lines).toContain(each);
      expect(lines[0]).toBe(title);
      expect(lines[1]).toMatch(/^change: jo made this change: \d+ \w+ 20\d\d, [\d:]+ UTC$/);
      // The red part says it, so no line repeats it.
      expect(lines.join("\n")).not.toContain("gains control via Owners");
      expect(lines.filter((each) => each!.startsWith("power: "))).toEqual(
        says.filter((each) => each.startsWith("power: ")),
      );
      expect(await answer(f, "jo", askId)).toMatchObject({ ok: true });
      const ran = await f.op("bot", "change.undo", call);
      expect(ran, JSON.stringify(ran)).toMatchObject({ ok: true });
    });
  scenario("that gives a login its Access token back", async (f) => {
    setUp(f);
    putMember(f.sql, {
      kind: "leaf",
      id: "tablet",
      verifier: "token",
      externalId: "tablet.access",
      body: { name: "Tablet", serviceTokenId: "old-token" },
    });
    const next = leaf("tablet", "Tablet", {
      verifier: "token",
      externalId: "tablet.access",
      serviceTokenId: "new-token",
    });
    const { lines } = await undo(f, "member.set", next);
    expect(lines).toContain("power: Whoever holds the Access token old-token then opens what Tablet opens.");
  });
  scenario("asks everybody whom the share names, and changes nothing before the last yes", async (f) => {
    setUp(f);
    addMemberEdge(f.sql, "owners", "sam");
    f.changed();
    const done = await f.op("jo", "member.set", set("owners", "Owners", ["owner"]));
    const call = () => f.op("bot", "change.undo", { changeId: done.data.changeId });
    const inOwners = () =>
      f.sql.exec("SELECT 1 FROM member_edges WHERE member_id='sam' AND set_id='owners'").toArray().length;
    const { askId } = await call();
    expect(askId).toBeTruthy();
    await f.approve("owner", askId);
    expect([(await call()).askId, inOwners()]).toEqual([askId, 0]);
    await f.approve("jo", askId);
    await call();
    expect(inOwners()).toBe(1);
  });
  scenario("nobody approves the one that gives them more", async (f) => {
    setUp(f);
    addMemberEdge(f.sql, "owners", "sam");
    f.grant("kitshn", "sam", { ops: ["member.*", "change.*"] });
    f.unshare();
    f.grant("kitshn", "bot", { id: "bots", asks: "sam" });
    f.changed();
    const done = await f.op("jo", "member.set", set("owners", "Owners", ["owner"]));
    const asked = await f.op("bot", "change.undo", { changeId: done.data.changeId });
    expect((await answer(f, "sam", asked.askId)).ok).toBe(false);
    expect(await answer(f, "owner", asked.askId)).toMatchObject({ ok: true });
  });
  scenario("of a change of two people names both", async (f) => {
    setUp(f);
    person(f, "ann", "Ann");
    for (const id of ["ann", "sam"]) addMemberEdge(f.sql, "owners", id);
    const { lines } = await undo(f, "member.set", set("owners", "Owners", ["owner"]));
    expect(lines[0]).toMatch(/^Undo: Took (Ann and Sam|Sam and Ann) out of Owners$/);
    expect(lines.join("\n")).toMatch(/Add to Owners: (Ann and Sam|Sam and Ann)/);
  });
  scenario(
    "of anything else has the words of History, and the plain title for whoever does not read it",
    async (f) => {
      setUp(f);
      f.unshare();
      f.grant("yard", "kim");
      f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
      f.changed();
      const done = await f.op("jo", "room.rename", { roomId: "yard", name: "Lawn" });
      const call = { changeId: done.data.changeId };
      expect((await page(f, "change.undo", call)).lines[0]).toBe('Undo: "Renamed Lawn"');
      f.sql.exec("DELETE FROM request_parents");
      f.sql.exec("DELETE FROM wires WHERE id='bots'");
      f.grant("yard", "bot", { id: "bots", asks: "kim" });
      f.changed();
      const { lines } = await page(f, "change.undo", call, "bot", "kim");
      expect(lines.join("\n")).not.toMatch(/Undo: |made this change/);
    },
  );
  scenario("an approval ends when somebody gets the duty in between", async (f) => {
    setUp(f);
    addMemberEdge(f.sql, "judges", "sam");
    const { askId, call } = await undo(f, "member.set", set("judges", "Judges", ["owner"]));
    expect(await answer(f, "jo", askId)).toMatchObject({ ok: true });
    f.grant("yard", "kim", { asks: "judges" });
    f.changed();
    const again = await f.op("bot", "change.undo", call);
    expect(again.askId).toBeDefined();
    expect(again.askId).not.toBe(askId);
  });
});
