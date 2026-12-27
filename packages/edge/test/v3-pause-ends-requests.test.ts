// A Pause ends every open request and every approval that nobody used yet, whoever looked at them meanwhile.
import { describe, expect } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { getAsk, getMeta } from "../src/v3/db/store.ts";
import { FILES, type Answer, type Fixture, TWO, both, byRun, machineOf, scenario } from "./two-approvals.ts";

const mode = (f: Fixture) => getMeta(f.sql, "pause_mode") ?? "off";
const PAUSE = { paused: true };
const RESUME = { paused: false };
const input = { roomId: "garden", name: "Yard" };
const send = (f: Fixture) => f.op("bot", "room.rename", input);
const yes = (f: Fixture, askId: string | undefined, duration = "once") =>
  f.op("jo", "ask.answer", { askId, answer: "approve", duration, targetScope: "card", opScope: "op" });
const read = async (f: Fixture, askId: string | undefined, who = "bot") =>
  (await f.op(who, "ask.read", { askId })).data;
const HOW = "This request ended with a Pause, and nothing ran.";

for (const [way, several] of [
  ["one approver", false],
  ["several", true],
] as const)
  describe(way, () => {
    const setUp = (f: Fixture) => {
      f.grant("kitshn", "jo");
      if (several)
        f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO }]);
      else f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
      f.changed();
    };
    const approve = async (f: Fixture, askId: string | undefined) => {
      if (several) await both(f, askId);
      else await f.approve("jo", askId);
    };
    const state = async (f: Fixture, askId: string | undefined) => (await read(f, askId)).state;

    for (const approved of [false, true])
      for (const looks of [false, true])
        for (const pause of [PAUSE, { ...PAUSE, lockdown: true }])
          scenario(
            `ends one that is ${approved ? "approved" : "open"}, ${looks ? "seen" : "not seen"} during ${JSON.stringify(pause)}`,
            async (f) => {
              setUp(f);
              const { askId } = await send(f);
              if (approved) await approve(f, askId);
              expect(await f.op("jo", "pause.set", pause)).toMatchObject({ ok: true });
              if (looks) {
                expect(await read(f, askId)).toMatchObject({
                  state: "expired",
                  next: expect.stringContaining(HOW),
                  nextAction: { kind: "stop", reason: "changed" },
                });
                if (several) await f.view("jo", askId!);
              }
              expect(await send(f)).toMatchObject({ ok: false, error: { code: "paused" } });
              expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
              expect(await read(f, askId)).toMatchObject({
                state: "expired",
                next: expect.stringContaining(HOW),
              });
              // The same call asks anew, and needs everybody again.
              const again = await send(f);
              expect(again).toMatchObject({ ok: false, askId: expect.any(String) });
              expect(again.askId).not.toBe(askId);
              await approve(f, again.askId);
              expect(await send(f)).toMatchObject({ ok: true });
            },
          );
    scenario("an unused approval of a Pause ends with the Pause of somebody else", async (f) => {
      setUp(f);
      const ask = () => f.op("bot", "pause.set", PAUSE);
      const { askId } = await ask();
      await approve(f, askId);
      await f.op("jo", "pause.set", PAUSE);
      await f.op("jo", "pause.set", RESUME);
      expect(await ask()).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(mode(f)).toBe("off");
    });
    scenario("a Pause that an approval starts uses it first, and ends the others", async (f) => {
      setUp(f);
      const other = await send(f);
      const { askId } = await f.op("bot", "pause.set", PAUSE);
      await approve(f, askId);
      expect(await f.op("bot", "pause.set", PAUSE)).toMatchObject({ ok: true });
      await f.op("jo", "pause.set", RESUME);
      expect(await state(f, askId)).toBe("approved");
      expect(await state(f, other.askId)).toBe("expired");
    });
    scenario("a step between Pause and Lockdown brings nothing back", async (f) => {
      setUp(f);
      const { askId } = await send(f);
      await approve(f, askId);
      for (const step of [{ ...PAUSE, lockdown: true }, PAUSE, RESUME])
        expect(await f.op("jo", "pause.set", step)).toMatchObject({ ok: true });
      expect(await send(f)).toMatchObject({ ok: false });
    });
    scenario("nobody approves during a Pause what was open before", async (f) => {
      setUp(f);
      const { askId } = await send(f);
      await f.op("jo", "pause.set", PAUSE);
      // It is out of their Inbox.
      if (several) expect(await f.view("jo", askId!)).toBeUndefined();
      else expect(await yes(f, askId)).toMatchObject({ ok: false });
      await f.op("jo", "pause.set", RESUME);
      expect(await send(f)).toMatchObject({ ok: false });
    });
    scenario("an approval opens nothing that still runs during a Pause", async (f) => {
      setUp(f);
      const drop = () => f.op("bot", "member.delete", { memberId: "kim" });
      const { askId } = await drop();
      await approve(f, askId);
      await f.op("jo", "pause.set", PAUSE);
      expect(await drop()).toMatchObject({ ok: false });
      expect(f.sql.exec("SELECT 1 FROM members WHERE id='kim'").toArray()).toHaveLength(1);
    });
    const WAYS: Record<string, (f: Fixture) => Promise<Answer>> = {
      "a change of the map": send,
      "a change that takes access away": (f) => f.op("bot", "member.delete", { memberId: "kim" }),
      "a deploy": (f) => f.deploy(FILES, "run-1"),
      "a command": (f) => f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], detach: true }),
      "a new machine": (f) => f.op("bot", "machine.join", { name: "Studio", roomId: "garden" }),
    };
    for (const [what, call] of Object.entries(WAYS))
      scenario(`no way in with an approval from before: ${what}`, async (f) => {
        setUp(f);
        machineOf(f);
        const first = await call(f);
        expect(first, JSON.stringify(first)).toMatchObject({ ok: false, askId: expect.any(String) });
        await approve(f, first.askId);
        await f.op("jo", "pause.set", PAUSE);
        const during = await call(f);
        expect([during.ok, during.askId]).toEqual([false, undefined]);
        await f.op("jo", "pause.set", RESUME);
        const after = await call(f);
        expect(after, JSON.stringify(after)).toMatchObject({ ok: false, askId: expect.any(String) });
        expect(after.askId).not.toBe(first.askId);
      });
    scenario("what ran before stays as it is", async (f) => {
      setUp(f);
      const { askId } = await send(f);
      await approve(f, askId);
      expect(await send(f)).toMatchObject({ ok: true });
      await f.op("jo", "pause.set", PAUSE);
      expect(await state(f, askId)).toBe("approved");
      await f.op("jo", "pause.set", RESUME);
      expect(await state(f, askId)).toBe("approved");
    });
    scenario("a Resume of a kitshn that goes on ends nothing", async (f) => {
      setUp(f);
      const { askId } = await send(f);
      await approve(f, askId);
      expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
      expect(await send(f)).toMatchObject({ ok: true });
    });
  });

