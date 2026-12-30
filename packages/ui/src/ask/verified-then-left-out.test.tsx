import type { RequestView } from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { NotSent, RequestInbox, type RequestSource } from "./RequestInbox.tsx";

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
  return { source, load, press, button, message: () => message() };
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

it("loses no press when kitshn sends a message at that moment", async () => {
  const { source, load, press, message } = listed(async () => {});
  await screen.findByRole("button", { name: /^Approve/ });
  await press("Deny");
  // The read of the press is on its way, and the message starts another one.
  message();
  await waitFor(() => expect(source.respond).toHaveBeenCalledOnce());
  expect(screen.queryByText(/^Nothing was sent/)).toBeNull();
  // One for the page, one for the press, one for the message, and the press once more.
  expect(load.mock.calls.length).toBeGreaterThanOrEqual(4);
});
