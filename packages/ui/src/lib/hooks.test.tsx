import type { CardId, RoomId } from "@kitshn/core/client";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useOptimisticOp } from "./hooks.ts";

function deferredFetch() {
  let answer: (body: unknown) => void = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answer = (body) => resolve(new Response(JSON.stringify(body)));
        }),
    ),
  );
  return (body: unknown) => act(async () => answer(body));
}

function Mover({ room }: { readonly room: string }) {
  const { value, state, run } = useOptimisticOp(room, "card.move", (_current, input) => input.toRoomId);
  return (
    <>
      <output aria-label="room">{value}</output>
      <output aria-label="state">{state.status}</output>
      <button onClick={() => run({ cardId: "riffle" as CardId, toRoomId: "home" as RoomId })}>move</button>
    </>
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("useOptimisticOp", () => {
  it("shows the change at once and rolls it back when the op answers with an Ask", async () => {
    const answer = deferredFetch();
    render(<Mover room="private" />);
    await act(async () => screen.getByText("move").click());
    expect(screen.getByLabelText("room").textContent).toBe("home");
    await answer({ ok: false, askId: "ask-1" });
    expect(screen.getByLabelText("room").textContent).toBe("private");
    expect(screen.getByLabelText("state").textContent).toBe("ask");
  });

  it("rolls back on an error result", async () => {
    const answer = deferredFetch();
    render(<Mover room="private" />);
    await act(async () => screen.getByText("move").click());
    await answer({ ok: false, error: { code: "refused", message: "No Wire" } });
    expect(screen.getByLabelText("room").textContent).toBe("private");
    expect(screen.getByLabelText("state").textContent).toBe("error");
  });
});
