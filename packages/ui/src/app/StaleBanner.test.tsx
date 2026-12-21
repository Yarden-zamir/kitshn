import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { resetStalePage } from "../lib/identity-enabled.ts";
import { KernelReadError, readJson } from "../lib/kernel.ts";
import { StaleBanner } from "./StaleBanner.tsx";

afterEach(() => {
  cleanup();
  resetStalePage();
  vi.unstubAllGlobals();
});

it("offers a reload after the server refuses an older page, and never reloads by itself", async () => {
  vi.stubGlobal("location", { protocol: "https:" });
  vi.stubGlobal(
    "fetch",
    async () => new Response("{}", { status: 403, headers: { "Kitshn-Identity": "on" } }),
  );
  const reload = vi.fn();
  render(<StaleBanner onReload={reload} />);
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => {
    await expect(readJson("/api/state")).rejects.toBeInstanceOf(KernelReadError);
  });
  expect(screen.getByRole("status").textContent).toContain("reload this page");
  expect(reload).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  expect(reload).toHaveBeenCalledOnce();
});
