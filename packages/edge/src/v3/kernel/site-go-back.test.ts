import type { CardId, MemberId } from "@kitshn/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoBackReply, GoBackStep } from "../site/go-back.ts";
import {
  GO_BACK_STATES,
  HISTORY_MS,
  SiteGoBacks,
  after,
  lastChange,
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

describe("what people read", () => {
  it("says after a few tries that the app does not open, and keeps the reason for later", () => {
    const seen = (change: GoBackRecord) => lastChange(change, NOW, String)!.problem;
    for (const state of ["restoring", "checking", "reopening"] as const) {
      expect(seen(record(state, { tries: 2 })), state).toBeNull();
      expect(seen(record(state, { tries: 3 })), state).toBe("The app does not open yet.");
    }
    const reopening = record("reopening", { tries: 3, problem: "No." });
    expect(seen(reopening)).toBe("The app does not open yet.");
    expect(seen(after(reopening, REPLIES["reopened"]!, NOW))).toBe("No.");
  });
});

describe("a change that starts during a wait", () => {
  afterEach(() => vi.useRealTimers());
  const app = "app" as CardId;
  const owner = "owner" as MemberId;

  /** The rows of `plugin_kv`, which is all that the class reads and writes. */
  function kernel(send: (step: GoBackStep) => GoBackReply, wake = async () => {}) {
    vi.useFakeTimers({ now: NOW });
    const rows = new Map<string, ArrayBuffer>();
    const sql = {
      exec(query: string, _kind: string, key: string, blob: ArrayBuffer) {
        if (query.startsWith("INSERT")) rows.set(key, blob);
        const found = query.includes("scope_key = ?")
          ? [rows.get(key)].flatMap((each) => (each ? [{ blob: each }] : []))
          : [...rows].map(([scope_key, each]) => ({ scope_key, blob: each }));
        return { toArray: () => found };
      },
    } as unknown as SqlStorage;
    const changed: string[] = [];
    const goBacks = new SiteGoBacks({
      sql,
      transaction: (body) => body(),
      now: () => Date.now(),
      site: () => ({ shapes: {}, indexes: [], crons: [] }),
      changed: (_, next) => void changed.push(`${next.state} ${lastChange(next, NOW, String)!.problem}`),
      wake,
      send: async (_, step) => send(step),
    });
    const start = (change: { to: number } | { undo: number }) =>
      goBacks.start(app, change, owner, ({ seq }) => seq);
    return { goBacks, start, changed };
  }
  const answer = (step: GoBackStep): GoBackReply => {
    switch (step.step) {
      case "close":
        return { step: "closed", plan };
      case "restore":
        return { step: "restored" };
      case "settle":
        return { step: "settled", waiting: 0, shapeProblem: null };
      case "files":
        return { step: "files", missing: { names: [], count: 0 } };
      case "reopen":
        return { step: "reopened" };
    }
  };

  it("keeps an Undo that starts while an app does not open", async () => {
    let first = 0;
    const { goBacks, start, changed } = kernel((step) => {
      if (step.step === "settle" && step.seq === first) throw new Error("The data does not open.");
      return answer(step);
    });
    first = start({ to: NOW - 60_000 });
    const driving = goBacks.drive(app);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(goBacks.read(app)).toMatchObject({ seq: first, state: "checking", tries: 3 });
    expect(changed).toEqual(["restoring null", "checking null", "checking The app does not open yet."]);
    const undo = start({ undo: first });
    await goBacks.drive(app);
    await vi.advanceTimersByTimeAsync(5_000);
    await driving;
    expect(goBacks.read(app)).toMatchObject({ seq: undo, kind: "undo", state: "undone" });
  });

  it("keeps an Undo that starts between two looks for files", async () => {
    let looks = 0;
    const { goBacks, start } = kernel((step) => {
      if (step.step === "files" && looks++ === 0) throw new Error("R2 is away.");
      return answer(step);
    });
    const first = start({ to: NOW - 60_000 });
    const driving = goBacks.drive(app);
    await vi.advanceTimersByTimeAsync(0);
    expect(goBacks.read(app)).toMatchObject({ state: "open", tries: 1 });
    start({ undo: first });
    await vi.advanceTimersByTimeAsync(1_000);
    await driving;
    expect(goBacks.read(app)).toMatchObject({ kind: "undo", state: "undone" });
  });

  it("goes on with an Undo that starts while the alarm is planned", async () => {
    let first = 0;
    let undo = 0;
    const { goBacks, start } = kernel(
      (step) => {
        if (step.step === "settle" && step.seq === first) throw new Error("The data does not open.");
        return answer(step);
      },
      async () => {
        const last = goBacks.read(app)!;
        if (undo === 0 && last.tries === 4 && last.retryAt! - Date.now() === 15_000)
          undo = start({ undo: first });
      },
    );
    first = start({ to: NOW - 60_000 });
    const driving = goBacks.drive(app);
    await vi.advanceTimersByTimeAsync(8_000);
    await driving;
    expect(undo).toBeGreaterThan(first);
    expect(goBacks.read(app)).toMatchObject({ seq: undo, state: "undone" });
  });

  it("refuses the calls of data that did not go through the last change", async () => {
    const { goBacks, start } = kernel(answer);
    expect(goBacks.closed(app, 0)).toBe(false);
    const change = start({ to: NOW - 60_000 });
    expect(goBacks.closed(app, change)).toBe(true);
    await goBacks.drive(app);
    expect([goBacks.closed(app), goBacks.closed(app, change), goBacks.closed(app, 0)]).toEqual([
      false,
      false,
      true,
    ]);
  });
});
