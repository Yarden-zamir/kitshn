// `access/view`: the Wires of a view decide what somebody may do through it, and the kernel is the last word. Each request
// of the contract comes here from its own table, so a new one has to say what it calls, and is then checked too.
import {
  AT_PAGE,
  OPERATION_LEVELS,
  REQUEST_HEADER,
  cardTarget,
  KITSHN_ROOM_ID,
  type MemberId,
  roomTarget,
  SCREEN_LEVELS,
  VIEW_LEFT_OUT,
  VIEW_REQUESTS,
} from "@kitshn/core";
import { describe, expect } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { getCard, putCard, putMember, putRoom } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { policyMap } from "../src/v3/sharing/map.ts";
import { type Answer, approval, type Fixture, machineOf, scenario } from "./two-approvals.ts";

const MAP = "view:map";
const LIST = "view:list";
const NAMES = [
  ...Object.values(VIEW_REQUESTS).flat(),
  ...Object.keys(OPERATION_LEVELS),
  ...Object.keys(SCREEN_LEVELS),
];
const screenOf = ({ sql }: Fixture) =>
  sql.exec<{ id: string }>("SELECT card_id AS id FROM card_capabilities WHERE capability='screen'").one().id;
/** The share of the Map, with these names. */
const only = (f: Fixture, ops: readonly string[] | null, more = "") =>
  f.sql.exec(`UPDATE wires SET ops=? ${more} WHERE id='${MAP}'`, ops === null ? null : JSON.stringify(ops));

interface Call {
  /** An operation, or a path of the page. */
  readonly to: string;
  readonly input?: object;
  readonly method?: string;
  /** More of the names that it needs, by what it does here. */
  readonly also?: readonly string[];
}
/** What each request of a view calls. \`page\`: it changes only the page, where the frame looks at the shares. */
const CALLS: { readonly [Request in keyof typeof VIEW_REQUESTS]: "page" | ((f: Fixture) => Call) } = {
  knows: "page",
  select: "page",
  lens: "page",
  highlight: "page",
  "open-card": "page",
  "open-member": "page",
  "open-history": "page",
  "open-icons": "page",
  "what-to-do": "page",
  visit: "page",
  "open-request": "page",
  menu: "page",
  share: "page",
  "edit-name": "page",
  "choose-room": "page",
  new: "page",
  search: "page",
  "place-tiles": (f) => ({
    to: "/api/layout",
    method: "PUT",
    input: { screen: screenOf(f), tiles: { rooms: { garden: { x: 1, y: 2, cols: 4 } } } },
  }),
  "show-previews": "page",
  "read-pages": () => ({ to: "/api/cards/site/meta", method: "GET" }),
  "run-action": () => ({ to: "action.ring", input: { cardId: "bell", params: {} } }),
  "move-cards": () => ({ to: "card.move", input: { cardId: "site", toRoomId: "shed" } }),
  "move-room": () => ({ to: "room.move", input: { roomId: "folder", toParentRoomId: "shed" } }),
  "turn-into-room": () => ({ to: "room.turn_into_room", input: { roomId: "folder" } }),
  "rename-card": () => ({ to: "card.set_data", input: { cardId: "site", name: "New" } }),
  "rename-room": () => ({ to: "room.rename", input: { roomId: "shed", name: "New" } }),
  "new-folder": () => ({ to: "room.create", input: { name: "New folder", parentRoomId: "garden" } }),
  "make-folder": () => organized({ parentRoomId: "garden" }),
  "make-room": () =>
    organized({
      parentRoomId: null,
      wires: [
        { who: "kim", level: "control", ops: ["card.move"], needsPasskey: false, asks: null, endsAt: null },
      ],
    }),
  "delete-card": () => ({ to: "card.delete", input: { cardId: "site" } }),
  "delete-room": () => ({ to: "room.delete", input: { roomId: "folder" } }),
  "give-access": () => ({ to: "wire.set", input: share("kim", { level: "control", ops: ["wire.set"] }) }),
};
const organized = (more: object): Call => ({
  to: "organize.createRoomAndMove",
  input: {
    requestId: crypto.randomUUID(),
    name: "New",
    cards: [{ cardId: "site", fromRoomId: "garden" }],
    wires: [],
    promoteWireIds: [],
    ...more,
  },
});
const share = (who: string, more: object = {}) => ({
  wireId: null,
  ...cardTarget("site" as never),
  who,
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...more,
});

