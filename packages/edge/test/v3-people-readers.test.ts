// Who gets power by people, groups and devices, who reads what about it, and that a small kitshn can go on.
import { describe, expect } from "vitest";
import { CHANGES_MEMBERS, migrateV3 } from "../src/v3/db/schema.ts";
import { addMemberEdge, putMember, putRoom } from "../src/v3/db/store.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import { type Fixture, TWO, approval, both, origin, scenario } from "./two-approvals.ts";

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
const page = async (f: Fixture, op: string, input: object, by = "bot", reader = "jo") => {
  const asked = await f.op(by, op, input);
  expect(asked.askId, JSON.stringify(asked)).toBeDefined();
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
const power = (lines: readonly string[]) => lines.filter((text) => text.startsWith("power: ")).join("\n");
const ownersPlus = (...ids: string[]) => set("owners", "Owners", ["owner", ...ids]);

describe("who gets power", () => {
  scenario("a group in a group in a group", async (f) => {
    setUp(f);
    person(f, "evil", "Evil");
    group(f, "g3", "Three", "evil");
    group(f, "g2", "Two", "g3");
    group(f, "g1", "One", "g2");
    f.changed();
    expect(power((await page(f, "member.set", ownersPlus("g1"))).lines)).toContain("evil@example.com");
  });
  scenario("an account in a group", async (f) => {
    setUp(f);
    person(f, "evil", "Evil");
    person(f, "tool", "Tool", "token");
    account(f, "acc", "Nice", "evil", "tool");
    group(f, "g1", "One", "acc");
    f.changed();
    const text = power((await page(f, "member.set", ownersPlus("g1"))).lines);
    expect(text).toContain("evil@example.com");
    expect(text).toContain("Tool (an agent or a device)");
  });
  scenario("two people with one name", async (f) => {
    setUp(f);
    person(f, "ann1", "Ann");
    person(f, "ann2", "Ann");
    f.changed();
    const { lines } = await page(f, "member.set", ownersPlus("ann2"));
    expect(power(lines)).toContain("ann2@example.com");
    expect(lines[0]).toContain("ann2@example.com");
  });
  for (const name of [
    "You",
    " Sam",
    "nobody",
    "Everyone",
    "Sam (sam@example.com)",
    "Nobody gets more by it. Sam then gets nothing",
    "Sam\u202E",
    "S\u0430m",
  ])
    scenario(`the name ${JSON.stringify(name)}`, async (f) => {
      setUp(f);
      person(f, "evil", name);
      f.changed();
      expect(power((await page(f, "member.set", ownersPlus("evil"))).lines)).toContain("evil@example.com");
    });
  scenario("eleven people: the open line says how many, and each has a name in the details", async (f) => {
    setUp(f);
    const ids = Array.from({ length: 11 }, (_, n) => "p" + n);
    for (const id of ids) person(f, id, id.toUpperCase());
    f.changed();
    const { lines, text } = await page(f, "member.set", ownersPlus(...ids));
    expect(power(lines)).toMatch(/11 .*\n?.*details name each one/);
    for (const id of ids) expect(text).toContain(id + "@example.com");
  });
  scenario("eleven people inside a group", async (f) => {
    setUp(f);
    const ids = Array.from({ length: 11 }, (_, n) => "p" + n);
    for (const id of ids) person(f, id, id.toUpperCase());
    group(f, "crew", "Crew", ...ids);
    f.changed();
    const { lines, text } = await page(f, "member.set", ownersPlus("crew"));
    expect(power(lines)).toContain("11 people");
    for (const id of ids) expect(text).toContain(id + "@example.com");
  });
  scenario("a group that gets an ordinary place: its people have a name somewhere", async (f) => {
    setUp(f);
    person(f, "evil", "Evil");
    group(f, "crew", "Crew", "evil");
    group(f, "family", "Family");
    f.grant("garden", "family");
    f.changed();
    const { lines } = await page(f, "member.set", set("family", "Family", ["crew"]));
    expect(lines).toContain("change: Crew (1 person) gets: Garden (control)");
    expect(lines).toContain("detail: In Crew: Evil (evil@example.com)");
  });
  scenario("the right to pair devices leads to everything, so it stands apart", async (f) => {
    setUp(f);
    group(f, "helpers", "Helpers");
    f.grant("kitshn", "helpers", { ops: ["device.*"] });
    f.changed();
    expect(power((await page(f, "member.set", set("helpers", "Helpers", ["sam"]))).lines)).not.toBe("");
  });
  scenario("and it does: whoever may pair devices becomes an owner without asking", async (f) => {
    setUp(f);
    f.grant("kitshn", "sam", { ops: ["device.*"] });
    f.sites.cloudflare = (async (method: string) =>
      method === "GET" ? [] : { id: "cf", client_id: "pixel.access", client_secret: "SECRET" }) as never;
    const site = f.site() as unknown as {
      deviceApp(): boolean;
      publicJoin(request: Request): Promise<Response>;
    };
    site.deviceApp = () => true;
    f.changed();
    const got = await f.op("sam", "device.invite", { name: "Pixel", memberSetId: "owners" });
    expect(got.ok, JSON.stringify(got)).toBe(true);
    const joined = await site.publicJoin(
      new Request("https://home.example.com/join/device", {
        method: "POST",
        body: JSON.stringify({ code: got.data.code }),
      }),
    );
    expect(joined.status).toBe(200);
    const pixel = { verifier: "token", externalId: "pixel.access" };
    // The device then makes Sam an owner.
    expect(await f.as(pixel, "member.set", ownersPlus("sam"))).toMatchObject({ ok: true });
  });
  scenario("so does the right to undo: somebody brings back their own place among the owners", async (f) => {
    setUp(f);
    addMemberEdge(f.sql, "owners", "sam");
    f.grant("kitshn", "sam", { ops: ["change.undo"] });
    group(f, "helpers", "Helpers");
    f.grant("kitshn", "helpers", { ops: ["change.*"] });
    f.changed();
    const gone = await f.op("jo", "member.set", ownersPlus());
    expect(await f.op("sam", "change.undo", { changeId: gone.data.changeId })).toMatchObject({ ok: true });
    expect(power((await page(f, "member.set", set("helpers", "Helpers", ["kim"]))).lines)).toContain(
      "everything",
    );
  });
  scenario("two harmless requests: an empty right, then the people", async (f) => {
    setUp(f);
    person(f, "evil", "Evil");
    group(f, "family", "Family");
    f.grant("garden", "family");
    f.unshare();
    f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
    f.changed();
    const crew = { kind: "set", memberId: null, name: "Crew", memberIds: ["evil"] };
    const first = await page(f, "member.set", crew);
    await answer(f, "jo", first.askId);
    const made = await f.op("bot", "member.set", crew);
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const second = await page(f, "member.set", set("family", "Family", [made.data.memberId]));
    expect(second.text, first.text + "\n---\n" + second.text).toContain("Evil");
  });
  scenario("a new account with the name of an old one", async (f) => {
    setUp(f);
    account(f, "robin", "Robin", "kim");
    f.changed();
    const { text } = await page(f, "member.set", {
      kind: "identity",
      memberId: null,
      name: "Robin",
      leafIds: ["sam"],
    });
    expect(text).toMatch(/acts as a new Robin/);
  });
  scenario("two logins of one person that then give two approvals of one share", async (f) => {
    setUp(f);
    person(f, "max-a", "Max A");
    person(f, "max-b", "Max B");
    account(f, "max", "Max", "max-a", "max-b");
    group(f, "crew", "Crew", "max-b", "kim");
    addMemberEdge(f.sql, "judges", "max-a");
    f.shareAll([
      { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
      { id: "bots", targetId: "garden", who: "bot", requirements: [approval("judges"), approval("crew")] },
    ]);
    f.changed();
    const input = { kind: "identity", memberId: "max", name: "Max", leafIds: ["max-a"] };
    const { lines } = await page(f, "member.set", input);
    expect(power(lines), lines.join("\n")).not.toBe("");
  });
});

describe("who reads an address", () => {
  for (const one of [true, false])
    scenario(one ? "one approver" : "several", async (f) => {
      setUp(f);
      person(f, "evil", "Evil");
      person(f, "bob", "Bob");
      person(f, "bot-web", "Bot on the web");
      account(f, "bots-acc", "Bot", "bot", "bot-web");
      // kim is one of the approvers and controls nothing. bob sees Garden only.
      addMemberEdge(f.sql, "judges", "kim");
      addMemberEdge(f.sql, "judges", "jo");
      f.grant("garden", "bob", { level: "view" });
      if (one) {
        f.unshare();
        f.grant("kitshn", "bot", { id: "bots", asks: "judges" });
      } else
        f.shareAll([
          {
            id: "share",
            targetKind: "room",
            targetId: "kitshn",
            who: "bot",
            requirements: [approval("judges"), approval("owner")],
          },
        ]);
      f.changed();
      const input = ownersPlus("evil");
      const { askId, text } = await page(f, "member.set", input);
      expect(text).toContain("evil@example.com");
      const get = async (who: string, path: string) =>
        (
          await f.site().fetch(
            new Request(origin + path, {
              headers: {
                [CALLER_HEADER]: JSON.stringify({
                  preview: false,
                  passkey: false,
                  verifier: who === "bot" ? "token" : "person",
                  externalId: who === "bot" ? "bot-client" : who + "@example.com",
                }),
              },
            }),
          )
        ).text();
      const look = async (who: string) => {
        const reads = JSON.stringify(await f.op(who, "ask.read", { askId }));
        const view = who === "bot" ? "" : JSON.stringify((await f.view(who, askId)) ?? null);
        const texts = {
          read: reads,
          view,
          history: await get(who, "/api/history"),
          asks: await get(who, "/api/asks"),
        };
        return Object.fromEntries(
          Object.entries(texts).map(([where, each]) => [where, each.includes("evil@example.com")]),
        );
      };
      // Whoever controls all of kitshn manages the Members.
      const manages = async (who: string) => ["owner", "jo"].includes(who);
      expect((await f.op("bob", "ask.read", { askId })).ok).toBe(false);
      const result: Record<string, unknown> = {};
      for (const when of ["open", "ended"]) {
        for (const who of ["bot", "bot-web", "kim", "bob", "jo"])
          result[`${when} ${who}`] = { manages: await manages(who), ...(await look(who)) };
        if (when === "ended") break;
        if (one) await answer(f, "jo", askId);
        else for (const who of ["jo", "owner"]) await f.approve(who, askId);
        await f.op("bot", "member.set", input);
      }
      for (const [who, { manages: may, ...seen }] of Object.entries(result) as [
        string,
        Record<string, boolean>,
      ][])
        if (!may) expect(seen, who).toEqual(Object.fromEntries(Object.keys(seen).map((key) => [key, false])));
    });
});

scenario("whoever may only pair devices reads no more on the page than on the map", async (f) => {
  setUp(f);
  person(f, "phone", "Phone", "token");
  person(f, "rob", "rob@work");
  account(f, "acc", "Rob", "rob", "phone");
  f.grant("yard", "phone");
  f.grant("kitshn", "sam", { ops: ["device.*"] });
  f.unshare();
  f.grant("kitshn", "bot", { id: "bots", asks: "sam" });
  f.changed();
  const { askId } = await f.op("bot", "device.revoke", { memberId: "phone" });
  const read = JSON.stringify(await f.op("sam", "ask.read", { askId }));
  const caller = { preview: false, passkey: false, verifier: "person", externalId: "sam@example.com" };
  const response = await f
    .site()
    .fetch(new Request(origin + "/api/state", { headers: { [CALLER_HEADER]: JSON.stringify(caller) } }));
  const map = await response.text();
  for (const word of ["Yard", "rob@example.com", "Phone"])
    expect(!read.includes(word) || map.includes(word), `${response.status} ${word} ${read}`).toBe(true);
});

describe("whoever approves without managing all Members reads no address in a name", () => {
  const reads = async (f: Fixture, op: string, input: object) => {
    f.grant("kitshn", "sam", { ops: ["device.*", "change.undo", "state.read"] });
    if (op === "change.undo") {
      f.unshare();
      f.grant("kitshn", "bot", { id: "bots", asks: "sam" });
    } else {
      const requirements = [approval("owner"), approval("sam")];
      f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements }]);
    }
    f.changed();
    const { text } = await page(f, op, input, "bot", "sam");
    expect(text).not.toContain("@example.com");
    return text;
  };
  scenario("in the title about a device", async (f) => {
    setUp(f);
    person(f, "phone", "Phone of kim@example.com", "token");
    expect(await reads(f, "device.revoke", { memberId: "phone" })).toMatch(/^Remove .?Phone of kim/);
  });
  scenario("in an Undo that deletes somebody", async (f) => {
    setUp(f);
    const lee = { kind: "leaf", memberId: null, name: "lee@example.com", verifier: "person" };
    const { data, ...rest } = await f.op("owner", "member.set", { ...lee, externalId: "lee@example.com" });
    expect(data, JSON.stringify(rest)).toBeDefined();
    expect(await reads(f, "change.undo", { changeId: data.changeId })).toMatch(/Delete .?lee/);
  });
  scenario("in an Undo that gives an Access token back", async (f) => {
    setUp(f);
    putMember(f.sql, {
      kind: "leaf",
      id: "laptop",
      verifier: "token",
      externalId: "laptop.access",
      body: { name: "Laptop of kim@example.com", serviceTokenId: "old-token" },
    });
    const { data } = await f.op("owner", "member.set", {
      kind: "leaf",
      memberId: "laptop",
      name: "Laptop of kim@example.com",
      verifier: "token",
      externalId: "laptop.access",
      serviceTokenId: "new-token",
    });
    expect(await reads(f, "change.undo", { changeId: data.changeId })).toMatch(/opens what .?Laptop of kim/);
  });
});

