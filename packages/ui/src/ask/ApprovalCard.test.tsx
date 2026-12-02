import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard.tsx";
import { makeAsk, NOW } from "./fixture.ts";
import type { AskView } from "./model.ts";

function renderCard(ask: AskView, props: Partial<ApprovalCardProps> = {}) {
  const onAnswer = vi.fn();
  render(
    <ApprovalCard
      ask={ask}
      position={0}
      total={1}
      now={NOW}
      busy={false}
      onAnswer={onAnswer}
      onRevoke={() => {}}
      onGo={() => {}}
      {...props}
    />,
  );
  return onAnswer;
}

const preview = () => screen.getByTestId("wire-preview").textContent;
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("ApprovalCard", () => {
  it("pre-selects the requested duration and upgrades Once to a Wire in the preview", () => {
    renderCard(makeAsk({ requested: "once" }));
    expect(screen.getByRole("button", { name: "Once" }).getAttribute("aria-pressed")).toBe("true");
    expect(preview()).toBe("Runs this call only. No Wire.");
    expect(screen.getByRole("button", { name: "Whole Room" })).toHaveProperty("disabled", true);

    press("1 hour");
    expect(preview()).toBe("claude-laptop gets compose.deploy on riffle for 1h");
    expect(screen.getByRole("button", { name: /^Approve · 1h/ })).toBeTruthy();
    press("Forever");
    expect(screen.getByRole("button", { name: /^Approve · ∞/ })).toBeTruthy();
  });

  it("switches the scope between this card and the whole Room, this op and the full level", () => {
    const onAnswer = renderCard(makeAsk({ requested: "1h" }));
    press("Whole Room");
    expect(preview()).toBe("claude-laptop gets compose.deploy on Room Home lab for 1h");
    press("Full level");
    expect(preview()).toBe("claude-laptop gets full use on Room Home lab for 1h");
    press("This card");
    expect(preview()).toBe("claude-laptop gets full use on riffle for 1h");

    fireEvent.click(screen.getByRole("button", { name: /^Approve/ }));
    expect(onAnswer).toHaveBeenCalledWith({
      askId: "ask-1",
      answer: "approve",
      duration: "1h",
      targetScope: "card",
      opScope: "level",
    });
  });

  it("shows the approved choice again on an approved Ask", () => {
    const choice = { duration: "24h", targetScope: "room", opScope: "level" } as const;
    renderCard(
      makeAsk({ state: { status: "approved", by: "you", byYou: true, choice, wire: { kind: "none" } } }),
    );
    const pressed = screen.getAllByRole("button").filter((b) => b.getAttribute("aria-pressed") === "true");
    expect(pressed.map((b) => b.textContent)).toEqual(["24h", "Whole Room", "Full level"]);
  });

  it("offers Next → beside an answered Ask when another one follows, and not on a pending Ask", () => {
    const onGo = vi.fn();
    const denied = makeAsk({ state: { status: "denied", by: "you", byYou: true } });
    const { unmount } = render(
      <ApprovalCard
        ask={denied}
        position={0}
        total={2}
        now={NOW}
        busy={false}
        onAnswer={() => {}}
        onRevoke={() => {}}
        onGo={onGo}
      />,
    );
    press("Next →");
    expect(onGo).toHaveBeenCalledWith(1);
    unmount();
    renderCard(makeAsk(), { total: 2 });
    expect(screen.queryByRole("button", { name: "Next →" })).toBeNull();
  });

  it("shows the passkey badge on Approve when the approval needs one", () => {
    renderCard(makeAsk({ needsPasskey: true }));
    expect(screen.getByRole("button", { name: /^Approve/ }).textContent).toContain("Passkey");
  });

  it("disables every control on an expired Ask", () => {
    renderCard(makeAsk({ expiresAt: NOW - 1 }));
    expect(screen.getByText("EXPIRED", { selector: ".tag" })).toBeTruthy();
    for (const name of [/^Approve/, "Deny", "1 hour"])
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
  });

  it("names the other approver on an Ask answered elsewhere and offers no revoke", () => {
    renderCard(makeAsk({ state: { status: "denied", by: "dana@example.com", byYou: false } }));
    expect(screen.getByText("DENIED", { selector: ".tag" })).toBeTruthy();
    expect(screen.getByText("Answered by dana@example.com")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Approve/ })).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: "Revoke now" })).toBeNull();
  });
});
