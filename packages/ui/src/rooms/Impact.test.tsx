import { buildGraph, type CardId, type MemberId, type RoomId } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ActionGate } from "./ActionGate.tsx";
import { demoGraph } from "./demo.ts";
import { AccessRow, RequiresRow } from "./Impact.tsx";
import { moveDiff, moveGate } from "./impact.ts";
import { MoveTo } from "./MoveTo.tsx";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph = () => buildGraph(demoGraph(NOW));
const you = "you" as MemberId;
/** The text of the tooltip that `element` points at, which stays in the DOM while hidden. */
const tipOf = (element: HTMLElement) =>
  document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent;

describe("MoveTo", () => {
  it("tags each Room with its gate and lists the access diff under it", async () => {
    const g = graph();
    const minecraft = g.cards.get("minecraft" as CardId)!;
    const onMove = vi.fn();
    render(<MoveTo graph={g} cards={[minecraft]} viewer={you} now={NOW} onMove={onMove} />);
    const group = screen.getByRole("group", { name: "Move to" });
    const row = (name: string) =>
      within(group).getByRole("button", { name }).closest(".move-to-row") as HTMLElement;

    const machines = within(row("Machines")).getByLabelText(/^Passkey: /);
    expect(tipOf(machines)).toBe("Requires passkey via you → control Wire on kitshn.");
    // Moving minecraft out needs control on it: an Ask of dana through the Games Wire.
    expect(tipOf(within(row("Sites")).getByLabelText(/^Approval: /))).toBe(
      "Asks dana via you → control Wire on Games.",
    );
    expect(within(row("Games")).queryByLabelText(/^(Passkey|Approval|Blocked): /)).toBeNull();
    // The top Room holds no cards, so it is no place to move to.
    expect(within(group).queryByRole("button", { name: "kitshn" })).toBeNull();
    expect(within(group).getByRole("button", { name: "Games" }).getAttribute("aria-pressed")).toBe("true");

    const keeps = within(row("Machines")).getByText("Keeps 1 direct Wire");
    expect(tipOf(keeps)).toContain("• sam → control Wire on minecraft · ends in 45m");
    expect(tipOf(within(row("Machines")).getByText("- family use"))).toBe(
      "family goes from use to no access after the move.",
    );

    await userEvent.click(within(group).getByRole("button", { name: "Machines" }));
    expect(onMove).toHaveBeenCalledWith("machines");
  });

  it("disables a Room that the rule blocks for the viewer", () => {
    const g = graph();
    const jellyfin = g.cards.get("jellyfin" as CardId)!;
    render(<MoveTo graph={g} cards={[jellyfin]} viewer={"dana" as MemberId} now={NOW} onMove={vi.fn()} />);
    const sites = screen.getByRole("button", { name: "Sites" }) as HTMLButtonElement;
    expect(sites.disabled).toBe(true);
    expect(screen.getAllByLabelText("Blocked: Needs control on Sites.").length).toBeGreaterThan(0);
  });
});

describe("RequiresRow", () => {
  it("names the passkey Wire and the Room it sits on", () => {
    const g = graph();
    const riffle = g.cards.get("riffle" as CardId)!;
    const { container } = render(
      <RequiresRow graph={g} gate={moveGate(g, you, [riffle], "machines" as RoomId, NOW)} />,
    );
    expect(container.querySelector(".impact-why")?.textContent).toBe("via you → control Wire on Machines");
    expect(container.querySelector(".gate-tag.gate-passkey")?.textContent).toBe("🔑Passkey");
  });

  it("names the approver of an Ask", () => {
    const g = graph();
    const riffle = g.cards.get("riffle" as CardId)!;
    const { container } = render(
      <RequiresRow graph={g} gate={moveGate(g, you, [riffle], "games" as RoomId, NOW)} />,
    );
    expect(container.querySelector(".impact-why")?.textContent).toBe(
      "asks dana via you → control Wire on Games",
    );
  });

  it("shows nothing for an allowed action, and AccessRow nothing for no change", () => {
    const g = graph();
    const riffle = g.cards.get("riffle" as CardId)!;
    const { container } = render(
      <>
        <RequiresRow graph={g} gate={moveGate(g, you, [riffle], "sites" as RoomId, NOW)} />
        <AccessRow graph={g} diff={moveDiff(g, [riffle], "home-lab" as RoomId, NOW)} now={NOW} />
      </>,
    );
    expect(container.textContent).toBe("");
  });
});

describe("ActionGate", () => {
  it("runs a passkey action with passkey: true, and explains the gate", async () => {
    const onRun = vi.fn();
    render(
      <ActionGate
        gate={{ kind: "passkey", reason: "Requires passkey via Owner → control Wire on Owner." }}
        onRun={onRun}
      >
        Open live logs
      </ActionGate>,
    );
    const button = screen.getByRole("button", { name: "Open live logs Passkey" });
    expect(tipOf(button)).toBe("🔑 Requires passkey via Owner → control Wire on Owner.");
    await userEvent.click(button);
    expect(onRun).toHaveBeenCalledWith(true);
  });

  it("disables a blocked action and keeps its reason reachable by keyboard", () => {
    render(
      <ActionGate gate={{ kind: "deny", reason: "Needs use on riffle." }} onRun={vi.fn()}>
        Logs
      </ActionGate>,
    );
    const button = screen.getByRole("button", { name: "Logs Blocked" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    const wrapper = button.parentElement as HTMLElement;
    expect(wrapper.tabIndex).toBe(0);
    expect(tipOf(wrapper)).toBe("⛔ Blocked: Needs use on riffle.");
  });
});