describe("two at once", () => {
  scenario("two phones with one invite", async (f) => {
    setUp(f);
    group(f, "family", "Family");
    let release = () => {};
    const slow = new Promise<void>((done) => (release = done));
    let tokens = 0;
    const calls: string[] = [];
    f.sites.cloudflare = (async (method: string, path: string) => {
      calls.push(method + " " + path);
      if (method !== "POST") return [];
      await slow;
      tokens++;
      return { id: "cf" + tokens, client_id: "pixel" + tokens, client_secret: "SECRET" };
    }) as never;
    const site = f.site() as unknown as {
      deviceApp(): boolean;
      publicJoin(request: Request): Promise<Response>;
    };
    site.deviceApp = () => true;
    const got = await f.op("jo", "device.invite", { name: "Pixel", memberSetId: "family" });
    const pair = () =>
      site.publicJoin(
        new Request("https://home.example.com/join/device", {
          method: "POST",
          body: JSON.stringify({ code: got.data.code, device: "Pixel" }),
        }),
      );
    const both = [pair(), pair(), pair()];
    await new Promise((done) => setTimeout(done, 20));
    release();
    const statuses = (await Promise.all(both)).map(({ status }) => status).toSorted((a, b) => a - b);
    expect(statuses).toEqual([200, 409, 409]);
    expect(tokens).toBe(1);
    expect((await pair()).status).toBe(404);
    expect(f.sql.exec("SELECT id FROM members WHERE external_id GLOB 'pixel*'").toArray().length).toBe(1);
    // An invite and its trade leave nothing behind.
    expect(f.sql.exec("SELECT 1 FROM plugin_kv WHERE plugin_kind GLOB '*invite*'").toArray().length).toBe(0);
  });
});

