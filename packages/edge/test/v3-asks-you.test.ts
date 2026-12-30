// `access/person-at-page`: a share can ask the person at the page. The kernel says what the change does, and the same call
// comes back with their yes. The yes is for this page, this call, and the map as they read it.
import {
  AT_PAGE,
  KITSHN_ROOM_ID,
  type MemberId,
  type OpInput,
  PAGE_HEADER,
  type PageQuestion,
  REQUEST_HEADER,
  VIEW_HEADER,
  roomTarget,
  type RoomId,
  YES_HEADER,
  YES_LIVES_MS,
} from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { getCard, putRoom } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { policyMap } from "../src/v3/sharing/map.ts";
import { type Answer, approval, type Fixture, kimVerifies, scenario } from "./two-approvals.ts";

const MAP = "view:map" as MemberId;
const PAGE = "00000000-0000-4000-8000-00000000000a";
const OTHER_PAGE = "00000000-0000-4000-8000-00000000000b";
const page = { requirements: [{ kind: "page" }] } as const;

type Said = Answer & {
  readonly status: number;
  readonly error?: { readonly question?: PageQuestion; code: string };
};
interface Sent {
  readonly who?: string;
  readonly view?: string | null;
  readonly page?: string;
  readonly request?: string;
  readonly yes?: string | undefined;
}
const send = (f: Fixture, op: string, input: object, sent: Sent = {}): Promise<Said> => {
  const { who = "owner", view = MAP, request = crypto.randomUUID(), yes } = sent;
  const more = {
    [PAGE_HEADER]: sent.page ?? PAGE,
    [REQUEST_HEADER]: request,
    ...(yes === undefined ? {} : { [YES_HEADER]: yes }),
  };
  return f.onPage(who, view, "/op/" + op, input, { more }) as Promise<Said>;
};
/** The view asks its person for everything. */
const asks = (f: Fixture, more: object = {}) =>
  f.shareAll([{ id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, ...page, ...more }]);
const MOVE = ["card.move", { cardId: "site", toRoomId: "shed" }] as const;
const roomOf = (f: Fixture) => getCard(f.sql, "site")?.roomId;

