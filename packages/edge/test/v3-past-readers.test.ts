// Who reads the page of a request of several people, in the first week and for the rest of the 90 days.
import { describe, expect } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { putJob, putMeta, putWire } from "../src/v3/db/store.ts";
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
import { manifestOf } from "./site.ts";
import { TWO, asks, scenario as asking } from "./two-approvals.ts";

const DAY = 24 * 60 * 60 * 1000;
/** So many days go by since each request ended, and kitshn cleans up. */
const later = async (f: Fixture, days: number) => {
  for (const table of ["request_parents", "past_requests"])
    f.sql.exec(`UPDATE ${table} SET closed_at=closed_at-?`, days * DAY);
  await f.map.alarm();
};
/** Whether the page opens. The list of History has to agree with it. */
const reads = async (who: Login, id: string) => {
  const page = (await who.inbox(id)).some((view) => view.id === id);
  const listed = (await who.history()).items.some(({ key }) => key === "ask:" + id);
  expect(listed).toBe(page);
  return page;
};
const count = (f: Fixture, table: string) =>
  f.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
/** The next person gets the same Member ID and the same address. */
const nextPerson = async (f: Fixture, id: string) => {
  const wires = f.sql.exec("SELECT id FROM wires WHERE who=?", id).toArray();
  expect(wires.length).toBeGreaterThan(0);
  f.sql.exec("DELETE FROM member_generations WHERE member=?", id);
  f.sql.exec("INSERT INTO member_generations VALUES(?,hex(randomblob(16)))", id);
  return f.login(id, true, 8);
};

async function start(f: Fixture) {
  const ops = ["room.rename", "wire.set", "wire.delete"];
  putWire(f.sql, { ...owner, id: "second", who: "jo", targetId: "garden", ops });
  await f.grant([second, approval]);
  const terminal = await f.login("sam", false, 9, Date.now() - 120_000);
  named(f);
  const [sam, jo] = [await f.login("sam", true, 9, Date.now() - 60_000), await f.login("jo", true)];
  let made = 0;
  const ask = async () => {
    const name = "Name" + ++made;
    const reply = await terminal.op("room.rename", { ...input, name }, undefined, name);
    return (await reply.json<{ askId: string }>()).askId;
  };
  const answer = async (who: Login, id: string, action: "approve" | "deny") =>
    expect((await who.post("respond", { response: await who.action(id, action) })).status).toBe(200);
  return { terminal, sam, jo, ask, answer };
}

scenario("whoever approved the end of a share reads what became of it", async (f) => {
  await f.grant([approval]);
  const id = identitySnapshot(f.sql).wires.find(({ who }) => who === "sam")!.id;
  const [sam, jo] = [await f.login("sam", true), await f.login("jo", true)];
  const { revision } = await (await sam.post("sharing/snapshot")).json<{ revision: string }>();
  const wires = [{ id, delete: true }];
  const change = { viewer: "sam", revision, requestId: crypto.randomUUID(), wires };
  const review = await (await sam.post("sharing/review", change)).json();
  const { parent } = await (await sam.post("sharing/commit", review)).json<{ parent: string }>();
  const response = await f.admin.action(parent, "approve");
  expect((await f.admin.post("respond", { response })).status).toBe(200);
  expect(await (await sam.post("sharing/commit", review)).json()).toEqual({ state: "committed" });
  const readers = async () => [
    await reads(f.admin, parent),
    await reads(sam, parent),
    await reads(jo, parent),
  ];
  expect(await readers()).toEqual([true, true, false]);
  await later(f, 8);
  expect(count(f, "past_requests")).toBe(1);
  expect(await readers()).toEqual([true, true, false]);
});

describe("somebody who could have decided", () => {
  scenario("keeps the page after a clean-up during a Pause", async (f) => {
    const { jo, ask, answer } = await start(f);
    const id = await ask();
    await answer(f.admin, id, "deny");
    expect(await reads(jo, id)).toBe(true);
    putMeta(f.sql, "pause_mode", "pause");
    await later(f, 8);
    putMeta(f.sql, "pause_mode", "off");
    expect(count(f, "past_requests")).toBe(1);
    expect(await reads(jo, id)).toBe(true);
  });
});

describe("the next person with the Member of an approver", () => {
  for (const when of ["before", "after"] as const)
    scenario(`reads nothing of them, ${when} the first week`, async (f) => {
      const { jo, ask, answer } = await start(f);
      const id = await ask();
      await answer(jo, id, "approve");
      await answer(f.admin, id, "deny");
      expect(await reads(jo, id)).toBe(true);
      // The share of Jo goes first, so that only the answer could open the page.
      const gone = () => {
        f.sql.exec("UPDATE wires SET ops='[\"room.move\"]' WHERE id='second'");
        f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
      };
      gone();
      if (when === "after") await later(f, 8);
      const next = await nextPerson(f, "jo");
      expect(await reads(next, id)).toBe(false);
      if (when === "before") {
        await later(f, 8);
        expect(count(f, "past_requests")).toBe(1);
        expect(await reads(next, id)).toBe(false);
      }
      expect(await reads(f.admin, id)).toBe(true);
    });
});