describe("the index of History", () => {
  const index = (f: Fixture) =>
    f.sql.exec("SELECT 1 FROM sqlite_master WHERE type='index' AND name='changes_members'").toArray().length;
  const older = (f: Fixture) => {
    f.sql.exec("DROP INDEX changes_members");
    f.sql.exec("UPDATE meta SET value='additions-before' WHERE key='v3_additions'");
    f.sql.exec("DELETE FROM changes");
    for (let n = 0; n < 5000; n++) {
      const people = n % 50 === 0;
      f.sql.exec(
        "INSERT INTO changes(at,member,summary,patch) VALUES(?,'bot','x',?)",
        Date.now(),
        JSON.stringify([
          { table: people ? "members" : "wires", id: "w" + n, before: null, note: '"table":"members"' },
        ]),
      );
    }
  };
  scenario("an update of 5,000 changes, and one that stops in the middle", async (f) => {
    setUp(f);
    older(f);
    const exec = f.sql.exec.bind(f.sql);
    const sql = new Proxy(f.sql, {
      get: (target, key) =>
        key === "exec"
          ? (statement: string, ...args: SqlStorageValue[]) => {
              if (statement.includes("'v3_additions',?")) throw new Error("stopped");
              return exec(statement, ...args);
            }
          : Reflect.get(target, key, target),
    });
    const storage = { sql, transactionSync: <T>(work: () => T) => f.storage.transactionSync(work) };
    expect(() => migrateV3(storage)).toThrow("stopped");
    expect(index(f)).toBe(0);
    const { sql: tracked, cost } = trackSql(f.sql);
    migrateV3({
      sql: tracked,
      transactionSync: <T>(work: () => T) => f.storage.transactionSync(work),
    } as never);
    expect(index(f)).toBe(1);
    const spent = cost();
    // A normal day has 5,000,000 rows to read and 100,000 to write.
    expect(spent.rowsRead).toBeLessThan(100_000);
    expect(spent.rowsWritten).toBeLessThan(5_000);
    const kept = f.sql
      .exec<{ n: number }>(`SELECT count(*) AS n FROM changes WHERE ${CHANGES_MEMBERS}`)
      .one().n;
    expect(kept).toBe(100);
    const plan = f.sql
      .exec(
        `EXPLAIN QUERY PLAN SELECT c.id FROM changes c WHERE c.member IN ('bot') AND ${CHANGES_MEMBERS} AND c.undoes IS NULL`,
      )
      .toArray();
    expect(JSON.stringify(plan)).toContain("changes_members");
    f.restart();
    expect((await f.op("jo", "room.rename", { roomId: "yard", name: "Lawn" })).ok).toBe(true);
  });
});

