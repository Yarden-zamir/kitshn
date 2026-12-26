// What the requests of the last week cost where nobody asks for them: in each alarm and each read of the Inbox.
import { expect } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { REQUEST_STANDING } from "../src/v3/db/identity-migration.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { standingRequests } from "../src/v3/kernel/standing.ts";
import { approval, input, scenario, type Fixture } from "./identity-login.ts";

/** The same request again and again. All of them ended some hours ago. */
function ended(f: Fixture, id: string, more: number) {
  const hours = 5 * 60 * 60 * 1000;
  f.sql.exec("UPDATE request_parents SET closed_at=closed_at-? WHERE id=?", hours, id);
  for (let n = 1; n <= more; n++) {
    const next = crypto.randomUUID();
    f.sql.exec(
      `INSERT INTO request_parents SELECT ?, caller, json_set(frozen,'$.id',?), attempt, expires_at, closed,
        closed_at FROM request_parents WHERE id=?`,
      next,
      next,
      id,
    );
    for (const [table, columns] of [
      ["request_rows", "id, requirement, nonce"],
      ["request_answers", "row_id, principal, decision"],
      ["request_operation_refs", "projection"],
    ])
      f.sql.exec(`INSERT INTO ${table} SELECT ?, ${columns} FROM ${table} WHERE parent=?`, next, id);
  }
}
async function rowsRead(f: Fixture, run: () => Promise<unknown>) {
  const plain = Object.getOwnPropertyDescriptor(f.storage, "sql");
  const { sql: value, cost } = trackSql(f.storage.sql);
  Object.defineProperty(f.storage, "sql", { value, configurable: true, enumerable: true });
  try {
    await run();
  } finally {
    if (plain) Object.defineProperty(f.storage, "sql", plain);
    else Reflect.deleteProperty(f.storage, "sql");
  }
  return cost().rowsRead;
}

scenario("an alarm and the Inbox read none of a thousand requests that ended", async (f) => {
  await f.grant([approval]);
  const sam = await f.login("sam", true, 9);
  const ask = async (name: string) =>
    (await (await sam.op("room.rename", { ...input, name }, undefined, name)).json<{ askId: string }>())
      .askId;
  const denied = await ask("One");
  await f.admin.post("respond", { response: await f.admin.action(denied, "deny") });
  const open = await ask("Two");
  const work = {
    alarm: () => f.map.alarm(),
    inbox: () => f.admin.inbox(),
    page: () => f.admin.inbox(denied),
  };
  const costs = async () => {
    const found: Record<string, number> = {};
    for (const [name, run] of Object.entries(work)) {
      await run();
      found[name] = await rowsRead(f, run);
    }
    return found;
  };
  const few = await costs();
  ended(f, denied, 999);
  const many = await costs();
  console.log("REQUESTS that ended, rows read with 1 and with 1,000:", JSON.stringify([few, many]));
  for (const name of Object.keys(work)) expect(many[name]! - few[name]!, name).toBeLessThan(20);
  // The list and the page are as before.
  expect((await f.admin.inbox()).map(({ id }) => id)).toEqual([open]);
  expect(new Set((await f.admin.inbox(denied)).map(({ id }) => id))).toEqual(new Set([denied, open]));
});

scenario("an update makes the index, and it finds exactly what Actions rest on", async (f) => {
  await f.grant([approval]);
  const sam = await f.login("sam", true, 9);
  const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
  await f.admin.post("respond", { response: await f.admin.action(askId, "deny") });
  ended(f, askId, 3);
  f.sql.exec("DROP INDEX request_standing");
  f.sql.exec("UPDATE meta SET value='additions-before' WHERE key='v3_additions'");
  migrateV3(f.storage);
  const plan = f.sql
    .exec<{ detail: string }>(
      "EXPLAIN QUERY PLAN " +
        REQUEST_STANDING.run[0].replace(/^.* ON (\w+)\(parent\)/, "SELECT parent FROM $1"),
    )
    .toArray();
  expect(plan.map(({ detail }) => detail).join()).toContain("request_standing");
  expect(standingRequests(f.sql)).toEqual([]);
  const set = (value: string) =>
    f.sql.exec(
      "UPDATE request_operation_refs SET projection=json_set(projection,'$.stands',json(?)) WHERE parent=?",
      value,
      askId,
    );
  set("[]");
  expect(standingRequests(f.sql)).toEqual([askId]);
  set("null");
  expect(standingRequests(f.sql)).toEqual([]);
});
