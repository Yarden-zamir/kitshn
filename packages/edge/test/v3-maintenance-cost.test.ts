import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { sqlScope, type SqlScope } from "../src/v3/db/cost.ts";
import { getMeta, putCard, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import type { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { machine } from "./machine.ts";
import { kernel, op } from "./worker.ts";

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

async function installation() {
  const box = await machine("busy-box");
  await inKernel((_, { sql }) => {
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
  await inKernel((_, { sql }) =>
    putWire(sql, {
      id: "ends",
      targetKind: "card",
      targetId: "busy-1",
      who: "everyone",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: Date.now() + 20 * MINUTE,
    }),
  );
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
