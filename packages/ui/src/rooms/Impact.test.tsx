import { buildGraph, type CardId, type MemberId, type RoomId } from "@kitshn/core/client";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ActionGate } from "./ActionGate.tsx";
import { demoGraph } from "./demo.ts";
import { RequiresRow } from "./Impact.tsx";
import { moveDiff, moveGate } from "./impact.ts";
import { MatrixDiff } from "./MatrixDiff.tsx";
import { MoveTo } from "./MoveTo.tsx";
import { PendingMoveDiff } from "./PendingMoves.tsx";
import type { PendingMove } from "./pending-moves.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph = () => buildGraph(demoGraph(NOW));
const you = "you" as MemberId;
/** The text of the tooltip that `element` points at, which stays in the DOM while hidden. */
const tipOf = (element: HTMLElement) =>
  document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent;

describe("MoveTo", () => {
  it("shows one pill per Room with its gate, previews a move on hover and moves on click", async () => {
    const g = graph();
    const minecraft = g.cards.get("minecraft" as CardId)!;
    const onMove = vi.fn();
    render(<MoveTo graph={g} cards={[minecraft]} viewer={you} now={NOW} onMove={onMove} />);
    const group = screen.getByRole("group", { name: "Move to" });
    const pill = (name: RegExp) => within(group).getByRole("button", { name });

    within(pill(/^Machines/)).getByLabelText("Passkey: Requires passkey via you → control Wire on kitshn.");
    // Moving minecraft out needs control on it: an Ask of dana through the Games Wire.
    within(pill(/^Sites Approval/)).getByLabelText("Approval: Asks dana via you → control Wire on Games.");
    // The top Room holds no cards, so it is no place to move to.
    expect(within(group).queryByRole("button", { name: /^kitshn/ })).toBeNull();
    expect(pill(/^Games$/).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("group", { name: "Access after the change" })).toBeNull();

    await userEvent.hover(pill(/^Machines/));
    const diff = screen.getByRole("group", { name: "Access after the change" });
    expect(within(diff).getByText("family").closest(".chip")?.className).toContain("diff-lose");
    expect(within(diff).getByText("t3 on studio").closest(".chip")?.className).toContain("diff-gain");
    // The Wire on the card moves with it.
    expect(within(diff).getByText("sam").closest(".chip")?.className).not.toContain("diff-");
    expect(onMove).not.toHaveBeenCalled();

    await userEvent.click(pill(/^Machines/));
    expect(onMove).toHaveBeenCalledWith("machines");
  });

  it("previews on the first tap and moves on the second", () => {
    const g = graph();
    const riffle = g.cards.get("riffle" as CardId)!;
    const onMove = vi.fn();
    render(<MoveTo graph={g} cards={[riffle]} viewer={you} now={NOW} onMove={onMove} />);
    const sites = screen.getByRole("button", { name: "Sites" });
    // The press tells that a finger made the click: on iOS Safari the click itself has no pointer type.
    const tap = () => {
      fireEvent.pointerDown(sites, { pointerType: "touch" });
      fireEvent.click(sites);
    };
    tap();
    expect(onMove).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("No gate");
    tap();
    expect(onMove).toHaveBeenCalledWith("sites");
  });

  it("names the gate that a move takes away in the diff of a pending move, and shows no diff of a partial map", () => {
    const g = graph();
    const minecraft = g.cards.get("minecraft" as CardId)!;
    const move = {
      subject: { kind: "card", card: minecraft },
      from: g.rooms.get("games" as RoomId)!,
      to: g.rooms.get("home-lab" as RoomId)!,
    } as PendingMove;
    const { rerender } = render(<PendingMoveDiff graph={g} complete move={move} now={NOW} />);
    const chip = within(screen.getByRole("group", { name: "Access after the change" }))
      .getByText("you")
      .closest(".chip");
    expect(chip?.className).toContain("diff-wider");
    expect(chip?.textContent).toContain("no longer asks dana");

    rerender(<PendingMoveDiff graph={g} complete={false} move={move} now={NOW} />);
    expect(screen.queryByRole("group", { name: "Access after the change" })).toBeNull();
    expect(screen.getByRole("note").textContent).toContain("You see a part of the map");
  });

  it("previews a Room that the rule blocks for the viewer, and does not move there", async () => {
    const g = graph();
    const jellyfin = g.cards.get("jellyfin" as CardId)!;
    const onMove = vi.fn();
    render(<MoveTo graph={g} cards={[jellyfin]} viewer={"dana" as MemberId} now={NOW} onMove={onMove} />);
    const sites = screen.getByRole("button", { name: /^Sites (Blocked|Paused)/ });
    expect(sites.getAttribute("aria-disabled")).toBe("true");
    within(sites).getByLabelText("Blocked: Needs control on Sites.");
    await userEvent.click(sites);
    expect(onMove).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Needs control on Sites.");
  });

  it("marks a move that Pause refuses", () => {
    const g = graph();
    const riffle = g.cards.get("riffle" as CardId)!;
    render(<MoveTo graph={g} cards={[riffle]} viewer={you} now={NOW} pauseMode="pause" onMove={vi.fn()} />);
    within(screen.getByRole("button", { name: /^Sites (Blocked|Paused)/ })).getByLabelText(
      "Paused: kitshn is paused.",
    );
    expect(screen.getByRole("button", { name: "Private" }).getAttribute("aria-disabled")).toBeNull();
  });
});

