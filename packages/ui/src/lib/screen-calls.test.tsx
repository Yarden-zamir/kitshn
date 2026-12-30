// A call from outside on this page (`access/screen-calls`): what opens at once, what waits, and what nobody loses.
import type { CardId, FromScreen, MemberId, ScreenCall } from "@kitshn/core/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenCalls } from "../app/ScreenCalls.tsx";
import { PageQuestions } from "../ask/PageQuestions.tsx";
import { endQuestions, pauseView } from "./page-questions.ts";
import { holdPage } from "./reload.ts";
import { dropLinesOf, hearScreen, hostScreen, screenLines, type ScreenHost } from "./screen-calls.ts";

const BOT = { id: "bot" as MemberId, name: "Helper" };
const SHOP = "shop" as CardId;
const run = vi.fn<ScreenHost["run"]>(() => null);
const host: ScreenHost = {
  screen: "home",
  device: "computer",
  wordsOf: (does) =>
    "open" in does && "cardId" in does.open && does.open.cardId !== SHOP
      ? null
      : { want: "open Shop", did: "opened Shop" },
  needsPress: (does) => "open" in does && "address" in does.open,
  takesSearch: () => false,
  run,
};
let count = 0;
const say = (more: Partial<ScreenCall> = {}) => {
  let answer: FromScreen | undefined;
  const call = {
    type: "screen.do",
    call: `c${++count}`,
    screen: "home",
    from: BOT,
    does: { open: { cardId: SHOP } },
    asks: null,
  };
  act(() => hearScreen({ ...call, ...more } as ScreenCall, (said) => (answer = said)));
  return answer as Extract<FromScreen, { type: "screen.did" }>;
};
let stop = () => {};
beforeEach(() => {
  sessionStorage.clear();
  run.mockClear();
  stop = hostScreen(host);
  render(
    <>
      <PageQuestions />
      <ScreenCalls />
      <input aria-label="Note" />
    </>,
  );
});
afterEach(() => {
  act(() => {
    endQuestions(() => true);
    pauseView(BOT.id, false);
    dropLinesOf(BOT.id);
  });
  stop();
  cleanup();
});
const button = (name: string | RegExp) => screen.getByRole("button", { name });

describe("a call from outside", () => {
  it("opens it at once, and says by name who did that", () => {
    expect(say()).toMatchObject({ type: "screen.did", result: "opened" });
    expect(run).toHaveBeenCalledExactlyOnceWith({ open: { cardId: SHOP } });
    expect(screen.getByText("Helper opened Shop")).toBeTruthy();
  });

  it("says which Screen and which kind of device this is, and nothing before the app is there", () => {
    const heard = vi.fn();
    hearScreen({ type: "screen.who", call: "w" }, heard);
    expect(heard).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "screen.here",
        call: "w",
        screen: "home",
        device: "computer",
        inFront: true,
      }),
    );
    stop();
    hearScreen({ type: "screen.who", call: "w2" }, heard);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("opens nothing that its person does not have, nor on another Screen", () => {
    expect(say({ does: { open: { cardId: "hidden" as CardId } } }).result).toBe("refused");
    expect(say({ screen: "wall" as CardId }).result).toBe("refused");
    expect([run.mock.calls.length, screenLines().length]).toEqual([0, 0]);
  });

  const holds: Record<string, () => () => void> = {
    "a field with text": () => {
      const field = screen.getByLabelText("Note") as HTMLInputElement;
      field.focus();
      field.value = "half a sentence";
      return () => field.blur();
    },
    "a form on the page": () => holdPage(undefined, true),
    "an open dialog": () => {
      const dialog = document.body.appendChild(document.createElement("dialog"));
      dialog.setAttribute("open", "");
      return () => dialog.remove();
    },
  };
  for (const [what, begin] of Object.entries(holds))
    it(`keeps ${what}, and waits as a line that takes no focus`, async () => {
      let end = () => {};
      act(() => void (end = begin()));
      const focus = document.activeElement;
      expect(say()).toMatchObject({
        result: "waits",
        why: expect.stringContaining("in the middle of something"),
      });
      expect(run).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(focus);
      expect(screen.getByText("Helper wants to open Shop")).toBeTruthy();
      act(() => end());
      await userEvent.click(button("Yes, show it"));
      expect(run).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Helper opened Shop")).toBeTruthy();
    });

  it("opens an address only after a press, because a browser stops it otherwise", async () => {
    expect(say({ does: { open: { address: SHOP } } })).toMatchObject({ result: "waits" });
    expect(run).not.toHaveBeenCalled();
    await userEvent.click(button("Yes, show it"));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("asks its person where the share says so, and opens after their yes alone", async () => {
    const asks = { quiet: [] };
    expect(say({ asks })).toMatchObject({ result: "waits", why: "The page asks its person first." });
    expect(screen.getByRole("dialog", { name: "Helper asks you" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Open Shop" })).toBeTruthy();
    const yes = button("Yes, do it") as HTMLButtonElement;
    await waitFor(() => expect(yes.disabled).toBe(false), { timeout: 2_000 });
    await act(async () => void fireEvent.click(yes));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  });

  it("is paused with one press, from the question or from its line", async () => {
    say();
    await userEvent.click(button("Pause Helper"));
    expect(say()).toMatchObject({ result: "refused", why: expect.stringContaining("paused") });
    act(() => pauseView(BOT.id, false));
    for (let at = 0; at < 4; at += 1) say({ asks: { quiet: [] } });
    const all = (await screen.findByRole("button", { name: /and pause Helper/ })) as HTMLButtonElement;
    await act(async () => void fireEvent.click(all));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(say().result).toBe("refused");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("ends with the Screen that it was for, and never opens on another one", async () => {
    act(() => screen.getByLabelText("Note").focus());
    const release = holdPage(undefined, true);
    expect(say()).toMatchObject({ result: "waits" });
    release();
    act(() => void hostScreen({ ...host, screen: "kitchen" }));
    expect(screen.queryByRole("button", { name: "Yes, show it" })).toBeNull();
    expect(
      screen.getByText("Helper wanted to open Shop. This page shows another Screen now, so nothing opened."),
    ).toBeTruthy();
    // The same for a question, whose yes would come for the Screen from before.
    act(() => void (stop = hostScreen(host)));
    say({ asks: { quiet: [] } });
    expect(screen.getByRole("dialog", { name: "Helper asks you" })).toBeTruthy();
    act(() => void (stop = hostScreen({ ...host, screen: "kitchen" })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(run).not.toHaveBeenCalled();
  });

  it("leads back to what it covered, with one press", async () => {
    const show = vi.fn();
    run.mockReturnValueOnce({ name: "Health", show });
    say();
    await userEvent.click(button("Back to Health"));
    expect(show).toHaveBeenCalledOnce();
    expect(screenLines()).toEqual([]);
    // Over the Rooms alone, closing it is the way back.
    say();
    expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
  });

  it("never fills the page: the same call again takes the place of its line", () => {
    act(() => screen.getByLabelText("Note").focus());
    const release = holdPage(undefined, true);
    for (let at = 0; at < 10; at += 1) say();
    expect(screenLines()).toHaveLength(1);
    release();
  });
});