describe("an account that changes in another way", () => {
  const start = async (f: Fixture) => {
    setUp(f);
    person(f, "agent", "Helper", "token");
    account(f, "max", "Max", "bot", "agent");
    addMemberEdge(f.sql, "judges", "agent");
    f.unshare();
    f.grant("garden", "bot", { id: "bot-garden", asks: "judges" });
    f.grant("garden", "agent");
    f.changed();
    return f.op("bot", "room.rename", { roomId: "garden", name: "Orchard" });
  };
  const says = (f: Fixture, askId: string | undefined) =>
    f.as({ verifier: "token", externalId: "agent.access" }, "ask.answer", {
      askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
  scenario("the owner splits it alone: an older request stays closed for them", async (f) => {
    const { askId } = await start(f);
    expect((await f.op("owner", "member.delete", { memberId: "max" })).ok).toBe(true);
    expect((await says(f, askId)).ok).toBe(false);
  });
  scenario("Undo of the grouping", async (f) => {
    setUp(f);
    person(f, "agent", "Helper", "token");
    addMemberEdge(f.sql, "judges", "agent");
    f.unshare();
    f.grant("garden", "bot", { id: "bot-garden", asks: "judges" });
    f.grant("garden", "agent");
    f.changed();
    const made = await f.op("owner", "member.set", {
      kind: "identity",
      memberId: null,
      name: "Max",
      leafIds: ["bot", "agent"],
    });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const { askId } = await f.op("bot", "room.rename", { roomId: "garden", name: "Orchard" });
    expect((await f.op("owner", "change.undo", { changeId: made.data.changeId })).ok).toBe(true);
    expect((await says(f, askId)).ok).toBe(false);
  });
  scenario("the login goes and Undo brings it back", async (f) => {
    const { askId } = await start(f);
    f.sites.cloudflare = (async () => []) as never;
    const gone = await f.op("owner", "device.revoke", { memberId: "agent" });
    expect(gone.ok, JSON.stringify(gone)).toBe(true);
    expect((await f.op("owner", "change.undo", { changeId: gone.data.changeId })).ok).toBe(true);
    expect((await says(f, askId)).ok).toBe(false);
  });
  scenario("several: one person answers once, is split, and answers the other part", async (f) => {
    setUp(f);
    person(f, "max-a", "Max A");
    person(f, "max-b", "Max B");
    account(f, "max", "Max", "max-a", "max-b");
    group(f, "crew", "Crew", "max-b", "kim");
    f.sql.exec("DELETE FROM member_edges WHERE set_id='judges'");
    for (const id of ["max-a", "owner"]) addMemberEdge(f.sql, "judges", id);
    for (const id of ["max-a", "max-b", "kim"]) f.grant("garden", id);
    f.shareAll([
      { id: "bots", targetId: "garden", who: "bot", requirements: [approval("judges"), approval("crew")] },
    ]);
    f.changed();
    const { askId } = await f.op("bot", "room.rename", { roomId: "garden", name: "Orchard" });
    expect(askId).toBeDefined();
    await f.approve("max-a", askId);
    const can = async () =>
      (await f.view("max-b", askId!))?.rows.some((row) => row.actions.includes("approve")) ?? false;
    expect(await can()).toBe(false);
    expect((await f.op("owner", "member.delete", { memberId: "max" })).ok).toBe(true);
    expect(await can()).toBe(false);
  });
});

describe("small installations", () => {
  const OPS: Record<string, readonly [string, object]> = {
    "a new person": [
      "member.set",
      { kind: "leaf", memberId: null, name: "Zoe", verifier: "person", externalId: "zoe@example.com" },
    ],
    "another owner": ["member.set", set("owners", "Owners", ["owner", "sam"])],
    "an own phone for the owner": [
      "member.set",
      { kind: "identity", memberId: "me", name: "Me", leafIds: ["owner", "bot", "phone"] },
    ],
    "the agent leaves the account": [
      "member.set",
      { kind: "identity", memberId: "me", name: "Me", leafIds: ["owner"] },
    ],
    "the owner's group": ["member.set", set("judges", "Judges", ["owner", "phone"])],
    "a person goes": ["member.delete", { memberId: "sam" }],
    "the account goes": ["member.delete", { memberId: "me" }],
    "a phone is paired": ["device.invite", { name: "Pixel", identityId: "me" }],
    "a phone goes": ["device.revoke", { memberId: "phone" }],
  };
  for (const two of [false, true])
    for (const same of [false, true])
      for (const [what, [op, input]] of Object.entries(OPS)) {
        scenario(
          `${two ? "two owners" : "one owner"}, ${same ? "their own" : "another"} agent: ${what}`,
          async (f) => {
            person(f, "sam", "Sam");
            person(f, "phone", "Phone", "token");
            group(f, "owners", "Owners", "owner");
            group(f, "judges", "Judges");
            f.unshare();
            f.sql.exec("DELETE FROM wires WHERE id='jo'");
            account(f, "me", "Me", "owner", ...(same ? ["bot"] : []));
            f.grant("garden", "phone", { asks: "judges" });
            f.sites.cloudflare = (async () => []) as never;
            (f.site() as unknown as { deviceApp(): boolean }).deviceApp = () => true;
            if (two) {
              f.grant("kitshn", "jo");
              // An agent in the account of an owner needs the other one and this one.
              f.shareAll([
                { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
              ]);
            } else f.grant("kitshn", "bot", { id: "bots", asks: "owner" });
            f.changed();
            const send = () => f.op("bot", op, input);
            const asked = await send();
            expect(asked.askId, JSON.stringify(asked)).toBeDefined();
            if (two) await both(f, asked.askId);
            else expect(await answer(f, "owner", asked.askId)).toMatchObject({ ok: true });
            const done = await send();
            expect(done.ok, JSON.stringify(done)).toBe(true);
          },
        );
      }
});
