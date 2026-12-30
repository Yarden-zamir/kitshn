// `access/view`: a map that holds one more view, and a Wire that asks the person at the page. No operation makes either
// of them yet, so these tests write the rows that a later version writes. What kitshn makes itself: `v3-screens.test.ts`.
import {
  AT_PAGE,
  KITSHN_ROOM_ID,
  EVERYONE_MEMBER_ID,
  evaluateViewRule,
  type MemberId,
  unionRequirements,
  type WireRequirement,
} from "@kitshn/core";
import { describe, expect } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { addMemberEdge, getMember, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph, reviewGraph } from "../src/v3/kernel/graph.ts";
import { readState, type ViewReads } from "../src/v3/kernel/state.ts";
import { policyMap } from "../src/v3/sharing/map.ts";
import { decodeState, graphOf } from "../../ui/src/lib/state.ts";
import { writeLater } from "./later.ts";
import { type Fixture, scenario, TWO } from "./two-approvals.ts";

const PAGE: WireRequirement = { kind: "page" };
/** One more view of kitshn, beside the Map and the List. */
const view = ({ sql }: Fixture, id = "map", externalId = "kitshn:other") => {
  putMember(sql, { kind: "leaf", id, verifier: "view", externalId, body: { name: `View: ${id}` } });
  // Every Member may ask for a domain on the card of Cloudflare, so all of them see that card. It is not about views.
  sql.exec("DELETE FROM wires WHERE who='all:members'");
};
const stateOf = ({ sql }: Fixture, who: string) =>
  readState(
    sql,
    loadGraph(sql),
    who as MemberId,
    Date.now(),
    undefined,
    policyMap(identitySnapshot(sql), who as MemberId, Date.now()),
  );
/** The cards that a view may read, as the page takes them. */
const readBy = (state: ReturnType<typeof stateOf>, id: string) => {
  const { reads } = state.views![id]!;
  return reads === "all" ? state.cards.map((each) => each.id) : [...reads.cards];
};
const top = { targetId: KITSHN_ROOM_ID, level: "view" };

