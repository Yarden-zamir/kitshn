// History lists the requests that several people decide beside the ordinary ones.
import type { HistoryAskItem, HistoryItem, HistoryResponse } from "@kitshn/core/history";
import { describe, expect } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { REQUEST_HISTORY_REPAIR } from "../src/v3/db/request-schema.ts";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import {
  approval,
  disown,
  input,
  named,
  owner,
  scenario,
  second,
  type Fixture,
  type Login,
} from "./identity-login.ts";

describe("History lists the requests that several people decide", () => {
  const isAsk = (item: HistoryItem): item is HistoryAskItem => item.kind === "ask";
  const asks = async (who: Login, query?: string) => (await who.history(query)).items.filter(isAsk);
  /** Sam asks from a login at the terminal, and reads in a browser. The owner and Jo decide. */
  const start = async (f: Fixture) => {
    const ops = ["room.rename", "wire.set", "wire.delete"];
    putWire(f.sql, { ...owner, id: "second", who: "jo", targetId: "garden", ops });
    await f.grant([second, approval]);
    const terminal = await f.login("sam", false, 9);
    named(f);
    const [sam, jo] = [await f.login("sam", true), await f.login("jo", true)];
    f.sql.exec("UPDATE auth_sessions SET name='Safari' WHERE name<>'Chrome on a Mac' AND member='sam'");
    let count = 0;
    const ask = async (from = terminal, name = "Name" + ++count) => {
      const reply = await from.op("room.rename", { ...input, name }, undefined, name.replace(/\W/g, "-"));
      const said = await reply.json<{ askId: string }>();
      expect(said).toMatchObject({ askId: expect.any(String) });
      return said.askId;
    };
    const answer = async (who: Login, id: string, action: "approve" | "deny") =>
      expect((await who.post("respond", { response: await who.action(id, action) })).status).toBe(200);
    return { terminal, sam, jo, ask, answer };
  };

  scenario("a request from before 3.0 says who asked, whom, what and how it ended", async (f) => {
    const { sam, jo } = await start(f);
    const at = Date.now() - 86_400_000;
    const put = (id: string, state: string, more: object = {}) =>
      f.sql.exec(
        `INSERT INTO asks(id,caller,shape,target,spec,args_hash,approver,state,created_at,expires_at)
         VALUES(?,'sam','room.rename','room:garden',?,?,'jo',?,?,?)`,
        id,
        JSON.stringify({
          op: "room.rename",
          text: "rename Garden for max@example.com",
          typed: ["max@example.com"],
          effects: ["Garden gets another name."],
          requirements: [{ targetKind: "room", targetId: "garden", level: "control", op: "room.rename" }],
          pending: [],
          usedAt: null,
          intent: null,
          requestedDuration: "once",
          answer: null,
          ...more,
        }),
        id,
        state,
        at,
        at + 1000,
      );
    const answer = { by: "jo", duration: "once" };
    put("old-yes", "approved", { answer });
    put("old-no", "denied", { answer });
    put("old-over", "expired");
    put("old-other", "expired", { changed: true });
    put("old-open", "pending");
    const old = async (who: Login) =>
      Object.fromEntries((await asks(who)).map((row) => [row.askId, row] as const));
    const rows = await old(sam);
    expect(
      Object.fromEntries(Object.entries(rows).map(([id, { state, changed }]) => [id, [state, changed]])),
    ).toEqual({
      "old-yes": ["approved", undefined],
      "old-no": ["denied", undefined],
      "old-over": ["expired", undefined],
      "old-other": ["expired", true],
      // Nobody can answer it any more.
      "old-open": ["expired", undefined],
    });
    expect(rows["old-yes"]).toMatchObject({
      actorId: "sam",
      approverName: "jo",
      answeredByName: "jo",
      op: "room.rename",
      roomId: "garden",
      text: "rename Garden for max@example.com",
      readable: false,
    });
    // No page and no details, so a row offers none.
    expect(rows["old-yes"]).not.toHaveProperty("effects");
    expect(Object.keys(await old(f.admin))).toHaveLength(5);
    // Who only answered it, and does not see the whole map.
    expect(await old(jo)).toEqual({});
    // Whoever sees all changes, and not the addresses, reads none that somebody else typed.
    putWire(f.sql, { ...owner, id: "reads", who: "jo", ops: ["change.read", "state.read"] });
    expect((await old(jo))["old-yes"]!.text).not.toContain("max@");
  });

  scenario("in the rows of the ordinary ones, to exactly those who may open its page", async (f) => {
    const { sam, jo, ask, answer } = await start(f);
    const askId = await ask();
    await answer(jo, askId, "approve");
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "kim@example.com",
      body: {},
    });
    putWire(f.sql, { ...owner, id: "kims", who: "kim" });
    const kim = await f.login("kim", true);
    const all = { sam, jo, owner: f.admin, kim };
    for (const [name, who] of Object.entries(all)) {
      const [page] = await who.inbox(askId);
      const [row, ...more] = await asks(who);
      expect(more).toEqual([]);
      // Kim owns everything, and still does not see this page.
      expect([name, row?.askId ?? null]).toEqual([name, page ? askId : null]);
      if (!page || !row) continue;
      expect(row).toMatchObject({
        several: true,
        readable: true,
        state: "pending",
        op: page.op,
        text: page.text,
        effects: page.effects,
        actorId: "sam",
        actorName: page.names!.caller,
        approverName: "jo and owner",
        answeredByName: "jo",
        roomId: "garden",
        at: page.expiresAt - 24 * 60 * 60 * 1000,
        expiresAt: page.expiresAt,
      });
    }
    expect((await asks(kim)).length).toBe(0);
    // Only Sam reads which login of theirs it was.
    expect((await asks(sam))[0]!.from).toBe("Chrome on a Mac");
    for (const who of [jo, f.admin]) expect((await asks(who))[0]).not.toHaveProperty("from");
    const own = await ask(sam);
    expect((await asks(sam)).find((row) => row.askId === own)).not.toHaveProperty("from");
  });

  scenario(
    "beside a share that names who, what and which level, as Everyone gets it and loses it",
    async (f) => {
      const browser = await f.login("owner", true);
      const change = async (wire: object) => {
        const { revision } = await f.snapshot();
        const proposal = { viewer: "owner", revision, requestId: crypto.randomUUID(), wires: [wire] };
        const review = await (await browser.post("sharing/review", proposal)).json();
        const done = await browser.confirm(review);
        expect(done, JSON.stringify([review, done])).toMatchObject({ state: "committed" });
        if (done.wireId) id = done.wireId;
        return (await browser.history()).items[0];
      };
      let id: string = crypto.randomUUID();
      const on = { targetKind: "card", targetId: "app" } as const;
      const everyone = {
        ...on,
        id,
        who: "everyone",
        level: "view",
        endsAt: null,
        ops: null,
        requirements: [],
      };
      expect(await change(everyone)).toMatchObject({
        op: "wire.set",
        share: { ...on, whoName: "Everyone", before: null, after: "view" },
      });
      expect(await change({ id, delete: true })).toMatchObject({
        op: "wire.delete",
        share: { ...on, whoName: "Everyone", before: "view", after: null },
      });
    },
  );

  scenario("with how each ended, under the same filters and counts", async (f) => {
    const { terminal, sam, jo, ask, answer } = await start(f);
    const denied = await ask();
    await answer(jo, denied, "approve");
    await answer(f.admin, denied, "deny");
    const ran = await ask();
    for (const who of [jo, f.admin]) await answer(who, ran, "approve");
    expect((await terminal.op("room.rename", { ...input, name: "Name2" }, ran, "Name2")).status).toBe(200);
    const [open, back, gone] = [await ask(), await ask(), await ask()];
    await sam.op("ask.cancel", { askId: back }, undefined, "back");
    f.sql.exec("UPDATE request_parents SET closed='stale',closed_at=? WHERE id=?", Date.now(), gone);
    const rows = await asks(f.admin);
    const of = (id: string) => rows.find((row) => row.askId === id);
    // The page does not say who denied it, so neither does the row.
    expect(of(denied)).toMatchObject({ state: "denied", canceled: false, answeredByName: null });
    expect(of(ran)).toMatchObject({ state: "approved", answeredByName: "jo and owner" });
    expect(of(open)).toMatchObject({ state: "pending", answeredByName: null });
    expect(of(back)).toMatchObject({ state: "denied", canceled: true, takenBackBy: "sam" });
    expect(of(gone)).toMatchObject({ state: "expired" });
    const ids = async (query: string) => new Set((await asks(f.admin, query)).map(({ askId }) => askId));
    const every = new Set([denied, ran, open, back, gone]);
    expect(await ids("?status=running")).toEqual(new Set([open]));
    expect(await ids("?status=failed")).toEqual(new Set([denied, gone]));
    expect(await ids("?category=failures")).toEqual(new Set([denied, gone]));
    expect(await ids("?category=access")).toEqual(every);
    expect(await ids("?category=map")).toEqual(new Set());
    expect(await ids("?roomId=garden")).toEqual(every);
    expect(await ids("?roomId=private")).toEqual(new Set());
    expect(await ids("?actor=sam")).toEqual(every);
    expect(await ids("?actor=jo")).toEqual(new Set());
    expect(await ids("?q=canceled")).toEqual(new Set([back]));
    expect((await f.admin.history()).counts).toEqual({ running: 1, failed: 2 });
    // One line for one request, page by page, in the order of the whole.
    const { items } = await f.admin.history("?limit=200");
    const paged: string[] = [];
    for (let next: string | null = ""; next !== null;) {
      const page: HistoryResponse = await f.admin.history("?limit=2" + (next && "&before=" + next));
      paged.push(...page.items.map(({ key }) => key));
      next = page.next;
    }
    expect(paged).toEqual(items.map(({ key }) => key));
    expect(new Set(paged).size).toBe(paged.length);
  });

  scenario("without a typed address, once the request is over", async (f) => {
    const { sam, jo, ask } = await start(f);
    const id = await ask(undefined, "For dana@example.com");
    const reads = async (who: Login) => JSON.stringify((await asks(who)).find(({ askId }) => askId === id));
    expect(await reads(jo)).toContain("dana@example.com");
    await sam.op("ask.cancel", { askId: id }, undefined, "back");
    expect(await reads(jo)).toContain("For somebody");
    expect(await reads(jo)).not.toMatch(/dana|example\.com/);
    for (const who of [sam, f.admin]) expect(await reads(who)).toContain("dana@example.com");
  });

  scenario("also a change of shares", async (f) => {
    await f.grant([approval]);
    const id = identitySnapshot(f.sql).wires.find(({ who }) => who === "sam")!.id;
    const sam = await f.login("sam", true);
    const { revision } = await (await sam.post("sharing/snapshot")).json<{ revision: string }>();
    const proposal = {
      viewer: "sam",
      revision,
      requestId: crypto.randomUUID(),
      wires: [{ id, delete: true }],
    };
    const review = await (await sam.post("sharing/review", proposal)).json();
    const { parent } = await sam.confirm(review);
    // Another object of the same kitshn has nothing loaded yet.
    f.restart();
    for (const who of [sam, f.admin]) {
      const [page] = await who.inbox(parent);
      expect(await asks(who)).toMatchObject([
        { askId: parent, state: "pending", op: page!.op, text: page!.text },
      ]);
    }
  });

  scenario("and never tells the same thing twice", async (f) => {
    const { sam, ask } = await start(f);
    const [back, theirs] = [await ask(sam), await ask()];
    await f.admin.op("ask.cancel", { askId: back }, undefined, "back");
    expect((await disown(sam, theirs))[0]).toBe(200);
    const lines = async (who: Login) =>
      (await who.history()).items.flatMap((item) =>
        item.kind === "change"
          ? item.op.startsWith("request.")
            ? [item.op]
            : []
          : isAsk(item)
            ? [item.askId]
            : [],
      );
    expect((await lines(f.admin)).toSorted()).toEqual([back, theirs].toSorted());
    const rows = await asks(f.admin);
    expect(rows.find((row) => row.askId === theirs)).toMatchObject({ canceled: true, disowned: true });
    expect(rows.find((row) => row.askId === back)).toMatchObject({ canceled: true, takenBackBy: "owner" });
    // An owner who may not open the page still reads what happened, and so does everybody once the page is gone.
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "kim@example.com",
      body: {},
    });
    putWire(f.sql, { ...owner, id: "kims", who: "kim" });
    const both = ["request.cancel", "request.disown"];
    expect((await lines(await f.login("kim", true))).toSorted()).toEqual(both);
    f.sql.exec("DELETE FROM request_parents");
    expect((await lines(f.admin)).toSorted()).toEqual(both);
  });

  scenario("without a write, also where a look at the page would end the request", async (f) => {
    const { jo, sam, ask } = await start(f);
    const askId = await ask();
    putMeta(f.sql, "pause_mode", "pause");
    const stored = () =>
      ["request_parents", "request_rows", "request_answers", "request_prompts", "staged"].map((table) =>
        f.sql.exec(`SELECT * FROM ${table}`).toArray(),
      );
    const before = stored();
    // It says what the page would say.
    expect(await asks(sam)).toMatchObject([{ askId, state: "expired" }]);
    expect(await asks(jo)).toEqual([]);
    expect(stored()).toEqual(before);
    putMeta(f.sql, "pause_mode", "off");
    expect(await asks(sam)).toMatchObject([{ askId, state: "pending" }]);
    expect(await sam.inbox(askId)).toMatchObject([{ state: "pending" }]);
  });

  scenario("with the map read once for all of them", async (f) => {
    const { terminal, sam, jo, ask, answer } = await start(f);
    const id = await ask();
    for (const who of [jo, f.admin]) await answer(who, id, "approve");
    expect((await terminal.op("room.rename", { ...input, name: "Name1" }, id, "Name1")).status).toBe(200);
    const more = 40;
    for (let n = 1; n <= more; n++) {
      const next = crypto.randomUUID();
      f.sql.exec(
        `INSERT INTO request_parents SELECT ?, caller, json_set(frozen,'$.id',?,'$.expiresAt',expires_at-?), attempt,
          expires_at-?, closed, closed_at FROM request_parents WHERE id=?`,
        next,
        next,
        n,
        n,
        id,
      );
      for (const [table, columns] of [
        ["request_rows", "id, requirement, nonce"],
        ["request_answers", "row_id, principal, decision"],
        ["request_operation_refs", "projection"],
      ])
        f.sql.exec(`INSERT INTO ${table} SELECT ?, ${columns} FROM ${table} WHERE parent=?`, next, id);
    }
    for (const statement of REQUEST_HISTORY_REPAIR.run) f.sql.exec(statement);
    const { storage } = (f.map as unknown as { ctx: { storage: DurableObjectStorage } }).ctx;
    for (const who of [sam, f.admin]) {
      expect(await asks(who)).toHaveLength(more + 1);
      const plain = Object.getOwnPropertyDescriptor(storage, "sql");
      const { sql: value, cost } = trackSql(storage.sql);
      Object.defineProperty(storage, "sql", { value, configurable: true });
      try {
        await who.history();
      } finally {
        if (plain) Object.defineProperty(storage, "sql", plain);
        else Reflect.deleteProperty(storage, "sql");
      }
      const { rowsRead, rowsWritten } = cost();
      expect(rowsWritten).toBe(0);
      expect(rowsRead).toBeLessThan(100 + 30 * more);
    }
  });
});