describe("MatrixDiff", () => {
  it("merges several cards with N of M counts, and hides empty tiers in the small form", () => {
    const g = graph();
    const cards = ["riffle", "secrets", "docs"].map((id) => g.cards.get(id as CardId)!);
    const diff = moveDiff(g, cards, "machines" as RoomId, NOW);
    const { container, rerender } = render(<MatrixDiff graph={g} diff={diff} now={NOW} mini />);
    expect(screen.getByText("family").closest(".chip")?.textContent).toContain("2 of 3");
    // The small form leaves out the Wires of the top Room: no move changes them.
    expect(screen.queryByText("ops bot")).toBeNull();
    const riffle = moveDiff(g, [cards[0]!], "machines" as RoomId, NOW);
    rerender(<MatrixDiff graph={g} diff={riffle} now={NOW} mini />);
    expect(container.querySelector(".tier-view")).toBeNull();
    rerender(<MatrixDiff graph={g} diff={riffle} now={NOW} />);
    expect(container.querySelector(".tier-view")?.textContent).toContain("None");
    expect(screen.getByText("ops bot")).toBeTruthy();
  });

  it("warns under the diff of a partial map that other Members may gain access", async () => {
    const g = graph();
    const minecraft = g.cards.get("minecraft" as CardId)!;
    render(<MoveTo graph={g} cards={[minecraft]} viewer={you} now={NOW} admin={false} onMove={vi.fn()} />);
    const group = screen.getByRole("group", { name: "Move to" });
    await userEvent.hover(within(group).getByRole("button", { name: /^Machines/ }));
    expect(screen.getByRole("note").textContent).toContain("other Members may gain access too");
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

  it("shows nothing for an allowed action, and the word of a Pause gate", () => {
    const g = graph();
    const riffle = g.cards.get("riffle" as CardId)!;
    const { container, rerender } = render(
      <RequiresRow graph={g} gate={moveGate(g, you, [riffle], "sites" as RoomId, NOW)} />,
    );
    expect(container.textContent).toBe("");
    rerender(
      <RequiresRow
        graph={g}
        gate={moveGate(g, you, [riffle], "sites" as RoomId, NOW, { pauseMode: "pause" })}
      />,
    );
    expect(container.querySelector(".gate-tag.gate-deny")?.textContent).toBe("⛔Paused");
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
