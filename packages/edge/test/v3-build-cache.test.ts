import { afterEach, beforeEach, expect, it } from "vitest";
import { stubAccessCerts } from "./access.ts";
import { machine, opThrough } from "./machine.ts";
import { dev, setPause } from "./worker.ts";

beforeEach(() => stubAccessCerts());
afterEach(() => setPause("off"));

it("tells a machine how much build cache its card allows, and shows what the machine says about it", async () => {
  const box = await machine("cache-box");
  const daemon = await box.daemon("4.25.0");
  const policy = async (count: number) =>
    ((await daemon.until("grants", count)) as unknown as { policy: Record<string, unknown> }).policy;
  // Nobody set it. The daemon knows whose Docker it has, so it chooses.
  expect((await policy(1))["buildCache"]).toBe("default");
  const set = (buildCache: unknown) =>
    opThrough(dev, "place.set_build_cache", { placeId: "cache-box", buildCache });
  for (const [turn, value] of [25, "off"].entries()) {
    expect(await set(value)).toMatchObject({ ok: true });
    expect((await policy(turn + 2))["buildCache"]).toBe(value);
  }
  expect(await set("default")).toMatchObject({ ok: true });
  expect((await policy(4))["buildCache"]).toBe("default");
  for (const wrong of [0, 1.5, 10_001, "all", null])
    expect(await set(wrong), String(wrong)).toMatchObject({ ok: false });

  const report = { docker: "shared", last: { at: 1_700_000_000_000, freed: 14_250_000_000 } };
  const live = async () => {
    const state = (await (await dev("/api/state")).json()) as {
      liveMachines: Record<string, { buildCache?: unknown }>;
    };
    return state.liveMachines["cache-box"];
  };
  const say = async (more: object, shown: unknown) => {
    daemon.socket.send(
      JSON.stringify({ type: "status", version: "0123456789ab", os: "linux x64", plugins: [], ...more }),
    );
    await expect.poll(async () => (await live())?.buildCache).toEqual(shown);
  };
  await say({ buildCache: report }, report);
  await say({ buildCache: { docker: "own", old: true } }, { docker: "own", old: true });
  // kitshn takes no such report, and hangs up.
  await say({ buildCache: { docker: "own", last: { at: 1, freed: -1 } } }, undefined);
});
