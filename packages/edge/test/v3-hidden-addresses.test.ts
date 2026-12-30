// `state/addresses`: whoever does not manage all Members reads no address but their own. This walks through every
// operation and every read route as such a person, so a new one that shows an address fails here by itself.
import { Buffer } from "node:buffer";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { INTENT_HEADER, KITSHN_ROOM_ID, PLACE_EDGE_ID } from "@kitshn/core";
import { afterEach, expect, it, vi } from "vitest";
import { contracts } from "../scripts/operations.ts";
import {
  addMemberEdge,
  deleteWire,
  getAsk,
  getCard,
  putCard,
  putJob,
  putMember,
  putPluginKv,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { askPushes, writeDevices } from "../src/v3/kernel/parity.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { inputs } from "./op-inputs.ts";

afterEach(() => vi.restoreAllMocks());

const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  KITSHN_ZONE: "example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
  KITSHN_STORES_KEY: Buffer.alloc(32, 7).toString("base64"),
  KITSHN_V3_RECONCILE: "",
};
/** Nobody types it as the reader, so wherever it stands, kitshn showed it. */
const MARK = "@marked.example";
const SHOWS = /@(other\.)?marked\.example/;
/** Its domain too. Once nothing waits, it would give the whole address together with the name on the map. */
const LEAVES = /marked\.example/;
const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  who: "owner",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});
const READ_ROUTES = [
  "state",
  "layout",
  "plugins",
  "diagnostics",
  "usage",
  "installation",
  "addresses",
  "history",
  "changes",
  "jobs",
  "machines",
  "library",
  "notifications",
  "push",
  "sessions",
  "asks/pending",
  "asks/mine",
].map((name) => "/api/" + name);

const approve = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
type Answer = { ok: boolean; askId?: string; data?: { changeId?: string } };
type Setup = Awaited<ReturnType<typeof fixture>>;

