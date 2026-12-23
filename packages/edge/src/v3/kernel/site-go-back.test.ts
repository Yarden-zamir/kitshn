import type { CardId, MemberId } from "@kitshn/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoBackReply, GoBackStep } from "../site/go-back.ts";
import { ADMISSION_MS } from "../shared/site-closed.ts";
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
const out = { calls: ["call-out"], events: [{ position: 1, id: "event-out" }] };
const way = { bookmark: "b-before", out, at: 1, until: NOW + 1 };
const record = (state: GoBackState, change: Partial<GoBackRecord> = {}): GoBackRecord => ({
  seq: 2,
  kind: "back",
  state,
  to: NOW - 60_000,
  by: "owner",
  startedAt: NOW,
  endedAt: null,
  target: null,
  carry: null,
  undo: null,
  before: way,
  stuck: null,
  tries: 1,
  retryAt: NOW,
  problem: null,
  shapeProblem: null,
  left: 0,
  missing: null,
  ...change,
});
const carry = { waits: { calls: [], events: [] }, ended: {}, taken: null };
const plan = { undo: "b-undo", out, target: "b-then", carry };
const REPLIES: Record<string, GoBackReply | null> = {
  silence: null,
  closed: { step: "closed", plan },
  restored: { step: "restored" },
  settled: { step: "settled", left: 0, shapeProblem: null },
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
    const closed = after(record("closing", { startedAt: NOW - 9_000 }), REPLIES["closed"]!, NOW);
    // Cloudflare keeps the bookmark for 30 days, so the count starts no later than it.
    expect(closed.undo).toEqual({ bookmark: "b-undo", out, at: NOW, until: NOW - 9_000 + HISTORY_MS });
    expect(wayBack(closed, NOW)).toBeNull();
    const checking = after(closed, REPLIES["restored"]!, NOW);
    const open = after(checking, REPLIES["settled"]!, NOW);
    expect(wayBack(open, NOW)?.bookmark).toBe("b-undo");
    expect(wayBack(open, NOW + HISTORY_MS)).toBeNull();
    // Data that cannot open must not leave the owner without a way back.
    expect(wayBack({ ...checking, tries: 3 }, NOW)?.bookmark).toBe("b-undo");
    expect(wayBack(after(record("closing"), REPLIES["problem"]!, NOW), NOW)).toEqual(way);
  });

  it("waits with the restore for the last call that the kernel let in", () => {
    const next = (startedAt: number) =>
      after(record("closing", { startedAt }), REPLIES["closed"]!, NOW).retryAt! - NOW;
    expect([next(NOW), next(NOW - 3_000), next(NOW - 12_000)]).toEqual([
      ADMISSION_MS,
      ADMISSION_MS - 3_000,
      0,
    ]);
  });

  it("goes on with a change that does not open when its Undo fails", () => {
    const stuck = record("checking", { seq: 1, carry, undo: { ...way, bookmark: "b-undo" }, tries: 3 });
    const undo = (state: GoBackState) => record(state, { kind: "undo", stuck, tries: 5 });
    for (const failed of [
      after(undo("closing"), null, NOW),
      after(undo("closing"), REPLIES["problem"]!, NOW),
      after(undo("restoring"), REPLIES["problem"]!, NOW),
    ]) {
      expect(failed.state).toBe("reopening");
      for (const reply of ["reopened", "problem"])
        expect(after(failed, REPLIES[reply]!, NOW)).toEqual({
          ...stuck,
          seq: 2,
          tries: 0,
          problem: "The Undo did not work. kitshn tries again to open the data of that time.",
        });
      // The Undo happened after all: from here on it stands for itself.
      expect(after(failed, REPLIES["restored"]!, NOW)).toMatchObject({
        kind: "undo",
        state: "checking",
        stuck: null,
      });
    }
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
  function kernel(
    send: (step: GoBackStep) => GoBackReply,
    wake = async () => {},
    stored: GoBackRecord | null = null,
  ) {
    vi.useFakeTimers({ now: NOW });
    SiteGoBacks.admissionMs = 0;
    const rows = new Map<string, ArrayBuffer>();
    if (stored) rows.set(app, new TextEncoder().encode(JSON.stringify(stored)).buffer);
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
      ended: () => {},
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
        return { step: "settled", left: 0, shapeProblem: null };
      case "files":
        return { step: "files", missing: { names: [], count: 0 } };
      case "reopen":
        return { step: "reopened" };
    }
  };

  it("keeps an Undo that starts while an app does not open", async () => {
    let first = 0;
    const closes: unknown[] = [];
    const { goBacks, start, changed } = kernel((step) => {
      if (step.step === "close") closes.push(step.to);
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
    // Data that did not open cannot say what was on its way when the app left the data of the Undo.
    expect(closes).toEqual([{ time: NOW - 60_000 }, { bookmark: "b-undo", out }]);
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

  it("tells the map of an app only while it is closed, and offers Undo only when its data does not open", () => {
    const waits = (change: GoBackRecord) => kernel(answer, undefined, change).goBacks.waiting(NOW);
    for (const state of ["open", "undone", "failed"] as const) expect(waits(record(state))).toEqual([]);
    const wait = { since: NOW, to: NOW - 60_000, stuck: false, undo: null };
    for (const state of ["closing", "restoring", "checking", "reopening"] as const)
      expect(waits(record(state))).toEqual([["app", wait]]);
    expect(waits(record("restoring", { tries: 3 }))).toEqual([["app", { ...wait, stuck: true }]]);
    expect(waits(record("checking", { tries: 3, undo: way }))).toEqual([
      ["app", { ...wait, stuck: true, undo: { change: 2, at: way.at } }],
    ]);
  });

  it("knows data that did not go through the last change", async () => {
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
