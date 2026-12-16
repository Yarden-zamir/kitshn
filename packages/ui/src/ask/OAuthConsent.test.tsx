import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import OAuthConsent, { type OAuthConsentProps } from "./OAuthConsent.tsx";

const durations = ["1h", "1d", "7d"] as const;
const desk = { durations, cardId: "desk", name: "Desk", roomName: "Studio" };
const files = { durations, cardId: "files", name: "Desk", roomName: "Private" };
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const share = () => button("Share selected Cards");
const checkbox = (name: RegExp) => screen.getByRole<HTMLInputElement>("checkbox", { name });

function mount(overrides: Partial<OAuthConsentProps> = {}) {
  const props = {
    requestId: "first",
    clientName: "Orbit",
    returnOrigin: "https://orbit.example",
    allowsRefresh: true,
    cards: [desk, files],
    busy: false,
    onApprove: vi.fn(),
    onDeny: vi.fn(),
    ...overrides,
  };
  const page = render(<OAuthConsent {...props} />);
  return {
    ...props,
    change: (next: Partial<OAuthConsentProps>) => page.rerender(<OAuthConsent {...props} {...next} />),
  };
}

it("separates the unverified label from the return origin and explains the limits", () => {
  const { change } = mount();
  expect(screen.getByText("Orbit").parentElement?.textContent).toContain("Unverified app name");
  expect(screen.getByText("https://orbit.example").parentElement?.textContent).toContain("Return to");
  screen.getByText(/only the ID, name and placement/);
  screen.getByText(/renew access only within this period/);
  screen.getByText(/Disconnect the app in kitshn/);
  change({ allowsRefresh: false });
  screen.getByText(/cannot renew access/);
});

it("requires an explicit choice and submits only selected IDs with the chosen duration", () => {
  const { onApprove } = mount();
  expect(share().disabled).toBe(true);
  expect(button("1 hour").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(checkbox(/Studio/));
  fireEvent.click(share());
  expect(onApprove).toHaveBeenCalledWith({ cardIds: ["desk"], duration: "1h" });
  fireEvent.click(checkbox(/Private/));
  fireEvent.click(checkbox(/Studio/));
  fireEvent.click(button("7 days"));
  fireEvent.click(share());
  expect(onApprove).toHaveBeenLastCalledWith({ cardIds: ["files"], duration: "7d" });
});

it("resets both choices for a new request from the same app", () => {
  const { change } = mount();
  fireEvent.click(checkbox(/Studio/));
  fireEvent.click(button("1 day"));
  change({ requestId: "second" });
  expect(checkbox(/Studio/).checked).toBe(false);
  expect(share().disabled).toBe(true);
  expect(button("1 hour").getAttribute("aria-pressed")).toBe("true");
});

it("forgets removed and unavailable Cards even if they return", () => {
  const { change, onApprove } = mount();
  fireEvent.click(checkbox(/Studio/));
  fireEvent.click(checkbox(/Private/));
  change({ cards: [desk, { ...files, durations: [], unavailableReason: "Access withdrawn" }] });
  expect(checkbox(/Access withdrawn/).disabled).toBe(true);
  expect(checkbox(/Private/).checked).toBe(false);
  fireEvent.click(share());
  expect(onApprove).toHaveBeenCalledWith({ cardIds: ["desk"], duration: "1h" });
  change({ cards: [] });
  screen.getByText(/No Cards/);
  change({});
  expect(share().disabled).toBe(true);
});

it("refuses ambiguous or empty IDs without blocking denial", () => {
  const { onDeny, onApprove } = mount({ cards: [desk, desk, { ...files, cardId: "" }] });
  expect(checkbox(/Duplicate Card ID/).disabled).toBe(true);
  expect(share().disabled).toBe(true);
  fireEvent.click(button("Deny"));
  expect(onDeny).toHaveBeenCalledOnce();
  expect(onApprove).not.toHaveBeenCalled();
});

it("locks decisions while pending and keeps the choice after an error", () => {
  const { change, onApprove, onDeny } = mount();
  fireEvent.click(checkbox(/Studio/));
  change({ busy: true });
  screen.getByRole("status");
  expect(checkbox(/Studio/).disabled).toBe(true);
  expect(button("1 day").disabled).toBe(true);
  expect(share().disabled).toBe(true);
  expect(button("Deny").disabled).toBe(true);
  change({ error: "Request interrupted" });
  expect(screen.getByRole("alert").textContent).toBe("Request interrupted");
  expect(share().disabled).toBe(false);
  expect(onApprove).not.toHaveBeenCalled();
  expect(onDeny).not.toHaveBeenCalled();
});

it("caps sharing at 100 and lets the user swap a Card", () => {
  const cards = Array.from({ length: 101 }, (_, i) => ({ ...desk, cardId: String(i) }));
  const { onApprove } = mount({ cards });
  const boxes = screen.getAllByRole<HTMLInputElement>("checkbox");
  for (const box of boxes.slice(0, 100)) fireEvent.click(box);
  expect(boxes[100]!.disabled).toBe(true);
  fireEvent.click(boxes[0]!);
  expect(boxes[100]!.disabled).toBe(false);
  fireEvent.click(boxes[100]!);
  fireEvent.click(share());
  expect(onApprove).toHaveBeenCalledWith({
    cardIds: cards.slice(1).map((card) => card.cardId),
    duration: "1h",
  });
});

it("requires a new duration when a shorter grant joins the selection", () => {
  const { onApprove } = mount({ cards: [desk, { ...files, durations: ["1h"] }] });
  fireEvent.click(checkbox(/Studio/));
  fireEvent.click(button("7 days"));
  fireEvent.click(checkbox(/Private/));
  expect(screen.queryByRole("button", { name: "7 days" })).toBeNull();
  expect(share().disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("shorter");
  fireEvent.click(button("1 hour"));
  fireEvent.click(share());
  expect(onApprove).toHaveBeenCalledWith({ cardIds: ["desk", "files"], duration: "1h" });
  fireEvent.click(checkbox(/Private/));
  expect(button("7 days").getAttribute("aria-pressed")).toBe("false");
});
it("blocks approval when a selected Card can no longer be shared for that long", () => {
  const { change } = mount();
  fireEvent.click(checkbox(/Studio/));
  fireEvent.click(button("1 day"));
  change({ cards: [{ ...desk, durations: ["1h"] }] });
  expect(share().disabled).toBe(true);
  change({ cards: [{ ...desk, durations: [] }] });
  expect(checkbox(/Studio/).checked).toBe(false);
  expect(checkbox(/Studio/).disabled).toBe(true);
});

it("identifies time limits on each row and hides an empty duration group", () => {
  mount({
    cards: [
      { ...desk, durations: ["1h"] },
      { ...files, durations: ["1d"] },
    ],
  });
  expect(checkbox(/Studio.*1 hour/)).toBeTruthy();
  fireEvent.click(checkbox(/Studio/));
  fireEvent.click(checkbox(/Private/));
  expect(screen.queryByRole("group", { name: "Access duration" })).toBeNull();
  expect(share().disabled).toBe(true);
  expect(button("Deny").disabled).toBe(false);
});