function world(f: Fixture) {
  putRoom(f.sql, { id: "folder", name: "Folder", parentRoomId: "garden" });
  const ring = {
    kind: "http",
    title: "Ring",
    level: "use",
    grantedBy: "owner",
    method: "POST",
    url: "https://hook.example.com/ring",
  };
  putCard(f.sql, card("bell", { roomId: "garden", capabilities: { actions: { ring } } } as never));
}
const send = (f: Fixture, who: string, view: string | null, { to, input, method }: Call, passkey = false) =>
  f.onPage(who, view, to.startsWith("/") ? to : `/op/${to}`, input, {
    ...(method === undefined ? {} : { method }),
    passkey,
  });
/** All that a call could have changed. */
const kept = ({ sql }: Fixture) =>
  JSON.stringify(
    ["rooms", "cards", "wires", "ui_layout", "jobs"].map((table) =>
      sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray(),
    ),
  );
const refusedFor = (view: string) => ({
  error: { code: "refused", message: expect.stringMatching(new RegExp(`"${view}" (may not|does not have)`)) },
});
/** The kernel let it through. What comes after, such as an app without a machine, is no matter of shares. */
const letThrough = ({ error }: Answer) => !/may not|does not have/.test(error?.message ?? "");

describe("each right that somebody takes away from the Map", () => {
  for (const [request, names] of Object.entries(VIEW_REQUESTS) as [
    keyof typeof VIEW_REQUESTS,
    readonly string[],
  ][]) {
    const call = CALLS[request];
    if (call === "page") continue;
    for (const name of names)
      scenario(`stops "${request}" without ${name}, and the List still can`, async (f) => {
        world(f);
        only(
          f,
          NAMES.filter((each) => each !== name),
        );
        const before = kept(f);
        const said = await send(f, "owner", MAP, call(f));
        expect(said, JSON.stringify(said)).toMatchObject(refusedFor("View: Map"));
        // Nothing changed, and nobody was asked.
        expect(kept(f)).toBe(before);
        expect(f.told).toEqual([]);
        expect(letThrough(await send(f, "owner", LIST, call(f)))).toBe(true);
      });
    scenario(`lets "${request}" through with exactly its names`, async (f) => {
      world(f);
      only(f, [...names]);
      const answer = await send(f, "owner", MAP, call(f));
      expect(letThrough(answer), JSON.stringify(answer)).toBe(true);
      // The same without a view is the act of the person, who needs nothing of the view.
      f.sql.exec(`DELETE FROM wires WHERE id='${MAP}'`);
    });
  }

  scenario(
    "changes nothing for what the person does in a panel, on the command line or by MCP",
    async (f) => {
      f.sql.exec(`DELETE FROM wires WHERE who IN ('${MAP}','${LIST}')`);
      const move = CALLS["move-cards"] as (f: Fixture) => Call;
      expect(await send(f, "owner", MAP, move(f))).toMatchObject(refusedFor("View: Map"));
      expect(await send(f, "owner", null, move(f))).toMatchObject({ ok: true });
      expect(await f.op("owner", "card.move", { cardId: "site", toRoomId: "garden" })).toMatchObject({
        ok: true,
      });
    },
  );

  scenario("covers no view that is not there", async (f) => {
    for (const view of ["view:gone", "owner", "everyone", "jo"])
      expect(await send(f, "owner", view, { to: "card.delete", input: { cardId: "site" } })).toMatchObject({
        error: { message: expect.stringContaining("This view is not here any more") },
      });
    expect(getCard(f.sql, "site")).not.toBeNull();
  });
  scenario("leaves out what the frame can leave out, and no more", async () => {
    for (const parts of Object.values(VIEW_LEFT_OUT))
      for (const name of Object.values(parts)) expect(NAMES).toContain(name);
  });
});

