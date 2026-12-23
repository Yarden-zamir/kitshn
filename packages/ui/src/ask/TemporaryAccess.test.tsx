import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Refusal } from "./identity.ts";
import { TemporaryAccess } from "./TemporaryAccess.tsx";

const account = { origin: "https://home.example", installation: "home", member: "alex" };
const expiresAt = Date.now() + 600000;
const list = {
  revision: "r1",
  writable: true,
  grants: [
    { id: "active", label: "Current", expiresAt },
    { id: "ended", label: "Expired", expiresAt: 1 },
  ],
  suggestions: [{ id: "offer", label: "New", count: 2, expiresAt }],
};
const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
afterEach(() => localStorage.clear());
function fixture() {
  const state = { commits: 0, ready: false, lost: false, binding: "one" };
  const send = vi.fn(async (input: object) => {
    expect(input).toMatchObject({ viewer: account.member, installation: account.installation });
    const { action } = input as { action: string };
    if (action === "list") return list;
    if (action === "review") return { binding: state.binding, effects: ["Server review"] };
    if (action === "commit") {
      state.commits++;
      if (state.lost) throw Error("offline");
      return { state: "pending" };
    }
    if (action === "status")
      return state.lost || state.commits === 2
        ? { state: "committed" }
        : { state: "pending", ready: state.ready };
    throw Error("unexpected action");
  });
  const mount = () => render(<TemporaryAccess account={account} send={send} changed={() => {}} />);
  return { mount, send, state };
}
it("stores the threshold by account and never grants on review, cancel or refresh", async () => {
  const { mount, state, send } = fixture();
  const first = mount();
  await click("Temporary access");
  await screen.findByText("Current");
  expect(screen.queryByText("Expired")).toBeNull();
  expect(screen.queryByText("New")).toBeNull();
  await click("2");
  await click("Review temporary grant");
  await screen.findByText("Server review");
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: "review", id: "offer", revision: "r1", endsAt: expiresAt }),
  );
  await click("Cancel");
  first.unmount();
  mount();
  await click("Temporary access");
  await screen.findByText("New");
  await click("Off");
  expect(screen.queryByText("New")).toBeNull();
  expect(state.commits).toBe(0);
});
it("checks a lost revocation receipt without replay", async () => {
  const { mount, state, send } = fixture();
  state.lost = true;
  mount();
  await click("Temporary access");
  await click("Review revocation");
  await click("Revoke Wire");
  await screen.findByText(/Map change saved/);
  expect(state.commits).toBe(1);
  const payload = send.mock.calls.find(([v]) => "action" in v && v.action === "commit")![0];
  expect(payload).toMatchObject({ id: "active", revision: "r1", endsAt: null, binding: "one" });
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ action: "status", requestId: Reflect.get(payload, "requestId") }),
  );
});
it("recovers after restart, rejects changed effects and needs explicit retry", async () => {
  const { mount, state, send } = fixture();
  const first = mount();
  await click("Temporary access");
  await click("Review revocation");
  await click("Revoke Wire");
  await waitFor(() =>
    expect(send.mock.calls.some(([v]) => "action" in v && v.action === "commit")).toBe(true),
  );
  first.unmount();
  state.ready = true;
  state.binding = "two";
  mount();
  await click("Temporary access");
  await screen.findByText(/Could not confirm/);
  expect(screen.queryByText("Revoke Wire")).toBeNull();
  state.binding = "one";
  await click("Check result");
  await screen.findByText("Server review");
  expect(state.commits).toBe(1);
  await click("Revoke Wire");
  await screen.findByText(/Map change saved/);
  const calls = send.mock.calls.filter(([v]) => "action" in v && v.action === "commit");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
});
it.each([
  ["web", new Refusal("Somebody changed access while you edited this. Review it again.")],
  ["Desktop", "Somebody changed access while you edited this. Review it again."],
])("shows why kitshn refused a change, after the receipt is checked (%s)", async (_, refused) => {
  const send = vi.fn(async (input: object) => {
    const { action } = input as { action: string };
    if (action === "list") return list;
    if (action === "review") return { binding: "one", effects: ["Server review"] };
    if (action === "commit") throw refused;
    return { state: "stale" };
  });
  render(<TemporaryAccess account={account} send={send} changed={() => {}} />);
  await click("Temporary access");
  await click("Review revocation");
  await click("Revoke Wire");
  await screen.findByText(/Somebody changed access/);
  await screen.findByRole("button", { name: "Review revocation" });
  expect(screen.getByText(/Somebody changed access/)).toBeTruthy();
  expect(localStorage.length).toBe(0);
});
