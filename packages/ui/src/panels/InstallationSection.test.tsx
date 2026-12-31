import { HISTORY_KEPT } from "@kitshn/core/history";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import { InstallationSection } from "./InstallationSection.tsx";
import type { InstallationRead, PanelsSource, RuntimeInfo } from "./source.ts";

const NOW = Date.UTC(2026, 11, 22, 12);
const HOUR = 60 * 60_000;
const OLD = "0123456789ab";
const NEW = "ba9876543210";
const NAMES: Record<string, string> = { "photos-1": "Photos", "notes-2": "Notes" };

async function show(
  read: Partial<InstallationRead> | Error,
  runtime: Partial<RuntimeInfo> = {},
  setHistory: PanelsSource["setHistory"] = async () => {},
) {
  const onReload = vi.fn();
  const { panels } = demoRoomsSource({ latencyMs: 0, live: false });
  const plugins = await panels.plugins();
  const onBackups = vi.fn();
  const copies = { missing: null, last: null, problem: null, keySeen: false, machine: null };
  render(
    <InstallationSection
      source={{
        ...panels,
        setHistory,
        plugins: async () => ({
          ...plugins,
          runtime: {
            ...plugins.runtime,
            version: OLD,
            reconcileEnabled: true,
            cloudflareApiConfigured: true,
            daemonUpgradeEnabled: true,
            githubAppConfigured: true,
            ...runtime,
          },
        }),
      }}
      read={
        read instanceof Error
          ? { status: "failed", message: read.message, locked: false }
          : {
              status: "ready",
              data: {
                version: OLD,
                newest: OLD,
                ahead: false,
                backups: [],
                copies,
                history: { kept: HISTORY_KEPT, changes: 1240, bytes: 12_400_000 },
                github: [],
                oldPrograms: [],
                approvalsWait: null,
                passkeyLogin: null,
                passkeyOnly: false,
                sharesSinceMove: [],
                oldAddress: null,
                ...read,
              },
            }
      }
      now={NOW}
      cardName={(cardId) => NAMES[cardId] ?? cardId}
      onBackups={onBackups}
      onInspectPlugins={() => {}}
      onReload={onReload}
    />,
  );
  const section = within(await screen.findByRole("region", { name: "This installation" }));
  await section.findByRole("list");
  return { section, onBackups, onReload };
}

