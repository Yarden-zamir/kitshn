// @vitest-environment node
import type { AskId, CardId, WireId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { NOW, makeAsk } from "./fixture.ts";
import { queueReducer } from "./queue.ts";

describe("queueReducer live", () => {
  it("keeps the local answer, which knows the Wire, when the kernel view of the same Ask arrives", () => {
    const ask = makeAsk();
    const answered = queueReducer(
      { asks: [ask], index: 0 },
      {
        type: "answered",
        id: ask.id,
        now: NOW,
        state: {
          status: "approved",
          by: "you",
          byYou: true,
          choice: { duration: "1h", targetScope: "card", opScope: "op" },
          wire: {
            kind: "grants",
            grants: {
              wireIds: ["wire-1" as WireId],
              active: ["wire-1" as WireId],
              changed: [],
              details: [],
              remaining: [],
              endsAt: NOW + 3600000,
              revoked: false,
            },
          },
        },
      },
    );
    const live = makeAsk({
      state: {
        status: "approved",
        by: "an approver",
        byYou: false,
        choice: { duration: "once", targetScope: "card", opScope: "op" },
        wire: { kind: "unknown" },
      },
    });
    expect(queueReducer(answered, { type: "live", ask: live })).toBe(answered);
  });

  it("takes the live state of a pending Ask and appends an unknown Ask", () => {
    const queue = { asks: [makeAsk()], index: 0 };
    const denied = makeAsk({ state: { status: "denied", by: "Dana", byYou: false } });
    expect(queueReducer(queue, { type: "live", ask: denied }).asks[0]?.state.status).toBe("denied");
    const other = makeAsk({ id: "ask-2" as AskId });
    expect(queueReducer(queue, { type: "live", ask: other }).asks.map((ask) => ask.id)).toEqual([
      "ask-1",
      "ask-2",
    ]);
  });

  it("takes the live machine choices of a pending Ask", () => {
    const queue = { asks: [makeAsk({ placeRunsOn: "Docker", choices: [] })], index: 0 };
    const studio = {
      id: "studio" as CardId,
      label: "studio",
      detail: "linux",
      sets: ["Deploy machines", "Docker"],
      online: true,
      canApprove: true,
    };
    const live = makeAsk({ placeRunsOn: "Docker", choices: [studio] });
    expect(queueReducer(queue, { type: "live", ask: live }).asks[0]?.choices).toEqual([studio]);
  });
});
