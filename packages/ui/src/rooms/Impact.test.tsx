import {
  buildGraph,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  roomTarget,
  type Member,
  type MemberId,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ActionGate } from "./ActionGate.tsx";
import { demoGraph } from "./demo.ts";
import { RequiresRow } from "./Impact.tsx";
import { moveDiff, moveGate, wireTargetDiff } from "./impact.ts";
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
  it("shows each Room with its gate, previews a move on hover and moves on click", async () => {
    const g = graph();
    const minecraft = g.cards.get("minecraft")!;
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
    // The Wire on the card moves with it, so nothing changes for sam.
    expect(within(diff).queryByText("sam")).toBeNull();
    for (const more of within(diff).getAllByRole("button", { name: /keeps? it$/ }))
      await userEvent.click(more);
    expect(within(diff).getByText("sam").closest(".chip")?.className).not.toContain("diff-");
    expect(onMove).not.toHaveBeenCalled();

    await userEvent.click(pill(/^Machines/));
    expect(onMove).toHaveBeenCalledWith("machines");
  });

  it("previews on the first tap and moves on the second", () => {
    const g = graph();
    const riffle = g.cards.get("riffle")!;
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
    const minecraft = g.cards.get("minecraft")!;
    const move = {
      subject: { kind: "card", card: minecraft },
      from: g.rooms.get("games")!,
      to: g.rooms.get("home-lab")!,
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
    const jellyfin = g.cards.get("jellyfin")!;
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
    const riffle = g.cards.get("riffle")!;
    render(<MoveTo graph={g} cards={[riffle]} viewer={you} now={NOW} pauseMode="pause" onMove={vi.fn()} />);
    within(screen.getByRole("button", { name: /^Sites (Blocked|Paused)/ })).getByLabelText(
      "Paused: kitshn is paused.",
    );
    expect(screen.getByRole("button", { name: "Private" }).getAttribute("aria-disabled")).toBeNull();
  });
});

