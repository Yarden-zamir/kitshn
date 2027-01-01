import { runInDurableObject } from "cloudflare:test";
import { KERNEL_SETS } from "@kitshn/core";
import { beforeEach, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { sqlScope, type SqlScope } from "../src/v3/db/cost.ts";
import { getMeta, putCard, putWire, type Wire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { CloudflareError } from "../src/v3/plugins/cloudflare.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import worker, { type ProductionKitshnV3 } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { noDailyRun, runAlarm } from "./alarm.ts";
import { machine } from "./machine.ts";
import { kernel, op, setPause, v3Env } from "./worker.ts";

/** What the maintenance of the object reads: the reconciler reads each Cloudflare object, so it runs when it has to. */

const MINUTE = 60_000;
const HOSTS = 120;
beforeEach(() => stubAccessCerts());

const cloudflare = new FakeCloudflare();
type Kernel = {
  createCloudflare(): unknown;
  cloudflareOnce: unknown;
  reconcile(now: number, expired: readonly unknown[]): Promise<number | null>;
  alarmOwed: number | null | "unknown";
  reconciled: { at: number; revision: string };
  alarm(): Promise<void>;
};
const runs = { reconciler: 0 };
const inKernel = <T>(work: (kernel: Kernel, storage: DurableObjectStorage) => T | Promise<T>) =>
  runInDurableObject(kernel(), (instance: ProductionKitshnV3, { storage }) =>
    work(instance as unknown as Kernel, storage),
  );
const prepare = () =>
  inKernel((instance) => {
    instance.createCloudflare = () => ({
      client: cloudflare,
      zoneId: "zone-1",
      edgeScript: "kitshn",
      tunnelOf: (place: string) => `tun-${place}`,
      teamName: "team",
      zone: "example.com",
      reservedHosts: new Set(),
    });
    instance.cloudflareOnce = undefined;
    const reconcile = instance.reconcile.bind(instance);
    instance.reconcile = (...args) => {
      runs.reconciler += 1;
      return reconcile(...args);
    };
  });
/** The memory of the object goes, and its database and its alarm stay, as after a sleep. */
async function sleeps() {
  await runInDurableObject(kernel(), (_, state) => state.abort("sleep")).catch(() => {});
  await vi.waitFor(prepare);
}
/** The alarm, `later` from now. Answers the rows that it read, and how often the reconciler ran in it. */
const wake = (later: number) =>
  inKernel(async (instance, storage) => {
    const at = Date.now() + later;
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    const scope: SqlScope = { cursors: [] };
    const before = runs.reconciler;
    await storage.deleteAlarm();
    await sqlScope.run(scope, () => instance.alarm());
    clock.mockRestore();
    return {
      read: scope.cursors.reduce((sum, { rowsRead }) => sum + rowsRead, 0),
      reconciler: runs.reconciler - before,
    };
  });

/** A share of one Site that ends after `minutes`. */
const share = (id: string, minutes: number, who = "everyone") =>
  inKernel((_, { sql }) =>
    putWire(sql, {
      id,
      targetKind: "card",
      targetId: "busy-1",
      who,
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: Date.now() + minutes * MINUTE,
    } as Wire),
  );
/** Every write is refused, as after the 100,000 rows of a day. An alarm is one too. */
const refuseWrites = (on: boolean) =>
  inKernel((_, storage) => {
    const { sql } = storage;
    if (on)
      Object.defineProperty(storage, "setAlarm", {
        configurable: true,
        value: () => Promise.reject(new Error("daily limit")),
      });
    else Reflect.deleteProperty(storage, "setAlarm");
    const tables = sql
      .exec<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'
          AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`,
      )
      .toArray();
    for (const { name } of tables)
      for (const action of ["INSERT", "UPDATE", "DELETE"]) {
        sql.exec(`DROP TRIGGER IF EXISTS "limit_${name}_${action}"`);
        if (on)
          sql.exec(
            `CREATE TRIGGER "limit_${name}_${action}" BEFORE ${action} ON "${name}"
              BEGIN SELECT RAISE(ABORT, 'daily limit'); END`,
          );
      }
  });

async function installation() {
  const box = await machine("busy-box");
  // The first start after the change-over looks once at everything.
  await sleeps();
  await inKernel((_, { sql }) => {
    noDailyRun(sql);
    for (let i = 0; i < HOSTS; i++) {
      const id = `busy-${i}`;
      putCard(
        sql,
        card(id, {
          placeId: "place-edge",
          capabilities: { workload: { driver: "site", hostname: `${id}.example.com` } },
        }),
      );
    }
  });
  await prepare();
  await box.daemon(V3_PROTOCOL);
  // Each run writes a part of the objects.
  await vi.waitFor(
    async () => {
      await op("room.create", { name: `r${Math.random()}`, parentRoomId: null });
      await runAlarm(kernel());
      const open = await inKernel((_, { sql }) =>
        sql.exec<{ n: number }>("SELECT count(*) AS n FROM cf_objects WHERE applied IS NULL").one(),
      );
      expect(open.n).toBe(0);
    },
    { timeout: 30_000, interval: 10 },
  );
  await wake(0);
  return box;
}

it(
  "reads the Cloudflare objects only when the reconciler has something to do",
  { timeout: 60_000 },
  async () => {
    const box = await installation();
    const objects = await inKernel((_, { sql }) =>
      sql.exec<{ n: number }>("SELECT count(*) AS n FROM cf_objects").one(),
    );
    expect(objects.n).toBeGreaterThan(2 * HOSTS);
    const command = () => op("exec.run", { cardId: box.id, argv: ["ls"], key: "A".repeat(43) });

    // Ten commands. Each one brings a wake after a minute, which removes its Pass.
    let read = 0;
    for (let n = 0; n < 10; n++) {
      expect((await command()).ok).toBe(true);
      if (n % 2 === 1) {
        // Here the machine loses its connection too, which a sleep alone does not break.
        await sleeps();
        await box.daemon(V3_PROTOCOL);
      }
      const cost = await wake(2 * MINUTE);
      expect(cost.reconciler, `command ${n}`).toBe(0);
      read += cost.read;
      expect(await inKernel((_, { sql }) => sql.exec("SELECT 1 FROM passes").toArray())).toEqual([]);
    }
    // Before, each of the ten read every object at least once.
    // About 90 for each wake. With the reconciler, each one read every object at least once.
    expect(read).toBeLessThan(1_500);
    expect(read).toBeLessThan(10 * objects.n * 0.4);

    // The reconciler comes back within the hour, also when nothing asks for it.
    expect((await wake(61 * MINUTE)).reconciler).toBe(1);
  },
);

it("forgets nothing that is due, whatever the object forgets in between", { timeout: 60_000 }, async () => {
  await sleeps();
  await wake(0);
  expect((await wake(MINUTE)).reconciler).toBe(0);

  // A change of the map, also one whose own run never came.
  await share("ends", 20);
  await sleeps();
  expect((await wake(0)).reconciler).toBe(1);

  // A run that is asked for later than the next alarm.
  const later = Date.now() + 10 * MINUTE;
  await inKernel((instance) =>
    (instance as unknown as { scheduleAlarm(due: number): Promise<void> }).scheduleAlarm(later),
  );
  await sleeps();
  expect(await inKernel(({ alarmOwed }) => alarmOwed)).toBe(later);
  expect((await wake(2 * MINUTE)).reconciler).toBe(0);
  await sleeps();
  expect((await wake(11 * MINUTE)).reconciler).toBe(1);

  // A share whose time is over ends at Cloudflare too.
  await sleeps();
  expect((await wake(21 * MINUTE)).reconciler).toBe(1);
  expect(await inKernel((_, { sql }) => sql.exec("SELECT 1 FROM wires WHERE id='ends'").toArray())).toEqual(
    [],
  );

  // A retry of one object.
  await wake(0);
  await inKernel((_, { sql }) =>
    sql.exec("UPDATE cf_objects SET retry_at=? WHERE key='busy-2.example.com'", Date.now() + MINUTE),
  );
  await sleeps();
  expect((await wake(2 * MINUTE)).reconciler).toBe(1);
  await inKernel((_, { sql }) => sql.exec("UPDATE cf_objects SET retry_at=NULL"));
  await wake(3 * MINUTE);
});

it("runs the reconciler after a stop in the middle of an alarm, and after a new version", async () => {
  await sleeps();
  await wake(0);
  const settings = () => inKernel((_, { sql }) => getMeta(sql, "alarm_settings")!);
  expect((await settings()).split(":")).toHaveLength(5);

  // The object stops while the alarm waits for something else.
  await inKernel(async (instance, storage) => {
    const hangs = Promise.withResolvers<void>();
    const steps = instance as unknown as { syncPages(): Promise<void> };
    const spy = vi.spyOn(steps, "syncPages").mockReturnValue(hangs.promise);
    const run = instance.alarm();
    await Promise.resolve();
    // Nobody can tell what this run still serves.
    expect(getMeta(storage.sql, "alarm_settings")!.split(":")).toHaveLength(2);
    hangs.resolve();
    await run;
    spy.mockRestore();
  });

  await inKernel((_, { sql }) => {
    const [, ...rest] = getMeta(sql, "alarm_settings")!.split(":");
    sql.exec("UPDATE meta SET value=? WHERE key='alarm_settings'", ["older", ...rest].join(":"));
  });
  await sleeps();
  expect(await inKernel(({ alarmOwed }) => alarmOwed)).toBe("unknown");
  expect((await wake(0)).reconciler).toBe(1);
});

it.each([false, true])(
  "ends a share at Cloudflare also when no row can be written (after a sleep: %s)",
  async (sleep) => {
    await share("limited", 5, "owner");
    await wake(0);
    await wake(0);
    if (sleep) await sleeps();
    const before = cloudflare.calls.length;
    await refuseWrites(true);
    await wake(6 * MINUTE);
    await refuseWrites(false);
    expect(cloudflare.calls.slice(before).map((call) => call.op)).toContain("revoke");
    // The share itself goes as soon as rows can be written again.
    await wake(7 * MINUTE);
    expect(
      await inKernel((_, { sql }) => sql.exec("SELECT 1 FROM wires WHERE id='limited'").toArray()),
    ).toEqual([]);
  },
);

/** What can want to write between the start of the alarm and Cloudflare. */
const inTheWay: Record<string, (instance: any, sql: SqlStorage) => void> = {
  "a count of the seats": (instance, sql) => {
    sql.exec("DELETE FROM meta WHERE key='access_seats'");
    instance.accountApi = () => ({ accountId: "acc", call: async () => [] });
  },
  "a service token that cannot be made": (instance) => {
    instance.storedToken = async () => null;
    instance.accountApi = () => ({
      accountId: "acc",
      call: async () => {
        throw new CloudflareError(500, "broken");
      },
    });
  },
  "a check of the GitHub webhook": (instance) => {
    let due = true;
    instance.githubHook.nextDue = () => (due ? 0 : null);
    instance.githubHook.check = async () => void (due = false);
  },
  "news for GitHub": (instance) => {
    let due = true;
    instance.checkDue = () => (due ? 0 : null);
    instance.tellGitHub = async () => !(due = false);
  },
  "the end of a look inside": (instance, sql) => {
    instance.endLooks = () => {
      sql.exec("INSERT INTO meta(key,value) VALUES ('look','ended')");
      return true;
    };
  },
  "a new try of a Worker route": (instance, sql) => {
    instance.retryWorkerRoutes.add("busy-2.example.com");
    sql.exec("UPDATE cf_objects SET retry_at=9e15 WHERE kind='worker_route' AND key='busy-2.example.com'");
  },
};
it.each(Object.keys(inTheWay))("ends a share at the daily limit also with %s in the way", async (what) => {
  await sleeps();
  await share("limited", 5, "owner");
  await share("seats", 600, KERNEL_SETS.signedIn.id);
  await wake(0);
  await wake(0);
  await inKernel((instance, { sql }) => inTheWay[what]!(instance as never, sql));
  const before = cloudflare.calls.length;
  await refuseWrites(true);
  await wake(6 * MINUTE);
  await refuseWrites(false);
  expect(cloudflare.calls.slice(before).map((call) => call.op)).toContain("revoke");
  await sleeps();
  await inKernel((_, { sql }) => {
    sql.exec("UPDATE cf_objects SET retry_at=NULL");
    sql.exec("DELETE FROM wires WHERE id IN ('limited','seats')");
  });
  await wake(7 * MINUTE);
});

it("brings a lockdown to Cloudflare also when the object stops before it plans the run", async () => {
  await sleeps();
  await wake(0);
  // The step that stores the change, without the one after it that asks for the run.
  await setPause("lockdown");
  await sleeps();
  expect((await wake(0)).reconciler).toBe(1);
  await setPause("off");
  expect((await wake(0)).reconciler).toBe(1);
});

it("does not run at each wake for what the reconciler cannot finish", async () => {
  await wake(0);
  await inKernel((_, { sql }) => {
    // A version that only its deployer can finish, and an old retry of an address that waits for its machine.
    sql.exec(
      `INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan,current)
        VALUES ('stuck','busy-3','owner','r','d','routing',?,1)`,
      JSON.stringify({
        hostnames: ["busy-3.example.com"],
        placeId: "busy-box",
        roomId: "x",
        managesData: false,
        retire: null,
        tunnelId: null,
        liveAt: Date.now() - 24 * 60 * MINUTE,
      }),
    );
    sql.exec("INSERT INTO cf_objects(kind,key,retry_at) VALUES ('dns','groceries.example.com',1)");
  });
  expect((await wake(0)).reconciler).toBe(0);
  await sleeps();
  for (const minute of [1, 2, 3]) expect((await wake(minute * MINUTE)).reconciler, `${minute}`).toBe(0);
  await inKernel((_, { sql }) => {
    sql.exec("DELETE FROM site_releases WHERE revision='stuck'");
    const old = "FROM cf_objects WHERE key='groceries.example.com' AND retry_at=1";
    expect(sql.exec("SELECT 1 " + old).toArray()).toHaveLength(1);
    sql.exec("DELETE " + old);
  });
});

it.each([
  { failure: new Error("no answer") as Error | null, again: true },
  // A new count cannot help here, so the reconciler does not come every minute.
  { failure: new CloudflareError(403, "denied"), again: false },
])(
  "waits longer after each count of the seats that failed, and not at all when refused: $again",
  async ({ failure, again }) => {
    await inKernel((_, { sql }) => sql.exec("DELETE FROM meta WHERE key='access_seats'"));
    let counts = 0;
    await inKernel((instance) => {
      // The relay token retries by itself, which would hide the answer.
      Object.assign(instance, {
        ensureRelayToken: async () => null,
        accountApi: () => ({
          accountId: "acc",
          call: async (_: string, path: string) => {
            if (!path.includes("/access/users")) return { id: "tok", client_id: "relay", client_secret: "x" };
            counts += 1;
            if (failure) throw failure;
            return [];
          },
        }),
      });
    });
    await share("seats", 600, KERNEL_SETS.signedIn.id);
    await wake(0);
    expect(counts).toBe(1);
    /** After how many minutes of the next hours the count came again. */
    const countsAgain = async (from: number, to: number) => {
      const at: number[] = [];
      for (let minute = from; minute <= to; minute++) {
        const before = counts;
        await wake(minute * MINUTE + 500);
        if (counts > before) at.push(minute);
      }
      return at;
    };
    // The usage tick counts too, some minutes later.
    expect(await countsAgain(1, 35)).toEqual(again ? [1, 3, 7, 15, 31] : []);
    if (again) {
      // One that works starts over.
      failure = null;
      await wake(63 * MINUTE + 500);
      failure = new Error("no answer");
      await inKernel((_, { sql }) => sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'"));
      await wake(65 * MINUTE);
      const last = counts;
      await wake(66 * MINUTE + 500);
      expect(counts).toBe(last + 1);
    }
    await inKernel((_, { sql }) => sql.exec("DELETE FROM wires WHERE id='seats'"));
    await sleeps();
    await wake(0);
  },
);

it.each([false, true])(
  "goes on by itself after a day at the limit, without a request or a machine (after a sleep: %s)",
  async (sleep) => {
    const daily = () => worker.scheduled({} as ScheduledController, v3Env);
    const alarm = () => inKernel((_, storage) => storage.getAlarm());
    await sleeps();
    await wake(0);
    // On a normal day the trigger finds the alarm, and writes nothing.
    const planned = await alarm();
    expect(planned).not.toBeNull();
    const changes = () =>
      inKernel((_, { sql }) => sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n);
    const before = await changes();
    await daily();
    expect([await alarm(), await changes()]).toEqual([planned, before]);

    // The alarm runs at the limit, and cannot plan the next one.
    await refuseWrites(true);
    await wake(MINUTE);
    expect(await alarm()).toBeNull();
    await expect(daily()).rejects.toThrow("daily limit");
    await refuseWrites(false);
    expect(await alarm()).toBeNull();
    const ran = runs.reconciler;
    // The trigger is the first thing that wakes it, as at night.
    if (sleep) await runInDurableObject(kernel(), (_, state) => state.abort("sleep")).catch(() => {});
    await daily();
    await vi.waitFor(async () => expect(await alarm()).toBeGreaterThan(Date.now()));
    if (!sleep) expect(runs.reconciler).toBe(ran + 1);
    await vi.waitFor(prepare);
  },
);
