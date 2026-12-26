// The update of a kitshn that turned combined approvals on before History listed their requests.
import { describe, expect, vi } from "vitest";
import { REQUEST_HISTORY_ADDITION, REQUEST_HISTORY_REPAIR } from "../src/v3/db/request-schema.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { approval, input, scenario, type Fixture } from "./identity-login.ts";

const MADE =
  "SELECT type, name FROM sqlite_master WHERE name GLOB 'request_history*' OR name GLOB 'past_request*' OR name='request_audiences' ORDER BY name";
const made = (f: Fixture) => f.sql.exec<{ type: string; name: string }>(MADE).toArray();
const stamp = (f: Fixture) => f.sql.exec("SELECT value FROM meta WHERE key='v3_additions'").one()["value"];
/** One request that somebody denied and one that is open, in the database as the release before this one leaves it. */
async function before(f: Fixture) {
  await f.grant([approval]);
  const sam = await f.login("sam", true);
  const ask = async (name: string) =>
    (await (await sam.op("room.rename", { ...input, name }, undefined, name)).json<{ askId: string }>())
      .askId;
  const [denied, open] = [await ask("One"), await ask("Two")];
  await f.admin.post("respond", { response: await f.admin.action(denied, "deny") });
  const now = made(f);
  expect(now.length).toBeGreaterThan(0);
  for (const { type, name } of now.toSorted((a, b) =>
    a.type === "trigger" ? -1 : b.type === "trigger" ? 1 : 0,
  ))
    if (type !== "index") f.sql.exec(`DROP ${type.toUpperCase()} IF EXISTS ${name}`);
  expect(made(f)).toEqual([]);
  f.sql.exec("UPDATE request_parents SET frozen=json_remove(frozen,'$.audience','$.holder')");
  f.sql.exec("UPDATE meta SET value='additions-before' WHERE key='v3_additions'");
  return { sam, ask, denied, open, now };
}
const listed = async (who: { history(query?: string): Promise<{ items: readonly { key: string }[] }> }) =>
  new Set((await who.history()).items.flatMap(({ key }) => (key.startsWith("ask:") ? [key.slice(4)] : [])));

describe("an update with combined approvals on", () => {
  scenario("starts with its requests in History, and once more", async (f) => {
    const { sam, ask, denied, open, now } = await before(f);
    migrateV3(f.storage);
    expect(made(f)).toEqual(now);
    f.restart();
    for (const who of [sam, f.admin]) expect(await listed(who)).toEqual(new Set([denied, open]));
    expect((await f.admin.history()).counts).toEqual({ running: 1, failed: 1 });
    const done = stamp(f);
    migrateV3(f.storage);
    expect(stamp(f)).toBe(done);
    f.restart();
    // The triggers work for the requests from before as well.
    await f.admin.post("respond", { response: await f.admin.action(open, "deny") });
    const next = await ask("Three");
    expect(await listed(f.admin)).toEqual(new Set([denied, open, next]));
    expect((await f.admin.history()).counts).toEqual({ running: 1, failed: 2 });
  });

  scenario("leaves everything as it was after a stop in the middle, and then starts", async (f) => {
    const { denied, open, now } = await before(f);
    for (const at of [
      "request_history_delete",
      "INSERT OR IGNORE INTO request_history",
      "'v3_additions',?",
    ]) {
      const exec = f.sql.exec.bind(f.sql);
      const sql = new Proxy(f.sql, {
        get: (target, key) =>
          key === "exec"
            ? (statement: string, ...args: SqlStorageValue[]) => {
                if (statement.includes(at) && !statement.startsWith("EXPLAIN")) throw new Error("stopped");
                return exec(statement, ...args);
              }
            : Reflect.get(target, key, target),
      });
      const storage = { sql, transactionSync: <T>(work: () => T) => f.storage.transactionSync(work) };
      expect(() => migrateV3(storage)).toThrow("stopped");
      expect(made(f)).toEqual([]);
      expect(stamp(f)).toBe("additions-before");
    }
    migrateV3(f.storage);
    expect(made(f)).toEqual(now);
    f.restart();
    expect(await listed(f.admin)).toEqual(new Set([denied, open]));
  });

  scenario("starts when History lists them already, and nothing keeps their pages yet", async (f) => {
    const { denied, open, now } = await before(f);
    for (const statement of [...REQUEST_HISTORY_ADDITION.run, ...REQUEST_HISTORY_REPAIR.run])
      f.sql.exec(statement);
    migrateV3(f.storage);
    expect(made(f)).toEqual(now);
    f.restart();
    expect(await listed(f.admin)).toEqual(new Set([denied, open]));
    f.sql.exec("DELETE FROM request_parents WHERE id=?", denied);
    expect(await listed(f.admin)).toEqual(new Set([open]));
  });

  scenario("still refuses a database that lost a part", async (f) => {
    await before(f);
    f.sql.exec("DROP TRIGGER extended_wire_cleanup");
    expect(() => migrateV3(f.storage)).toThrow("incomplete");
    expect(made(f)).toEqual([]);
  });

  scenario("makes a lost trigger of the map again and says so", async (f) => {
    await before(f);
    f.sql.exec("DROP TRIGGER graph_trust");
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    migrateV3(f.storage);
    expect(said.mock.calls).toEqual([["v3 made lost triggers of the map again: graph_trust"]]);
    said.mockRestore();
    const revision = () => f.sql.exec("SELECT value FROM meta WHERE key='graph_revision'").one()["value"];
    const was = revision();
    f.sql.exec("UPDATE trust_settings SET default_age_ms=1000");
    expect(revision()).not.toBe(was);
  });

  scenario("finds a trigger of History that is gone", async (f) => {
    f.sql.exec("DROP TRIGGER request_history_close");
    expect(() => migrateV3(f.storage)).toThrow("incomplete");
  });
});