async function fixture(state: DurableObjectState, before: readonly Wire[] = []) {
  stubAccessCerts();
  const { sql } = state.storage;
  const map = new ProductionKitshnV3(state, settings);
  const person = (id: string, externalId: string, name = id) =>
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId, body: { name } });
  // The reader, and an agent that asks them. Everybody else has a marked address.
  person("reader", "reader@example.com");
  putMember(sql, {
    kind: "leaf",
    id: "agent",
    verifier: "token",
    externalId: "agent",
    body: { name: "agent" },
  });
  person("owner", "owner" + MARK, "owner" + MARK);
  // Somebody who came as a guest keeps the address as their name.
  person("full", "full" + MARK, "full" + MARK);
  person("twin", "full@other.marked.example", "full@other.marked.example");
  putMember(sql, { kind: "set", id: "crew", body: { name: "Crew of owner" + MARK } });
  for (const id of ["full", "reader", "owner"]) addMemberEdge(sql, "crew", id);
  // Whoever asks can be named by an address too.
  person("zed", "zed" + MARK, "zed" + MARK);
  putRoom(sql, { id: "r1", name: "Garden", parentRoomId: null });
  putRoom(sql, { id: "r2", name: "Shed", parentRoomId: null });
  putCard(sql, card("c1", { roomId: "r1", name: "Plan" }));
  putCard(sql, card("m1", { roomId: "r1", name: "Box", capabilities: { place: {} } }));
  putWire(sql, wire("admin", {}));
  putWire(sql, wire("full", { who: "full", targetId: "r1", level: "view" }));
  putWire(sql, wire("agent", { who: "agent", targetId: "r1", asks: "crew" }));
  for (const each of before) putWire(sql, each);
  putWire(sql, wire("zed", { who: "zed", targetId: "r1", asks: "crew" }));
  putWire(sql, wire("box", { who: "full", targetKind: "card", targetId: "m1" }));
  const bindings = { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  const send = async (who: string, path: string, body?: unknown, more: Record<string, string> = {}) => {
    const at = Math.floor(Date.now() / 1000);
    const claims =
      who === "agent"
        ? { common_name: "agent" }
        : { email: who === "reader" ? "reader@example.com" : who + MARK };
    const token = await accessToken("admin", claims, { issuedAt: at, expiresAt: at + 300 });
    return worker.fetch(
      new Request(`https://${settings.KITSHN_HOST}${path}`, {
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        headers: { "cf-access-jwt-assertion": token, "content-type": "application/json", ...more },
      }),
      bindings,
    );
  };
  const op = async (who: string, name: string, input: unknown, why?: string) =>
    (
      await send(
        who,
        "/op/" + name,
        input,
        why === undefined ? {} : { [INTENT_HEADER]: encodeURIComponent(why) },
      )
    ).json<Answer>();
  const share = (name: string, more: object = {}) => ({
    targetKind: "card",
    targetId: "c1",
    who: [{ create: { verifier: "person", externalId: name + MARK } }],
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
    ...more,
  });
  const answer = (askId: string | undefined, yes: boolean) =>
    op("owner", "ask.answer", {
      askId,
      answer: yes ? "approve" : "deny",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });

  // What a kitshn holds after some weeks: guests, requests in each state, and changes that say an address.
  await op("owner", "wire.share", share("guest"));
  const why = (name: string) => "They asked me to share it with " + name + MARK;
  const [open, yes, no] = await Promise.all(
    ["asked", "allowed", "denied"].map((name) => op("agent", "wire.share", share(name), why(name))),
  );
  const deploy = await op(
    "agent",
    "deploy.ensure_card",
    {
      key: "app",
      cardId: "new-app",
      driver: "cf-worker",
      hostnames: [],
      envSummary: [],
      suggest: { room: "r1", wires: [{ who: { kind: "email", email: "deployed" + MARK }, level: "view" }] },
    },
    why("deployed"),
  );
  const notes = await op("agent", "card.set_tags", { cardId: "c1", tags: ["archived"] }, why("noted"));
  await answer(yes!.askId, true);
  await answer(no!.askId, false);
  // Somebody with an address for a name leaves things for others.
  expect(await op("full", "clipboard.write", { cardId: "m1", text: "Hello" })).toMatchObject({ ok: true });
  await op("owner", "wire.share", share("left"));
  const left = sql
    .exec<{ id: string }>("SELECT id FROM members WHERE external_id = ?", "left" + MARK)
    .one().id;
  const gone = await op("owner", "member.delete", { memberId: left });
  await op("owner", "change.undo", { changeId: gone.data!.changeId });
  await op("owner", "member.delete", { memberId: left });
  // Somebody else took the address meanwhile, so this Undo says why it cannot.
  await op("owner", "wire.share", share("left"));
  // A yes for an hour stands in History with what it was for.
  const hour = await op("zed", "card.set_data", { cardId: "c1", notes: "Hour" }, why("hour"));
  await op("owner", "ask.answer", { ...approve, askId: hour.askId, duration: "1h" });
  const job = {
    kind: "exec.run",
    caller: "full",
    progress: null,
    summary: null,
    createdAt: Date.now(),
  } as const;
  putJob(sql, { ...job, id: "j1", cardId: "c1", placeId: "m1", state: "failed" });
  putJob(sql, { ...job, id: "j2", cardId: "m1", placeId: "m1", state: "failed" });
  return {
    sql,
    send,
    op,
    share,
    answer,
    asks: [open, deploy, notes, yes, no].map((each) => each!.askId!),
    left,
  };
}

/** The input of each operation. One without a real input proves nothing, so a new one has to get it in op-inputs.ts. */
const allInputs = (storage: DurableObjectStorage): Record<string, object> => {
  const names = Object.keys(contracts(storage).all);
  expect(names.length).toBeGreaterThan(150);
  const shares = { wireId: null, targetKind: "card", targetId: "c1", who: "full", level: "view" };
  const call = {
    op: "wire.set",
    input: { ...shares, ops: null, needsPasskey: false, asks: "full", endsAt: null },
  };
  const all: Record<string, object> = {
    ...inputs,
    "clipboard.read": { cardId: "m1" },
    // Whoever only looks says so, and asks nobody.
    "secrets.names": { cardId: "c1", _passive: true },
    "state.access": { _passive: true, cardId: "c1" },
    "state.readiness": { _passive: true, call },
  };
  return Object.fromEntries(names.map((name) => [name, all[name] ?? { cardId: "c1" }]));
};

