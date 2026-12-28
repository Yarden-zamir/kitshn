import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { ChangedOver, SEEN_KEY } from "./ChangedOver.tsx";

afterEach(() => {
  cleanup();
  localStorage.removeItem(SEEN_KEY);
});
const line = () => screen.queryByText(/^kitshn has changed over/);
const visit = (on: boolean) => {
  cleanup();
  render(<ChangedOver on={on} />);
};

it("says it once to somebody who knew the old approvals, until they close it", async () => {
  visit(false);
  expect(line()).toBeNull();
  visit(true);
  expect(line()).toBeTruthy();
  // A reload is no answer.
  visit(true);
  expect(line()).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(line()).toBeNull();
  visit(true);
  expect(line()).toBeNull();
});
it("says nothing to somebody who comes for the first time", () => {
  visit(true);
  expect(line()).toBeNull();
  visit(true);
  expect(line()).toBeNull();
});
