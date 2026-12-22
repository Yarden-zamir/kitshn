import { runInDurableObject } from "cloudflare:test";
import { vi } from "vitest";
import type { PointInTime } from "../src/v3/site/go-back.ts";
import { SiteDO } from "../src/v3/site/do.ts";
import { v3Env } from "./worker.ts";

/**
 * A stand-in for the point-in-time recovery of Cloudflare, which the local runtime does not have. It follows the
 * documentation: a bookmark names the whole database, SQL and KV, and sorts by time as text; a restore happens at the
 * next start, whoever causes it; and everything written until then is gone. It knows only the moments that a test
 * records, and it says so: any other time answers the moment before it.
 *
 * It cannot show how close `getBookmarkForTime` comes to the chosen time, how long a restore takes, or what Cloudflare
 * does with the alarm. It brings the old alarm back, which is the worst case.
 */
interface Moment {
  readonly bookmark: string;
  readonly at: number;
  readonly schema: readonly { readonly type: string; readonly name: string; readonly sql: string }[];
  readonly rows: ReadonlyMap<string, readonly Record<string, SqlStorageValue>[]>;
  readonly kv: readonly (readonly [string, unknown])[];
  readonly alarm: number | null;
}

const DAYS_30 = 30 * 24 * 60 * 60 * 1000;
const moments = new Map<string, Moment[]>();
const armed = new Map<string, string>();
let counter = 0;

/** What goes wrong next, by object: the test sets it, and it counts down. */
export const faults = { refuseRestore: 0, ignoreRestore: 0, failCurrent: 0 };
/** The restores that happened. */
export const restores: string[] = [];

const own = (name: string) => !name.startsWith("sqlite_") && !name.startsWith("_cf_");

async function record(ctx: DurableObjectState, at = Date.now()): Promise<string> {
  const { sql, kv } = ctx.storage;
  const schema = sql
    .exec<{ type: string; name: string; sql: string | null }>("SELECT type, name, sql FROM sqlite_master")
    .toArray()
    .flatMap((each) => (each.sql !== null && own(each.name) ? [{ ...each, sql: each.sql }] : []));
  const bookmark = `${String(at).padStart(16, "0")}-${String(++counter).padStart(8, "0")}`;
  const moment: Moment = {
    bookmark,
    at,
    schema,
    rows: new Map(
      schema
        .filter((each) => each.type === "table")
        .map(({ name }) => [name, sql.exec(`SELECT * FROM "${name}"`).toArray()]),
    ),
    kv: structuredClone([...kv.list()]),
    alarm: await ctx.storage.getAlarm(),
  };
  const id = ctx.id.toString();
  moments.set(id, [...(moments.get(id) ?? []), moment]);
  return bookmark;
}

/** What Cloudflare does at the start of the object, before its constructor runs. */
async function start(ctx: DurableObjectState): Promise<void> {
  const id = ctx.id.toString();
  const bookmark = armed.get(id);
  armed.delete(id);
  if (bookmark === undefined) return;
  if (faults.ignoreRestore > 0) {
    faults.ignoreRestore--;
    return;
  }
  const moment = moments.get(id)?.find((each) => each.bookmark === bookmark);
  if (moment === undefined) throw new Error(`No moment ${bookmark}.`);
  const { sql, kv } = ctx.storage;
  ctx.storage.transactionSync(() => {
    for (const type of ["trigger", "table"])
      for (const { name } of sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = ?", type)
        .toArray())
        if (own(name)) sql.exec(`DROP ${type.toUpperCase()} "${name}"`);
    for (const each of moment.schema) if (each.type === "table") sql.exec(each.sql);
    for (const [table, rows] of moment.rows)
      for (const row of rows) {
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO "${table}" (${columns.map((name) => `"${name}"`).join(", ")})
           VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
      }
    for (const each of moment.schema) if (each.type !== "table") sql.exec(each.sql);
    const old = [...kv.list()];
    for (const [key] of old) kv.delete(key);
    for (const [key, value] of moment.kv) kv.put(key, structuredClone(value));
  });
  if (moment.alarm === null) await ctx.storage.deleteAlarm();
  else await ctx.storage.setAlarm(moment.alarm);
  await ctx.storage.sync();
  restores.push(bookmark);
}

const fake = (ctx: DurableObjectState): PointInTime => ({
  current: async () => {
    if (faults.failCurrent > 0) {
      faults.failCurrent--;
      throw new Error("internal error");
    }
    return record(ctx);
  },
  at: async (time) => {
    if (time < Date.now() - DAYS_30) throw new Error("The time lies more than 30 days back.");
    const found = (moments.get(ctx.id.toString()) ?? []).filter((each) => each.at <= time).at(-1);
    if (found === undefined) throw new Error("The object did not exist then.");
    return found.bookmark;
  },
  restoreOnRestart: async (bookmark) => {
    if (faults.refuseRestore > 0) {
      faults.refuseRestore--;
      throw new Error("internal error");
    }
    armed.set(ctx.id.toString(), bookmark);
  },
  restart: async () => {
    await start(ctx);
    ctx.abort("The app goes back in time.");
    throw new Error("unreachable");
  },
});

/** Every site object of this test file gets the stand-in, across its restarts. */
export function usePointInTime(): void {
  vi.spyOn(SiteDO.prototype as unknown as { history(): PointInTime }, "history").mockImplementation(
    function history(this: unknown) {
      return fake((this as { ctx: DurableObjectState }).ctx);
    },
  );
  Object.assign(faults, { refuseRestore: 0, ignoreRestore: 0, failCurrent: 0 });
  restores.length = 0;
}

const site = (cardId: string) => v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;

/** Remembers the database of now, as Cloudflare does all the time. Returns a time that names this moment. */
export async function remember(cardId: string): Promise<number> {
  await runInDurableObject(site(cardId), (_: SiteDO, state) => record(state));
  const at = Date.now();
  // The next write must not share the millisecond.
  await new Promise((resolve) => setTimeout(resolve, 5));
  return at;
}

/** The object restarts for a reason of its own, such as a deploy. */
export async function restartSite(cardId: string): Promise<void> {
  await runInDurableObject(site(cardId), async (_: SiteDO, state) => {
    await start(state);
    state.abort("deploy");
  }).catch(() => undefined);
}
