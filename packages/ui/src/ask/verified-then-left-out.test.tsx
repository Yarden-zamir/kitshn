import type { RequestView } from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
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
