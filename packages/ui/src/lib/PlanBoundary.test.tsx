import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ReloadPrompt } from "../primitives/ReloadPrompt.tsx";
import { PlanBoundary } from "./PlanBoundary.tsx";
import { reloadView, resetReload, useDraftHold } from "./reload.ts";
import { checkPlan, PlanLimitError } from "./op.ts";

const midnight = Date.parse("2027-01-01T00:00:00.000Z");
const limited = () =>
  new Response(null, {
    status: 503,
    headers: { "x-kitshn-plan-reset": new Date(midnight).toISOString() },
  });
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetReload();
});

it("pauses subscriptions but keeps an editor draft through a hidden reset", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(midnight - 16 * 60_000);
  const close = vi.fn();
  const subscribe = vi.fn(() => close);
  const fetcher = vi.fn(async () => Response.json({ asks: [] }));
  fetcher.mockResolvedValueOnce(limited());
  vi.stubGlobal("fetch", fetcher);
  function Editor() {
    const [text, setText] = useState("");
    useDraftHold(text);
    useEffect(subscribe, []);
    return <input aria-label="Draft" value={text} onChange={(event) => setText(event.target.value)} />;
  }
  render(
    <PlanBoundary>
      <Editor />
    </PlanBoundary>,
  );
  const editor = screen.getByRole("textbox");
  const initial = subscribe.mock.calls.length;
  close.mockClear();
  fireEvent.change(editor, { target: { value: "keep this draft" } });
  act(() => {
    expect(() => checkPlan(limited())).toThrow(PlanLimitError);
  });
  expect(screen.getByText("Daily limit reached")).toBeTruthy();
  expect(close).toHaveBeenCalledTimes(1);
  await tick(15 * 60_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.getByText("The daily limit still applies.")).toBeTruthy();
  expect(reloadView().held).toBe(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(70_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(subscribe.mock.calls.length).toBeGreaterThan(initial);
  expect(reloadView().held).toBe(true);
  expect(screen.getByRole("textbox")).toBe(editor);
  expect(screen.getByDisplayValue("keep this draft")).toBe(editor);
});

it("checks early on request, and only resumes when the read succeeds", async () => {
  const fetcher = vi.fn(async () => Response.json({ asks: [] }));
  fetcher.mockRejectedValueOnce(Error("offline"));
  vi.stubGlobal("fetch", fetcher);
  render(
    <PlanBoundary>
      <input aria-label="Draft" />
    </PlanBoundary>,
  );
  act(() => {
    expect(() => checkPlan(limited())).toThrow(PlanLimitError);
  });
  fireEvent.click(screen.getByRole("button", { name: "Try again now" }));
  expect(await screen.findByText(/Could not reconnect/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try again now" }));
  expect(await screen.findByRole("textbox")).toBeTruthy();
  expect(screen.queryByText("Daily limit reached")).toBeNull();
});

it("hands an expired session back to the login prompt after the limit", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
  const reload = vi.fn();
  render(
    <PlanBoundary>
      <ReloadPrompt reload={reload} />
    </PlanBoundary>,
  );
  act(() => {
    expect(() => checkPlan(limited())).toThrow(PlanLimitError);
  });
  fireEvent.click(screen.getByRole("button", { name: "Try again now" }));
  fireEvent.click(await screen.findByRole("button", { name: /Sign in again/ }));
  // The page is back a moment before the boundary lets it go. A press in between reloads as soon as it does.
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
});
