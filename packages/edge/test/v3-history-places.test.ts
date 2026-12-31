// Whoever controls a card or Room reads in Activity what others did there (`history/who`, kernel/change-places.ts).
import { EVERYONE_MEMBER_ID, KITSHN_ROOM_ID, type Level } from "@kitshn/core";
import { changeText } from "@kitshn/core/change-text";
import type { ChangeDetail, HistoryChangeItem, HistoryResponse } from "@kitshn/core/history";
import { describe, expect, it } from "vitest";
import { deleteCard, deleteWire, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { inDb, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const person = (id: string) => ({ verifier: "person", externalId: `${id}@example.com` });
const PLAIN = { ops: null, needsPasskey: false, asks: null, endsAt: null };

/** Ana owns all. Rob controls the Room `mine` with its Folder `drawer`, and knows nothing of the Room `cellar`. */
async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "mine", parentRoomId: null, name: "Mine" });
    putRoom(sql, { id: "drawer", parentRoomId: "mine", name: "Drawer" });
    putRoom(sql, { id: "cellar", parentRoomId: null, name: "Vaultroom" });
    putRoom(sql, { id: "box", parentRoomId: "cellar", name: "Box" });
    for (const [id, name] of [
      ["ana", "Ana"],
      ["rob", "Rob"],
      ["kim", "Kim"],
      ["zed", "Zedekiah"],
    ] as const)
      putMember(sql, { id, kind: "leaf", ...person(id), body: { name } } as never);
    putWire(sql, wire("w-ana", { targetId: KITSHN_ROOM_ID }));
    putWire(sql, wire("w-rob", { who: "rob", targetId: "mine" }));
    for (const [id, roomId] of [
      ["trip", "mine"],
      ["wine", "cellar"],
      ["jam", "box"],
    ] as const)
      putCard(sql, card(id, { roomId }));
  });
  const send = async (who: string, path: string, body?: unknown) =>
    (
      await worker.fetch(
        new Request(`https://kit.example.com${path}`, {
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
          headers: {
            [TEST_OBJECT_HEADER]: object,
            [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: true, ...person(who) }),
          },
        }),
        testEnv,
      )
    ).json();
  const op = async (name: string, input: object, who = "ana") => {
    const answer = (await send(who, `/op/${name}`, input)) as {
      ok: boolean;
      data: { changeId: string; wireId: string; roomId: string };
    };
    expect(answer.ok, JSON.stringify([name, input, answer])).toBe(true);
    return answer.data;
  };
  const note = async (cardId: string, notes: string) =>
    (await op("card.set_data", { cardId, notes })).changeId;
  const move = async (cardId: string, toRoomId: string) =>
    (await op("card.move", { cardId, toRoomId })).changeId;
  const share = (targetId: string, who: string, wireId: string | null = null, level: Level = "view") =>
    op("wire.set", { wireId, targetKind: "room", targetId, who, level, ...PLAIN });
  const lines = async (who = "rob", query = "") =>
    ((await send(who, `/api/history?limit=200${query}`)) as HistoryResponse).items.filter(
      (item): item is HistoryChangeItem => item.kind === "change",
    );
  /** The changes that somebody reads, the oldest first. */
  const reads = async (who = "rob", query = "") =>
    (await lines(who, query)).map(({ changeId }) => changeId).toReversed();
  const detail = async (changeId: string, who = "rob") =>
    (await send(who, `/api/changes/${changeId}`)) as ChangeDetail;
  const db = <T>(work: (sql: SqlStorage) => T) => inDb(object, work);
  return { object, db, send, op, note, move, share, lines, reads, detail };
}

