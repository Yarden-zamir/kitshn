import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { DEVICE_INVITE_TTL_MS, demoRoomsSource } from "./demo.ts";
import { buildGraph } from "@kitshn/core/client";
import { DeviceInviteDialog, timeLeft } from "./DeviceInviteDialog.tsx";
import { demoGraph } from "./demo.ts";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

function renderApp() {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const invite = vi.spyOn(source.devices, "invite");
  const revoke = vi.spyOn(source.devices, "revoke");
  render(<App demo source={source} />);
  return { invite, revoke };
}

const openWho = async () => {
  await screen.findByRole("region", { name: "Room Games" });
  await userEvent.click(screen.getByRole("button", { name: "Who ▸" }));
  return screen.getByRole("complementary", { name: "Who" });
};

describe("device invites", () => {
  it("makes an invite in the picked set and shows its link, code, QR code and time left", async () => {
    const { invite } = renderApp();
    const who = await openWho();
    await userEvent.click(within(who).getByRole("button", { name: "+ Device" }));
    const form = await screen.findByRole("dialog", { name: "Invite a device" });
    await userEvent.type(within(form).getByLabelText("Device name"), "Pixel 9");
    await userEvent.click(within(form).getByRole("button", { name: "family" }));
    await userEvent.click(within(form).getByRole("button", { name: "Make invite" }));
    expect(invite).toHaveBeenCalledWith("Pixel 9", "family");

    const shown = await screen.findByRole("dialog", { name: "Invite of Pixel 9" });
    const code = within(shown).getByLabelText("Invite code").textContent ?? "";
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    expect(within(shown).getByLabelText("Invite link").textContent).toBe(
      `${window.location.origin}/join/device#code=${code}`,
    );
    expect(within(shown).getByRole("img", { name: "QR code of the invite of Pixel 9" })).toBeTruthy();
    expect(within(shown).getByRole("button", { name: "Copy the invite link" })).toBeTruthy();
    expect(within(shown).getByText("family")).toBeTruthy();
    expect(within(shown).getByText(/^Expires in 1[45]:\d\d/)).toBeTruthy();
  });

  it("leaves the set to the Worker when the inviter keeps My set", async () => {
    const { invite } = renderApp();
    const who = await openWho();
    await userEvent.click(within(who).getByRole("button", { name: "+ Device" }));
    const form = await screen.findByRole("dialog", { name: "Invite a device" });
    await userEvent.type(within(form).getByLabelText("Device name"), "laptop{Enter}");
    expect(invite).toHaveBeenCalledWith("laptop", null);
    expect(
      within(await screen.findByRole("dialog", { name: "Invite of laptop" })).getByText("owners"),
    ).toBeTruthy();
  });

  const editLaptop = async (who: HTMLElement) => {
    const chip = within(who).getByRole("button", { name: /claude-laptop/ });
    chip.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(within(who).getByRole("button", { name: "Edit claude-laptop" }));
    return screen.findByRole("dialog", { name: "Edit claude-laptop" });
  };

  it("revokes a token Member through device.revoke after a separate confirm", async () => {
    const { revoke } = renderApp();
    const who = await openWho();
    const edit = await editLaptop(who);
    // A double-click on Revoke… opens the confirm row only: its button goes away under the pointer.
    await userEvent.dblClick(within(edit).getByRole("button", { name: "Revoke…" }));
    expect(revoke).not.toHaveBeenCalled();
    expect(within(edit).getByRole("alert").textContent).toContain("Access service token");
    await userEvent.click(within(edit).getByRole("button", { name: "Revoke for good" }));
    expect(revoke).toHaveBeenCalledWith("claude-laptop");
    expect(screen.queryByRole("dialog", { name: "Edit claude-laptop" })).toBeNull();
    await waitFor(() => expect(within(who).queryByRole("button", { name: /claude-laptop/ })).toBeNull());
    expect(screen.queryByText(/service token stays/)).toBeNull();
  });

  it("backs out of a revoke with Keep", async () => {
    const { revoke } = renderApp();
    const edit = await editLaptop(await openWho());
    await userEvent.click(within(edit).getByRole("button", { name: "Revoke…" }));
    await userEvent.click(within(edit).getByRole("button", { name: "Keep" }));
    expect(within(edit).queryByRole("button", { name: "Revoke for good" })).toBeNull();
    expect(within(edit).getByRole("button", { name: "Revoke…" })).toBeTruthy();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("tells the owner when the Access service token stays", async () => {
    const { revoke } = renderApp();
    revoke.mockResolvedValueOnce({ changeId: "change-x", serviceTokenDeleted: false });
    const edit = await editLaptop(await openWho());
    await userEvent.click(within(edit).getByRole("button", { name: "Revoke…" }));
    await userEvent.click(within(edit).getByRole("button", { name: "Revoke for good" }));
    expect(
      await screen.findByText(/claude-laptop is gone from kitshn, but its Access service token stays/),
    ).toBeTruthy();
  });

  it("offers Revoke on token Members only", async () => {
    renderApp();
    const who = await openWho();
    const chip = within(who).getByRole("button", { name: /^dana/ });
    chip.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(within(who).getByRole("button", { name: "Edit dana" }));
    const edit = await screen.findByRole("dialog", { name: "Edit dana" });
    expect(within(edit).queryByRole("button", { name: "Revoke…" })).toBeNull();
  });
});

describe("the invite countdown", () => {
  const shown = async (expiresAt: number) => {
    const devices = {
      invite: async () => ({
        code: "0".repeat(32),
        link: null,
        name: "tab",
        memberSetId: "family" as never,
        memberSetName: "family",
        expiresAt,
      }),
      revoke: async () => ({ changeId: "c", serviceTokenDeleted: true }),
    };
    render(<DeviceInviteDialog graph={buildGraph(demoGraph(0))} devices={devices} onClose={() => {}} />);
    await userEvent.type(screen.getByLabelText("Device name"), "tab{Enter}");
    return screen.findByRole("dialog", { name: "Invite of tab" });
  };

  it("keeps the ticking count out of the live region", async () => {
    const dialog = await shown(Date.now() + DEVICE_INVITE_TTL_MS);
    expect(
      within(dialog)
        .getByText(/^Expires in/)
        .closest("[aria-live]"),
    ).toBeNull();
  });

  it("speaks the end of the invite", async () => {
    const dialog = await shown(Date.now() - 1);
    expect(
      within(dialog)
        .getByText(/^Expired at/)
        .closest("[aria-live]"),
    ).not.toBeNull();
  });
});

describe("timeLeft", () => {
  it("counts down in m:ss and ends at the expiry", () => {
    expect(timeLeft(DEVICE_INVITE_TTL_MS, 0)).toBe("15:00");
    expect(timeLeft(61_000, 0)).toBe("1:01");
    expect(timeLeft(500, 0)).toBe("0:01");
    expect(timeLeft(1000, 1000)).toBeNull();
  });
});
