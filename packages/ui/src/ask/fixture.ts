// Test fixture: one Ask with every field set, and a source that records what the UI sends.
import type { AskId, CardId, MemberId, OpResult, RoomId, WireId } from "@kitshn/core/client";
import { vi } from "vitest";
import type { AskView } from "./model.ts";
import type { AskSource } from "./source.ts";

export const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

export const makeAsk = (overrides: Partial<AskView> = {}): AskView => ({
  id: "ask-1" as AskId,
  caller: { id: "claude-laptop" as MemberId, name: "claude-laptop", verifier: "token" },
  approver: "Family",
  card: { id: "riffle" as CardId, name: "riffle" },
  room: { id: "home-lab" as RoomId, name: "Home lab" },
  op: "compose.deploy",
  level: "use",
  command: "deploy riffle",
  decision: { headline: null, lines: [], undo: "call", access: "none" },
  intent: "Ship the fix",
  requested: "once",
  needsPasskey: false,
  expiresAt: NOW + 30 * 60_000,
  state: { status: "pending" },
  placeRunsOn: null,
  choices: null,
  chosenPlaceId: null,
  deploy: null,
  ...overrides,
});

export function fakeSource(asks: readonly AskView[]) {
  let push: (ask: AskView) => void = () => {};
  const source = {
    load: vi.fn(async () => asks),
    answer: vi.fn<AskSource["answer"]>(async (input) => ({
      ok: true,
      data:
        input.answer === "approve" &&
        (input.duration !== "once" || asks.some((ask) => ask.id === input.askId && ask.op === "client.grant"))
          ? {
              grants: {
                wireIds: ["wire-1" as WireId],
                active: ["wire-1" as WireId],
                changed: [],
                details: [],
                remaining: [],
                endsAt: NOW + 3600000,
                revoked: false,
              },
            }
          : {},
    })),
    revoke: vi.fn<AskSource["revoke"]>(async (): Promise<OpResult<"ask.answer">> => ({
      ok: true,
      data: {
        grants: {
          wireIds: ["wire-1" as WireId],
          active: [],
          changed: [],
          details: [],
          remaining: ["Pre-existing · view via Family on Home lab"],
          endsAt: NOW + 3600000,
          revoked: true,
        },
      },
    })),
    subscribe: (onAsk: (ask: AskView) => void) => {
      push = onAsk;
      return () => {};
    },
  } satisfies AskSource;
  return { source, push: (ask: AskView) => push(ask) };
}