/** A Room that a group of `keep` people opens, and one more Member who joins the group. */
function groupOf(keep: number, joins: string = "phone", level: "view" | "use" = "view") {
  const people = Array.from({ length: keep }, (_, n) => `person-${n}`);
  const leaf = (id: string) =>
    ({
      kind: "leaf",
      id,
      name: id === EVERYONE_MEMBER_ID ? "Everyone" : id,
      verifier: id === EVERYONE_MEMBER_ID ? "everyone" : "person",
      externalId: id,
    }) as Member;
  const graphOf = (memberIds: string[]) =>
    buildGraph({
      rooms: [
        { id: PRIVATE_ROOM_ID, parentRoomId: null, name: "Private" },
        { id: KITSHN_ROOM_ID, parentRoomId: null, name: "kitshn" },
        { id: "album" as RoomId, parentRoomId: null, name: "Album" },
      ],
      cards: [],
      members: [...people, joins, ...(joins === EVERYONE_MEMBER_ID ? [] : [EVERYONE_MEMBER_ID])]
        .map(leaf)
        .concat({
          kind: "set",
          id: "readers" as MemberId,
          name: "Readers",
          memberIds: memberIds as MemberId[],
        }),
      wires: [
        {
          id: "w" as WireId,
          targetKind: "room",
          targetId: "album" as RoomId,
          who: "readers" as MemberId,
          level,
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    });
  const g = graphOf([...people, joins]);
  return { g, diff: wireTargetDiff(graphOf(people), g, roomTarget("album" as RoomId), NOW, true).diff };
}

describe("MatrixDiff", () => {
  it("merges several cards with N of M counts, and hides empty tiers in the small form", () => {
    const g = graph();
    const cards = ["riffle", "secrets", "docs"].map((id) => g.cards.get(id)!);
    const diff = moveDiff(g, cards, "machines" as RoomId, NOW);
    const { container, rerender } = render(<MatrixDiff graph={g} diff={diff} now={NOW} mini />);
    expect(screen.getByText("family").closest(".chip")?.textContent).toContain("2 of 3");
    // The small form leaves out the Wires of the top Room: no move changes them.
    expect(screen.queryByText("ops bot")).toBeNull();
    const riffle = moveDiff(g, [cards[0]!], "machines" as RoomId, NOW);
    rerender(<MatrixDiff graph={g} diff={riffle} now={NOW} mini />);
    expect(container.querySelector(".tier-view")).toBeNull();
    rerender(<MatrixDiff graph={g} diff={riffle} now={NOW} />);
    for (const more of screen.getAllByRole("button", { name: /keeps? it$/ })) fireEvent.click(more);
    expect(container.querySelector(".tier-view")?.textContent).toContain("None");
    expect(screen.getByText("ops bot")).toBeTruthy();
  });

  it.each([1, 3, 104])("shows who gains or loses, and folds the %d who keep the level", async (keep) => {
    const { diff, g } = groupOf(keep);
    render(<MatrixDiff graph={g} diff={diff} now={NOW} mini />);
    const view = document.querySelector<HTMLElement>(".tier-view")!;
    const shown = () => [...view.querySelectorAll(".chip")].map((chip) => chip.className);
    expect(shown()).toEqual(["chip diff-gain"]);
    const more = within(view).getByRole("button", {
      name: keep === 1 ? "1 other keeps it" : `${keep} others keep it`,
    });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(more);
    expect(shown()).toHaveLength(keep + 1);
    expect(shown()[0]).toBe("chip diff-gain");
    await userEvent.click(more);
    expect(shown()).toHaveLength(1);
  });

  it("shows how somebody keeps a level that they lose through one share", async () => {
    const g = graph();
    render(
      <MatrixDiff graph={g} diff={moveDiff(g, [g.cards.get("riffle")!], PRIVATE_ROOM_ID, NOW)} now={NOW} />,
    );
    const control = document.querySelector<HTMLElement>(".tier-control")!;
    const mine = within(control)
      .getAllByText("you")
      .map((each) => each.closest(".chip")!.textContent);
    expect(mine).toEqual([expect.stringContaining("via "), expect.stringContaining("via kitshn")]);
    expect(within(control).getByRole("button", { name: "1 other keeps it" })).toBeTruthy();
  });

  it("never folds the warning for anyone on the internet", () => {
    const { g, diff } = groupOf(3, EVERYONE_MEMBER_ID, "use");
    render(<MatrixDiff graph={g} diff={diff} now={NOW} />);
    expect(screen.getByRole("note").textContent).toBe("Anyone on the internet gets USE.");
    expect(screen.getByText("Everyone").closest(".chip")?.className).toContain("diff-gain");
  });

  it("warns under the diff of a partial map that other Members may gain access", async () => {
    const g = graph();
    const minecraft = g.cards.get("minecraft")!;
    render(<MoveTo graph={g} cards={[minecraft]} viewer={you} now={NOW} admin={false} onMove={vi.fn()} />);
    const group = screen.getByRole("group", { name: "Move to" });
    await userEvent.hover(within(group).getByRole("button", { name: /^Machines/ }));
    expect(screen.getByRole("note").textContent).toContain("other Members may gain access too");
  });
});

describe("RequiresRow", () => {
  it("names the passkey Wire and the Room it sits on", () => {
    const g = graph();
    const riffle = g.cards.get("riffle")!;
    const { container } = render(
      <RequiresRow graph={g} gate={moveGate(g, you, [riffle], "machines" as RoomId, NOW)} />,
    );
    expect(container.querySelector(".impact-why")?.textContent).toBe("via you → control Wire on Machines");
    expect(container.querySelector(".gate-tag.gate-passkey")?.textContent).toBe("🔑Passkey");
  });

  it("names the approver of an Ask", () => {
    const g = graph();
    const riffle = g.cards.get("riffle")!;
    const { container } = render(
      <RequiresRow graph={g} gate={moveGate(g, you, [riffle], "games" as RoomId, NOW)} />,
    );
    expect(container.querySelector(".impact-why")?.textContent).toBe(
      "asks dana via you → control Wire on Games",
    );
  });

  it("shows nothing for an allowed action, and the word of a Pause gate", () => {
    const g = graph();
    const riffle = g.cards.get("riffle")!;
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
