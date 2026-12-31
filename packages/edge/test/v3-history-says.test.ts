// History says what a change did then, whatever became of the share or the person since.
import { KITSHN_ROOM_ID, UNSEEN_PERSON } from "@kitshn/core";
import type { HistoryChangeItem, HistoryItem, HistoryResponse } from "@kitshn/core/history";
import { expect, it } from "vitest";
import { putCard, putJob, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { inDb, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const person = (id: string) => ({ verifier: "person", externalId: `${id}@example.com` });

async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "work", parentRoomId: null, name: "Work" });
    for (const id of ["ana", "eli", "kim", "lou"])
      putMember(sql, { id, kind: "leaf", ...person(id), body: { name: id === "kim" ? "Kim" : id } } as never);
    putWire(sql, wire("w-ana", { targetId: KITSHN_ROOM_ID }));
    // eli controls one Room.
    putWire(sql, wire("w-eli", { who: "eli", targetId: "work" }));
    putCard(sql, card("trip", { roomId: "work" }));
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
  const op = async (who: string, name: string, input: object) => {
    const answer = (await send(who, `/op/${name}`, input)) as { ok: boolean; data: { wireId: string } };
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    return answer.data;
  };
  const history = async (who = "ana", query = "") =>
    ((await send(who, `/api/history${query}`)) as HistoryResponse).items;
  const jobs = async (who: string) =>
    ((await send(who, "/api/jobs")) as { jobs: { callerName: string }[] }).jobs.map((job) => job.callerName);
  return { object, op, history, jobs, send };
}
const isChange = (item: HistoryItem): item is HistoryChangeItem => item.kind === "change";
const shares = (items: readonly HistoryItem[]) =>
  items
    .filter(isChange)
    .flatMap(({ op, share }) => (share ? [[op, share.whoName, share.before, share.after]] : []));

