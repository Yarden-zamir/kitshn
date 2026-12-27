import type { ConnectedApp, ConnectedApps as Apps, MemberId } from "@kitshn/core/client";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectedApps } from "./ConnectedApps.tsx";

afterEach(cleanup);

const app: ConnectedApp = {
  memberId: "one" as MemberId,
  name: "Orbit",
  host: "orbit.example",
  connectedBy: "Dana",
  cards: 1,
  rooms: 0,
  since: 1,
  endsAt: 2,
  lastUsedAt: null,
  ended: null,
};
const address = "https://kitshn.example/oauth/mcp";
function open(first: Apps) {
  const server = { now: first };
  const source = {
    list: vi.fn(async () => server.now),
    disconnect: vi.fn(async (memberId: MemberId) => {
      server.now = { ...server.now, apps: server.now.apps.filter((each) => each.memberId !== memberId) };
    }),
    set: vi.fn(async (enabled: boolean) => {
      server.now = { ...server.now, enabled, address: enabled ? address : null };
    }),
  };
  return { source, ...render(<ConnectedApps source={source} />) };
}
const press = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));

it("asks before it disconnects one app, and only that one goes", async () => {
  const two = { ...app, memberId: "two" as MemberId, name: "Relay", ended: "Its time is over." };
  const { source } = open({ enabled: true, canSwitch: false, address, waits: null, apps: [app, two] });
  await press("Disconnect Orbit");
  expect(source.disconnect).not.toHaveBeenCalled();
  await press("Yes, disconnect");
  await waitFor(() => expect(screen.queryByRole("listitem", { name: "Orbit" })).toBeNull());
  expect(source.disconnect).toHaveBeenCalledExactlyOnceWith("one");
  const row = within(screen.getByRole("listitem", { name: "Relay" }));
  expect(row.getByText("Signed out")).toBeTruthy();
  expect(row.getByRole("button", { name: "Remove Relay" })).toBeTruthy();
  expect(row.getByText(/orbit\.example · by Dana · 1 card$/)).toBeTruthy();
  expect(row.getByText("Its time is over.")).toBeTruthy();
  // Only an owner has the switch.
  expect(screen.queryByRole("button", { name: /Turn/ })).toBeNull();
});

it("says what ends before an owner turns it off, and turns it on again with one press", async () => {
  const { source } = open({ enabled: true, canSwitch: true, address, waits: null, apps: [app] });
  await press("Turn off…");
  expect(screen.getByText(/Every app stops now/)).toBeTruthy();
  expect(source.set).not.toHaveBeenCalled();
  await press("Yes, turn off");
  expect(await screen.findByText("Off. No app can connect.")).toBeTruthy();
  expect(screen.queryByText(address)).toBeNull();
  await press("Turn on");
  expect(await screen.findByText(address)).toBeTruthy();
  expect(source.set.mock.calls).toEqual([[false], [true]]);
});

it("keeps the app and says why when kitshn refuses", async () => {
  const { source } = open({ enabled: true, canSwitch: false, address, waits: null, apps: [app] });
  source.disconnect.mockRejectedValueOnce(new Error("Confirm your passkey."));
  await press("Disconnect Orbit");
  await press("Yes, disconnect");
  expect((await screen.findByRole("alert")).textContent).toBe("Confirm your passkey.");
  expect(screen.getByRole("listitem", { name: "Orbit" })).toBeTruthy();
});

it("names this computer, and opens the Member in Who only where the viewer sees it", async () => {
  const other = { ...app, memberId: "two" as MemberId, name: "Relay" };
  const opened = vi.fn();
  const source = {
    list: async () => ({
      enabled: true,
      canSwitch: false,
      address,
      waits: null,
      apps: [{ ...app, host: null, cards: 0, rooms: 1 }, other],
    }),
    disconnect: vi.fn(),
    set: vi.fn(),
  };
  render(<ConnectedApps source={source} openMember={(id) => (id === "one" ? () => opened(id) : null)} />);
  expect(await screen.findByText(/^\s*This computer · by Dana · 1 Room · until/)).toBeTruthy();
  await press("See in Who what it may do");
  expect(opened).toHaveBeenCalledExactlyOnceWith("one");
  expect(screen.getAllByRole("button", { name: "See in Who what it may do" })).toHaveLength(1);
});

it("says to an owner why no app can connect, in place of the address", async () => {
  open({
    enabled: true,
    canSwitch: true,
    address: null,
    waits: "Another application covers it.",
    apps: [],
  });
  expect((await screen.findByRole("status")).textContent).toBe("Another application covers it.");
});

it.each([true, false])(
  "shows nothing to a person with no app while none can connect (on: %s)",
  async (enabled) => {
    const { container, source } = open({
      enabled,
      canSwitch: false,
      address: null,
      waits: null,
      apps: [],
    });
    await waitFor(() => expect(source.list).toHaveBeenCalled());
    await waitFor(() => expect(container.innerHTML).toBe(""));
  },
);
