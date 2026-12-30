import { fireEvent, render, screen } from "@testing-library/react";
import type { RequestView } from "@kitshn/core/client";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mapRequestsWait, mapRequestWatcher, watchMapRequests } from "../lib/map-requests.ts";
import { Dialog } from "./Dialog.tsx";

const view = (state: string) =>
  [
    {
      id: "one",
      op: "card.move",
      caller: "kim",
      state,
      expiresAt: Date.now() + 60_000,
      rows: [{ kind: "approval", label: "Dana", answered: false }],
    },
  ] as unknown as RequestView[];
const finish = vi.fn();
let watch = watchMapRequests("kim", vi.fn(), finish);
afterEach(() => watch.close());

function setup(
  retry: (() => Promise<{ ok: true; data: null }>) | null,
  goesOn: boolean | (() => void) = false,
) {
  finish.mockClear();
  watch = watchMapRequests("kim", vi.fn(), finish);
  const closed = vi.fn();
  function Remove() {
    const [open, setOpen] = useState(true);
    const close = () => {
      closed();
      setOpen(false);
    };
    return (
      <Dialog
        open={open}
        goesOn={goesOn}
        onClose={close}
        heading="Log out?"
        footer={<button onClick={close}>Keep it</button>}
      >
        <input aria-label="Why" />
      </Dialog>
    );
  }
  render(<Remove />);
  fireEvent.change(screen.getByLabelText("Why"), { target: { value: "old" } });
  const send = mapRequestWatcher()!;
  return { closed, send: () => send("one", { op: "card.move", retry }) };
}
const sends = () => vi.fn(async () => ({ ok: true, data: null }) as const);
const buttons = () => screen.queryAllByRole("button", { hidden: true }).map((each) => each.textContent);
const act = async (run: () => void) => {
  const { act: inReact } = await import("react");
  await inReact(async () => run());
};

it("offers no way to keep it once the change waits, and Stop waiting ends it for good", async () => {
  const retry = sends();
  const { closed, send } = setup(retry);
  expect(buttons()).toEqual(["Keep it"]);
  await act(send);
  expect(buttons()).toEqual(["Stop waiting", "Close"]);
  await act(() => watch.update(view("pending")));
  expect(screen.getByText(/^Waiting for Dana to approve/)).toBeTruthy();
  fireEvent.click(screen.getByText("Stop waiting"));
  expect(closed).toHaveBeenCalled();
  expect(mapRequestsWait()).toBe(false);
  await act(() => watch.update(view("ready")));
  expect(retry).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
});

it("goes on after Close, once, when everybody approved", async () => {
  const retry = sends();
  const { closed, send } = setup(retry);
  await act(send);
  fireEvent.click(screen.getByText("Close"));
  await act(() => watch.update(view("pending")));
  expect(finish).toHaveBeenCalledWith(expect.stringMatching(/^Waiting for Dana/));
  await act(() => watch.update(view("ready")));
  expect(closed).toHaveBeenCalled();
  expect(retry).toHaveBeenCalledOnce();
});

for (const state of ["ready", "denied"])
  it(`closes by itself once the request is ${state}`, async () => {
    const { closed, send } = setup(sends());
    await act(send);
    await act(() => watch.update(view(state)));
    expect(closed).toHaveBeenCalled();
  });

it("gives the form back, as it was, where the person has to send it again", async () => {
  const { closed, send } = setup(null);
  await act(send);
  await act(() => watch.update(view("ready")));
  expect(buttons()).toEqual(["Keep it"]);
  expect(screen.getByLabelText<HTMLInputElement>("Why").value).toBe("old");
  expect(closed).not.toHaveBeenCalled();
});

it("says so when the page does not hear about the request any more", async () => {
  const { send } = setup(sends());
  await act(send);
  await act(() => watch.close());
  expect(screen.getByText(/does not hear about the request any more/)).toBeTruthy();
  expect(buttons()).toEqual(["Close"]);
});

it.each([false, true])(
  "does the next step of its dialog once the change went out, unless somebody left it: %s",
  async (left) => {
    const next = vi.fn();
    const { send } = setup(sends(), next);
    await act(send);
    await act(() => watch.update(view("pending")));
    expect(next).not.toHaveBeenCalled();
    if (left) fireEvent.click(screen.getByText("Keep it"));
    await act(() => watch.update(view("ready")));
    expect(next).toHaveBeenCalledTimes(left ? 0 : 1);
    // Nobody reads that all is done while a step is left.
    expect(finish.mock.calls.flat().includes("Change applied.")).toBe(left);
  },
);

it("leaves a dialog alone that has steps of its own", async () => {
  const { send } = setup(sends(), true);
  await act(send);
  expect(buttons()).toEqual(["Keep it"]);
});
