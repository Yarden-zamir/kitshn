import { expect, it } from "vitest";
import { CfApiError } from "./engine.ts";
import { decodeWaits, waitAfter, waitsStill, type Wait } from "./waits.ts";

const MINUTE = 60_000;
const minutes = (wait: Wait, now: number) => (wait.retryAt - now) / MINUTE;

it("waits longer after each unclear answer, and an hour after a refusal", () => {
  let wait: Wait | undefined;
  const after = (status: number, wanted = "a", now = 0) =>
    minutes((wait = waitAfter(new CfApiError(status, "no"), wait, wanted, now)), now);
  expect([500, 0, 503, 429, 500, 500, 500, 500].map((status) => after(status))).toEqual([
    1, 2, 4, 8, 16, 32, 60, 60,
  ]);
  expect(wait).toMatchObject({ refused: false, attempts: 8, since: 0 });
  // Something else that kitshn wants starts from the beginning. The problem began before.
  expect(after(500, "b", MINUTE)).toBe(1);
  expect(wait).toMatchObject({ attempts: 1, since: 0 });
  for (const status of [400, 401, 403, 409]) {
    expect(after(status), String(status)).toBe(60);
    expect(wait).toMatchObject({ refused: true });
  }
  // What is gone can have a new ID soon.
  expect(after(404)).toBe(1);
});

it("lets nothing else wait, and nothing past its time", () => {
  const wait = waitAfter(new CfApiError(403, "no"), undefined, "a", 0);
  expect(waitsStill(wait, "a", 59 * MINUTE)).toBe(wait);
  expect(waitsStill(wait, "a", 60 * MINUTE)).toBeNull();
  expect(waitsStill(wait, "b", 1)).toBeNull();
  expect(waitsStill(undefined, "a", 1)).toBeNull();
  expect(decodeWaits(JSON.stringify({ admin: wait }))).toEqual({ admin: wait });
  for (const text of [null, "", "{", '{"admin":1}']) expect(decodeWaits(text)).toEqual({});
});
