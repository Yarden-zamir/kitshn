// Test fixture: one Ask with every field set, and a source that records what the UI sends.
import type { AskId, CardId, ChangeId, MemberId, OpResult, RoomId, WireId } from "@kitshn/core/client";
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
  command: "compose.deploy riffle",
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
      data: { wireId: input.answer === "approve" && input.duration !== "once" ? ("wire-1" as WireId) : null },
    })),
    revoke: vi.fn<AskSource["revoke"]>(async (): Promise<OpResult<"wire.delete">> => ({
      ok: true,
      data: { changeId: "change-1" as ChangeId },
    })),
    subscribe: (onAsk: (ask: AskView) => void) => {
      push = onAsk;
      return () => {};
    },
  } satisfies AskSource;
  return { source, push: (ask: AskView) => push(ask) };
}
