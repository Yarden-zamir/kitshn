import { BUCKET_MEASURED_KEY, putMeta } from "../src/v3/db/store.ts";
import { runInDurableObject } from "cloudflare:test";
import { SiteDO } from "../src/v3/site/do.ts";
import { ProductionKitshnV3 } from "../src/v3/worker.ts";

interface WithAlarm {
  alarm: () => Promise<void>;
}

/** The alarm runs under way of each object, those that workerd started by itself too. */
const running = new WeakMap<object, Set<Promise<unknown>>>();

for (const { prototype } of [SiteDO, ProductionKitshnV3] as { prototype: WithAlarm }[]) {
  const { alarm } = prototype;
  prototype.alarm = function (this: WithAlarm) {
    const runs = running.get(this) ?? new Set();
    running.set(this, runs);
    const run = alarm.call(this);
    const done: Promise<unknown> = run.then(
      () => runs.delete(done),
      () => runs.delete(done),
    );
    runs.add(done);
    return run;
  };
}

/**
 * Runs the alarm of a production object now, and resolves when all work that was due is done. Use it instead of
 * `runDurableObjectAlarm` of `cloudflare:test`: an alarm that is due now also starts by itself, and then that function
 * finds no alarm and returns while the work is still under way.
 */
export async function runAlarm(stub: DurableObjectStub<undefined>): Promise<void> {
  const settle = () =>
    runInDurableObject(stub, async (instance, { storage }) => {
      const runs = () => running.get(instance) ?? new Set();
      const found = runs().size > 0;
      while (runs().size > 0) await Promise.all(runs());
      const set = (await storage.getAlarm()) !== null;
      if (set) {
        await storage.deleteAlarm();
        await (instance as unknown as WithAlarm).alarm();
      }
      while (runs().size > 0) await Promise.all(runs());
      return found || set;
    });
  // An alarm that workerd starts during the first look reaches the object before the second look does.
  if (!(await settle())) await settle();
}

/** The daily run at 03:00 UTC comes two days from now at the earliest, so no test that counts or waits meets it by chance. */
export const noDailyRun = (sql: SqlStorage) =>
  putMeta(sql, BUCKET_MEASURED_KEY, String(Date.now() + 2 * 24 * 60 * 60_000));