describe("whoever controls a Room reads what others did in it", () => {
  it("shows what happened to a card since it came, and not the way to it", async () => {
    const { note, move, reads, detail } = await seed();
    const before = await note("wine", "from the hidden Room");
    const came = await move("wine", "mine");
    const after = await note("wine", "here");
    const moved = await move("wine", "drawer");
    expect(await reads()).toEqual([after, moved]);
    expect(await reads("ana")).toEqual([before, came, after, moved]);
    for (const hidden of [before, came])
      expect(await detail(hidden)).toMatchObject({ error: { code: "not-found" } });
    expect(await detail(after)).toMatchObject({ entries: [{ table: "cards", id: "wine" }] });
  });

  it("shows neither way of a card that goes to a hidden Room and comes back", async () => {
    const { note, move, reads } = await seed();
    const first = await note("trip", "one");
    await move("trip", "cellar");
    await note("trip", "there");
    // While it is away, what happened here still shows.
    expect(await reads()).toEqual([first]);
    await move("trip", "mine");
    expect(await reads()).toEqual([first]);
    for (const query of ["&q=vaultroom", "&q=cellar", "&roomId=cellar"])
      expect(await reads("rob", query), query).toEqual([]);
  });

  it("shows a share only while it was in this Room, before and after the change", async () => {
    const { op, share, reads } = await seed();
    const { wireId } = await share("cellar", "kim");
    await share("mine", "kim", wireId);
    const { changeId: later } = await share("mine", "kim", wireId, "use");
    await share("cellar", "kim", wireId);
    const { changeId: here } = await share("mine", "kim");
    expect(await reads()).toEqual([later, here]);
    await op("wire.delete", { wireId });
    expect(await reads()).toEqual([later, here]);
  });

  it("shows a share that ended by its time only in the Rooms that it was in", async () => {
    const { db, op, share, reads } = await seed();
    const { wireId } = await share("mine", "kim");
    const timed = { targetKind: "room", who: "kim", level: "view", ...PLAIN };
    await op("wire.set", { ...timed, wireId, targetId: "cellar", endsAt: Date.now() + 60_000 });
    const known = await reads();
    // Nothing writes a change when a share ends.
    await db((sql) => deleteWire(sql, wireId));
    expect(await reads()).toEqual(known);
    expect(known).toHaveLength(1);
  });

  it("shows what happened in a Folder since it came", async () => {
    const { op, note, reads } = await seed();
    await note("jam", "there");
    const { changeId: came } = await op("room.move", { roomId: "box", toParentRoomId: "mine" });
    const after = await note("jam", "here");
    expect(await reads()).toEqual([after]);
    expect(await reads("ana")).toContain(came);
  });

  it("shows a change of several things only to whoever controls each of them", async () => {
    const { op, reads } = await seed();
    const both = (ids: readonly (readonly [string, string])[]) =>
      op("organize.createRoomAndMove", {
        requestId: crypto.randomUUID(),
        name: "Both",
        parentRoomId: "mine",
        cards: ids.map(([cardId, fromRoomId]) => ({ cardId, fromRoomId })),
        wires: [],
        promoteWireIds: [],
      });
    await both([
      ["trip", "mine"],
      ["wine", "cellar"],
    ]);
    expect(await reads()).toEqual([]);
  });

  it("keeps the lines of what is deleted in the Room, and a deleted Folder", async () => {
    const { op, note, move, reads, lines } = await seed();
    const all = [await note("trip", "one"), await move("trip", "drawer")];
    all.push((await op("card.delete", { cardId: "trip" })).changeId);
    all.push((await op("room.delete", { roomId: "drawer" })).changeId);
    expect(await reads()).toEqual(all);
    // Rob brings back what somebody else deleted, because the Room is still theirs.
    const [, gone] = await lines();
    expect(gone).toMatchObject({ op: "card.delete" });
  });

  it("needs the full level for good or for now, with no approval and not only for some operations", async () => {
    const { db, note, reads } = await seed();
    const change = await note("trip", "one");
    const as = async (how: object) => {
      await db((sql) => putWire(sql, wire("w-rob", { who: "rob", targetId: "mine", ...how })));
      return reads();
    };
    expect(await as({ endsAt: Date.now() + 60_000 })).toEqual([change]);
    for (const less of [{ level: "use" }, { asks: "ana" }, { ops: ["card.*"] }, { endsAt: 1 }])
      expect(await as(less), JSON.stringify(less)).toEqual([]);
    // A share at the Room above counts for its Folder, and one at the Folder not for the Room.
    expect(await as({ targetId: "drawer" })).toEqual([]);
  });

  it("keeps an own line after the share is gone, and drops those of others", async () => {
    const { db, op, note, reads } = await seed();
    await note("trip", "hers");
    const { changeId: own } = await op("card.set_data", { cardId: "trip", notes: "his" }, "rob");
    expect(await reads()).toHaveLength(2);
    await db((sql) => deleteWire(sql, "w-rob"));
    expect(await reads()).toEqual([own]);
  });

  it("leaves changes from before, and those of no place, to owners and to whoever made them", async () => {
    const { db, op, note, reads, detail } = await seed();
    const older = await note("trip", "one");
    await db((sql) => sql.exec("UPDATE changes SET places = NULL"));
    await op("member.set", { memberId: "kim", kind: "leaf", name: "Kimberly", ...person("kim") });
    expect(await reads()).toEqual([]);
    expect(await detail(older)).toMatchObject({ error: { code: "not-found" } });
    expect(await reads("ana")).toHaveLength(2);
  });
});