scenario("whoever answered reads it also after the person who asked left", async (f) => {
  const { jo, ask, answer } = await start(f);
  const id = await ask();
  await answer(jo, id, "approve");
  await answer(f.admin, id, "deny");
  f.sql.exec("DELETE FROM members WHERE id='sam'");
  for (const days of [0, 8]) {
    await later(f, days);
    for (const who of [jo, f.admin]) expect(await reads(who, id)).toBe(true);
  }
  expect(count(f, "past_requests")).toBe(1);
});

scenario("nobody can say any more how a Job ended that kitshn deleted while it ran on", async (f) => {
  const { sam, jo, terminal, ask, answer } = await start(f);
  const id = await ask();
  for (const who of [jo, f.admin]) await answer(who, id, "approve");
  await terminal.op("room.rename", { ...input, name: "Name1" }, id, "Name1");
  const job = (state: "running" | "succeeded") =>
    putJob(f.sql, {
      id: "job-1",
      placeId: null,
      cardId: null,
      kind: "exec.run",
      caller: "sam",
      state,
      progress: null,
      summary: "x",
      createdAt: Date.now() - 9 * DAY,
      exitCode: state === "succeeded" ? 0 : null,
      signal: null,
      endedAt: state === "succeeded" ? Date.now() : null,
    } as never);
  job("running");
  f.sql.exec(
    "UPDATE request_operation_refs SET projection=json_set(projection,'$.job','job-1') WHERE parent=?",
    id,
  );
  const ran = async () => (await sam.inbox(id)).find((view) => view.id === id)?.ran;
  expect(await ran()).toBe("runs");
  await later(f, 8);
  expect(await ran()).toBe("runs");
  job("succeeded");
  expect(await ran()).toBe("well");
  f.sql.exec("DELETE FROM jobs WHERE id='job-1'");
  expect(await ran()).toBe("unsure");
  expect(await disown(sam, id)).toEqual([
    200,
    { message: expect.stringContaining("It is not known whether what it asked for started.") },
  ]);
});

scenario("lines that only the caller could see are not stored", async (f) => {
  const { sam, ask, answer } = await start(f);
  const [shared, alone] = [await ask(), await ask()];
  await answer(f.admin, shared, "deny");
  f.sql.exec("UPDATE request_parents SET closed='stale',closed_at=? WHERE id=?", Date.now(), alone);
  f.sql.exec("UPDATE request_parents SET frozen=json_set(frozen,'$.effects',json('[\"One line\"]'))");
  f.sql.exec("DELETE FROM wires WHERE who IN ('jo','sam')");
  f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
  await later(f, 8);
  const kept = (id: string) =>
    f.sql.exec("SELECT json_array_length(page,'$.effects') AS lines FROM past_requests WHERE id=?", id).one()[
      "lines"
    ];
  expect([kept(shared), kept(alone)]).toEqual([1, 0]);
  expect([await reads(sam, alone), await reads(f.admin, alone)]).toEqual([true, false]);
});

asking("the caller reads what they sent, as in a request to one person", async (f) => {
  const live = { "index.html": "one", "about.html": "who", "old.html": "x" };
  const { revision } = (await f.deploy(live, "live", "owner")).data;
  await f.upload(revision, live, "owner");
  expect(await f.activate(revision, live, "owner")).toMatchObject({ ok: true });
  f.share(TWO, { who: "kim" });
  const collections = Object.fromEntries(["a", "b", "c", "d", "e", "f", "g", "h"].map((name) => [name, {}]));
  const manifest = await manifestOf(
    { "index.html": "two" },
    { hostnames: [], active: { collections, uploads: { enabled: true } } as never },
  );
  const asked = await f.op("kim", "release.deploy", { cardId: "site", manifest });
  expect(asked).toMatchObject(asks);
  const id = asked.askId!;
  const page = async (who: string) => (await f.view(who, id))!;
  const callers = async () => {
    const { effects, decision } = await page("kim");
    expect(effects).toEqual([]);
    expect(decision).toMatchObject({ headline: null, lines: [], access: null });
    expect(decision).not.toHaveProperty("things");
    expect(decision).not.toHaveProperty("shared");
  };
  await callers();
  expect((await page("jo")).decision!.things!.length).toBeGreaterThan(0);
  const row = (await page("jo")).rows.find((each) => each.actions.includes("deny"))!;
  await f.identity("jo", "respond", {
    response: { requestId: id, rowId: row.id, nonce: row.nonce, action: "deny" },
  });
  await callers();
  // Then only its page is left.
  f.advance(8 * DAY);
  f.sweeps();
  expect(f.sql.exec("SELECT id FROM past_requests").toArray()).toEqual([{ id }]);
  for (const who of ["kim", "jo"]) f.newLogin(who);
  await callers();
  expect((await page("jo")).decision!.things!.length).toBeGreaterThan(0);
});

