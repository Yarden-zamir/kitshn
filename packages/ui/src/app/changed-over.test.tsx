import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { ChangedOver, SEEN_KEY } from "./ChangedOver.tsx";

afterEach(() => {
  cleanup();
  localStorage.removeItem(SEEN_KEY);
});
const line = () => screen.queryByText(/^kitshn has changed over/);
const visit = (at: number) => {
  cleanup();
  render(<ChangedOver at={at} />);
};

it("stays until somebody closes it, and is gone for this change then", async () => {
  visit(1);
  // A reload is no answer.
  visit(1);
  expect(line()).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(line()).toBeNull();
  visit(1);
  expect(line()).toBeNull();
  visit(2);
  expect(line()).toBeTruthy();
});