/** Everything that this Member can read or be told, by the place that says it. */
async function heard({ sql, send, asks }: Setup, storage: DurableObjectStorage) {
  const found = new Map<string, string>();
  const look = async (place: string, answer: Promise<Response>) => {
    const text = await (await answer).text();
    const at = text.search(LEAVES);
    if (at >= 0) found.set(place, text.slice(Math.max(0, at - 80), at + 20));
    return text;
  };
  const changes = sql.exec<{ id: number }>("SELECT id FROM changes").toArray();
  for (const path of [
    ...READ_ROUTES,
    "/api/diagnostics?cardId=c1",
    ...asks.flatMap((id) => ["/api/asks/" + id, "/asks/" + id]),
    ...changes.map(({ id }) => "/api/changes/" + id),
  ])
    await look("GET " + path, send("reader", path));
  const all: Record<string, object> = {
    // Before the reader writes there: it still holds what somebody else left.
    "clipboard.read": { cardId: "m1" },
    ...allInputs(storage),
    "change.undo": { changeId: String(changes.at(-1)!.id) },
  };
  const unread: string[] = [];
  const [c1, m1] = ["c1", "m1"].map((id) => getCard(sql, id)!);
  for (const [name, input] of Object.entries(all))
    for (const each of name === "ask.read" ? asks.map((askId) => ({ askId })) : [input, {}]) {
      const text = await look(name, send("reader", "/op/" + name, each));
      if (each === input && /Missing key|Expected .*\\n {2}at \[|_passive|No card [cm]1/.test(text))
        unread.push(name + ": " + text.slice(0, 300));
      // An operation that really deletes or changes a card leaves the next ones something to read.
      for (const each of [c1!, m1!]) putCard(sql, each);
    }
  expect(unread, "these need a real input in op-inputs.ts").toEqual([]);
  // What their own calls left in the queue.
  await look("GET /api/asks/mine after", send("reader", "/api/asks/mine"));
  await look("GET /api/history after", send("reader", "/api/history"));
  return found;
}

/** Opens the fixture in an object of its own. */
const inside = (test: (f: Setup, storage: DurableObjectStorage) => Promise<void>, before?: readonly Wire[]) =>
  runInDurableObject(
    (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
    async (object, state) => {
      Object.assign(object, { alarm: async () => {} });
      await test(await fixture(state, before), state.storage);
    },
  );
/** Nothing waits any more, so nobody has to decide about a typed address. */
const closeAll = async (f: Setup) => {
  for (const askId of f.asks) await f.answer(askId, false);
};
const scenario = (name: string, wires: readonly Wire[], test: (found: Map<string, string>) => void) =>
  it(
    name,
    () =>
      inside(async (f, storage) => {
        await closeAll(f);
        for (const each of wires) putWire(f.sql, each);
        test(await heard(f, storage));
      }),
    60_000,
  );

const nothing = (found: Map<string, string>) => expect([...found]).toEqual([]);

scenario(
  "nowhere, for somebody who reads the whole map and all of History",
  [
    wire("reads", {
      who: "reader",
      ops: [
        "state.*",
        "change.read",
        "ask.read",
        "diagnostics.read",
        "plugins.list",
        "identity.status",
        "jobs.*",
      ],
    }),
  ],
  nothing,
);
scenario(
  "nowhere, for somebody who controls one Room",
  [wire("room", { who: "reader", targetId: "r1" })],
  nothing,
);
scenario(
  "nowhere, for somebody who may only look",
  [wire("look", { who: "reader", targetId: "r1", level: "view" })],
  nothing,
);
scenario(
  "nowhere, for somebody who may look at everything",
  [wire("view", { who: "reader", level: "view" })],
  nothing,
);
scenario(
  "everywhere, for whoever manages all Members, so the marks are really there",
  [wire("owner-too", { who: "reader" })],
  (found) => {
    expect([...found.keys()]).toEqual(
      expect.arrayContaining(["GET /api/state", "GET /api/history", "state.read", "diagnostics.read"]),
    );
  },
);
scenario(
  "nowhere, for somebody who asks an owner for everything",
  [wire("asks", { who: "reader", asks: "owner" })],
  nothing,
);
scenario(
  "nowhere, for somebody who asks an owner about one Room",
  [wire("asks", { who: "reader", asks: "owner", targetId: "r1" })],
  nothing,
);

it(
  "whoever decides reads a typed address whole while the request waits, and not after",
  () =>
    inside(
      async ({ send, op, answer, asks }) => {
        const reads = async (askId: string, shows = SHOWS) => {
          const texts = {
            page: await (await send("reader", "/api/asks/" + askId)).text(),
            read: JSON.stringify(await op("reader", "ask.read", { askId })),
            history: JSON.stringify(
              (
                await (await send("reader", "/api/history")).json<{ items: { askId?: string }[] }>()
              ).items.filter((item) => item.askId === askId),
            ),
          };
          expect(texts.history).not.toBe("[]");
          return Object.values(texts).map((text) => shows.test(text));
        };
        const [open, deploy, notes, yes, no] = asks;
        // Whoever controls the Room can approve the deploy. A new person needs somebody who manages the Members.
        expect(await reads(deploy!)).toEqual([true, false, false]);
        // The reason of a caller stands in all three.
        expect(await reads(notes!)).toEqual([true, true, true]);
        // What it is about changed, so nobody can approve it any more.
        const tags = await op("agent", "card.set_tags", { cardId: "c1", tags: [] }, "For tags" + MARK);
        expect(await reads(tags.askId!)).toEqual([true, true, true]);
        await op("owner", "card.set_tags", { cardId: "c1", tags: ["disabled"] });
        expect(await reads(tags.askId!)).toEqual([false, false, false]);
        expect(await reads(open!)).toEqual([false, false, false]);
        await answer(open!, false);
        await answer(deploy!, false);
        await answer(notes!, false);
        for (const askId of [open, deploy, notes, yes, no])
          expect(await reads(askId!, LEAVES)).toEqual([false, false, false]);
        // The caller typed it, and keeps it.
        expect(JSON.stringify(await op("agent", "ask.read", { askId: no }))).toMatch(SHOWS);
      },
      [wire("room", { who: "reader", targetId: "r1" })],
    ),
  60_000,
);

it(
  "the page of every request names a caller without the address in their name",
  () =>
    inside(async (f, storage) => {
      await closeAll(f);
      putWire(f.sql, wire("room", { who: "reader", targetId: "r1" }));
      putWire(f.sql, wire("history", { who: "reader", ops: ["change.read"] }));
      putWire(f.sql, wire("zed-all", { who: "zed", asks: "crew" }));
      const changes = f.sql.exec<{ id: number }>("SELECT id FROM changes").toArray();
      const undos = changes.map(({ id }) => ["change.undo", { changeId: String(id) }] as const);
      const found: Record<string, string> = {};
      const asked: string[] = [];
      for (const [name, input] of [...Object.entries(allInputs(storage)), ...undos]) {
        const { askId } = await f.op("zed", name, input);
        if (!askId) continue;
        asked.push(name);
        const look = async () => {
          for (const text of [
            await (await f.send("reader", "/api/asks/" + askId)).text(),
            await (await f.send("reader", "/asks/" + askId)).text(),
            JSON.stringify(await f.op("reader", "ask.read", { askId })),
          ]) {
            const at = text.search(SHOWS);
            if (at >= 0) found[name] = text.slice(Math.max(0, at - 90), at + 20);
          }
        };
        await look();
        await f.op("zed", "ask.cancel", { askId });
        await look();
      }
      expect(asked.length).toBeGreaterThan(30);
      expect(found).toEqual({});
    }),
  60_000,
);

const phones = (sql: SqlStorage, ...who: string[]) => {
  const phone = { id: "p", endpoint: "https://push.example.com/", keys: { p256dh: "p", auth: "a" } };
  for (const each of who) writeDevices(sql, each, [{ ...phone, label: null, createdAt: 1 }]);
};

/** Each operation that takes the address of a person. */
const TYPES: Readonly<Record<string, (address: string, n: number) => object>> = {
  "wire.share": (address) => ({
    targetKind: "card",
    targetId: "c1",
    who: [{ create: { verifier: "person", externalId: address } }],
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  }),
  "member.set": (address) => ({
    memberId: null,
    kind: "leaf",
    name: "Somebody",
    verifier: "person",
    externalId: address,
  }),
  "deploy.ensure_card": (address, n) => ({
    key: "app",
    cardId: "typed-" + n,
    driver: "cf-worker",
    hostnames: [],
    envSummary: [],
    suggest: { room: "r1", wires: [{ who: { kind: "email", email: address }, level: "view" }] },
  }),
  "deploy.preview_ensure": (address, n) => ({
    cardId: "web",
    pr: n + 1,
    hostname: `pr-${n + 1}.example.com`,
    suggest: { wires: [{ who: { kind: "email", email: address }, level: "view" }] },
  }),
};
/** An answer in a form that is the same for each typed name, and for each time that somebody calls. */
const alike = (answer: unknown, name: string) =>
  JSON.stringify(answer)
    .replaceAll(name + "@", "#@")
    .replaceAll(name.toUpperCase() + "@", "#@")
    .replace(/typed-\d+/g, "typed")
    .replace(/pr-\d+|(?<=\bpr\W{1,3})\d+|#\d+/gi, "pr")
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "id")
    .replace(/(expiresAt|createdAt|at|validUntil)\\*":\d+/g, "")
    .replace(/[A-Za-z0-9_-]{40,}/g, "digest");
/** What the reader learns from a call and from the request that it makes. */
const learns = async (f: Setup, name: string, input: object) => {
  const answer = await f.op("reader", name, input);
  const text = JSON.stringify(answer);
  // An input that kitshn cannot read says nothing about the address in it.
  expect(text).not.toMatch(/Missing key|Expected |No card/);
  if (!answer.askId) return [answer];
  const read = [
    await (await f.send("reader", "/api/asks/" + answer.askId)).json(),
    await f.op("reader", "ask.read", { askId: answer.askId }),
  ];
  // Only ten can wait.
  await f.op("reader", "ask.cancel", { askId: answer.askId });
  return [answer, ...read];
};
const WORKER = { workload: { driver: "cf-worker", hostnames: [] } };
for (const [who, fields] of Object.entries({
  "asks an owner for everything": { asks: "owner" },
  "asks an owner about one Room": { asks: "owner", targetId: "r1" },
  "controls one Room": { targetId: "r1" },
  "controls everything but the Members": { ops: ["card.*", "room.*", "wire.*", "deploy.*", "state.*"] },
}))
  it(
    `nobody who ${who} learns from an answer whether a typed address has a Member`,
    () =>
      inside(async (f) => {
        putWire(f.sql, wire("typing", { who: "reader", ...fields }));
        putCard(f.sql, card("web", { roomId: "r1", capabilities: WORKER } as never));
        let n = 0;
        for (const [name, input] of Object.entries(TYPES)) {
          const said: string[] = [];
          // Guest has a share here, and full is a Member of long ago. Nobody has the third one.
          for (const person of ["guest", "full", "nobody"])
            said.push(alike(await learns(f, name, input(person + MARK, n++)), person));
          expect(said[0], name).toBe(said[2]);
          expect(said[1], name).toBe(said[2]);
        }
        // A recipe can also name a person, or who approves, and an address there is no name.
        for (const wires of [
          (address: string) => ({ who: { kind: "member", name: address }, level: "view" }),
          (address: string) => ({ who: { kind: "everyone" }, level: "view", asks: address }),
        ]) {
          const [known, unknown] = await Promise.all(
            ["full", "nobody"].map(async (person) => {
              const input = {
                ...TYPES["deploy.ensure_card"]!("", n++),
                suggest: { room: "r1", wires: [wires(person + MARK)] },
              };
              return alike(await learns(f, "deploy.ensure_card", input), person);
            }),
          );
          expect(known).toBe(unknown);
        }
      }),
    60_000,
  );

it(
  "the approver who manages the Members reads that an address is taken, and the caller does not",
  () =>
    inside(async ({ sql, send, op, answer }) => {
      putWire(sql, wire("typing", { who: "reader", asks: "owner" }));
      const input = TYPES["member.set"]!("full" + MARK, 0);
      const asked = await op("reader", "member.set", input);
      expect(asked.askId).toBeTruthy();
      const page = await (await send("owner", "/api/asks/" + asked.askId)).text();
      expect(page).toContain("Somebody here has this sign-in already");
      expect(JSON.stringify(await op("reader", "ask.read", { askId: asked.askId }))).not.toContain("already");
      await answer(asked.askId, true);
      const again = await op("reader", "member.set", input);
      expect(again).toMatchObject({ ok: false });
      expect(JSON.stringify(again)).not.toMatch(/already|holds|marked/);
    }),
  60_000,
);

it(
  "another fault of the call answers the same for a known and an unknown address, also when nobody can ask any more",
  () =>
    inside(async (f) => {
      putWire(f.sql, wire("typing", { who: "reader", asks: "owner" }));
      const faults: readonly ((address: string) => object)[] = [
        () => ({}),
        () => ({ memberId: "crew" }),
        () => ({ memberId: "nope" }),
        () => ({ memberId: "all:people" }),
        () => ({ memberId: "everyone" }),
        () => ({ memberId: "owner" }),
        () => ({ memberId: "agent" }),
        () => ({ serviceTokenId: "11111111-2222-3333-4444-555555555555" }),
        (address) => ({ externalId: address.toUpperCase() }),
        (address) => ({ externalId: " " + address }),
      ];
      const compare = async () => {
        const said = [];
        for (const [at, fault] of faults.entries()) {
          const [known, unknown] = await Promise.all(
            ["full", "nobo"].map(async (name) => {
              const address = name + MARK;
              const input = { ...TYPES["member.set"]!(address, 0), ...fault(address) };
              return alike(await learns(f, "member.set", input), name);
            }),
          );
          expect(known, `fault ${at}`).toBe(unknown);
          said.push(known);
        }
        return said;
      };
      const open = await compare();
      // Some of them ask, and some are refused before anybody is asked.
      expect(new Set(open.map((text) => text!.includes("askId"))).size).toBe(2);
      for (let n = 0; n < 10; n++) await f.op("reader", "card.set_data", { cardId: "c1", notes: "n" + n });
      expect((await compare()).join()).not.toContain("askId");
    }),
  60_000,
);

it(
  "a refusal names a guest without their address",
  () =>
    inside(async (f) => {
      putWire(f.sql, wire("typing", { who: "reader", asks: "owner" }));
      const guest = f.sql
        .exec<{ id: string }>("SELECT id FROM members WHERE external_id=?", "guest" + MARK)
        .one().id;
      putMember(f.sql, { kind: "identity", id: "account", body: { name: "account" + MARK } });
      addMemberEdge(f.sql, "account", "twin");
      const account = (...leafIds: string[]) => ({
        memberId: null,
        kind: "identity",
        name: "G",
        add: leafIds,
      });
      const refused: readonly (readonly [name: string, input: object, says: RegExp])[] = [
        ["member.set", { memberId: null, kind: "set", name: "G", add: [guest] }, /"guest is a guest/],
        ["member.set", account(guest), /"guest is a guest/],
        ["member.set", account("twin"), /"full is in the identity account\./],
        ["member.set", account("crew"), /and Crew of owner is a set/],
        [
          "member.set",
          { memberId: guest, kind: "leaf", name: "G", verifier: "token", externalId: "x" },
          /"guest is a guest/,
        ],
      ];
      for (const [name, input, says] of refused) {
        const text = JSON.stringify(await f.op("reader", name, input));
        expect(text).toMatch(says);
        expect(text).not.toMatch(SHOWS);
      }
    }),
  60_000,
);

it(
  "the answer to their own yes names nobody by an address",
  () =>
    inside(async (f) => {
      putWire(f.sql, wire("room", { who: "reader", targetId: "r1" }));
      const share = { ...f.share("x"), who: [{ memberId: "full" }], level: "use" };
      for (const [who, name, input, duration] of [
        ["agent", "wire.share", share, "once"],
        ["zed", "card.set_tags", { cardId: "c1", tags: ["disabled"] }, "1h"],
      ] as const) {
        const asked = await f.op(who, name, input);
        expect(asked.askId, JSON.stringify(asked)).toBeTruthy();
        const { askId } = asked;
        const yes = await f.op("reader", "ask.answer", { askId, ...approve, duration });
        expect(yes, JSON.stringify(yes)).toMatchObject({
          ok: true,
          data: { grants: { details: [expect.any(String)] } },
        });
        const back = await f.op("reader", "ask.answer", { askId, answer: "revoke" });
        expect(back).toMatchObject({ ok: true, data: { grants: { revoked: true } } });
        const read = await f.op("reader", "ask.read", { askId });
        expect(JSON.stringify([yes, back, read])).not.toMatch(SHOWS);
      }
    }),
  60_000,
);

it(
  "whoever can only deny reads where a typed address is, and never whose, also in the push",
  () =>
    inside(async (f) => {
      phones(f.sql, "reader", "owner");
      putWire(f.sql, wire("room", { who: "reader", targetId: "r1" }));
      const places = async (askId: string) => [
        await (await f.send("reader", "/api/asks/" + askId)).text(),
        JSON.stringify(await f.op("reader", "ask.read", { askId })),
      ];
      // Somebody has the first address, and nobody has the second one.
      const pages = [];
      for (const name of ["full", "nobody"]) {
        const { askId } = await f.op("agent", "wire.share", f.share(name), `For ${name + MARK}`);
        const texts = await places(askId!);
        for (const text of texts) {
          expect(text).toContain("somebody at marked.example");
          expect(text).not.toMatch(SHOWS);
        }
        pages.push(texts.map((text) => alike(text, name)));
        const pushes = askPushes(f.sql, loadGraph(f.sql), getAsk(f.sql, askId!)!, Date.now());
        const said = Object.fromEntries(
          pushes.flatMap(({ targets, message }) => targets.map(({ viewer }) => [viewer, message.body])),
        );
        expect(said["owner"]).toContain(name + MARK);
        expect(said["reader"] ?? "").not.toMatch(SHOWS);
        await f.answer(askId, false);
        expect((await places(askId!)).join()).not.toMatch(LEAVES);
      }
      expect(pages[0]).toEqual(pages[1]);
    }),
  60_000,
);

it(
  "whoever approves without managing Members learns neither from the page nor from the push who asks or is known",
  () =>
    inside(async (f) => {
      await closeAll(f);
      phones(f.sql, "reader");
      putWire(f.sql, wire("room", { who: "reader", targetId: "r1" }));
      const zed = await f.op("zed", "card.set_tags", { cardId: "c1", tags: ["archived"] });
      const [push] = askPushes(f.sql, loadGraph(f.sql), getAsk(f.sql, zed.askId!)!, Date.now());
      expect(push!.message.title).toMatch(/^zed wants to /);
      const bell = await (await f.send("reader", "/api/notifications")).text();
      expect(bell).toContain("zed wants to ");
      expect(bell).not.toMatch(SHOWS);
      const pages = [];
      for (const [n, name] of ["full", "nobody"].entries()) {
        const input = TYPES["deploy.ensure_card"]!(name + MARK, n);
        const { askId } = await f.op("agent", "deploy.ensure_card", { ...input, key: "app" + n });
        const page = await (await f.send("reader", "/api/asks/" + askId)).json();
        pages.push(alike(page, name).replaceAll("app" + n, "app"));
        // Whoever manages the Members sees who it is.
        const whole = await (await f.send("owner", "/api/asks/" + askId)).json();
        expect(whole).toMatchObject({ deploy: { wires: [{ memberId: name === "full" ? "full" : null }] } });
      }
      expect(pages[0]).toContain("#@marked.example");
      expect(pages[0]).toBe(pages[1]);
    }),
  60_000,
);

it(
  "whoever may delete Members, or undo a change, reads no address on the page that asks them",
  () =>
    inside(async (f) => {
      await closeAll(f);
      const ops = ["member.delete", "device.*", "change.*", "wire.*", "card.*"];
      putWire(f.sql, wire("reader", { who: "reader", ops }));
      putWire(f.sql, wire("agent", { who: "agent", asks: "reader" }));
      const guest = f.sql
        .exec<{ id: string }>("SELECT id FROM members WHERE external_id=?", "guest" + MARK)
        .one().id;
      const tags = await f.op(
        "owner",
        "wire.share",
        f.share("a-very-long-name-that-needs-a-line-of-its-own"),
      );
      const texts: string[] = [];
      for (const [name, input] of [
        ["member.delete", { memberId: "full" }],
        ["member.delete", { memberId: guest }],
        ["change.undo", { changeId: tags.data!.changeId }],
      ] as const) {
        const asked = await f.op("agent", name, input);
        expect(asked.askId, JSON.stringify(asked)).toBeTruthy();
        texts.push(await (await f.send("reader", "/api/asks/" + asked.askId)).text());
      }
      expect(texts[0]).toContain("full");
      expect(texts[2]).toContain("a-very-long-name");
      for (const text of texts) expect(text).not.toMatch(SHOWS);
    }),
  60_000,
);

it(
  "whoever can approve a new app by choosing another Room reads the address that it suggests",
  () =>
    inside(async (f) => {
      const page = async (askId: string) => (await f.send("reader", "/api/asks/" + askId)).text();
      phones(f.sql, "reader");
      const push = (askId: string) =>
        JSON.stringify(askPushes(f.sql, loadGraph(f.sql), getAsk(f.sql, askId)!, Date.now()));
      const other = wire("other", { who: "reader", targetId: "r2" });
      putWire(f.sql, other);
      // An owner can approve the first one as it stands, so nobody approves it for another Room.
      expect(await page(f.asks[1]!)).not.toMatch(SHOWS);
      putWire(f.sql, wire("agent", { who: "agent", targetId: "r1", asks: "reader" }));
      const asked = await f.op(
        "agent",
        "deploy.ensure_card",
        TYPES["deploy.ensure_card"]!("nobody" + MARK, 1),
      );
      expect(asked.askId, JSON.stringify(asked)).toBeTruthy();
      expect(await page(asked.askId!)).toMatch(SHOWS);
      // Without a Room of their own they are still asked, and can only say no.
      deleteWire(f.sql, "other");
      expect(await page(asked.askId!)).not.toMatch(SHOWS);
      const tags = { cardId: "c1", tags: ["disabled"] };
      const { askId } = await f.op("agent", "card.set_tags", tags, "For nobody" + MARK);
      expect(push(askId!)).toContain("somebody at marked.example");
      expect(push(askId!)).not.toMatch(SHOWS);
      putWire(f.sql, wire("room", { who: "reader", targetId: "r1" }));
      expect(push(askId!)).toMatch(SHOWS);
      deleteWire(f.sql, "room");
      putWire(f.sql, other);
      const yes = await f.op("reader", "ask.answer", {
        askId: asked.askId,
        ...approve,
        room: { roomId: "r2" },
      });
      expect(yes, JSON.stringify(yes)).toMatchObject({ ok: true });
    }),
  60_000,
);

it(
  "a right guess in the call changes no refusal",
  () =>
    inside(async (f) => {
      putWire(f.sql, wire("typing", { who: "reader", asks: "owner" }));
      const guest = f.sql
        .exec<{ id: string }>("SELECT id FROM members WHERE external_id=?", "guest" + MARK)
        .one().id;
      const said = [];
      for (const name of ["guest" + MARK, "gueso" + MARK, `a${MARK} guest${MARK} owner${MARK}`])
        said.push(
          await f.op("reader", "member.set", { memberId: null, kind: "set", name, add: [guest] }),
          await f.op("reader", "member.set", { memberId: null, kind: "identity", name, add: ["crew"] }),
        );
      expect(JSON.stringify(said)).toMatch(/guest is a guest.*Crew of owner is a set/);
      expect(new Set(said.map((each) => JSON.stringify(each))).size).toBe(2);
    }),
  60_000,
);

it(
  "an address without a dot hides wherever an address belongs, and a command keeps what looks like one",
  () =>
    inside(async (f) => {
      await closeAll(f);
      putWire(f.sql, wire("room", { who: "reader", targetId: "r1" }));
      putWire(f.sql, wire("agent", { who: "agent", asks: "crew" }));
      const history = async () => (await f.send("reader", "/api/history")).text();
      const address = "kim@intranet";
      const input = { ...f.share("x"), who: [{ create: { verifier: "person", externalId: address } }] };
      const { askId } = await f.op("agent", "wire.share", input, "For ssh root@box");
      const read = async (id = askId) =>
        (await (await f.send("reader", "/api/asks/" + id)).text()) +
        JSON.stringify(await f.op("reader", "ask.read", { askId: id }));
      const waits = await read();
      expect(waits).toContain("root@box");
      expect(waits).toContain("somebody at intranet");
      expect(waits + (await history())).not.toContain(address);
      await f.answer(askId, false);
      expect(await read()).toContain('"state":"denied"');
      expect((await read()) + (await history())).not.toContain("intranet");
      expect(await (await f.send("owner", "/api/asks/" + askId)).text()).toContain(address);

      // Somebody who can approve a new app or a preview reads whom it suggests, until it is over.
      putCard(f.sql, card("web", { roomId: "r1", capabilities: WORKER } as never));
      for (const name of ["deploy.ensure_card", "deploy.preview_ensure"]) {
        const app = await f.op("agent", name, TYPES[name]!(address, 1));
        expect(await read(app.askId)).toContain(address);
        await f.answer(app.askId, false);
        expect(await read(app.askId)).toContain('"state":"denied"');
        expect(await read(app.askId)).not.toContain("intranet");
      }
    }),
  60_000,
);

it(
  "a clipboard names who left the text without the address in their name",
  () =>
    inside(async (f) => {
      putWire(f.sql, wire("room", { who: "reader", targetId: "r1" }));
      expect(await f.op("reader", "clipboard.read", { cardId: "m1" })).toMatchObject({
        data: { text: "Hello", from: "full" },
      });
    }),
  60_000,
);

it(
  "says who took a Site back in time without the address in their name",
  () =>
    inside(async ({ sql, op }) => {
      const capabilities = { workload: { driver: "site" }, data: { kv: true } };
      putCard(sql, card("site", { roomId: "r1", placeId: PLACE_EDGE_ID, capabilities } as never));
      putWire(sql, wire("room", { who: "reader", targetId: "r1" }));
      const record = {
        seq: 1,
        kind: "back",
        state: "failed",
        to: 1,
        by: "full",
        startedAt: 1,
        endedAt: 2,
        tries: 0,
      };
      const nothing = {
        undo: null,
        before: null,
        shapeProblem: null,
        left: 0,
        missing: null,
        retryAt: null,
        problem: null,
        target: null,
        carry: null,
        stuck: null,
      };
      const { buffer } = new TextEncoder().encode(JSON.stringify({ ...record, ...nothing }));
      putPluginKv(sql, "site-go-back", "site", buffer as ArrayBuffer);
      const answer = await op("reader", "site.time", { cardId: "site" });
      expect(answer).toMatchObject({ data: { last: { by: "full" } } });
    }),
  60_000,
);