describe("a view gives nobody more than it holds", () => {
  scenario("by a share", async (f) => {
    only(f, ["wire.set"]);
    const read = { to: "wire.set", input: share("kim", { ops: ["card.read"] }) };
    expect(await send(f, "owner", MAP, read)).toMatchObject(refusedFor("View: Map"));
    only(f, ["wire.set", "card.read"]);
    expect(await send(f, "owner", MAP, read)).toMatchObject({ ok: true });
    // Nor does it keep a share for longer than its own.
    only(f, ["wire.set", "card.read"], `, ends_at=${Date.now() + 60_000}`);
    const forever = { to: "wire.set", input: share("bot", { ops: ["card.read"] }) };
    expect(await send(f, "owner", MAP, forever)).toMatchObject(refusedFor("View: Map"));
  });

  scenario("by moving a card to where somebody has more", async (f) => {
    // Jo controls the garden. The Map may move cards, and holds nothing else.
    only(f, ["card.move"]);
    f.sql.exec("UPDATE cards SET room_id='shed' WHERE id='site'");
    const move = { to: "card.move", input: { cardId: "site", toRoomId: "garden" } };
    const before = kept(f);
    expect(await send(f, "owner", MAP, move)).toMatchObject(refusedFor("View: Map"));
    expect(kept(f)).toBe(before);
    expect(await send(f, "owner", LIST, move)).toMatchObject({ ok: true });
  });
});

