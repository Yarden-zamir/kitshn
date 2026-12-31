// History says what a change did then, whatever became of the share or the person since.
import { KITSHN_ROOM_ID } from "@kitshn/core";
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
    // eli sees one Room and its Jobs, and no change.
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
  return { object, op, history, jobs };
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
  // eli controls the Room, so they read what happened to its card, and never who deleted whom.
  expect(names(await history("eli")).toSorted()).toEqual([
    "change: A deleted Member",
    "job: A deleted Member",
  ]);
  expect(JSON.stringify(await history("eli"))).not.toMatch(/Kim|lou/);
  // Nothing stays open from the look for the name, or SQLite would drop no table and no index.
  await op("ana", "card.set_data", { cardId: "trip", notes: "more" });
  await inDb(object, (sql) => {
    sql.exec("CREATE INDEX probe ON changes (at)");
    sql.exec("DROP INDEX probe");
  });
});
