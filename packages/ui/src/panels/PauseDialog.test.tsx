import type { OpResult } from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "../rooms/demo.ts";
import { PageClosures, PageStop, PauseDialog, type SetPause } from "./PauseDialog.tsx";

beforeEach(() => localStorage.clear());

function renderApp() {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { call };
}

async function openPause(name = "Pause or lock down…") {
  await userEvent.click(screen.getByRole("button", { name: "Menu" }));
  const menu = within(screen.getByRole("menu", { name: "Panels" }));
  if (name === "Resume…") expect(menu.getByText("Paused")).toBeTruthy();
  await userEvent.click(menu.getByRole("menuitem", { name }));
}

it("keeps the outstanding address visible until every closure is confirmed", () => {
  const pages = [
    { host: "guide.example.com", closed: true },
    { host: "menu.example.com", closed: false },
  ];
  const { rerender } = render(<PageClosures pages={pages} />);
  expect(screen.getByRole("status").textContent).toBe("Closingmenu.example.com");
  rerender(<PageClosures pages={pages.map((page) => ({ ...page, closed: true }))} />);
  expect(screen.getByRole("status").textContent).toBe("Closed2 public pages");
});

it("shows the stop to everyone and retries a restart through the passkey route", async () => {
  const setPause = vi
    .fn<SetPause>()
    .mockResolvedValueOnce({ ok: false, error: { code: "passkey", message: "Confirm" } })
    .mockResolvedValueOnce({ ok: true, data: { paused: false } });
  const banner = (canRestart: boolean) => (
    <PageStop stop={{ id: "stop-1", closesAt: 0, canRestart }} paused={false} setPause={setPause} />
  );
  const { rerender } = render(banner(false));
  expect(screen.getByText(/files are stopped/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  rerender(banner(true));
  await userEvent.click(screen.getByRole("button", { name: "Restart public pages" }));
  expect(setPause).toHaveBeenLastCalledWith({ paused: false, restartPages: "stop-1" }, true);
  // The strip goes once the map says that the pages are back. Until then somebody can try again.
  expect((await screen.findByRole("button", { name: "Restart public pages" })).matches(":disabled")).toBe(
    false,
  );
});

describe("Pause controls", () => {
  it("pauses with public sites up, then resumes, with the PAUSED banner in between", async () => {
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    expect(document.querySelector(".pause-banner")).toBeNull();
    expect(screen.queryByRole("button", { name: /Pause/ })).toBeNull();
    await openPause();
    const dialog = await screen.findByRole("dialog", { name: "Pause kitshn" });
    expect(within(dialog).getByText(/Public sites stay up/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Pause" }));
    expect(call).toHaveBeenCalledWith("pause.set", { paused: true, lockdown: false }, { passkey: false });
    expect(await screen.findByText("PAUSED")).toBeTruthy();
    expect(document.querySelector(".pause-banner.pause")?.textContent).toMatch(
      /kitshn refuses changes and new requests\. Open requests end/,
    );

    await openPause("Resume…");
    const resume = await screen.findByRole("dialog", { name: "kitshn is paused" });
    await userEvent.click(within(resume).getByRole("button", { name: "Resume" }));
    expect(call).toHaveBeenLastCalledWith("pause.set", { paused: false }, { passkey: false });
    await waitFor(() => expect(document.querySelector(".pause-banner")).toBeNull());
  });

  it("locks down from the dialog and shows the LOCKDOWN banner, and the banner opens Resume", async () => {
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    await openPause();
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