describe("whoever controls only a card", () => {
  it("reads what happened to it, and no line that names a Room", async () => {
    const { db, note, move, op, reads } = await seed();
    await db((sql) => {
      deleteWire(sql, "w-rob");
      putWire(sql, wire("w-card", { who: "rob", targetKind: "card", targetId: "wine" }));
    });
    const there = await note("wine", "there");
    await move("wine", "mine");
    const here = await note("wine", "here");
    const onCard = { targetKind: "card", targetId: "wine", who: "kim", level: "view", ...PLAIN };
    const { changeId: shared, wireId } = await op("wire.set", { wireId: null, ...onCard });
    // The share goes to the Room: that line names it.
    await op("wire.set", { wireId, ...onCard, targetKind: "room", targetId: "cellar" });
    expect(await reads()).toEqual([there, here, shared]);
    expect(await reads("rob", "&q=vaultroom")).toEqual([]);
  });

  it("does not get it through a share that somebody else has on the card", async () => {
    const { db, note, move, reads } = await seed();
    await db((sql) => putWire(sql, wire("w-kim", { who: "kim", targetKind: "card", targetId: "wine" })));
    await note("wine", "there");
    await move("wine", "mine");
    const here = await note("wine", "here");
    // Rob controls it through the Room, and only since it is there.
    expect(await reads()).toEqual([here]);
  });

  it("reads nothing of a card before it that had the same ID, however often it comes again", async () => {
    const { db, note, reads, detail } = await seed();
    // As a preview of a pull request: neither way is a change of its own.
    const comes = () =>
      db((sql) => {
        putCard(sql, card("shop-pr-7", { roomId: "cellar" }));
        putWire(sql, wire("w-card", { who: "rob", targetKind: "card", targetId: "shop-pr-7" }));
      });
    const before: string[] = [];
    for (const time of ["first", "second", "third"]) {
      await comes();
      expect(await reads(), time).toEqual([]);
      const now = await note("shop-pr-7", time);
      expect(await reads(), time).toEqual([now]);
      for (const old of before) expect(await detail(old)).toMatchObject({ error: { code: "not-found" } });
      before.push(now);
      await db((sql) => deleteCard(sql, "shop-pr-7"));
    }
  });
});