scenario("an approval for a time gave a share, and that goes on after a Pause", async (f) => {
  f.grant("kitshn", "jo");
  f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
  f.changed();
  // Only where combined approvals are off, an approval lasts longer than one call.
  f.flags.enabled = false;
  const { askId } = await send(f);
  expect(await yes(f, askId, "24h")).toMatchObject({ ok: true });
  await f.op("jo", "pause.set", PAUSE);
  await f.op("jo", "pause.set", RESUME);
  expect(getAsk(f.sql, askId as never)?.state).toBe("approved");
  // A command that waited goes on with the share.
  expect(await read(f, askId)).toMatchObject({ state: "approved", nextAction: { reason: "grants" } });
  expect(await send(f)).toMatchObject({ ok: true });
});
scenario("whoever may do it alone still takes access away during a Pause", async (f) => {
  f.grant("kitshn", "jo");
  f.changed();
  await f.op("jo", "pause.set", PAUSE);
  expect(await f.op("jo", "member.delete", { memberId: "kim" })).toMatchObject({ ok: true });
});

/** One open request and one that is approved, of one person from before combined approvals were on, and of several. */
async function four(f: Fixture) {
  f.grant("kitshn", "jo");
  f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO }]);
  f.grant("kitshn", "kim", { id: "kims", asks: "jo" });
  f.changed();
  const ids: string[] = [];
  for (const who of ["bot", "kim"]) {
    f.flags.enabled = who === "bot";
    for (const name of ["Yard", "Shed"]) {
      const { askId } = await f.op(who, "room.rename", { roomId: "garden", name });
      if (name === "Shed") await (who === "bot" ? both(f, askId) : yes(f, askId));
      ids.push(askId!);
    }
  }
  f.flags.enabled = true;
  return ids;
}
/** The rows as they are stored, before any reader says more. */
const stored = (f: Fixture) => ({
  asks: f.sql
    .exec("SELECT state FROM asks ORDER BY created_at, rowid")
    .toArray()
    .map(({ state }) => state),
  requests: f.sql
    .exec("SELECT closed FROM request_parents")
    .toArray()
    .map(({ closed }) => closed),
});
const OPEN = { asks: ["pending", "approved"], requests: [null, null] };
const ENDED = { asks: ["expired", "expired"], requests: ["stale", "stale"] };

scenario("only Resume closes them, and no step before it", async (f) => {
  await four(f);
  expect(stored(f)).toEqual(OPEN);
  // Nothing to restart, and it opens nothing that a Pause closed.
  await f.op("jo", "pause.set", { ...RESUME, restartPages: "none" });
  expect(stored(f)).toEqual(OPEN);
  for (const step of [PAUSE, { ...PAUSE, lockdown: true }, PAUSE]) {
    expect(await f.op("jo", "pause.set", step)).toMatchObject({ ok: true });
    expect(stored(f)).toEqual(OPEN);
  }
  expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
  expect(stored(f)).toEqual(ENDED);
});
for (const table of ["asks", "request_parents"])
  scenario(`stays paused with all of them when it cannot write ${table}`, async (f) => {
    await four(f);
    await f.op("jo", "pause.set", PAUSE);
    f.sql.exec(`CREATE TRIGGER full BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'no room'); END`);
    expect((await f.op("jo", "pause.set", RESUME).catch(() => ({ ok: false }))).ok).toBe(false);
    expect([mode(f), stored(f)]).toEqual(["pause", OPEN]);
    f.sql.exec("DROP TRIGGER full");
    expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
    expect([mode(f), stored(f)]).toEqual(["off", ENDED]);
  });
