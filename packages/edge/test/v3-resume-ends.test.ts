// What a Pause ends stays over after Resume, also when the Pause could not write it down, as at the daily limit.
import { describe, expect, vi } from "vitest";
import { getMeta, putCard, putPluginKv } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { type Fixture, HOUR, TWO, approval, both, machineOf, scenario } from "./two-approvals.ts";

const LIMIT = "Exceeded allowed rows written in Durable Objects free tier.";
const WRITES = {
  request: "UPDATE ON request_operation_refs",
  code: "DELETE ON plugin_kv",
} as const;
/** A Pause and a Resume. `fails`: Cloudflare takes none of these writes of the Pause after the Pause itself. */
const cycle = async (f: Fixture, fails: boolean) => {
  const set = (paused: boolean) => f.op("owner", "pause.set", { paused });
  if (fails)
    for (const [name, write] of Object.entries(WRITES))
      f.sql.exec(`CREATE TRIGGER full_${name} BEFORE ${write} BEGIN SELECT RAISE(ABORT, '${LIMIT}'); END`);
  await set(true).catch(() => {});
  expect(getMeta(f.sql, "pause_mode")).toBe("pause");
  if (fails) for (const name of Object.keys(WRITES)) f.sql.exec(`DROP TRIGGER full_${name}`);
  expect(await set(false)).toMatchObject({ ok: true });
};
const send = async (f: Fixture, op: string, input: object) => {
  const { askId } = await f.op("bot", op, input);
  await both(f, askId);
  const done = await f.op("bot", op, input);
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
  return done.data;
};
const machine = (f: Fixture) => {
  vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
  machineOf(f);
  const service = { workload: { driver: "service" } } as never;
  putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities: service }));
  const capability = { workload: ["service"] };
  f.sites.plugins = [{ plugin: "service", version: "3.0.0", external: false, capability, ops: [] }] as never;
  f.restart();
  f.changed();
};

for (const fails of [false, true])
  describe(fails ? "a Pause that could not write what it ends" : "a Pause", () => {
    scenario("ends an Action that runs by itself on approvals", async (f) => {
      machine(f);
      const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
      const run = ["restic", "backup"];
      const backup = { title: "Nightly backup", level: "control", run, schedule: "0 3 * * *" };
      await send(f, "actions.configure", { cardId: "nas", actions: { backup } });
      await cycle(f, fails);
      f.advance(24 * HOUR);
      await f.ticks();
      expect(start).not.toHaveBeenCalled();
      const [row] = f.sql
        .exec("SELECT json_extract(projection,'$.standsUntil.why') AS why FROM request_operation_refs")
        .toArray();
      expect(row).toEqual({ why: "pause" });
    });
    scenario("ends an open look, and what it opened", async (f) => {
      f.shareAll([
        {
          id: "share",
          targetKind: "room",
          targetId: "garden",
          who: "bot",
          requirements: [approval("owner"), approval("jo")],
        },
      ]);
      f.changed();
      const read = () => f.op("bot", "jobs.list", { cardId: "app" });
      const { askId } = await read();
      await both(f, askId);
      await read();
      expect(await read()).toMatchObject({ ok: true });
      await cycle(f, fails);
      expect(await read()).toMatchObject({ ok: false, askId: expect.any(String) });
      const [row] = f.sql
        .exec(
          "SELECT json_extract(projection,'$.ended') AS ended FROM request_operation_refs WHERE parent=?",
          askId!,
        )
        .toArray();
      expect(row).toEqual({ ended: 1 });
    });
    scenario("ends an unused join code that rests on approvals, and no other", async (f) => {
      const codes = () => f.sql.exec("SELECT 1 FROM plugin_kv WHERE plugin_kind='join'").toArray().length;
      f.shareAll([{ id: "share", targetKind: "room", targetId: "garden", who: "bot", requirements: TWO }]);
      f.changed();
      await send(f, "machine.join", { name: "Attic", roomId: "garden" });
      expect(await f.op("owner", "machine.join", { name: "Cellar", roomId: "garden" })).toMatchObject({
        ok: true,
      });
      expect(codes()).toBe(2);
      await cycle(f, fails);
      expect(codes()).toBe(1);
    });
  });

for (const kind of ["join", "device-invites"] as const)
  scenario(`Resume works beside a code that kitshn cannot read, and ends it (${kind})`, async (f) => {
    const broken = new TextEncoder().encode('{"placeId":"box"}').buffer as ArrayBuffer;
    putPluginKv(f.sql, kind, "broken", broken);
    await f.op("owner", "machine.join", { name: "Cellar", roomId: "garden" });
    await cycle(f, false);
    expect(getMeta(f.sql, "pause_mode")).toBe("off");
    const left = f.sql.exec("SELECT scope_key AS key FROM plugin_kv WHERE plugin_kind=?", kind).toArray();
    expect(left.map(({ key }) => key)).not.toContain("broken");
    // The one that needed no approval still waits.
    expect(f.sql.exec("SELECT 1 FROM plugin_kv WHERE plugin_kind='join'").toArray()).toHaveLength(1);
  });
scenario("Resume does not end the Pause when it cannot write", async (f) => {
  f.shareAll([{ id: "share", targetKind: "room", targetId: "garden", who: "bot", requirements: TWO }]);
  f.changed();
  await send(f, "machine.join", { name: "Attic", roomId: "garden" });
  f.pause(true);
  f.sql.exec(`CREATE TRIGGER full BEFORE DELETE ON plugin_kv BEGIN SELECT RAISE(ABORT, '${LIMIT}'); END`);
  const answer = await f.op("owner", "pause.set", { paused: false }).catch(() => ({ ok: false }));
  expect([answer.ok, getMeta(f.sql, "pause_mode")]).toEqual([false, "pause"]);
});
