// @vitest-environment node
import type { AskId } from "@kitshn/core/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPIRES_AT, askBody, routeFetch, stateBody } from "../lib/kernel-fixture.ts";
import { decodeAsk, decodeState } from "../lib/kernel.ts";
import { httpSource, pendingAskViews, toAskView } from "./source.ts";

afterEach(() => vi.unstubAllGlobals());

const view = (ask: Record<string, unknown>, state = stateBody()) =>
  toAskView(decodeAsk(ask), decodeState(state));

describe("toAskView", () => {
  it("names the caller, the card and its Room from the state, and binds the kernel text", () => {
    expect(view(askBody())).toEqual({
      id: "ask-1",
      caller: { id: "claude", name: "claude-laptop", verifier: "token" },
      card: { id: "riffle", name: "Riffle" },
      room: { id: "home-lab", name: "Home lab" },
      op: "compose.deploy",
      level: "use",
      command: 'compose.deploy {"cardId":"riffle"}',
      reason: null,
      requested: "once",
      needsPasskey: true,
      expiresAt: EXPIRES_AT,
      state: { status: "pending" },
    });
  });

  it("shows ids for what the viewer does not see, and an Ask on a Room has no card", () => {
    const room = { targetKind: "room", targetId: "attic", level: "control", op: null };
    const ask = view(askBody({ caller: "bo", pending: [{ requirement: room, needsPasskey: false }] }));
    expect(ask.caller).toEqual({ id: "bo", name: "bo", verifier: null });
    expect(ask.card).toBeNull();
    expect(ask.room).toEqual({ id: "attic", name: "attic" });
    expect(ask.level).toBe("control");
    expect(ask.needsPasskey).toBe(false);
  });

  it("maps the kernel states, with no answerer and no known window for an approval", () => {
    expect(view(askBody({ state: "expired" })).state).toEqual({ status: "expired" });
    expect(view(askBody({ state: "denied" })).state).toMatchObject({ status: "denied", byYou: false });
    expect(view(askBody({ state: "approved" })).state).toMatchObject({
      status: "approved",
      byYou: false,
      wire: { kind: "unknown" },
    });
  });

  it("refuses a body that is not a kernel Ask", () => {
    expect(() => view(askBody({ state: "maybe" }))).toThrow(/not a kernel Ask/);
  });
});

describe("httpSource", () => {
  it("loads the pending queue from /api/asks/pending", async () => {
    const other = askBody({ id: "ask-2" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        routeFetch({
          "/api/asks/pending": { asks: [askBody(), other] },
          "/api/asks/ask-2": other,
          "/api/state": stateBody(),
        }),
      ),
    );
    expect((await httpSource.load("ask-2" as AskId)).map((ask) => ask.id)).toEqual(["ask-1", "ask-2"]);
    expect((await pendingAskViews()).map((ask) => ask.id)).toEqual(["ask-1", "ask-2"]);
  });

  it("puts an Ask from /api/asks/<askId> that is no longer pending in front, and skips one that is missing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        routeFetch({
          "/api/asks/pending": { asks: [askBody({ id: "ask-2" })] },
          "/api/asks/ask-1": askBody({ state: "denied" }),
          "/api/state": stateBody(),
        }),
      ),
    );
    const queue = await httpSource.load("ask-1" as AskId);
    expect(queue.map((ask) => [ask.id, ask.state.status])).toEqual([
      ["ask-1", "denied"],
      ["ask-2", "pending"],
    ]);
    expect((await httpSource.load("gone" as AskId)).map((ask) => ask.id)).toEqual(["ask-2"]);
  });
});
