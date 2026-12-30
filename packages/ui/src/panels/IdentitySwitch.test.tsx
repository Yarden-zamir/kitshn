import { COMBINED_LIMIT } from "@kitshn/core/client";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdentitySwitch } from "./IdentitySwitch.tsx";
import type { IdentityRead, IdentityStatus, PanelsSource } from "./source.ts";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const off: IdentityStatus = {
  state: "off",
  readyAt: null,
  blockers: [],
  suspendedWires: 0,
  moves: false,
  movesAt: null,
  startNotes: [],
  offEnds: [],
  offConfirm: null,
};

function open(first: IdentityStatus, marked = false) {
  const server = { status: first };
  const set = vi.fn(async (enabled: boolean, _offConfirm: string | null) => {
    server.status = enabled ? { ...off, state: "starting", readyAt: Date.now() + 125_000 } : off;
  });
  const identity = { status: async () => server.status, set };
  const source = { identity } as unknown as { identity: typeof identity } & PanelsSource;
  render(<IdentitySwitch source={source} marked={marked} />);
  return { server, set, source };
}
const button = (name: string | RegExp) => screen.findByRole("button", { name });

describe("IdentitySwitch", () => {
  it("explains the one-way step, starts after a confirm and can cancel the start", async () => {
    const { set } = open(off);
    await userEvent.click(await button("Turn on…"));
    expect(screen.getByText(/can no longer go back to a release from before it/)).toBeTruthy();
    expect(screen.getByText(COMBINED_LIMIT)).toBeTruthy();
    expect(set).not.toHaveBeenCalled();
    await userEvent.click(await button("Yes, turn on"));
    expect(await screen.findByText(/Turning on\./)).toBeTruthy();
    expect(set).toHaveBeenCalledWith(true, null);
    await userEvent.click(await button("Cancel"));
    expect(await button("Turn on…")).toBeTruthy();
    expect(set).toHaveBeenLastCalledWith(false, null);
  });

  it("says when kitshn turns it on by itself and what it waits for, and takes a no", async () => {
    const message = "Update these machines first: pi.";
    open({ ...off, moves: true, blockers: [{ code: "old-machines", message }] });
    expect(await screen.findByText("kitshn turns this on by itself once this is done:")).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(((await button("Turn on now…")) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    const { set } = open({ ...off, moves: true, movesAt: Date.now() + 3_600_000 });
    expect(await screen.findByText(/by itself about .+ The day gives you time to say no\./)).toBeTruthy();
    await userEvent.click(await button("Not now, I turn it on myself"));
    expect(set).toHaveBeenCalledWith(false, null);
  });

  it("starts at once for whoever does not want to wait for the day, after the same last word", async () => {
    const { set } = open({ ...off, moves: true, movesAt: Date.now() + 3_600_000 });
    await userEvent.click(await button("Turn on now…"));
    expect(screen.getByText(/can no longer go back to a release from before it/)).toBeTruthy();
    expect(set).not.toHaveBeenCalled();
    await userEvent.click(await button("Yes, turn on"));
    expect(set).toHaveBeenCalledWith(true, null);
  });

  it("shows the new list and sends the new code when other shares end by now", async () => {
    const on = { ...off, state: "on", offEnds: ["kim in Garden"], offConfirm: "a1" } as const;
    const { server, set } = open(on, true);
    await userEvent.click(await button("Turn off…"));
    set.mockImplementationOnce(async () => {
      server.status = { ...on, offEnds: ["kim in Garden, lee in Shed"], offConfirm: "b2" };
      throw new Error('send the same call with "confirm":"b2"');
    });
    await userEvent.click(await button("Yes, turn off"));
    expect(await screen.findByText("kim in Garden, lee in Shed")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("read the list again");
    expect(document.body.textContent).not.toContain("confirm");
    await userEvent.click(await button("Yes, turn off"));
    expect(set).toHaveBeenLastCalledWith(false, "b2");
  });

  it("shows no text for a terminal when it cannot read the status after a refusal", async () => {
    const { source, set } = open({ ...off, state: "on", offEnds: ["kim in Garden"], offConfirm: "a1" }, true);
    await userEvent.click(await button("Turn off…"));
    set.mockImplementationOnce(async () => {
      source.identity.status = async () => {
        throw new Error("offline");
      };
      throw new Error('send the same call with "confirm":"b2"');
    });
    await userEvent.click(await button("Yes, turn off"));
    expect(await screen.findByText(/It could not be turned off/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('"confirm"');
  });

  it("names an offline machine that may keep old rules, and starts all the same", async () => {
    const { set } = open({ ...off, startNotes: ["box may be old."] });
    await userEvent.click(await button("Turn on…"));
    expect(screen.getByText("box may be old.")).toBeTruthy();
    await userEvent.click(await button("Yes, turn on"));
    expect(set).toHaveBeenCalledWith(true, null);
  });

  it("names what stops the start and offers no way around it", async () => {
    const message = "Update these machines first: pi.";
    const { server } = open({ ...off, blockers: [{ code: "old-machines", message }] });
    expect(await screen.findByText(message)).toBeTruthy();
    expect(((await button("Turn on…")) as HTMLButtonElement).disabled).toBe(true);
    server.status = off;
    await userEvent.click(await button("Check again"));
    await waitFor(() => expect(screen.queryByText(message)).toBeNull());
    expect(((await button("Turn on…")) as HTMLButtonElement).disabled).toBe(false);
  });

  it("tells an older page to reload once it is on", async () => {
    open({ ...off, state: "on" });
    expect(await screen.findByText("On. Reload this page to use it.")).toBeTruthy();
  });

  it("follows a start only while somebody looks, and once more when the tab returns", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const starting: IdentityStatus = { ...off, state: "starting", readyAt: Date.now() + 125_000 };
    const status = vi.fn(async (_read: IdentityRead) => starting);
    render(<IdentitySwitch source={{ identity: { status } } as unknown as PanelsSource} marked={false} />);
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    await pass(0);
    await pass(5_000);
    expect(status).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue("hidden");
    await pass(120_000);
    expect(status).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue("visible");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    expect(status).toHaveBeenCalledTimes(3);
  });

  it("warns before it suspends shares, and reports them while it is off", async () => {
    const { set } = open(
      { ...off, state: "on", offEnds: ["Every open request ends."], offConfirm: "a1" },
      true,
    );
    expect(await screen.findByText("On.")).toBeTruthy();
    await userEvent.click(await button("Turn off…"));
    expect(screen.getByText("Every open request ends.")).toBeTruthy();
    await userEvent.click(await button("Yes, turn off"));
    expect(set).toHaveBeenCalledWith(false, "a1");
    cleanup();
    open({ ...off, suspendedWires: 2 });
    expect(await screen.findByText("2 shares give no access while this is off.")).toBeTruthy();
  });

  it("reads without a prompt after the confirmation, and asks for a click when that login ends", async () => {
    const blocked = { ...off, blockers: [{ code: "old-machines", message: "Update pi." }] };
    const answers = [null, blocked, null, off];
    const status = vi.fn(async (_read: IdentityRead) => answers.shift()!);
    render(<IdentitySwitch source={{ identity: { status } } as unknown as PanelsSource} marked />);
    await userEvent.click(await button("Confirm passkey"));
    await userEvent.click(await button("Check again"));
    await userEvent.click(await button("Confirm passkey"));
    expect(await button("Turn on…")).toBeTruthy();
    expect(status.mock.calls.flat()).toEqual(["plain", "confirm", "confirmed", "confirm"]);
  });

  it("shows why a start was refused", async () => {
    const { set } = open(off);
    set.mockRejectedValueOnce(new Error("kitshn is paused. Resume it first."));
    await userEvent.click(await button("Turn on…"));
    await userEvent.click(await button("Yes, turn on"));
    expect((await screen.findByRole("alert")).textContent).toBe("kitshn is paused. Resume it first.");
  });
});