describe("This installation", () => {
  it("says each state by its effect, and keeps the variables in the details", async () => {
    const { section } = await show({ backups: [{ cardId: "photos-1", at: NOW - 9 * HOUR }] });
    for (const state of [
      /^Up to date/,
      /^Applies map changes to Cloudflare/,
      /^Machines update themselves/,
      /^Secrets are encrypted/,
      /^Last good backup: 9h ago/,
    ])
      expect(await section.findByRole("button", { name: state })).toBeTruthy();
    expect(section.queryByText(/[A-Z]+_[A-Z]+/)).toBeNull();
    await userEvent.click(section.getByRole("button", { name: /^Secrets are encrypted/ }));
    expect(section.getByText("KITSHN_STORES_KEY")).toBeTruthy();
  });

  it.each([
    [NOW - 3 * HOUR, "old.example.com works too. Last used 3h ago."],
    [null, "old.example.com works too. Nobody has used it since kitshn counts."],
  ])("says when somebody last used the old address: %s", async (usedAt, text) => {
    const { section } = await show({ oldAddress: { host: "old.example.com", usedAt } });
    expect(section.getByText(text)).toBeTruthy();
  });

  it("links to what changed when a newer version is out", async () => {
    const { section } = await show({ newest: NEW });
    await section.findByRole("button", { name: /^Not the newest version/ });
    expect(section.getByRole("link", { name: "What changed ↗" }).getAttribute("href")).toBe(
      "https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md",
    );
  });

  it("offers no older version to a newer build", async () => {
    const { section } = await show({ newest: NEW, ahead: true });
    expect(await section.findByRole("button", { name: /^Newer than the supported version/ })).toBeTruthy();
    expect(section.queryByRole("link")).toBeNull();
  });

  it.each([
    ["GitHub does not answer", { newest: null }, {}, /^Could not check for a newer version/],
    ["the read fails", new Error("HTTP 500"), {}, /^Could not check for a newer version/],
    ["the build has no published version", { newest: NEW }, { version: "dev" }, /^Your own build/],
  ])("never says up to date when %s", async (_, read, runtime, says) => {
    const { section } = await show(read, runtime);
    expect(await section.findByRole("button", { name: says })).toBeTruthy();
    expect(section.queryByText("Up to date")).toBeNull();
    expect(section.queryByRole("link")).toBeNull();
  });

  it("shows the app that waits longest for a backup, by name, with the way to the backups", async () => {
    const { section, onBackups } = await show({
      backups: [
        { cardId: "notes-2", at: NOW - HOUR },
        { cardId: "photos-1", at: NOW - 72 * HOUR },
      ],
    });
    expect(await section.findByRole("button", { name: /^Last good backup: 3d ago Photos/ })).toBeTruthy();
    await userEvent.click(section.getByRole("button", { name: "Backups →" }));
    expect(onBackups).toHaveBeenCalled();
  });

  it("does not hide an app without a good backup behind the good one of another", async () => {
    const { section } = await show({
      backups: [
        { cardId: "notes-2", at: null },
        { cardId: "photos-1", at: NOW - HOUR },
      ],
    });
    expect(await section.findByRole("button", { name: /^1 app without a backup Notes/ })).toBeTruthy();
    expect(section.queryByText(/Last good backup/)).toBeNull();
  });

  it("states that backups are off, and that a machine is away, without a warning", async () => {
    const { section } = await show(
      {},
      { backupConfigured: false, githubAppConfigured: false, connectedMachines: 1, totalMachines: 3 },
    );
    expect(section.getByRole("button", { name: /^Backups are off/ })).toBeTruthy();
    expect(
      section.getByRole("button", { name: /^Machines update themselves 1 of 3 connected/ }),
    ).toBeTruthy();
    expect(document.querySelector(".tone-warning, .tone-coral")).toBeNull();
    expect(section.queryByRole("button", { name: "Backups →" })).toBeNull();
  });

  it("changes how long History stays, and says first what a shorter time deletes", async () => {
    const set = vi.fn(async () => {});
    const { section, onReload } = await show({}, {}, set);
    const user = userEvent.setup();
    expect(await section.findByRole("button", { name: /^Keeps History for 90 days/ })).toBeTruthy();
    await user.click(section.getByRole("button", { name: "Change…" }));
    const days = section.getByLabelText("Days for changes and requests");
    const fill = async (text: string) => {
      await user.clear(days);
      await user.type(days, text);
    };
    expect(section.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
    await fill("365");
    expect(section.getByText(/A longer time brings nothing back that is gone/)).toBeTruthy();
    await user.click(section.getByRole("button", { name: "Save" }));
    expect(set).toHaveBeenLastCalledWith({ days: 365 });
    expect(onReload).toHaveBeenCalledTimes(1);
    await fill("6");
    expect(section.getByText(/^At least 7: the same call can come back for 7 days/)).toBeTruthy();
    expect(section.getByRole("button", { name: /^Save/ })).toHaveProperty("disabled", true);
    await fill("7");
    expect(section.getByText(/What is older goes for good/)).toBeTruthy();
    await user.click(section.getByRole("button", { name: "Save and delete what is older" }));
    expect(set).toHaveBeenLastCalledWith({ days: 7 });
  });

  it("says why kitshn refused another time, and keeps what somebody typed", async () => {
    const { section, onReload } = await show({}, {}, async () => {
      throw new Error("Dana has to approve this.");
    });
    const user = userEvent.setup();
    await user.click(await section.findByRole("button", { name: "Change…" }));
    const jobs = section.getByLabelText("Days for Jobs");
    await user.clear(jobs);
    await user.type(jobs, "60");
    await user.click(section.getByRole("button", { name: "Save" }));
    expect((await section.findByRole("status")).textContent).toBe("Dana has to approve this.");
    expect(jobs).toHaveProperty("value", "60");
    expect(onReload).not.toHaveBeenCalled();
  });
});
