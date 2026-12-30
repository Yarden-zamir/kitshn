import type { RequestView } from "@kitshn/core/client";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { NotSent } from "./identity.ts";
import { RequestInbox, type RequestSource } from "./RequestInbox.tsx";

it("names no button that is gone, when another approver left out the shares meanwhile", async () => {
  const row = { kind: "approval" as const, validUntil: null };
  const view = (kim: object) =>
    ({
      id: "r1",
      installation: "home",
      caller: "bot",
      originDevice: null,
      op: "deploy.ensure_card",
      target: "card:web",
      text: "Create",
      effects: [],
      expiresAt: Date.now() + 600_000,
      state: "pending",
      decision: { headline: 'Create site "web"', lines: [], undo: "call", access: "forever" },
      rows: [
        { ...row, id: "me", label: "You", answered: false, actions: ["approve", "deny"], nonce: "n" },
        { ...row, id: "kim", label: "Kim", answered: false, actions: [], nonce: null, ...kim },
      ],
    }) as unknown as RequestView;
  let now = view({});
  const who = {
    origin: "https://home.example",
    installation: "home",
    member: "sam",
    email: "sam@example.org",
  };
  const source = {
    ...who,
    load: vi.fn(async () => ({ ...who, requests: [now] })),
    subscribe: () => () => {},
    respond: vi.fn(async () => {
      // The passkey takes a while, and Kim answers first.
      now = view({ answered: true, without: "shares" });
      throw new Error("The request changed");
    }),
    verify: vi.fn(),
    disown: vi.fn(),
    takeBack: vi.fn(),
    reconnect: vi.fn(),
  } as unknown as RequestSource;
  render(<RequestInbox source={source} opened="r1" />);
  const button = await screen.findByRole<HTMLButtonElement>("button", {
    name: "Approve",
  });
  await waitFor(() => expect(button.disabled).toBe(false), { timeout: 3000 });
  fireEvent.click(button);
  // The answer did not go out, and the page shows what there is to answer now.
  expect(await screen.findByText(/^Response unconfirmed/)).toBeTruthy();
  const again = await screen.findByRole("button", { name: "Look again" });
  await waitFor(() => expect(again.matches(":disabled, :disabled *")).toBe(false));
  await userEvent.click(again);
  expect(await screen.findByRole("button", { name: "Approve once" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
});

/** One request in a list, and how kitshn takes the answer. */
function listed(respond: () => Promise<void>) {
  const request = {
    id: "r1",
    installation: "home",
    caller: "bot",
    originDevice: null,
    op: "release.deploy",
    target: "card:web",
    text: "Deploy web",
    effects: [],
    expiresAt: Date.now() + 600_000,
    state: "pending",
    decision: { headline: "Deploy web", lines: [], undo: "call", access: "forever" },
    rows: [
      {
        id: "me",
        kind: "approval",
        label: "You",
        answered: false,
        validUntil: null,
        actions: ["approve", "deny"],
        nonce: "n",
      },
    ],
  } as unknown as RequestView;
  const account = {
    origin: "https://home.example",
    installation: "home",
    member: "sam",
    email: "sam@example.org",
  };
  let message = () => {};
  const load = vi.fn(async () => ({ ...account, requests: [request] }));
  const source = {
    ...account,
    load,
    subscribe: (heard: () => void) => {
      message = heard;
      return () => {};
    },
    respond: vi.fn(respond),
    verify: vi.fn(),
    disown: vi.fn(),
    reconnect: vi.fn(),
    takeBack: vi.fn(),
  } as unknown as RequestSource;
  render(<RequestInbox source={source} only="request" opened={request.id} standing={request} />);
  const button = (name: string) =>
    screen.getByRole<HTMLButtonElement>("button", { name: new RegExp("^" + name) });
  const press = async (name: string) => {
    await waitFor(() => expect(button(name).disabled).toBe(false), { timeout: 3000 });
    button(name).focus();
    fireEvent.click(button(name));
  };
  return { source, load, press, button, request, account, message: () => message() };
}

it.each([
  ["Approve", new NotSent(), /^Nothing was sent/],
  ["Deny", new Error("500"), /^Response unconfirmed/],
])(
  "gives the buttons back in a list when %s did not go out, and says so once",
  async (name, error, words) => {
    const { source, press, button } = listed(async () => {
      throw error;
    });
    await press(name);
    await waitFor(() => expect(source.respond).toHaveBeenCalledOnce());
    expect(await screen.findAllByText(words)).toHaveLength(1);
    await waitFor(() => expect(button(name).disabled).toBe(false), { timeout: 3000 });
    // The pressed button was gone for a moment, and Escape still has to close the Inbox.
    expect(document.activeElement).not.toBe(document.body);
  },
);

it.each(["denied", "cancelled", "expired", "stale", "consumed", "gone"])(
  "reads once how a request in a list ended (%s), and keeps that",
  async (state) => {
    const { load, press, message, request, account } = listed(async () => {});
    await press("Deny");
    const row = { ...request.rows[0]!, answered: true, actions: [], nonce: null };
    const ended = { ...request, state, rows: [row] } as RequestView;
    load.mockResolvedValue({ ...account, requests: state === "gone" ? [] : [ended] });
    message();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Deny" })).toBeNull());
    await act(() => new Promise((done) => setTimeout(done, 20)));
    const text = document.body.textContent;
    load.mockClear();
    load.mockRejectedValue(new Error("offline"));
    // Neither another message nor a line that is gone takes away what it says.
    await act(async () => {
      message();
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("offline"));
    });
    expect(load).not.toHaveBeenCalled();
    expect(document.body.textContent).toBe(text);
  },
);

it("loses no press when kitshn sends a message at that moment", async () => {
  const { source, load, press, message } = listed(async () => {});
  await screen.findByRole("button", { name: /^Approve/ });
  await press("Deny");
  message();
  await waitFor(() => expect(source.respond).toHaveBeenCalledOnce());
  expect(screen.queryByText(/^Nothing was sent/)).toBeNull();
  // One for the page, one for the message and one after the answer. None goes before the press.
  await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
});

it("says how a command in a list ended, also when it still ran at the answer", async () => {
  const { load, press, message, request, account } = listed(async () => {});
  await press("Deny");
  const row = { ...request.rows[0]!, answered: true, actions: [], nonce: null };
  const at = (ran: string) => ({
    ...account,
    requests: [{ ...request, state: "consumed", ran, rows: [row] } as RequestView],
  });
  load.mockResolvedValue(at("runs"));
  message();
  expect(await screen.findByText(/It runs now/)).toBeTruthy();
  load.mockResolvedValue(at("badly"));
  message();
  expect(await screen.findByText(/ended with an error/)).toBeTruthy();
});