describe("a map with views", () => {
  scenario("a kitshn makes no Wire that asks at the page by itself", async (f) => {
    expect(
      f.sql.exec("SELECT 1 FROM wire_requirements WHERE conditions GLOB '*\"page\"*'").toArray(),
    ).toEqual([]);
  });

  scenario("the map holds the Member and its Wire, and kitshn goes on", async (f) => {
    view(f);
    f.share([PAGE], { id: "asks", who: "map" });
    const graph = loadGraph(f.sql);
    expect(graph.members.get("map" as MemberId)).toMatchObject({ verifier: "view", name: "View: map" });
    // The ordinary kernel holds the Wire too, so the rule can ask.
    expect(graph.wires.get("asks" as never)).toMatchObject({ who: "map", asks: AT_PAGE });
    expect(reviewGraph(graph).wires.get("asks" as never)).toMatchObject({ asks: AT_PAGE });
    const state = stateOf(f, "owner");
    expect(state.wires.find(({ id }) => id === "asks")).toMatchObject({ asks: AT_PAGE });
    const access = await f.own("owner", "state.access", { _passive: true, roomId: "garden" });
    expect(access.error?.message).toBeUndefined();
    expect(JSON.stringify(access.data)).toContain('"requirements":[{"kind":"page"}]');
    // The CLI and agents read the same map.
    const read = await f.own("owner", "state.read", { _passive: true });
    expect(read.error?.message).toBeUndefined();
    expect(JSON.stringify(read.data)).toContain("View: map");
    // Something ordinary still works, and nobody new holds anything.
    expect(await f.op("owner", "card.move", { cardId: "site", toRoomId: "shed" })).toMatchObject({
      ok: true,
    });
    expect(await f.op("kim", "card.move", { cardId: "site", toRoomId: "garden" })).toMatchObject({
      ok: false,
    });
  });

  scenario("no set and no account takes a view, and nothing becomes one", async (f) => {
    view(f);
    const sets = f.sql.exec("SELECT set_id FROM member_edges WHERE member_id='map'").toArray();
    expect(sets).toEqual([]);
    putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
    putMember(f.sql, { kind: "identity", id: "me", body: { name: "Me" } });
    for (const home of ["crew", "me"])
      expect(() => addMemberEdge(f.sql, home, "map")).toThrow(/a view joins no set or identity/);
    for (const change of ["verifier='person' WHERE id='map'", "verifier='view' WHERE id='kim'"])
      expect(() => f.sql.exec(`UPDATE members SET ${change}`)).toThrow(/a view cannot change identity/);

    const leaf = { kind: "leaf", name: "Mine" };
    const set = { kind: "set", memberId: "crew", name: "Crew", memberIds: ["map"] };
    for (const input of [
      { ...leaf, memberId: null, verifier: "view", externalId: "mine" },
      { ...leaf, memberId: "map", verifier: "view", externalId: "kitshn:other" },
    ])
      expect(await f.op("owner", "member.set", input)).toMatchObject({ ok: false });
    expect(
      await f.op("owner", "member.set", {
        ...leaf,
        memberId: "map",
        verifier: "person",
        externalId: "a@example.com",
      }),
    ).toMatchObject({
      error: { message: expect.stringContaining("A view is neither a person nor a login") },
    });
    expect(await f.op("owner", "member.set", set)).toMatchObject({
      error: { message: expect.stringContaining("View: map is a view, so it joins no group") },
    });
    expect(getMember(f.sql, "map")).toMatchObject({ verifier: "view", body: { name: "View: map" } });
  });

  scenario("nobody signs in as a view", async (f) => {
    view(f);
    putWire(f.sql, {
      id: "v",
      who: "map",
      targetKind: "room",
      targetId: KITSHN_ROOM_ID,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    const answer = await f
      .as({ verifier: "view", externalId: "kitshn:other" }, "card.move", { cardId: "site", toRoomId: "shed" })
      .catch((cause: unknown) => ({ ok: false, thrown: cause }));
    expect(answer).toMatchObject({ ok: false });
    expect(f.sql.exec("SELECT room_id FROM cards WHERE id='site'").one()).toEqual({ room_id: "garden" });
  });

  scenario(
    "no operation writes a Wire that asks a view, or a Member and the person at the page",
    async (f) => {
      view(f);
      const wire = {
        wireId: null,
        who: "kim",
        targetKind: "card",
        targetId: "site",
        level: "use",
        ops: null,
        needsPasskey: false,
        endsAt: null,
      };
      const said = (text: string) => ({ ok: false, error: { message: expect.stringContaining(text) } });
      expect(await f.op("owner", "wire.set", { ...wire, asks: "map" })).toMatchObject(
        said("A view cannot approve requests."),
      );
      const { wireId: _, who: __, ...share } = wire;
      expect(
        await f.op("owner", "wire.share", { ...share, asks: "map", who: [{ memberId: "kim" }] }),
      ).toMatchObject(said("A view cannot approve requests."));
      expect(f.sql.exec("SELECT 1 FROM wires WHERE who='kim'").toArray()).toEqual([]);
      // Nor does the page where a person shares with several approvals.
      const proposal = {
        viewer: "owner",
        requestId: crypto.randomUUID(),
        revision: identitySnapshot(f.sql).revision,
        wires: [
          {
            id: crypto.randomUUID(),
            who: "kim",
            targetKind: "card",
            targetId: "site",
            level: "use",
            ops: null,
            endsAt: null,
            requirements: unionRequirements([PAGE, ...TWO]),
          },
        ],
      };
      const review = async (more: object = {}) =>
        JSON.stringify(
          await f.identity("owner", "sharing/review", {
            ...proposal,
            requestId: crypto.randomUUID(),
            wires: [{ ...proposal.wires[0], ...more }],
          }),
        );
      expect(await review()).toContain("page-and-member");
      expect(await review({ requirements: [PAGE] })).not.toContain('"error"');
      // A view takes a passkey, which its person proves, and says so where kitshn could never check the condition.
      const verify = (methods: string[], maxAgeMs: number | null) => ({
        requirements: [{ kind: "verification", methods, maxAgeMs }],
      });
      const asView = { who: "map" };
      expect(await review({ ...asView, ...verify(["access-passkey"], null) })).not.toContain('"error"');
      for (const more of [
        verify(["trusted-device"], null),
        verify(["access-passkey"], 60_000),
        { requirements: unionRequirements(TWO) },
      ])
        expect(await review({ ...asView, ...more }), JSON.stringify(more)).toContain("view-takes-less");
    },
  );
});

describe("a call whose Wire asks at a page", () => {
  scenario("is refused with the reason, also beside a named approver", async (f) => {
    const move = () => f.op("bot", "card.move", { cardId: "site", toRoomId: "shed" });
    f.shareAll([
      { id: "share", delete: true } as never,
      { id: "one", targetId: "garden", requirements: [PAGE] },
      { id: "two", targetId: "shed", requirements: [PAGE] },
    ]);
    expect((await move()).error?.message).toContain("asks the person at the page first");
    const jo = { kind: "approval", memberId: "jo" as MemberId, self: true } as const;
    f.shareAll([
      { id: "one", targetId: "garden", requirements: [PAGE, jo] },
      { id: "two", targetId: "shed", requirements: [PAGE, jo] },
    ]);
    // The yes of jo alone is not enough, so nobody is asked for it.
    expect((await move()).error?.message).toContain("asks the person at the page first");
    expect(f.told).toEqual([]);
    expect(f.sql.exec("SELECT 1 FROM request_parents").toArray()).toEqual([]);
  });

  scenario("Undo brings such a Wire back as it was", async (f) => {
    view(f, "map", "card:site");
    f.share([PAGE], { id: "asks", who: "map" });
    const gone = await f.op("owner", "member.delete", { memberId: "map" });
    expect(gone).toMatchObject({ ok: true });
    expect(f.sql.exec("SELECT 1 FROM wires WHERE id='asks'").toArray()).toEqual([]);
    expect(await f.op("owner", "change.undo", { changeId: gone.data.changeId })).toMatchObject({ ok: true });
    expect(loadGraph(f.sql).wires.get("asks" as never)).toMatchObject({ who: "map", asks: AT_PAGE });
  });
});

describe("what a view may read", () => {
  scenario("is worked out before the map is cut, so a guest with one card gets that card", async (f) => {
    view(f);
    putMember(f.sql, {
      kind: "leaf",
      id: "guest",
      verifier: "person",
      externalId: "guest@example.com",
      body: { name: "guest", guest: true },
    });
    const site = { targetKind: "card", targetId: "site", level: "view" };
    f.shareAll([
      { id: "g", ...site, who: "guest", requirements: [] },
      { id: "v", ...top, who: "map", requirements: [] },
    ]);
    const guest = stateOf(f, "guest");
    // They do not see the top Room, nor the view, nor its Wire.
    expect(guest.rooms.map(({ id }) => id)).toEqual(["garden"]);
    expect(guest.members.map(({ id }) => id)).toEqual(["guest"]);
    expect(guest.wires.map(({ id }) => id)).toEqual(["g"]);
    expect(guest.views).toMatchObject({ map: { reads: { rooms: ["garden"], cards: ["site"] } } });
    const owner = stateOf(f, "owner");
    expect(readBy(owner, "map").toSorted()).toEqual(owner.cards.map(({ id }) => id).toSorted());
  });

  scenario("is never more than its own Wires, and what everybody sees gives it nothing", async (f) => {
    view(f);
    const site = { targetKind: "card", targetId: "site", level: "view" };
    f.shareAll([
      { id: "open", ...site, targetId: "app", who: EVERYONE_MEMBER_ID, requirements: [] },
      { id: "v", ...site, who: "map", requirements: [] },
    ]);
    expect(stateOf(f, "owner").views).toMatchObject({
      map: { reads: { rooms: ["garden"], cards: ["site"] } },
    });
    f.shareAll([{ id: "v", delete: true } as never]);
    expect(stateOf(f, "owner").views).toMatchObject({ map: { reads: { rooms: [], cards: [] } } });
    // Kim sees what everybody sees, and a view with more rights shows no more than that.
    f.shareAll([{ id: "all", ...top, level: "control", who: "map", requirements: [] }]);
    expect(readBy(stateOf(f, "kim"), "map")).toEqual(["app"]);
  });

  scenario("follows an end and a Wire that asks as it does for a person", async (f) => {
    view(f);
    const ends = Date.now() + 1_000;
    f.shareAll([
      { id: "v", targetId: "garden", who: "map", level: "view", endsAt: ends, requirements: [] },
      { id: "k", targetId: "garden", who: "kim", level: "view", endsAt: ends, requirements: [] },
      { id: "v2", targetId: "shed", who: "map", level: "view", requirements: [PAGE] },
      { id: "k2", targetId: "shed", who: "kim", level: "view", requirements: [PAGE] },
    ]);
    const seen = () => {
      const { cards, rooms, views } = stateOf(f, "kim");
      return {
        person: { rooms: rooms.map(({ id }) => id), cards: cards.map(({ id }) => id) },
        view: (({ rooms, cards }) => ({ rooms, cards }))(views!["map"]!.reads as ViewReads),
      };
    };
    const before = seen();
    expect(before.view).toEqual(before.person);
    expect(before.person.cards).toContain("site");
    const { setSystemTime } = (await import("vitest")).vi;
    setSystemTime(ends);
    expect(seen().view).toEqual(seen().person);
    expect(seen().person.cards).not.toContain("site");
  });

  scenario("shows what a Wire with a passkey reaches, as for a person", async (f) => {
    view(f);
    const locked = {
      targetId: "garden",
      level: "view",
      ops: null,
      needsPasskey: true,
      asks: null,
      endsAt: null,
    };
    for (const [id, who] of [
      ["v", "map"],
      ["k", "kim"],
    ] as const)
      putWire(f.sql, { ...locked, targetKind: "room", id, who } as never);
    const { cards, views } = stateOf(f, "kim");
    expect(cards.length).toBeGreaterThan(0);
    expect(views!["map"]!.reads).toMatchObject({ cards: cards.map(({ id }) => id) });
    const call = {
      caller: "jo" as MemberId,
      requirements: [{ targetKind: "room", targetId: "garden", level: "view", op: "card.read" } as never],
      view: "map" as MemberId,
      page: { id: "tab", change: "x", yes: null },
    };
    const rule = (passkey: boolean) => evaluateViewRule(loadGraph(f.sql), { ...call, passkey }, Date.now());
    expect(rule(true)).toEqual({ verdict: "run" });
    expect(rule(false)).toMatchObject({ lacks: "view", passkeyHelps: true });
  });

  scenario("a view of a card is not named to whoever does not see that card", async (f) => {
    view(f, "machines", "card:secret");
    putCard(f.sql, card("secret", { roomId: "shed" }));
    f.shareAll([
      { id: "v", ...top, who: "machines", requirements: [] },
      { id: "k", targetId: "garden", who: "kim", level: "view", requirements: [] },
    ]);
    expect(stateOf(f, "kim").views).not.toHaveProperty("machines");
    expect(stateOf(f, "owner").views).toHaveProperty("machines");
  });

  scenario(
    "a Pause changes nothing about the rule of a view, and stops its calls as all others",
    async (f) => {
      view(f);
      f.shareAll([{ id: "v", targetId: "garden", who: "map", requirements: [] }]);
      const call = {
        caller: "jo" as MemberId,
        passkey: false,
        requirements: [
          { targetKind: "room", targetId: "garden", level: "control", op: "card.move" } as never,
        ],
        view: "map" as MemberId,
        page: { id: "tab", change: "x", yes: null },
      };
      const rule = () => evaluateViewRule(loadGraph(f.sql), call, Date.now());
      expect(rule()).toEqual({ verdict: "run" });
      expect(await f.op("owner", "pause.set", { paused: true })).toMatchObject({ ok: true });
      expect(rule()).toEqual({ verdict: "run" });
      expect(await f.op("jo", "card.set_data", { cardId: "site", name: "New" })).toMatchObject({
        ok: false,
        error: { code: "paused" },
      });
      expect(readBy(stateOf(f, "jo"), "map")).toContain("site");
    },
  );
});

describe("what only a later version writes", () => {
  const CONFIG = { name: "Machines", path: "/view", loads: [], somethingNew: { of: ["later"] } };

  for (const key of ["screen", "view"] as const)
    scenario(`a card with the capability ${key} is a card like any other`, async (f) => {
      const rights = () => {
        const { views: _, ...rest } = stateOf(f, "kim");
        const { projection } = policyMap(identitySnapshot(f.sql), "owner" as MemberId, Date.now());
        const access = projection.access("site" as never, Date.now(), "off");
        // A machine reads which capabilities a card has, and that gives nobody anything.
        const { capabilities: __, ...daemon } = projection.daemon("site" as never, Date.now(), "off");
        return JSON.stringify([rest.cards, rest.wires, access, daemon]);
      };
      const before = rights();
      const sites = JSON.stringify(stateOf(f, "owner").siteReleases);
      writeLater(f.sql, "site", key, CONFIG);
      expect(loadGraph(f.sql).cards.get("site" as never)?.capabilities).toMatchObject({
        workload: {},
        [key]: { config: CONFIG },
      });
      // It gives nobody anything, and the page of the card is the one from before.
      expect(rights()).toBe(before);
      expect(JSON.stringify(stateOf(f, "owner").siteReleases)).toBe(sites);
      // The page of the map reads it too, and so do the command line and agents.
      const state: unknown = JSON.parse(JSON.stringify(stateOf(f, "owner")));
      expect(graphOf(decodeState(state)).cards.some(({ capabilities }) => key in capabilities)).toBe(true);
      for (const [name, input] of [
        ["state.read", {}],
        ["state.access", { cardId: "site" }],
      ] as const)
        expect((await f.own("owner", name, { _passive: true, ...input })).error?.message).toBeUndefined();

      expect(await f.op("owner", "card.set_data", { cardId: "site", name: "New" })).toMatchObject({
        ok: true,
      });
      const moved = await f.op("owner", "card.move", { cardId: "site", toRoomId: "shed" });
      expect(await f.op("owner", "change.undo", { changeId: moved.data.changeId })).toMatchObject({
        ok: true,
      });
      expect(loadGraph(f.sql).cards.get("site" as never)?.capabilities).toMatchObject({
        [key]: { config: CONFIG },
      });
    });

  scenario("no operation and no Undo writes one", async (f) => {
    for (const key of ["screen", "view"] as const) {
      const card = { name: "New", roomId: "garden", placeId: null, capabilities: { [key]: {} } };
      expect(await f.op("owner", "card.create", card), key).toMatchObject({ ok: false });
      const change = { cardId: "site", capability: key };
      expect(await f.op("owner", "card.set_capability", { ...change, config: {} })).toMatchObject({
        ok: false,
      });
    }
    putCard(f.sql, card("display", { roomId: "garden" }));
    writeLater(f.sql, "display", "view", CONFIG);
    expect(
      await f.op("owner", "card.remove_capability", { cardId: "display", capability: "view" }),
    ).toMatchObject({ ok: false });
    const gone = await f.op("owner", "card.delete", { cardId: "display" });
    expect(gone).toMatchObject({ ok: true });
    expect(await f.op("owner", "change.undo", { changeId: gone.data.changeId })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("which this version of kitshn only reads") },
    });
    expect(f.sql.exec("SELECT 1 FROM card_capabilities WHERE capability='view'").toArray()).toEqual([]);
  });

  scenario(
    "the tiles of another Screen, a right on a Screen and a new field of a request are read",
    async (f) => {
      const tiles = { version: 1, rooms: { garden: { x: 40, y: 80, cols: 4 } }, slots: {}, windows: {} };
      f.sql.exec("INSERT INTO ui_layout VALUES ('map',?),('screen:display',?)", JSON.stringify(tiles), "{}");
      f.shareAll([
        {
          id: "s",
          targetId: "garden",
          who: "kim",
          ops: ["layout.set", "screen.arrange", "screen.*"],
          requirements: [],
        },
      ]);
      const state = decodeState(JSON.parse(JSON.stringify(stateOf(f, "owner"))));
      expect(state.uiLayout["map"]).toEqual(tiles);
      expect(loadGraph(f.sql).wires.get("s" as never)?.ops).toContain("screen.arrange");
      expect(
        (await f.own("owner", "state.access", { _passive: true, roomId: "garden" })).error,
      ).toBeUndefined();

      const { askId } = await f.op("bot", "card.move", { cardId: "site", toRoomId: "garden" });
      const other = await f.op("bot", "card.set_data", { cardId: "site", name: "Asked" });
      const id = other.askId ?? askId;
      f.sql.exec(
        "UPDATE request_parents SET frozen=json_set(frozen,'$.view',json(?)) WHERE id=?",
        '{"id":"map"}',
        id!,
      );
      expect(await f.view("jo", id!)).toMatchObject({ state: "pending" });
    },
  );
});
