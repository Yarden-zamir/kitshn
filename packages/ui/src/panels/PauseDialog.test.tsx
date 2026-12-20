import type { OpResult } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "../rooms/demo.ts";
import { PauseDialog, type SetPause } from "./PauseDialog.tsx";

beforeEach(() => localStorage.clear());

function renderApp() {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { call };
}

const bigRed = (name: string) => screen.getByRole("button", { name });

describe("Big Red Button", () => {
  it("pauses with public sites up, then resumes, with the PAUSED banner in between", async () => {
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    expect(document.querySelector(".pause-banner")).toBeNull();
    // Its tooltip describes it, since its face is only an icon.
    const tip = bigRed("Pause…").getAttribute("aria-describedby");
    expect(tip && document.getElementById(tip)?.textContent).toMatch(/^Pause stops changes/);

    await userEvent.click(bigRed("Pause…"));
    const dialog = await screen.findByRole("dialog", { name: "Pause kitshn" });
    expect(within(dialog).getByText(/Public sites stay up/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Pause" }));
    expect(call).toHaveBeenCalledWith("pause.set", { paused: true, lockdown: false }, { passkey: false });
    expect(await screen.findByText("PAUSED")).toBeTruthy();
    expect(document.querySelector(".pause-banner.pause")?.textContent).toMatch(/Changes and new Asks wait/);

    await userEvent.click(bigRed("Resume kitshn…"));
    const resume = await screen.findByRole("dialog", { name: "kitshn is paused" });
    await userEvent.click(within(resume).getByRole("button", { name: "Resume" }));
    expect(call).toHaveBeenLastCalledWith("pause.set", { paused: false }, { passkey: false });
    await screen.findByRole("button", { name: "Pause…" });
    expect(document.querySelector(".pause-banner")).toBeNull();
  });

  it("locks down from the dialog and shows the LOCKDOWN banner, and the banner opens Resume", async () => {
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    await userEvent.click(bigRed("Pause…"));
    const dialog = await screen.findByRole("dialog", { name: "Pause kitshn" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Lockdown" }));
    expect(call).toHaveBeenCalledWith("pause.set", { paused: true, lockdown: true }, { passkey: false });
    expect(await screen.findByText("LOCKDOWN")).toBeTruthy();
    const strip = document.querySelector<HTMLElement>(".pause-banner.lockdown");
    expect(strip?.textContent).toMatch(/public sites close/);
    await userEvent.click(within(strip!).getByRole("button", { name: "Resume…" }));
    const resume = await screen.findByRole("dialog", { name: "kitshn is in lockdown" });
    // From lockdown the dialog offers a plain Pause, which opens public sites again.
    expect(within(resume).getByRole("button", { name: "Pause" })).toBeTruthy();
  });
});

describe("PauseDialog", () => {
  it("retries once through the passkey route when the Worker asks for it, and closes once it lands", async () => {
    const answers: OpResult<"pause.set">[] = [
      { ok: false, error: { code: "passkey", message: "This op needs a passkey." } },
      { ok: true, data: { paused: false } },
    ];
    const setPause = vi.fn<SetPause>(async () => answers.shift()!);
    const onClose = vi.fn();
    render(<PauseDialog mode="pause" setPause={setPause} onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(setPause).toHaveBeenNthCalledWith(1, { paused: false }, false);
    expect(setPause).toHaveBeenCalledTimes(2);
    expect(setPause).toHaveBeenLastCalledWith({ paused: false }, true);
    expect(onClose).toHaveBeenCalled();
  });

  it("shows a refusal and stays open", async () => {
    const setPause = vi.fn<SetPause>(async () => ({
      ok: false,
      error: { code: "refused", message: "Refused: missing." },
    }));
    const onClose = vi.fn();
    render(<PauseDialog mode="off" setPause={setPause} onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "Lockdown" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Refused: missing.");
    expect(onClose).not.toHaveBeenCalled();
  });
});