describe("a change of somebody else", () => {
  it("names nobody and nothing that the reader does not see on their map", async () => {
    const { db, op, lines, reads, detail, object } = await seed();
    await db((sql) => {
      for (const id of ["bunker", "attic"])
        putCard(
          sql,
          card(id, { name: `Machine${id}`, roomId: "cellar", capabilities: { place: {} } } as never),
        );
    });
    const wired = { targetKind: "card", targetId: "trip", level: "view", ops: null, needsPasskey: false };
    const { wireId } = await op("wire.set", { ...wired, wireId: null, who: "zed", asks: null, endsAt: null });
    await op("wire.set", { ...wired, wireId, who: "kim", asks: "zed", endsAt: null });
    await op("wire.set", { ...wired, wireId, who: "kim", asks: null, endsAt: null });
    await db((sql) => {
      const link = { relation: "deploys", toCardId: "attic", config: { why: "Atticword" } };
      const row = card("trip", { roomId: "mine", placeId: "bunker", links: [link] } as never);
      putCard(sql, row);
    });
    const { changeId } = await op("card.set_data", { cardId: "trip", notes: "new" });
    const all = await reads();
    expect(all).toHaveLength(4);
    // Ana is on no share that Rob sees, and Zed is not any more.
    const names = (await lines()).map(({ actorName, share }) => [actorName, share?.whoName]);
    const unseen = "somebody whom you do not see";
    expect(names).toEqual([
      [unseen, undefined],
      [unseen, "Kim"],
      [unseen, "Kim"],
      [unseen, unseen],
    ]);
    const map = await inDb(object, (sql) => loadGraph(sql));
    const hidden = ["ana", "zed", "Zedekiah", "bunker", "attic", "Machinebunker", "Atticword"];
    const told = [
      ...(await lines()),
      ...(await Promise.all(all.map((id) => detail(id)))),
      ...(await lines()).map(({ summary }) =>
        changeText(
          summary,
          { ...map, members: new Map(), cards: new Map() },
          { full: String, clock: String },
        ),
      ),
    ];
    // Whole words, because `ana` can stand inside another one.
    for (const word of hidden) {
      expect(JSON.stringify(told), word).not.toMatch(new RegExp(`\\b${word}\\b`, "i"));
      expect(await reads("rob", `&q=${word}`), word).toEqual([]);
    }
    expect(await reads("rob", "&actor=ana")).toEqual([]);
    expect(await detail(changeId, "ana")).toMatchObject({
      memberName: "Ana",
      entries: [{ before: { placeId: "bunker", links: [{ toCardId: "attic" }] } }],
    });
  });

  it("says that a share was for everyone, also once it is gone", async () => {
    const { op, share, lines } = await seed();
    const { wireId } = await share("mine", EVERYONE_MEMBER_ID);
    await op("wire.delete", { wireId });
    expect((await lines()).map((each) => each.share?.whoName)).toEqual(["Everyone", "Everyone"]);
  });

  it("shows the same person to whoever sees them on the map", async () => {
    const { db, note, lines } = await seed();
    await db((sql) => putWire(sql, wire("w-ana-2", { who: "ana", targetId: "mine" })));
    await note("trip", "one");
    expect(await lines()).toMatchObject([{ actorId: "ana", actorName: "Ana" }]);
  });

  it("offers Undo only where it works", async () => {
    const { db, op, note, lines, detail } = await seed();
    const changeId = await note("jam", "there");
    await db((sql) => sql.exec("DELETE FROM changes"));
    expect(await detail(changeId)).toMatchObject({ error: { code: "not-found" } });
    await op("room.move", { roomId: "box", toParentRoomId: "mine" });
    const here = await note("jam", "here");
    const undoable = async () => (await lines()).map((each) => [each.changeId, each.undoable]);
    expect(await undoable()).toEqual([[here, true]]);
    expect((await detail(here)).undoable).toBe(true);
    // The Folder goes, and Rob only looks at it from now on. The line of then stays.
    await op("room.move", { roomId: "box", toParentRoomId: "cellar" });
    expect(await undoable()).toEqual([[here, false]]);
    await db((sql) => putWire(sql, wire("w-look", { who: "rob", targetId: "box", level: "view" })));
    expect(await undoable()).toEqual([[here, false]]);
    expect(await detail(here)).toMatchObject({ undoable: false });
    await db((sql) => putWire(sql, wire("w-look", { who: "rob", targetId: "box" })));
    expect(await undoable()).toEqual([[here, true]]);
    await op("change.undo", { changeId: here }, "rob");
    expect((await lines())[0]).toMatchObject({ op: "change.undo", actorId: "rob" });
  });
});

it("agrees with a plain list of what stood where, for any order of changes", async () => {
  const { db, op, reads } = await seed();
  let state = 20261231;
  const pick = <T>(all: readonly T[]): T => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return all[Math.floor((state / 2 ** 31) * all.length)]!;
  };
  await db((sql) => putWire(sql, wire("w-card", { who: "rob", targetKind: "card", targetId: "jam" })));
  const rooms: Record<string, string> = { trip: "mine", wine: "cellar", jam: "box" };
  const parents: Record<string, string> = { drawer: "mine", box: "cellar" };
  const inMine = (room: string) => room === "mine" || parents[room] === "mine";
  const expected: string[] = [];
  for (let turn = 0; turn < 70; turn++) {
    const [cardId, folder] = [pick(Object.keys(rooms)), pick(Object.keys(parents))];
    const [toRoomId, parent] = [pick(["mine", "drawer", "cellar", "box"]), pick(["mine", "cellar"])];
    const kind = pick(["note", "move", "folder"]);
    if (kind === "note") {
      const { changeId } = await op("card.set_data", { cardId, notes: `turn ${turn}` });
      if (cardId === "jam" || inMine(rooms[cardId]!)) expected.push(changeId);
    } else if (kind === "move" && rooms[cardId] !== toRoomId) {
      const { changeId } = await op("card.move", { cardId, toRoomId });
      if (inMine(rooms[cardId]!) && inMine(toRoomId)) expected.push(changeId);
      rooms[cardId] = toRoomId;
    } else if (kind === "folder" && parents[folder] !== parent) {
      await op("room.move", { roomId: folder, toParentRoomId: parent });
      parents[folder] = parent;
    }
  }
  expect(expected.length).toBeGreaterThan(10);
  expect(await reads()).toEqual(expected);
}, 30_000);