scenario("says when it works again if the daily limit stops a Resume", async (f) => {
  await four(f);
  await f.op("jo", "pause.set", PAUSE);
  const sql = f.sql;
  const limit = "SqlError: Exceeded allowed rows written in Durable Objects free tier.";
  const full = new Proxy(sql, {
    get: (target, key) =>
      key === "exec"
        ? (statement: string, ...args: SqlStorageValue[]) => {
            if (statement.includes("$.endedByPause")) throw new Error(limit);
            return target.exec(statement, ...args);
          }
        : Reflect.get(target, key, target),
  });
  Object.defineProperty(f.storage, "sql", { value: full, configurable: true });
  try {
    const response = await f.post("jo", "/op/pause.set", JSON.stringify(RESUME));
    expect([response.status, await response.json()]).toMatchObject([
      503,
      { error: { code: "daily-limit", resetAt: expect.any(String) } },
    ]);
  } finally {
    Object.defineProperty(f.storage, "sql", { value: sql, configurable: true });
  }
  expect([mode(f), stored(f)]).toEqual(["pause", OPEN]);
});
scenario("closes 256 requests and as many Asks with few statements", async (f) => {
  const [open, , ask] = await four(f);
  for (let n = 0; n < 254; n++) {
    const id = crypto.randomUUID();
    f.sql.exec(
      `INSERT INTO request_parents SELECT ?1, caller, json_set(frozen,'$.id',?1,'$.origin.argsHash',?1), attempt,
        expires_at, closed, closed_at FROM request_parents WHERE id=?2`,
      id,
      open!,
    );
    f.sql.exec(
      `INSERT INTO asks (id,caller,approver,target,shape,args_hash,spec,state,created_at,expires_at)
        SELECT ?1,caller,approver,target,shape,?1,spec,state,created_at,expires_at FROM asks WHERE id=?2`,
      id,
      ask!,
    );
  }
  await f.op("jo", "pause.set", PAUSE);
  const plain = Object.getOwnPropertyDescriptor(f.storage, "sql");
  const { sql: value, cost } = trackSql(f.sql);
  Object.defineProperty(f.storage, "sql", { value, configurable: true });
  try {
    expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
  } finally {
    if (plain) Object.defineProperty(f.storage, "sql", plain);
    else Reflect.deleteProperty(f.storage, "sql");
  }
  const { rowsRead, rowsWritten } = cost();
  expect(new Set(stored(f).requests)).toEqual(new Set(["stale"]));
  expect(new Set(stored(f).asks)).toEqual(new Set(["expired"]));
  // A day on the free plan has 100,000 rows to write and five million to read.
  expect(rowsWritten).toBeLessThan(1_500);
  expect(rowsRead).toBeLessThan(5_000);
});
scenario("ends a request that kitshn cannot read, and those of a kitshn with the feature off", async (f) => {
  const [open] = await four(f);
  f.sql.exec("UPDATE request_parents SET frozen=json_set(frozen,'$.rowCount',7) WHERE id=?", open!);
  expect(await f.op("jo", "pause.set", PAUSE)).toMatchObject({ ok: true });
  expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
  expect(stored(f)).toEqual(ENDED);
});
scenario("the open Inbox of an approver hears it, and no message goes out for one that ended", async (f) => {
  await four(f);
  f.sql.exec(
    `INSERT OR IGNORE INTO request_prompts SELECT parent, id, 'jo', nonce, '["phone"]', 1 FROM request_rows`,
  );
  await f.op("jo", "pause.set", PAUSE);
  await f.op("jo", "pause.set", RESUME);
  expect(f.sql.exec("SELECT 1 FROM request_prompts").toArray()).toEqual([]);
  const { requests } = await f.identity<{ requests: { state: string }[] }>("jo", "inbox", {});
  expect(requests.filter(({ state }) => state === "pending" || state === "ready")).toEqual([]);
});
byRun("no workflow run starts again for approvals that a Pause ended", async (f) => {
  f.grant("kitshn", "jo", { id: "jos" });
  f.changed();
  const { askId } = await f.run("1");
  await f.approve("owner", askId);
  await f.approve("jo", askId);
  await f.op("jo", "pause.set", PAUSE);
  await f.settle();
  const before = [...f.github.started];
  await f.op("jo", "pause.set", RESUME);
  await f.settle();
  expect(f.github.started).toEqual(before);
  expect(f.requests()).toEqual(["stale"]);
  // The next attempt asks anew.
  expect((await f.run("1")).askId).not.toBe(askId);
});