it("says each step of a share as it was then, also on a later page and once the share is gone", async () => {
  const { op, history } = await seed();
  const give = (level: string, wireId: string | null = null) =>
    op("ana", "wire.set", {
      wireId,
      targetKind: "card",
      targetId: "trip",
      who: "kim",
      level,
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
  const { wireId } = await give("control");
  await give("use", wireId);
  await give("view", wireId);
  const steps = [
    ["wire.set", "Kim", "use", "view"],
    ["wire.set", "Kim", "control", "use"],
    ["wire.set", "Kim", null, "control"],
  ];
  expect(shares(await history())).toEqual(steps);
  await op("ana", "wire.delete", { wireId });
  const gone = ["wire.delete", "Kim", "view", null];
  expect(shares(await history())).toEqual([gone, ...steps]);
  // A later page reads the changes above it too.
  const all = (await history()).filter(isChange);
  const cursor = `${all[1]!.at}:2:${all[1]!.changeId}`;
  expect(shares(await history("ana", `?before=${cursor}`))).toEqual(steps.slice(1));
  expect(shares(await history("ana", "?category=access"))).toEqual([gone, ...steps]);
});

it("names somebody who was deleted, and only to whoever reads the changes", async () => {
  const { object, op, history, jobs } = await seed();
  await op("ana", "wire.set", {
    wireId: null,
    targetKind: "card",
    targetId: "trip",
    who: "kim",
    level: "control",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
  await op("kim", "card.set_data", { cardId: "trip", notes: "mine" });
  await inDb(object, (sql) =>
    putJob(sql, {
      id: "run",
      placeId: null,
      cardId: "trip",
      kind: "deploy",
      caller: "kim",
      state: "succeeded",
      progress: null,
      summary: null,
      createdAt: Date.now(),
      endedAt: Date.now(),
    }),
  );
  // An older change of Members, which the look for Kim never reaches.
  await op("ana", "member.delete", { memberId: "lou" });
  await op("ana", "member.delete", { memberId: "kim" });
  const names = (items: readonly HistoryItem[]) =>
    items.flatMap((item) => (item.actorId === "kim" ? [`${item.kind}: ${item.actorName}`] : []));
  expect(names(await history()).toSorted()).toEqual(["change: Kim", "job: Kim"]);
  expect(shares(await history())).toEqual([["wire.set", "Kim", null, "control"]]);
  expect(await jobs("ana")).toEqual(["Kim"]);
  expect(await jobs("eli")).toEqual(["A deleted Member"]);
  // eli sees the Job of the card, and never could read who deleted whom.
  expect(names(await history("eli"))).toEqual(["job: A deleted Member"]);
  // Nothing stays open from the look for the name, or SQLite would drop no table and no index.
  await op("ana", "card.set_data", { cardId: "trip", notes: "more" });
  await inDb(object, (sql) => {
    sql.exec("CREATE INDEX probe ON changes (at)");
    sql.exec("DROP INDEX probe");
  });
});

it("keeps an own change after the share is gone, and says nothing new of the card", async () => {
  const { object, op, history, send } = await seed();
  await inDb(object, (sql) => putRoom(sql, { id: "cellar", parentRoomId: null, name: "Vaultroom" }));
  const { changeId } = (await op("eli", "card.set_data", { cardId: "trip", notes: "mine" })) as unknown as {
    changeId: string;
  };
  const texts = async (who: string, query = "") =>
    (await history(who, query)).filter(isChange).map(({ summary }) => summary);
  await op("ana", "card.set_data", { cardId: "trip", notes: "hers" });
  expect(await texts("eli")).toHaveLength(2);
  await op("ana", "wire.delete", { wireId: "w-eli" });
  await op("ana", "card.set_data", { cardId: "trip", name: "Merger" });
  await op("ana", "card.move", { cardId: "trip", toRoomId: "cellar" });
  expect(await texts("eli")).toEqual(["card.set_data trip notes"]);
  expect((await history("eli")).filter(isChange)[0]).toMatchObject({ cardId: null, roomId: null });
  for (const query of ["?q=merger", "?q=vaultroom", "?roomId=cellar", "?cardId=trip"])
    expect(await texts("eli", query), query).toEqual([]);
  expect(await send("eli", `/api/changes/${changeId}`)).toMatchObject({ entries: [] });
  // Somebody else gets this Member, and did none of that.
  const nora = { verifier: "person", externalId: "nora@example.com" };
  await op("ana", "member.set", { memberId: "eli", kind: "leaf", name: "Nora", ...nora });
  expect(await texts("nora")).toEqual([]);
  expect(await send("nora", `/api/changes/${changeId}`)).toMatchObject({ error: { code: "not-found" } });
});

it("says of an own change neither a new name nor what became of the thing, once the share is gone", async () => {
  const { object, op, history, send } = await seed();
  const rest = { ops: null, needsPasskey: false, asks: null, endsAt: null };
  const kims = { targetKind: "card", targetId: "trip", who: "kim", level: "view", ...rest };
  await op("eli", "wire.set", { wireId: null, ...kims });
  const made = (await op("eli", "card.create", {
    name: "Box",
    roomId: "work",
    placeId: null,
    capabilities: { values_meta: {} },
  })) as unknown as { cardId: string; changeId: string };
  const undoable = async () => (await history("eli")).filter(isChange).map((each) => each.undoable);
  const why = async () =>
    ((await send("eli", `/api/changes/${made.changeId}`)) as { undoBlockedReason: string }).undoBlockedReason;
  expect([await undoable(), await why()]).toEqual([[true, true], null]);
  expect(shares(await history("eli"))).toEqual([["wire.set", "Kim", null, "view"]]);
  await op("ana", "wire.delete", { wireId: "w-eli" });
  await op("ana", "member.set", { memberId: "kim", kind: "leaf", name: "Smith", verifier: "person" });
  const before = await why();
  await inDb(object, (sql) =>
    sql.exec("INSERT INTO \"values\" (card_id, key, value) VALUES (?, 'TOKEN', 'x')", made.cardId),
  );
  expect(await why()).toBe(before);
  expect(before).toMatch(/do not see any more/);
  expect(await undoable()).toEqual([false, false]);
  expect(shares(await history("eli"))).toEqual([["wire.set", "Kim", null, "view"]]);
  expect((await history("eli", "?q=smith")).filter(isChange)).toEqual([]);
});

it("finds no own share by what somebody else made of it later, and shows no hidden card of a setting", async () => {
  const { object, op, history, send } = await seed();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "cellar", parentRoomId: null, name: "Vaultroom" });
    putCard(sql, card("tools", { roomId: "cellar" }));
  });
  const wire = { targetKind: "card", targetId: "trip", level: "view", ops: null, needsPasskey: false };
  const { wireId } = await op("eli", "wire.set", {
    ...wire,
    wireId: null,
    who: "kim",
    asks: null,
    endsAt: null,
  });
  await op("ana", "wire.set", { ...wire, wireId, who: "lou", asks: null, endsAt: null });
  expect((await history("eli", "?q=kim")).filter(isChange)).toHaveLength(1);
  // What the owner made of it is a line of its own.
  expect((await history("eli", "?q=lou")).filter(isChange)).toMatchObject([{ actorName: UNSEEN_PERSON }]);
  const setting = { cardId: "trip", capability: "values_meta", config: { keys: { TOKEN: { note: "x" } } } };
  const { changeId } = (await op("eli", "card.set_capability", setting)) as unknown as { changeId: string };
  // From now on eli may not read which keys there are.
  await inDb(object, (sql) => putWire(sql, wire_("card.*")));
  const { entries } = (await send("eli", `/api/changes/${changeId}`)) as { entries: unknown };
  const read = JSON.stringify(entries);
  expect(read).toContain("values_meta");
  expect(read).not.toContain("TOKEN");
});
const wire_ = (op: string) => wire("w-eli", { who: "eli", targetId: "work", ops: [op] });
