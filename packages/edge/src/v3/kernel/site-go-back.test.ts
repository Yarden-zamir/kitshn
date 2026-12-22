import { describe, expect, it } from "vitest";
import type { GoBackReply } from "../site/go-back.ts";
import {
  GO_BACK_STATES,
  HISTORY_MS,
  after,
  wayBack,
  type GoBackRecord,
  type GoBackState,
} from "./site-go-back.ts";

const NOW = 2_000_000_000_000;
const way = { bookmark: "b-before", at: 1, until: NOW + 1, to: 0 };
const record = (state: GoBackState, change: Partial<GoBackRecord> = {}): GoBackRecord => ({
  seq: 2,
  kind: "back",
  state,
  to: NOW - 60_000,
  by: "owner",
  startedAt: NOW,
  endedAt: null,
  target: null,
  floor: 0,
  fates: {},
  unsentAfter: null,
  undo: null,
  before: way,
  tries: 1,
  retryAt: NOW,
  problem: null,
  shapeProblem: null,
  missing: null,
  ...change,
});
const plan = { undo: "b-undo", target: "b-then", floor: 7, fates: {} };
const REPLIES: Record<string, GoBackReply | null> = {
  silence: null,
  closed: { step: "closed", plan },
  restored: { step: "restored" },
  settled: { step: "settled", waiting: 0, shapeProblem: null },
  reopened: { step: "reopened" },
  files: { step: "files", missing: { names: [], count: 0 } },
  problem: { step: "problem", problem: "No." },
};

describe("after", () => {
  it("moves only on the answer of its own step", () => {
    const table = Object.fromEntries(
      GO_BACK_STATES.map((state) => [
        state,
        Object.fromEntries(
          Object.entries(REPLIES).flatMap(([name, reply]) => {
            const next = after(record(state), reply, NOW).state;
            return next === state ? [] : [[name, next]];
          }),
        ),
      ]),
    );
    expect(table).toEqual({
      closing: { closed: "restoring", problem: "failed" },
      restoring: { restored: "checking", problem: "reopening" },
      checking: { settled: "open" },
      // The restore happened after all, so the change goes on instead of claiming that nothing changed.
      reopening: { restored: "checking", reopened: "failed", problem: "failed" },
      open: {},
      undone: {},
      failed: {},
    });
  });

  it("always plans the next try while the app is closed", () => {
    for (const state of ["closing", "restoring", "checking", "reopening"] as const)
      for (const tries of [1, 5, 500]) {
        const next = after(record(state, { tries }), null, NOW);
        expect(next.retryAt, `${state} ${tries}`).toBeGreaterThanOrEqual(NOW);
        expect(next.retryAt! - NOW).toBeLessThanOrEqual(60_000);
      }
  });

  it("gives the app back when it does not even close, and never after the restore can have started", () => {
    expect(after(record("closing", { tries: 5 }), null, NOW).state).toBe("reopening");
    expect(after(record("restoring", { tries: 500 }), null, NOW).state).toBe("restoring");
  });

  it("keeps the way back of now, and the one before counts again after a failure", () => {
    const closed = after(record("closing"), REPLIES["closed"]!, NOW);
    expect(closed.undo).toEqual({ bookmark: "b-undo", at: NOW, until: NOW + HISTORY_MS, to: closed.to });
    expect(wayBack(closed, NOW)).toBeNull();
    const checking = after(closed, REPLIES["restored"]!, NOW);
    const open = after(checking, REPLIES["settled"]!, NOW);
    expect(wayBack(open, NOW)?.bookmark).toBe("b-undo");
    expect(wayBack(open, NOW + HISTORY_MS)).toBeNull();
    // Data that cannot open must not leave the owner without a way back.
    expect(wayBack({ ...checking, tries: 3 }, NOW)?.bookmark).toBe("b-undo");
    expect(wayBack(after(record("closing"), REPLIES["problem"]!, NOW), NOW)).toEqual(way);
  });

  it("offers nothing to undo after an Undo", () => {
    const done = after(
      record("checking", { kind: "undo", undo: { ...way, bookmark: "b-undo" } }),
      REPLIES["settled"]!,
      NOW,
    );
    expect([done.state, wayBack(done, NOW)]).toEqual(["undone", null]);
  });
});