describe("a share of a view with a condition", () => {
  scenario("takes the passkey of the person", async (f) => {
    only(f, null, ", needs_passkey=1");
    const rename = { to: "card.set_data", input: { cardId: "site", name: "New" } };
    expect(await send(f, "owner", MAP, rename)).toMatchObject({
      error: { code: "passkey", message: expect.stringContaining("needs a passkey login") },
    });
    expect(await send(f, "owner", MAP, rename, true)).toMatchObject({ ok: true });
  });

  scenario("ends at its time", async (f) => {
    only(f, null, `, ends_at=${Date.now() + 1_000}`);
    const rename = (name: string) => ({ to: "card.set_data", input: { cardId: "site", name } });
    expect(await send(f, "owner", MAP, rename("One"))).toMatchObject({ ok: true });
    f.advance(1_000);
    expect(await send(f, "owner", MAP, rename("Two"))).toMatchObject(refusedFor("View: Map"));
  });

  scenario("that names somebody who approves asks them, and nobody else", async (f) => {
    f.shareAll([
      { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [approval("jo")] },
      { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
    ]);
    const rename = { to: "card.set_data", input: { cardId: "site", name: "New" } };
    const { askId } = await send(f, "owner", MAP, rename);
    expect(askId).toEqual(expect.any(String));
    expect(f.told).toEqual(["jo"]);
    expect(await f.view("jo", askId!)).toMatchObject({ state: "pending" });
    // The person themselves needs nobody.
    expect(await send(f, "owner", null, rename)).toMatchObject({ ok: true });
    const again = { to: "card.set_data", input: { cardId: "api", name: "Newer" } };
    const { askId: second } = await send(f, "owner", MAP, again);
    await f.approve("jo", second);
    expect(await send(f, "owner", MAP, again)).toMatchObject({ ok: true });
  });

  scenario("asks nobody where the person needs a yes of their own too", async (f) => {
    f.shareAll([
      { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [approval("jo")] },
      { id: "k", targetId: "garden", who: "kim", requirements: [approval("owner")] },
    ]);
    const rename = { to: "card.set_data", input: { cardId: "site", name: "New" } };
    expect(await send(f, "kim", MAP, rename)).toMatchObject({
      error: { message: expect.stringContaining('Both you and "View: Map" need an approval') },
    });
    expect(f.told).toEqual([]);
    expect((await send(f, "kim", null, rename)).askId).toEqual(expect.any(String));
  });

  scenario("that asks the person at the page gives nothing without a page", async (f) => {
    f.shareAll([{ id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [{ kind: "page" }] }]);
    expect(loadGraph(f.sql).wires.get(MAP as never)).toMatchObject({ asks: AT_PAGE });
    const rename = { to: "card.set_data", input: { cardId: "site", name: "New" } };
    expect(await send(f, "owner", MAP, rename)).toMatchObject({
      error: { code: "refused", message: expect.stringContaining("This needs your yes first") },
    });
  });
});

describe("a request that somebody made through a view", () => {
  const rename = { to: "card.set_data", input: { cardId: "site", name: "New" } };
  const asks = (f: Fixture) =>
    f.shareAll([{ id: "k", targetId: "garden", who: "kim", requirements: [approval("owner")] }]);

  scenario("runs after the yes, while the view may still do it", async (f) => {
    asks(f);
    const { askId } = await send(f, "kim", MAP, rename);
    await f.approve("owner", askId);
    expect(await send(f, "kim", MAP, rename)).toMatchObject({ ok: true });
  });

  scenario("ends when the view loses its share before the answer, and asks nobody", async (f) => {
    asks(f);
    const { askId } = await send(f, "kim", MAP, rename);
    f.sql.exec(`DELETE FROM wires WHERE id='${MAP}'`);
    expect((await f.view("owner", askId!))?.state ?? "gone").not.toBe("pending");
    expect(await send(f, "kim", MAP, rename)).toMatchObject(refusedFor("View: Map"));
    expect(getCard(f.sql, "site")?.name).not.toBe("New");
  });

  scenario("does not run when the view loses its share after the answer", async (f) => {
    asks(f);
    const { askId } = await send(f, "kim", MAP, rename);
    await f.approve("owner", askId);
    f.sql.exec(`DELETE FROM wires WHERE id='${MAP}'`);
    expect(await send(f, "kim", MAP, rename)).toMatchObject(refusedFor("View: Map"));
    expect(getCard(f.sql, "site")?.name).not.toBe("New");
  });

  scenario("asks as many people as without a view, once", async (f) => {
    asks(f);
    const { askId } = await send(f, "kim", null, rename);
    const told = [...f.told];
    // With the first share of a view it is the same request.
    expect((await send(f, "kim", MAP, rename)).askId).toBe(askId);
    expect((await send(f, "kim", LIST, rename)).askId).toBe(askId);
    expect(f.told).toEqual(told);
  });
});

describe("the tiles of a Screen", () => {
  const place = (f: Fixture, tiles: object): Call => ({
    to: "/api/layout",
    method: "PUT",
    input: { screen: screenOf(f), tiles },
  });
  const at = (x: number) => ({ x, y: 0, cols: 4 });
  const seen = (f: Fixture, who: string) =>
    readState(
      f.sql,
      loadGraph(f.sql),
      who as MemberId,
      Date.now(),
      undefined,
      policyMap(identitySnapshot(f.sql), who as MemberId, Date.now()),
    ).uiLayout as Record<string, { rooms: object; slots: object }>;

  scenario("come together from people who see different parts of the map", async (f) => {
    const onScreen = {
      ...cardTarget(screenOf(f) as never),
      ops: ["screen.arrange"],
      requirements: [],
    };
    f.shareAll([{ id: "tiles", ...onScreen, who: "jo" } as never]);
    const slot = { col: 0, row: 0, w: 1, h: 1 };
    const all = { rooms: { garden: at(1), shed: at(2) }, slots: { "card:site": slot, "card:box": slot } };
    expect(await send(f, "owner", MAP, place(f, all))).toMatchObject({ ok: true });
    // Jo sees the garden, and gets and changes its places alone.
    expect(seen(f, "jo")["map"]).toMatchObject({ rooms: { garden: at(1) }, slots: { "card:site": slot } });
    expect(JSON.stringify(seen(f, "jo"))).not.toMatch(/shed|box/);
    expect(seen(f, "kim")["map"]).toMatchObject({ rooms: {}, slots: {} });
    expect(await send(f, "jo", MAP, place(f, { rooms: { garden: at(9) } }))).toMatchObject({ ok: true });
    expect(seen(f, "owner")["map"]).toMatchObject({
      rooms: { garden: at(9), shed: at(2) },
      slots: { "card:site": slot, "card:box": slot },
    });
    // One answer for what is hidden and for what is not there, and nothing of it is stored.
    const before = kept(f);
    const hidden = await send(f, "jo", MAP, place(f, { rooms: { garden: at(3), shed: at(3) } }));
    expect(hidden).toMatchObject({ status: 403, ok: false });
    expect(await send(f, "jo", MAP, place(f, { rooms: { garden: at(3), nothing: at(3) } }))).toEqual(hidden);
    expect(kept(f)).toBe(before);
    // Without the right on the Screen, the places of what somebody sees stay their own.
    f.shareAll([{ id: "tiles", delete: true } as never]);
    expect(await send(f, "jo", MAP, place(f, { rooms: { garden: at(4) } }))).toMatchObject({ status: 403 });
  });

  scenario("take no change of what the view may not read", async (f) => {
    const onScreen = { ...cardTarget(screenOf(f) as never), requirements: [] };
    f.shareAll([
      { id: MAP, targetId: "garden", who: MAP, requirements: [] },
      { id: "s", ...onScreen, who: MAP } as never,
    ]);
    expect(await send(f, "owner", MAP, place(f, { rooms: { garden: at(1) } }))).toMatchObject({ ok: true });
    expect(await send(f, "owner", MAP, place(f, { rooms: { shed: at(1) } }))).toMatchObject({ status: 403 });
  });

  scenario("write nothing for the places that are there, and take a place away", async (f) => {
    const once = place(f, { rooms: { garden: at(1), shed: at(2) } });
    await send(f, "owner", MAP, once);
    f.sql.exec("CREATE TRIGGER still BEFORE UPDATE ON ui_layout BEGIN SELECT RAISE(ABORT,'written'); END");
    expect(await send(f, "owner", MAP, once)).toMatchObject({ ok: true });
    f.sql.exec("DROP TRIGGER still");
    await send(f, "owner", MAP, place(f, { rooms: { shed: null } }));
    expect(seen(f, "owner")["map"]?.rooms).toEqual({ garden: at(1) });
  });
});

describe("what the page hears of a view", () => {
  const says = (f: Fixture, who: string) =>
    readState(
      f.sql,
      loadGraph(f.sql),
      who as MemberId,
      Date.now(),
      undefined,
      policyMap(identitySnapshot(f.sql), who as MemberId, Date.now()),
    ).views![MAP]!;
  scenario("tells a guest nothing that they could not read", async (f) => {
    putMember(f.sql, {
      kind: "leaf",
      id: "guest",
      verifier: "person",
      externalId: "guest@example.com",
      body: { name: "guest", guest: true },
    });
    f.shareAll([
      { id: "g", ...cardTarget("site" as never), who: "guest", level: "view", requirements: [] } as never,
    ]);
    expect(says(f, "guest")).toEqual({
      name: "View: Map",
      reads: "all",
      may: [{ on: null, level: "control", ops: null, needsPasskey: false, asks: false }],
    });
    f.shareAll([
      { id: MAP, targetId: "garden", who: MAP, requirements: [approval("jo")] },
      { id: "hidden", targetId: "shed", who: MAP, requirements: [] },
    ]);
    const heard = says(f, "guest");
    expect(heard).toEqual({
      name: "View: Map",
      reads: { rooms: ["garden"], cards: ["site"], members: [], wires: [] },
      may: [
        { on: roomTarget("garden" as never), level: "control", ops: null, needsPasskey: false, asks: true },
      ],
    });
    expect(JSON.stringify(heard)).not.toMatch(/shed|hidden|jo/);
  });
});

describe("what somebody said yes to through one view", () => {
  const NAME = { cardId: "site", name: "New" };
  scenario("counts for no other view, whose share asks somebody else", async (f) => {
    f.shareAll([
      { id: "kim", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [] },
      { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
      { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [approval("kim")] },
      { id: LIST, targetId: KITSHN_ROOM_ID, who: LIST, requirements: [approval("jo")] },
    ]);
    const rename = { to: "card.set_data", input: NAME };
    const { askId } = await send(f, "owner", MAP, rename);
    await f.approve("kim", askId!);
    const other = await send(f, "owner", LIST, rename);
    expect(other.askId).toEqual(expect.any(String));
    expect(other.askId).not.toBe(askId);
    expect(getCard(f.sql, "site")?.name).not.toBe("New");
    // Nor by the name of the request that it has.
    const named = await f.own("owner", "card.set_data", NAME, { view: LIST, parent: askId! });
    expect(named, JSON.stringify(named)).toMatchObject({ ok: false });
    expect(getCard(f.sql, "site")?.name).not.toBe("New");
    expect(await send(f, "owner", MAP, rename)).toMatchObject({ ok: true });
  });

  scenario("starts a command by itself, once", async (f) => {
    machineOf(f);
    f.shareAll([
      { id: "kim", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [] },
      { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [approval("jo")] },
      { id: LIST, targetId: KITSHN_ROOM_ID, who: LIST, requirements: [approval("kim")] },
    ]);
    const input = { cardId: "tool", action: "x", detach: true };
    const { askId } = await f.own("owner", "action.run", input, { view: MAP });
    await f.approve("jo", askId!);
    await f.settle();
    const jobs = () => f.sql.exec("SELECT id FROM jobs WHERE card_id='tool'").toArray().length;
    expect(jobs()).toBe(1);
    const other = await f.own("owner", "action.run", input, { view: LIST });
    expect(other.askId, JSON.stringify(other)).toEqual(expect.any(String));
    await f.settle();
    expect(jobs()).toBe(1);
  });

  scenario("a look inside that a person has opens no reads for a view that has to ask", async (f) => {
    f.grant("garden", "kim", { asks: "jo" });
    f.changed();
    const read = { to: "jobs.list", input: { cardId: "app" } };
    const { askId } = await send(f, "kim", null, read);
    await f.approve("jo", askId!);
    expect(await send(f, "kim", null, read)).toMatchObject({ ok: true });
    f.grant("garden", "kim", { id: "outright" });
    f.shareAll([{ id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [approval("owner")] }]);
    expect(await send(f, "kim", null, read)).toMatchObject({ ok: true });
    expect(await send(f, "kim", MAP, read)).toMatchObject({ ok: false });
  });

  scenario("gives its answer to no other view that sends the same request ID", async (f) => {
    const more = { [REQUEST_HEADER]: crypto.randomUUID() };
    const rename = (view: string | null) => f.onPage("owner", view, "/op/card.set_data", NAME, { more });
    const first = await rename(MAP);
    expect(first).toMatchObject({ ok: true });
    for (const view of [LIST, null])
      expect(await rename(view)).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(await rename(MAP)).toMatchObject({ ok: true, data: first.data });
    // The page asks what became of its call after a lost answer, and names no view for that.
    const { [REQUEST_HEADER]: requestId } = more;
    expect(await f.onPage("owner", null, "/op/command.status", { requestId })).toMatchObject({
      data: { outcome: "confirmed" },
    });
    // A view without its share hears nothing of what its person did without it.
    const mine = { [REQUEST_HEADER]: crypto.randomUUID() };
    const again = (view: string | null) => f.onPage("owner", view, "/op/card.set_data", NAME, { more: mine });
    expect(await again(null)).toMatchObject({ ok: true });
    f.sql.exec("DELETE FROM wires WHERE who=?", LIST);
    expect((await again(LIST)).data).toBeUndefined();
  });
});
