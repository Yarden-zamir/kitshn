import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { watchInstall } from "../lib/install.ts";
import { demoPanelsSource } from "./demo.ts";
import { SettingsPanel } from "./SettingsPanel.tsx";
import type { PanelsSource } from "./source.ts";

watchInstall();
const source: PanelsSource = {
  ...demoPanelsSource({ wait: async () => {}, graph: () => ({}) as never, changes: () => [] }),
  push: async () => ({ vapidPublicKey: "BKey", devices: [] }),
};
const settings = () =>
  render(
    <SettingsPanel
      demo
      source={source}
      admin={false}
      copies={{ owner: false, list: false, make: false }}
      now={0}
      theme="light"
      onTheme={() => {}}
      pauseMode="off"
      cardName={(id) => id}
      onBackups={() => {}}
      onInspectPlugins={() => {}}
      onClose={() => {}}
    />,
  );
const button = () => screen.queryByRole("button", { name: "Install app" });
const offers = () => {
  const prompt = vi.fn(async () => ({ outcome: "dismissed" }));
  act(() => void window.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), { prompt })));
  return prompt;
};
afterEach(() => {
  act(() => void window.dispatchEvent(new Event("appinstalled")));
  Reflect.deleteProperty(navigator, "standalone");
});

it("offers the installation only while the browser does, also one from before Settings opened", async () => {
  const prompt = offers();
  settings();
  await userEvent.click(button()!);
  expect(prompt).toHaveBeenCalledOnce();
  expect(button()).toBeNull();
  // The browser offers it again after a no.
  offers();
  expect(button()).not.toBeNull();
  act(() => void window.dispatchEvent(new Event("appinstalled")));
  expect(button()).toBeNull();
});

it("tells a person on an iPhone what notifications need, and offers no button that cannot work", async () => {
  Object.defineProperty(navigator, "standalone", { value: false, configurable: true });
  settings();
  await screen.findByText("Add to Home Screen");
  expect(screen.queryByRole("button", { name: "Subscribe this browser" })).toBeNull();
});
