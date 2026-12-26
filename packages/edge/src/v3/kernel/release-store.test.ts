import { PLACE_EDGE_ID } from "@kitshn/core";
import { expect, it } from "vitest";
import { FIRST_LOOK_MS, SAYS_WHY_MS, nextLook, saysWhyNow, unconfirmed } from "./release-store.ts";

const NOW = Date.UTC(2026, 11, 26);
const HOUR = 3_600_000;
const row = (liveAt: number | undefined, more: object = {}, plan: object = {}) =>
  ({
    revision: "20261226000000000-0123456789abcdef012345",
    card_id: "notes",
    state: "routing",
    activated: null,
    data_ready: 0,
    itself: true,
    ...more,
    plan: JSON.stringify({
      hostnames: ["a.example.com"],
      placeId: PLACE_EDGE_ID,
      retire: null,
      liveAt,
      ...plan,
    }),
  }) as unknown as ReturnType<typeof unconfirmed>[number];

it("looks at a live version less and less often, and never at a time that is over", () => {
  const looks = [];
  for (let at: number | null = NOW; at !== null && at < NOW + 24 * HOUR; at = nextLook([row(NOW)], at))
    looks.push(at - NOW);
  expect(looks.slice(0, 6)).toEqual([0, 30_000, 60_000, 120_000, 240_000, 480_000]);
  // A day with a version that never gets there.
  expect(looks).toHaveLength(13);
  // Between two looks, and with a clock that went back.
  expect(nextLook([row(NOW)], NOW + 90_000)).toBe(NOW + 120_000);
  expect(nextLook([row(NOW)], NOW - HOUR)).toBe(NOW + FIRST_LOOK_MS);
  // A version from before kitshn wrote down when it went live counts from its upload.
  expect(nextLook([row(undefined)], NOW)).toBe(NOW + FIRST_LOOK_MS);
});

it("plans nothing when no version waits, and one look for those that only their deployer can finish", () => {
  expect(nextLook([], NOW)).toBeNull();
  const theirs = row(NOW, { itself: false });
  expect(nextLook([theirs], NOW)).toBe(NOW + SAYS_WHY_MS);
  expect(nextLook([theirs], NOW + SAYS_WHY_MS)).toBeNull();
  expect(nextLook([theirs, row(NOW)], NOW)).toBe(NOW + FIRST_LOOK_MS);
  expect(
    [0, SAYS_WHY_MS - 1, SAYS_WHY_MS, SAYS_WHY_MS + 60_000].map((at) => saysWhyNow([row(NOW)], NOW + at)),
  ).toEqual([false, false, true, false]);
});

it("comes back soon when the data failed, however old the version is, and never at a time that is over", () => {
  const old = NOW - 20 * 24 * HOUR;
  const failed = { dataFailed: NOW };
  const looks = [];
  for (let at = NOW, n = 0; n < 4; n++) looks.push((at = nextLook([row(old, {}, failed)], at)!) - NOW);
  expect(looks).toEqual([60_000, 120_000, 240_000, 480_000]);
  // Nothing tries it for a while, for example because somebody moved it to another Room.
  expect(nextLook([row(old, {}, failed)], NOW + HOUR)).toBeGreaterThan(NOW + HOUR);
  // Its data is there by now, so the age counts again.
  expect(nextLook([row(NOW, { data_ready: 1 }, failed)], NOW)).toBe(NOW + FIRST_LOOK_MS);
});