asking("a new app that nobody made: its approvers read the page while they see its Room", async (f) => {
  const asked = await f.op("bot", "deploy.ensure_card", {
    cardId: "web",
    key: "app",
    driver: "site",
    hostnames: [],
    suggest: { room: "Garden" },
  });
  expect(asked).toMatchObject(asks);
  const id = asked.askId!;
  const row = (await f.view("jo", id))!.rows.find((each) => each.actions.includes("deny"))!;
  const response = { requestId: id, rowId: row.id, nonce: row.nonce, action: "deny" };
  await f.identity("jo", "respond", { response });
  const readers = async () => [!!(await f.view("jo", id)), !!(await f.view("owner", id))];
  expect(await readers()).toEqual([true, true]);
  f.advance(8 * DAY);
  f.sweeps();
  expect(f.sql.exec("SELECT id FROM past_requests").toArray()).toEqual([{ id }]);
  for (const who of ["jo", "owner"]) f.newLogin(who);
  expect(await readers()).toEqual([true, true]);
  // Jo decided. The owner only could have, and sees that Room no more.
  f.sql.exec("DELETE FROM wires WHERE who='owner'");
  f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
  expect(await readers()).toEqual([true, false]);
});

describe("a request whose page cannot be kept right now", () => {
  const stop = (f: Fixture, table: string, id: string) =>
    f.sql.exec(
      `CREATE TRIGGER stop BEFORE INSERT ON ${table} WHEN NEW.${table === "past_requests" ? "id" : "audience"}='${id}'
        BEGIN SELECT RAISE(ABORT,'not now'); END`,
    );
  scenario("comes up again some hours later, leaves no half and holds up no other one", async (f) => {
    const { sam, ask, answer } = await start(f);
    const [bad, good] = [await ask(), await ask()];
    for (const id of [bad, good]) await answer(f.admin, id, "deny");
    const audience = f.sql
      .exec<{ audience: string }>("SELECT audience FROM request_history WHERE id=?", bad)
      .one().audience;
    stop(f, "past_requests", bad);
    await later(f, 8);
    expect([count(f, "request_parents"), count(f, "past_requests"), count(f, "request_history")]).toEqual([
      1, 1, 2,
    ]);
    for (const id of [bad, good]) expect(await reads(sam, id)).toBe(true);
    f.sql.exec("DROP TRIGGER stop");
    // Not in each alarm of that hour.
    await f.map.alarm();
    expect(count(f, "request_parents")).toBe(1);
    // A stop after the page was written takes that back too.
    f.sql.exec("DELETE FROM request_audiences");
    stop(f, "request_audiences", audience);
    await later(f, 1);
    expect([count(f, "request_parents"), count(f, "past_requests")]).toEqual([1, 1]);
    f.sql.exec("DROP TRIGGER stop");
    await later(f, 1);
    expect([count(f, "request_parents"), count(f, "past_requests"), count(f, "request_history")]).toEqual([
      0, 2, 2,
    ]);
    expect(await reads(sam, bad)).toBe(true);
  });
  scenario("goes some days later", async (f) => {
    const { ask, answer } = await start(f);
    const id = await ask();
    await answer(f.admin, id, "deny");
    stop(f, "past_requests", id);
    await later(f, 8);
    expect(count(f, "request_parents")).toBe(1);
    f.sql.exec(
      "UPDATE request_parents SET frozen=json_set(frozen,'$.notKeptSince',json_extract(frozen,'$.notKeptSince')-?)",
      3 * DAY,
    );
    await later(f, 1);
    for (const table of ["request_parents", "past_requests", "request_history"])
      expect([table, count(f, table)]).toEqual([table, 0]);
  });
});

scenario(
  "an address in it shows to its caller and to whoever may read addresses, also a week later",
  async (f) => {
    const { sam, terminal, jo, answer } = await start(f);
    const marked = /@marked\.example/;
    const call = { ...input, name: "Trip with dana@marked.example" };
    const reply = await terminal.op("room.rename", call, undefined, "marked");
    const { askId } = await reply.json<{ askId: string }>();
    /** The page and the row of History, as text. */
    const read = async (who: Login) => {
      const page = (await who.inbox(askId)).filter(({ id }) => id === askId);
      const row = (await who.history()).items.filter(({ key }) => key === "ask:" + askId);
      expect([page.length, row.length]).toEqual([1, 1]);
      return [JSON.stringify(page), JSON.stringify(row)].map((text) => marked.test(text));
    };
    // Jo decides on it, so Jo reads it whole.
    expect(await read(jo)).toEqual([true, true]);
    await answer(jo, askId, "approve");
    await answer(f.admin, askId, "deny");
    for (const days of [0, 8]) {
      await later(f, days);
      expect(count(f, "past_requests")).toBe(days === 0 ? 0 : 1);
      expect([days, await read(sam), await read(f.admin)]).toEqual([days, [true, true], [true, true]]);
      expect([days, await read(jo)]).toEqual([days, [false, false]]);
    }
    // Who may read addresses can change in 90 days, and the page follows.
    putWire(f.sql, { ...owner, id: "manages", who: "jo", ops: ["member.set"] });
    f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
    expect(await read(jo)).toEqual([true, true]);
  },
);
