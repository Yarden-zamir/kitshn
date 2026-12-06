import type { AskId, WireId } from "@kitshn/core/client";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskApp, UNDO_MS } from "./AskApp.tsx";
import { fakeSource, makeAsk, NOW } from "./fixture.ts";
import type { AskView } from "./model.ts";

beforeEach(() => {
  // React schedules its work on setImmediate and MessageChannel, so those stay real.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

async function mount(asks: readonly AskView[]) {
  const fake = fakeSource(asks);
  render(<AskApp askId={asks[0]!.id} source={fake.source} />);
  await act(async () => {});
  return fake;
}

const press = (name: string | RegExp) =>
  act(async () => fireEvent.click(screen.getByRole("button", { name })));
const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const status = () =>
  screen.getByText(/^(PENDING|APPROVED|DENIED|EXPIRED)$/, { selector: ".tag" }).textContent;

describe("AskApp", () => {
  it("approves at once with Undo, sends after 5 s, then shows the countdown and revokes the Wire", async () => {
    const { source } = await mount([makeAsk({ requested: "1h" })]);
    expect(status()).toBe("PENDING");

    await press(/^Approve · 1h/);
    expect(status()).toBe("APPROVED");
    expect(screen.getByText("✓ APPROVED")).toBeTruthy();
    expect(screen.getByText("the Wire starts after Undo")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(source.answer).not.toHaveBeenCalled();

    await wait(UNDO_MS);
    expect(source.answer).toHaveBeenCalledWith(
      { askId: "ask-1", answer: "approve", duration: "1h", targetScope: "card", opScope: "op" },
      { passkey: false, keepalive: false },
    );
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getByText(/^ends in (59:5\d|1:00:00)$/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 hour" }).getAttribute("aria-pressed")).toBe("true");

    await press("Revoke now");
    expect(source.revoke).toHaveBeenCalledWith("wire-1" as WireId);
    expect(screen.getByText("Wire revoked")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Revoke now" })).toBeNull();
  });

  it("Undo inside the window sends nothing and returns the Ask to pending", async () => {
    const { source } = await mount([makeAsk()]);
    await press(/^Approve/);
    await press("Undo");
    await wait(UNDO_MS * 2);
    expect(source.answer).not.toHaveBeenCalled();
    expect(status()).toBe("PENDING");
  });

  it("auto-advances from Ask 1 of 2 to Ask 2 of 2 once the answer lands", async () => {
    const second = makeAsk({ id: "ask-2" as AskId, op: "exec.run" });
    await mount([makeAsk(), second]);
    expect(screen.getByText("ASK 1 OF 2")).toBeTruthy();
    await press("Deny");
    expect(status()).toBe("DENIED");
    await wait(UNDO_MS);
    expect(screen.getByText("ASK 2 OF 2")).toBeTruthy();
    expect(screen.getByText("exec.run")).toBeTruthy();
    expect(status()).toBe("PENDING");
  });

  it("Next → next to the APPROVED stamp steps to the next Ask inside the Undo window", async () => {
    const second = makeAsk({ id: "ask-2" as AskId, op: "exec.run" });
    await mount([makeAsk(), second]);
    await press(/^Approve/);
    const stamp = screen.getByText("✓ APPROVED").closest(".ask-answered") as HTMLElement;
    expect(stamp.querySelector(".ask-next")?.textContent).toBe("Next →");
    await press("Next →");
    expect(screen.getByText("ASK 2 OF 2")).toBeTruthy();
    expect(screen.getByText("exec.run")).toBeTruthy();
    // The last Ask has no Next.
    await press("Deny");
    expect(screen.queryByRole("button", { name: "Next →" })).toBeNull();
    // Let both answers leave, so no Undo window outlives the test.
    await wait(UNDO_MS);
  });

  it("sends a passkey approval at once through the passkey route, with no Undo", async () => {
    const { source } = await mount([makeAsk({ needsPasskey: true })]);
    await press(/^Approve/);
    expect(source.answer).toHaveBeenCalledWith(expect.objectContaining({ answer: "approve" }), {
      passkey: true,
      keepalive: false,
    });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(status()).toBe("APPROVED");
  });

  it("drops our answer when another approver answers first inside the Undo window", async () => {
    const ask = makeAsk();
    const { source, push } = await mount([ask]);
    await press(/^Approve/);
    act(() =>
      push({
        ...ask,
        state: {
          status: "approved",
          by: "dana@example.com",
          byYou: false,
          choice: { duration: "once", targetScope: "card", opScope: "op" },
          wire: { kind: "none" },
        },
      }),
    );
    await wait(UNDO_MS);
    expect(source.answer).not.toHaveBeenCalled();
    expect(screen.getByText("Answered by dana@example.com")).toBeTruthy();
    expect(screen.getByText("Someone else answered this ask first.")).toBeTruthy();
  });

  it("rolls back and explains when kitshn refuses the answer", async () => {
    const { source } = await mount([makeAsk()]);
    source.answer.mockResolvedValueOnce({
      ok: false,
      error: { code: "refused", message: "You cannot grant control." },
    });
    await press(/^Approve/);
    await wait(UNDO_MS);
    expect(status()).toBe("PENDING");
    expect(screen.getByText("You cannot grant control.")).toBeTruthy();
  });

  it("offers a passkey retry action when kitshn answers passkey on a non-passkey approval", async () => {
    const { source } = await mount([makeAsk()]);
    source.answer
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "passkey", message: "Confirm with a passkey to create this Wire." },
      })
      .mockResolvedValueOnce({ ok: true, data: { wireId: null } });
    await press(/^Approve/);
    await wait(UNDO_MS);
    expect(status()).toBe("PENDING");
    expect(screen.getByText("Confirm with a passkey to create this Wire.")).toBeTruthy();
    await press("Confirm with passkey");
    expect(source.answer).toHaveBeenLastCalledWith(
      expect.objectContaining({ askId: "ask-1", answer: "approve" }),
      { passkey: true, keepalive: false },
    );
    expect(status()).toBe("APPROVED");
  });

  it("renders no native title and no <select>", async () => {
    await mount([makeAsk()]);
    expect(document.body.querySelectorAll("[title], select")).toHaveLength(0);
  });
});
