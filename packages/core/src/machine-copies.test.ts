import { describe, expect, it } from "vitest";
import { copiesToKeep } from "./machine-copies.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = Date.UTC(2026, 11, 1, 3);
const copy = (at: number, reason = "daily") => ({
  name: `${new Date(at).toISOString().replace(/[:.]/g, "-")}-${reason}.json`,
});
const nights = (...days: readonly number[]) => days.map((day) => copy(START + day * DAY));
const upTo = (count: number) => Array.from({ length: count }, (_, day) => day);
const kept = (copies: readonly { readonly name: string }[]) => copiesToKeep(copies).map(({ name }) => name);
const names = (copies: readonly { readonly name: string }[]) => copies.map(({ name }) => name);

describe("the copies that a machine keeps", () => {
  it("are the newest 14 while there is one a day, in any order", () => {
    const all = nights(...upTo(20));
    expect(kept(all)).toEqual(names(all.slice(6).toReversed()));
    expect(kept(all.toReversed())).toEqual(kept(all));
  });

  it("lose no night to 20 copies in a minute", () => {
    const before = nights(...upTo(14));
    const now = START + 13 * DAY + 8 * 60 * MINUTE;
    const byHand = Array.from({ length: 20 }, (_, i) => copy(now + i * 3000, "asked"));
    const left = kept([...before, ...byHand]);
    // The newest copy of that day is one of them, so it stands for the day.
    expect(left).toEqual(names([...byHand.slice(6).toReversed(), ...before.slice(0, 13).toReversed()]));
    expect(left).toHaveLength(27);
    // However many come, and on however many days.
    const everyDay = upTo(20).flatMap((day) =>
      Array.from({ length: 30 }, (_, i) => copy(START + day * DAY + i * MINUTE, "asked")),
    );
    expect(kept(everyDay)).toHaveLength(27);
    expect(new Set(kept(everyDay).map((name) => name.slice(0, 10))).size).toBe(14);
  });

  it("count only days that have one", () => {
    const some = nights(0, 1, 5, 9, 30, 31, 60, 90, 91, 92, 120, 150, 180, 200, 210);
    const byHand = Array.from({ length: 14 }, (_, i) => copy(START + 210 * DAY + (i + 1) * MINUTE, "asked"));
    expect(kept([...some, ...byHand])).toEqual(
      names([...byHand.toReversed(), ...some.slice(1, 14).toReversed()]),
    );
  });

  it("lose one day at most to a clock that was wrong once", () => {
    const all = nights(...upTo(20));
    const ahead = copy(Date.UTC(2099, 0, 1), "asked");
    expect(kept([...all, ahead])).toEqual(names([ahead, ...all.slice(7).toReversed()]));
    const behind = copy(Date.UTC(1999, 0, 1), "asked");
    expect(kept([...all, behind])).toEqual(kept(all));
  });
});
