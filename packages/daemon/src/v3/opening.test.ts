import { expect, it } from "vitest";
import { opening } from "./opening.ts";

it("waits only until it is ready or the opening is over, and answers at once after that", async () => {
  const until = opening(300);
  const start = performance.now();
  let ready = false;
  setTimeout(() => (ready = true), 60);
  await until(() => ready);
  expect(performance.now() - start).toBeLessThan(250);
  await until(() => false);
  expect(performance.now() - start).toBeGreaterThanOrEqual(290);
  const after = performance.now();
  await until(() => false);
  expect(performance.now() - after).toBeLessThan(40);
});

it("lets only so many wait, so a machine without kitshn collects no connections", async () => {
  const until = opening(200);
  const start = performance.now();
  const took = await Promise.all(
    Array.from({ length: 300 }, () => until(() => false).then(() => performance.now() - start)),
  );
  expect(took.filter((ms) => ms < 100)).toHaveLength(300 - 256);
});