describe("a share that asks the person at the page", () => {
  scenario("says what the change does, and runs after their yes, once", async (f) => {
    asks(f);
    const request = crypto.randomUUID();
    const first = await send(f, ...MOVE, { request });
    expect(first).toMatchObject({ status: 409, error: { code: "confirm" } });
    const { question } = first.error!;
    expect(question).toMatchObject({ view: { id: MAP, name: "View: Map" }, op: "card.move" });
    expect(question!.text + JSON.stringify(question!.decision)).toMatch(/Shed/);
    expect(roomOf(f)).toBe("garden");
    expect(f.told).toEqual([]);
    const yes = question!.change;
    expect(await send(f, ...MOVE, { request, yes })).toMatchObject({ ok: true });
    expect(roomOf(f)).toBe("shed");
    // The same call again is the answer of before, and moves nothing back or again.
    await send(f, "card.move", { cardId: "site", toRoomId: "garden" }, { view: null });
    expect(await send(f, ...MOVE, { request, yes })).toMatchObject({ ok: true });
    expect(roomOf(f)).toBe("garden");
  });

  const ends: Record<string, (f: Fixture) => Promise<Sent | void> | Sent | void> = {
    "from another page": () => ({ page: OTHER_PAGE }),
    "for another call with the same words": () => ({ request: crypto.randomUUID() }),
    "through another view": () => ({ view: "view:list" }),
    "of somebody else": () => ({ who: "jo" }),
    "after the share changed": (f) => void asks(f, { level: "control", ops: ["card.move"] }),
    "after the view got another name": (f) =>
      void f.sql.exec("UPDATE members SET body=json_set(body,'$.name','Mine') WHERE id=?", MAP),
    "after somebody got access to the Room": async (f) => {
      await f.op("owner", "wire.set", {
        wireId: null,
        ...roomTarget("shed" as RoomId),
        who: "kim",
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    },
    "ten minutes later": () => void vi.setSystemTime(Date.now() + YES_LIVES_MS),
  };
  for (const [when, change] of Object.entries(ends))
    scenario(`asks again for a yes ${when}`, async (f) => {
      asks(f);
      f.shareAll([
        { id: "view:list", targetId: KITSHN_ROOM_ID, who: "view:list", ...page },
        { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
      ]);
      const request = crypto.randomUUID();
      const { question } = (await send(f, ...MOVE, { request })).error!;
      const more = (await change(f)) ?? {};
      const again = await send(f, ...MOVE, { request, yes: question!.change, ...more });
      expect(again.error, JSON.stringify(again)).toMatchObject({ code: "confirm" });
      expect(again.error!.question!.change).not.toBe(question!.change);
      expect(roomOf(f)).toBe("garden");
    });

  scenario("refuses after its share went, whatever yes comes", async (f) => {
    asks(f);
    const request = crypto.randomUUID();
    const { question } = (await send(f, ...MOVE, { request })).error!;
    f.sql.exec("DELETE FROM wires WHERE who=?", MAP);
    expect(await send(f, ...MOVE, { request, yes: question!.change })).toMatchObject({
      error: { code: "refused", message: expect.stringContaining('"View: Map" may not') },
    });
    expect(roomOf(f)).toBe("garden");
  });

  scenario("asks nobody without a page, and never for what the person may not do", async (f) => {
    asks(f);
    expect(await f.onPage("owner", MAP, "/op/card.move", MOVE[1])).toMatchObject({
      error: { code: "refused", message: expect.stringContaining("Reload the page") },
    });
    expect(await send(f, ...MOVE, { who: "kim" })).toMatchObject({
      error: { code: "refused", message: expect.stringMatching(/you may not|you do not/i) },
    });
    // An agent has no page, whatever it sends.
    f.shareAll([{ id: "b", targetId: KITSHN_ROOM_ID, who: "bot", ...page }]);
    expect(await f.op("bot", "card.move", MOVE[1])).toMatchObject({ error: { code: "refused" } });
    expect(roomOf(f)).toBe("garden");
  });

  scenario("names each Room, and never by its ID", async (f) => {
    asks(f);
    const { question } = (await send(f, "room.create", { name: "Herbs", parentRoomId: "garden" })).error!;
    expect(question!.text).toBe("create the Folder Herbs in Garden");
    expect(question!.decision.headline).toBe("Create the Folder Herbs in Garden");
    expect((await send(f, ...MOVE)).error!.question!.text).toContain("Shed");
  });

  scenario("asks nobody about a change that cannot work", async (f) => {
    asks(f);
    expect(await send(f, "room.delete", { roomId: "garden" })).toMatchObject({
      error: { code: expect.not.stringMatching("confirm") },
    });
  });

  scenario("works for any operation, with all that its request would say", async (f) => {
    f.awake.add("box");
    asks(f);
    const secret = { cardId: "api", key: "TOKEN", value: "hush", preview: false };
    const request = crypto.randomUUID();
    const { question } = (await send(f, "secrets.set", secret, { request })).error!;
    expect(JSON.stringify(question)).toContain("TOKEN");
    expect(JSON.stringify(question)).not.toContain("hush");
    expect(await send(f, "secrets.set", secret, { request, yes: question!.change })).toMatchObject({
      ok: true,
    });
    const read = { cardId: "api", key: "TOKEN" };
    expect(JSON.stringify(await send(f, "secrets.read", read))).not.toContain("hush");
  });
});

describe("a yes at the page and the approval of somebody else", () => {
  const kim = (f: Fixture) =>
    f.shareAll([{ id: "k", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [approval("owner")] }]);

  scenario("comes first, and takes the place of no approval", async (f) => {
    asks(f);
    kim(f);
    const request = crypto.randomUUID();
    const { question } = (await send(f, ...MOVE, { who: "kim", request })).error!;
    expect(f.told).toEqual([]);
    const asked = await send(f, ...MOVE, { who: "kim", request, yes: question!.change });
    expect(asked).toMatchObject({ askId: expect.any(String) });
    expect(roomOf(f)).toBe("garden");
    // The request is there, so the same call asks the person no second time.
    expect(await send(f, ...MOVE, { who: "kim", request })).toMatchObject({ askId: asked.askId });
    await f.approve("owner", asked.askId);
    expect(await send(f, ...MOVE, { who: "kim", request })).toMatchObject({ ok: true });
    expect(roomOf(f)).toBe("shed");
  });

  scenario("comes first and once too where another share of the view asks somebody", async (f) => {
    f.shareAll([
      { id: "kim", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [] },
      { id: MAP, targetId: "garden", who: MAP, ...page },
      { id: "map-shed", targetId: "shed", who: MAP, requirements: [approval("kim")] },
    ]);
    const request = crypto.randomUUID();
    const { question } = (await send(f, ...MOVE, { request })).error!;
    const asked = await send(f, ...MOVE, { request, yes: question!.change });
    expect(asked, JSON.stringify(asked)).toMatchObject({ askId: expect.any(String) });
    expect(await send(f, ...MOVE, { request })).toMatchObject({ askId: asked.askId });
    await f.approve("kim", asked.askId);
    expect(await send(f, ...MOVE, { request })).toMatchObject({ ok: true });
  });

  scenario("ends with the share of the view, before the approval and after it", async (f) => {
    asks(f);
    kim(f);
    const request = crypto.randomUUID();
    const { question } = (await send(f, ...MOVE, { who: "kim", request })).error!;
    const { askId } = await send(f, ...MOVE, { who: "kim", request, yes: question!.change });
    f.sql.exec("DELETE FROM wires WHERE who=?", MAP);
    expect((await f.view("owner", askId!))?.state ?? "gone").not.toBe("pending");
    expect(roomOf(f)).toBe("garden");
  });
});

describe("a share of a person that asks them first", () => {
  scenario("asks in a panel of kitshn too, and gives a program nothing", async (f) => {
    f.shareAll([{ id: "k", targetId: KITSHN_ROOM_ID, who: "kim", ...page }]);
    const request = crypto.randomUUID();
    const sent = { who: "kim", view: null, request };
    const { question } = (await send(f, ...MOVE, sent)).error!;
    expect(question).toMatchObject({ view: null, quiet: [] });
    expect(await send(f, ...MOVE, { ...sent, yes: question!.change })).toMatchObject({ ok: true });
    expect(await f.op("kim", "card.move", { cardId: "site", toRoomId: "garden" })).toMatchObject({
      error: { message: expect.stringContaining("asks the person at the page first") },
    });
  });
});

describe("do not ask again", () => {
  const quietOf = async (f: Fixture, who = "owner", call: readonly [string, object] = MOVE) =>
    (await send(f, ...call, { who })).error!.question!.quiet;

  scenario("offers the smallest share first, says all that each allows, and works", async (f) => {
    asks(f);
    const ways = await quietOf(f, "owner", ["card.set_data", { cardId: "site", notes: "x" }]);
    expect(ways.map(({ says }) => says)).toEqual([
      ["edit site"],
      ["edit each card in Garden"],
      ["do anything with all of kitshn that you may do"],
    ]);
    const [smallest] = ways;
    for (const wire of smallest!.wires)
      expect(await f.op("owner", "wire.set", { ...wire, asks: null } as OpInput<"wire.set">)).toMatchObject({
        ok: true,
      });
    const edit = (cardId: string) => send(f, "card.set_data", { cardId, notes: "y" });
    expect(await edit("site")).toMatchObject({ ok: true });
    expect(await edit("api")).toMatchObject({ error: { code: "confirm" } });
    expect(await send(f, ...MOVE)).toMatchObject({ error: { code: "confirm" } });
  });

  scenario("puts the whole share in the place of the one that asks, and Undo asks again", async (f) => {
    asks(f);
    const whole = (await quietOf(f)).at(-1)!;
    expect(whole.wires).toMatchObject([{ wireId: MAP }]);
    const set = await f.op("owner", "wire.set", { ...whole.wires[0]!, asks: null } as OpInput<"wire.set">);
    expect(set).toMatchObject({ ok: true });
    expect([...loadGraph(f.sql).wires.values()].filter(({ who }) => who === MAP)).toMatchObject([
      { asks: null },
    ]);
    expect(await send(f, ...MOVE)).toMatchObject({ ok: true });
    await f.op("owner", "change.undo", { changeId: (set as { data: { changeId: string } }).data.changeId });
    expect(loadGraph(f.sql).wires.get(MAP as never)).toMatchObject({ asks: AT_PAGE });
  });

  scenario("offers nothing to whoever may not share it", async (f) => {
    asks(f);
    putRoom(f.sql, { id: "folder", name: "Folder", parentRoomId: "garden" });
    // jo controls Garden, and may share only that.
    const rename = ["room.rename", { roomId: "folder", name: "New" }] as const;
    expect((await quietOf(f, "jo", rename)).map(({ says }) => says)).toEqual([
      ["rename Folder, and each Folder in it"],
    ]);
    f.shareAll([{ id: "k", targetId: "garden", who: "kim", requirements: [], ops: ["room.rename"] }]);
    expect(await quietOf(f, "kim", rename)).toEqual([]);
  });
});

describe("writing a share that asks at the page", () => {
  const wire = {
    wireId: null,
    ...roomTarget("garden" as RoomId),
    who: MAP,
    level: "control",
    ops: ["card.move"],
    needsPasskey: false,
    asks: AT_PAGE,
    endsAt: null,
  } as const;
  scenario("works with wire.set, stays editable, and comes back with Undo", async (f) => {
    const made = (await f.op("owner", "wire.set", wire)) as {
      ok: true;
      data: { wireId: string; changeId: string };
    };
    expect(made).toMatchObject({ ok: true });
    const { wireId } = made.data;
    const now = () => loadGraph(f.sql).wires.get(wireId as never);
    expect(now()).toMatchObject({ asks: AT_PAGE, needsPasskey: false });
    // The same again changes nothing.
    expect(await f.op("owner", "wire.set", { ...wire, wireId })).toMatchObject({ data: { changeId: "0" } });
    expect(await f.op("owner", "wire.set", { ...wire, wireId, needsPasskey: true })).toMatchObject({
      ok: true,
    });
    expect(now()).toMatchObject({ asks: AT_PAGE, needsPasskey: true });
    const plain = (await f.op("owner", "wire.set", { ...wire, wireId, asks: null })) as typeof made;
    expect(now()).toMatchObject({ asks: null });
    await f.op("owner", "change.undo", { changeId: plain.data.changeId });
    expect(now()).toMatchObject({ asks: AT_PAGE, needsPasskey: true });
    expect(await f.op("owner", "wire.delete", { wireId })).toMatchObject({ ok: true });
    expect(now()).toBeUndefined();
  });

  scenario("works with wire.share, for a person", async (f) => {
    const { wireId: _, who: __, ...share } = wire;
    expect(await f.op("owner", "wire.share", { ...share, who: [{ memberId: "kim" }] })).toMatchObject({
      ok: true,
    });
    expect([...loadGraph(f.sql).wires.values()].find(({ who }) => who === "kim")).toMatchObject({
      asks: AT_PAGE,
    });
  });
});

scenario("asks before a change and before a secret, and never before the view only looks", async (f) => {
  asks(f);
  for (const [op, input] of [
    ["jobs.list", { cardId: "app" }],
    ["domains.list", {}],
    ["plugins.list", {}],
  ] as const) {
    const { error } = await send(f, op, input);
    expect(error?.question, JSON.stringify([op, error])).toBeUndefined();
    expect(error?.message ?? "", op).not.toContain("yes");
  }
  const key = { cardId: "api", key: "TOKEN" };
  const plain = { cardId: "api", key: "REGION" };
  expect(await f.op("owner", "secrets.set", { ...key, value: "hush", preview: false })).toMatchObject({
    ok: true,
  });
  expect(await f.op("owner", "values.set", { ...plain, value: "eu", preview: false })).toMatchObject({
    ok: true,
  });
  expect(await send(f, "values.read", plain)).toMatchObject({ ok: true, data: { value: "eu" } });
  expect((await send(f, "secrets.read", key)).error).toMatchObject({ code: "confirm" });
  // What lies on the clipboard of a machine is often a password, and it can go with the first read.
  const clipboard = { cardId: "box" };
  expect(await f.op("owner", "clipboard.write", { ...clipboard, text: "hush", once: true })).toMatchObject({
    ok: true,
  });
  expect((await send(f, "clipboard.read", clipboard)).error).toMatchObject({ code: "confirm" });
  expect(await f.op("owner", "clipboard.read", clipboard)).toMatchObject({
    ok: true,
    data: { text: "hush" },
  });
  // The share of a person is no different, and a program without a page still gets nothing from it.
  f.sql.exec("DELETE FROM wires WHERE who='kim'");
  f.shareAll([{ id: "k", targetId: "garden", who: "kim", ...page }]);
  const read = { cardId: "app" };
  expect((await send(f, "jobs.list", read, { who: "kim", view: null })).error?.question).toBeUndefined();
  expect(await f.op("kim", "jobs.list", read)).toMatchObject({ ok: false });
});

scenario("places tiles with the passkey, where the share of the view needs one", async (f) => {
  f.shareAll([{ id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [] }]);
  f.sql.exec("UPDATE wires SET needs_passkey=1 WHERE id=?", MAP);
  f.changed();
  const screen = f.sql
    .exec<{ id: string }>("SELECT card_id AS id FROM card_capabilities WHERE capability='screen'")
    .one().id;
  const body = { screen, tiles: { rooms: { garden: { x: 7, y: 8, cols: 4 } } } };
  const place = (path: string, passkey: boolean) =>
    f.onPage("owner", MAP, path, body, { method: "PUT", passkey });
  expect(await place("/api/layout", false)).toMatchObject({ status: 403, error: { code: "passkey" } });
  expect(await place("/op/layout", true)).toMatchObject({ status: 200, ok: true });
  // Not even with the name of the way: only a login of the passkey application counts.
  expect((await place("/op/passkey/layout", false)).ok).not.toBe(true);
});

scenario("says what somebody loses in plain words, and nothing where they keep it", async (f) => {
  asks(f);
  f.shareAll([
    { id: "kim-garden", targetId: "garden", who: "kim", level: "view", requirements: [] },
    { id: "bot-shed", targetId: "shed", who: "bot", requirements: [approval("owner"), approval("jo")] },
  ]);
  const { question } = (await send(f, ...MOVE)).error!;
  const lines = question!.decision.lines.map(({ text }) => text);
  expect(lines).toContain("kim can no longer see site");
  expect(lines).toContain("jo can no longer control site");
  expect(lines.join()).not.toMatch(/bot|loses| via /);
});

scenario("asks first where somebody also verifies in place, and once for both", async (f) => {
  asks(f);
  f.grant("garden", "kim", { id: "passkey", needsPasskey: true });
  f.changed();
  const kim = await f.browser("kim");
  const request = crypto.randomUUID();
  const rename = async (more: Record<string, string> = {}) => {
    const headers = {
      [VIEW_HEADER]: MAP,
      [PAGE_HEADER]: PAGE,
      [REQUEST_HEADER]: request,
      "Kitshn-Identity": "1",
      ...more,
    };
    const body = JSON.stringify({ roomId: "garden", name: "Yard" });
    const response = await kim("/op/room.rename", { method: "POST", headers, body });
    return { status: response.status, ...(await response.json<Omit<Said, "status">>()) };
  };
  const { question } = (await rename()).error!;
  expect(question).toMatchObject({ op: "room.rename", view: { id: MAP } });
  const { askId } = await rename({ [YES_HEADER]: question!.change });
  expect(askId).toBeTruthy();
  await kimVerifies(f, askId!);
  expect(await rename({ "x-kitshn-request-parent": askId! })).toMatchObject({ ok: true });
});

scenario("stays closed where the share of the view wants a passkey, too", async (f) => {
  const proves = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 60_000 };
  f.shareAll([{ id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [proves, { kind: "page" }] }]);
  f.grant("garden", "kim", { id: "passkey", needsPasskey: true });
  f.changed();
  const kim = await f.browser("kim");
  const headers = {
    [VIEW_HEADER]: MAP,
    [PAGE_HEADER]: PAGE,
    [REQUEST_HEADER]: crypto.randomUUID(),
    "Kitshn-Identity": "1",
  };
  const body = JSON.stringify({ roomId: "garden", name: "Yard" });
  const response = await kim("/op/room.rename", { method: "POST", headers, body });
  expect(await response.json()).toMatchObject({ ok: false, error: { code: "refused" } });
});

scenario("asks before a view gives somebody access, and gives it after the yes", async (f) => {
  asks(f);
  const wire = { wireId: null, ...roomTarget("garden" as RoomId), who: "kim", level: "view", ops: null };
  const input = { ...wire, needsPasskey: false, asks: null, endsAt: null };
  const request = crypto.randomUUID();
  const { question } = (await send(f, "wire.set", input, { request })).error!;
  expect(JSON.stringify(question)).toContain("kim");
  expect(await send(f, "wire.set", input, { request, yes: question!.change })).toMatchObject({ ok: true });
});

scenario("takes the yes to a Room of a card with several shares, in whatever order they come", async (f) => {
  asks(f);
  const share = (who: string, level: string) => ({
    who,
    level,
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
  const input = {
    name: "Garden + Shed",
    parentRoomId: null,
    cards: [{ cardId: "site", fromRoomId: "garden" }],
    wires: [share("jo", "control"), share("kim", "view")],
    promoteWireIds: [],
  };
  // Each try gives the shares new IDs, so one that depends on them fails sooner or later.
  const request = crypto.randomUUID();
  const yes = (
    await send(f, "organize.createRoomAndMove", { requestId: "room-of-card", ...input }, { request })
  ).error!.question!.change;
  for (let i = 0; i < 12; i++) {
    const again = await send(
      f,
      "organize.createRoomAndMove",
      { requestId: "room-of-card", ...input },
      { request },
    );
    expect(again.error!.question!.change).toBe(yes);
  }
  const other = { requestId: "room-of-card", ...input, wires: [share("jo", "control"), share("kim", "use")] };
  expect((await send(f, "organize.createRoomAndMove", other, { request, yes })).error).toMatchObject({
    code: "confirm",
  });
  const done = { requestId: "room-of-card", ...input };
  expect(await send(f, "organize.createRoomAndMove", done, { request, yes })).toMatchObject({ ok: true });
});

describe("a yes to a new Folder", () => {
  const made = { name: "New folder", parentRoomId: "garden" };
  const wire = { ...roomTarget("garden" as RoomId), who: "kim", level: "use", ops: null };
  const changes = {
    "its Room got another name": ["room.rename", { roomId: "garden", name: "Yard" }],
    "somebody got access to its Room": [
      "wire.set",
      { wireId: null, ...wire, needsPasskey: false, asks: null, endsAt: null },
    ],
  } as const;
  for (const [what, [op, input]] of Object.entries(changes))
    scenario(`asks again after ${what}`, async (f) => {
      asks(f);
      const request = crypto.randomUUID();
      const { question } = (await send(f, "room.create", made, { request })).error!;
      expect(await f.op("owner", op, input)).toMatchObject({ ok: true });
      const again = await send(f, "room.create", made, { request, yes: question!.change });
      expect(again.error, JSON.stringify(again)).toMatchObject({ code: "confirm" });
      const yes = again.error!.question!.change;
      expect(await send(f, "room.create", made, { request, yes })).toMatchObject({ ok: true });
    });
});

describe("a view that asks its person, on their own page", () => {
  const place = (f: Fixture, body: object, yes?: string, request = crypto.randomUUID()) =>
    f.onPage("owner", MAP, "/api/layout", body, {
      method: "PUT",
      more: { [PAGE_HEADER]: PAGE, [REQUEST_HEADER]: request, ...(yes ? { [YES_HEADER]: yes } : {}) },
    }) as Promise<Said>;

  scenario("asks before it places tiles for everybody, and the yes is for these places", async (f) => {
    const { id } = f.sql
      .exec<{ id: string }>("SELECT card_id AS id FROM card_capabilities WHERE capability='screen'")
      .one();
    const [mine, other] = [10, 90].map((x) => ({
      screen: id,
      tiles: { rooms: { garden: { x, y: 0, cols: 4 } } },
    }));
    asks(f);
    const request = crypto.randomUUID();
    const first = await place(f, mine!, undefined, request);
    expect(first).toMatchObject({ status: 409, error: { code: "confirm" } });
    const { question } = first.error!;
    expect(question).toMatchObject({ op: "screen.arrange", text: expect.stringContaining("Places 1 tile") });
    expect(JSON.stringify(question!.decision)).toContain("Garden");
    expect(question!.quiet[0]!.says[0]).toMatch(/^place the tiles of /);
    expect((await place(f, other!, question!.change, request)).status).toBe(409);
    expect((await place(f, mine!, question!.change, request)).status).toBe(200);
  });

  scenario("still reads the map without a question", async (f) => {
    asks(f);
    const read = await f.onPage("owner", MAP, "/api/cards/site/meta", undefined, { method: "GET" });
    expect(read.error?.code).not.toBe("refused");
    expect(read.status).not.toBe(403);
    // People and shares too, which only whoever controls all of it reads.
    const { views } = readState(
      f.sql,
      loadGraph(f.sql),
      "owner" as MemberId,
      Date.now(),
      undefined,
      policyMap(identitySnapshot(f.sql), "owner" as MemberId, Date.now()),
    );
    expect(views![MAP]!.reads).toBe("all");
  });
});
