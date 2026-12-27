// Whoever lists open requests or opens one by its address sees all of them, whichever way they ask. The readers here are
// copies of programs that exist, each with the place that it is from.
import { describe, expect } from "vitest";
import { putMember } from "../src/v3/db/store.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { type Fixture, approval, scenario, TWO } from "./two-approvals.ts";

const rename = (f: Fixture, name: string, who = "bot") =>
  f.op(who, "room.rename", { roomId: "garden", name });
const read = async (f: Fixture, who: string) => {
  // A person reads the map with a login of their own, as their command line does.
  const answer =
    who === "bot" || !f.flags.enabled
      ? await f.op(who, "state.read", {})
      : await f.own(who, "state.read", {});
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
  return answer.data;
};

/** KitPass, src/sharing.ts at 1d00c50: `type Ask`, the list of `directory()` and the checks of `requestStatus()`. */
const kitpass = {
  requests: (map: any, card: string) =>
    [...map.myAsks, ...map.asksToAnswer]
      .filter((a: any) => a.cardId === card)
      .map(({ id, op, callerName, approverName, expiresAt }: any) => ({
        id,
        op,
        callerName,
        approverName,
        expiresAt,
      })),
  opens(id: string, askUrl: unknown) {
    if (typeof askUrl !== "string") return false;
    const url = new URL(askUrl);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/ask/" + encodeURIComponent(id) &&
      !url.search &&
      !url.hash
    );
  },
};

for (const [way, requirements] of [
  ["one approver", [approval("owner")]],
  ["several", TWO],
] as const)
  describe(way, () => {
    scenario("an open request stands in the list of its caller and of each approver", async (f) => {
      f.share(requirements);
      f.changed();
      const { askId } = await rename(f, "Orchard");
      const ids = (list: { id: string }[]) => list.map(({ id }) => id);
      expect(ids((await read(f, "bot")).myAsks)).toEqual([askId]);
      expect(ids((await read(f, "bot")).asksToAnswer)).toEqual([]);
      expect(ids((await read(f, "owner")).asksToAnswer)).toEqual([askId]);
      expect(ids((await read(f, "jo")).asksToAnswer)).toEqual(way === "several" ? [askId] : []);
      expect(ids((await read(f, "kim")).asksToAnswer)).toEqual([]);
      await f.everybody(askId);
      expect(ids((await read(f, "bot")).myAsks)).toEqual([]);
      expect(ids((await read(f, "owner")).asksToAnswer)).toEqual([]);
    });
    scenario("KitPass finds it, and opens its page", async (f) => {
      f.share(requirements);
      f.changed();
      const { askId } = await f.op("bot", "card.set_data", { cardId: "site", notes: "x" });
      expect(kitpass.requests(await read(f, "bot"), "site")).toEqual([
        {
          id: askId,
          op: "card.set_data",
          callerName: expect.any(String),
          approverName: expect.stringContaining("owner"),
          expiresAt: expect.any(Number),
        },
      ]);
      const { askUrl, state, expiresAt, requestedDuration } = (await f.op("bot", "ask.read", { askId })).data;
      expect(kitpass.opens(askId!, askUrl)).toBe(true);
      expect({ state, expiresAt, requestedDuration }).toEqual({
        state: "pending",
        expiresAt: expect.any(Number),
        requestedDuration: "once",
      });
    });
  });

scenario("it has the fields of an ordinary request, each of the same kind", async (f) => {
  f.share([approval("owner")]);
  f.changed();
  const kinds = async (on: boolean) => {
    f.flags.enabled = on;
    const { askId } = await rename(f, "Name " + on);
    const lists = [(await read(f, "bot")).myAsks, (await read(f, "owner")).asksToAnswer];
    return lists.map((list: any[]) =>
      Object.fromEntries(
        Object.entries(list.find(({ id }) => id === askId)).map(([key, value]) => [
          key,
          value === null ? "null" : Array.isArray(value) ? "list" : typeof value,
        ]),
      ),
    );
  };
  const before = await kinds(false);
  expect(await kinds(true)).toEqual(before);
});

scenario("100 open requests cost state.read no more than they have to", async (f) => {
  const callers = Array.from({ length: 4 }, (_, n) => "agent" + n);
  for (const id of callers)
    putMember(f.sql, { id, kind: "leaf", verifier: "person", externalId: id + "@example.com", body: {} });
  f.shareAll(
    callers.map((who) => ({ id: who + "s", who, targetId: "garden", requirements: [approval("owner")] })),
  );
  f.changed();
  const fill = async (each: number) => {
    for (const who of callers)
      for (let n = 0; n < each; n++)
        expect(await rename(f, "Name " + n, who)).toMatchObject({ ok: false, askId: expect.any(String) });
  };
  const rows = async (work: () => Promise<unknown>) => {
    const plain = Object.getOwnPropertyDescriptor(f.storage, "sql");
    const { sql: value, cost } = trackSql(f.sql);
    Object.defineProperty(f.storage, "sql", { value, configurable: true });
    try {
      await work();
      const { rowsRead, rowsWritten } = cost();
      return { read: rowsRead, written: rowsWritten };
    } finally {
      if (plain) Object.defineProperty(f.storage, "sql", plain);
      else Reflect.deleteProperty(f.storage, "sql");
    }
  };
  const cost = async (who: string) => {
    const { myAsks, asksToAnswer } = await read(f, who);
    const whole = await rows(() => read(f, who));
    // `own` opens the Inbox of its login first.
    const inbox = await rows(() => (f.flags.enabled ? f.identity(who, "inbox", {}) : Promise.resolve()));
    return { seen: myAsks.length + asksToAnswer.length, rows: whole.read - inbox.read, inbox: inbox.read };
  };
  const all = async () => [await cost("owner"), await cost("agent0"), await cost("kim")];
  const none = await all();
  await fill(25);
  const first = await rows(() => read(f, "owner"));
  const now = await all();
  expect(now.map(({ seen }) => seen)).toEqual([100, 25, 0]);
  // Until something is written, it costs what it costs without any request.
  expect(now.map((each) => each.rows)).toEqual(none.map((each) => each.rows));
  // The first look after a change reads each of them once.
  expect(first.read - now[0]!.inbox - none[0]!.rows).toBeLessThan(100 * 10);
  expect(first.written).toBe(0);
});
