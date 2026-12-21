// Changes of this tab under way (pending-actions.ts): the map shows each one where it lands and never as done before
// the Worker answers, with no gap between the ops of a flow, and puts everything back when an op is refused.
import type { OpName, OpResult } from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "./demo.ts";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

/**
 * The demo map with a Worker that holds every op until `step` lets the next one through (or `pass` lets all through).
 * `answer` replaces the Worker's answer to an op, such as a cancelled passkey.
 */
function renderHeld(answer: (name: OpName) => OpResult<OpName> | undefined = () => undefined) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const send = source.call.bind(source);
  const waiting: (() => void)[] = [];
  let holding = true;
  const call = vi.spyOn(source, "call").mockImplementation(async (name, input, options) => {
    if (holding) await new Promise<void>((resolve) => waiting.push(resolve));
    return answer(name) ?? send(name, input, options);
  });
  render(<App demo source={source} />);
  /** Lets the op that waits longest through. */
  const step = async () => {
    await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    waiting.shift()?.();
  };
  const pass = () => {
    holding = false;
    for (const resolve of waiting.splice(0)) resolve();
  };
  const hold = () => {
    holding = true;
  };
  return { call, step, pass, hold };
}

const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const tileOf = (selector: string) => {
  const found = document.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`no tile ${selector}`);
  return found;
};
const names = (call: ReturnType<typeof renderHeld>["call"]) => call.mock.calls.map(([name]) => name);
/** Right-clicks `element` and picks `item` of the menu that opens. */
async function pick(element: Element, item: string | RegExp) {
  fireEvent.contextMenu(element, { clientX: 40, clientY: 40 });
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
}
async function groupWikiAndHandbook() {
  await room("Office");
  fireEvent.pointerDown(screen.getByRole("button", { name: /^wiki/ }), { button: 0, shiftKey: true });
  fireEvent.pointerUp(window, { button: 0, shiftKey: true });
  fireEvent.pointerDown(screen.getByRole("button", { name: /^handbook/ }), { button: 0, metaKey: true });
  fireEvent.pointerUp(window, { button: 0, metaKey: true });
  const group = await screen.findByRole("dialog", { name: "2 cards selected" });
  await userEvent.click(within(group).getByRole("button", { name: "Group into Folder" }));
}
const folderGhost = () =>
  screen.queryByRole("status", { name: /^New Folder New folder with wiki, handbook in Office/ });
const newFolderTile = () => document.querySelector<HTMLElement>("[aria-label^='Folder New folder']");

describe("a group into a new Folder", () => {
  it("draws one ghost Folder until the command lands, then the Folder with its cards", async () => {
    const { call, pass } = renderHeld();
    await groupWikiAndHandbook();
    // The command waits: a ghost Folder with both cards, the cards dim where they are, and no Folder yet.
    expect(folderGhost()).toBeTruthy();
    expect(tileOf("[data-card='wiki']").classList.contains("mark-source")).toBe(true);
    expect(tileOf("[data-card='handbook']").classList.contains("mark-source")).toBe(true);
    expect(newFolderTile()).toBeNull();

    expect(names(call)).toEqual(["organize.createRoomAndMove"]);
    pass();
    await waitFor(() =>
      expect(newFolderTile()?.getAttribute("aria-label")).toMatch(/^Folder New folder, 2 cards/),
    );
    expect(newFolderTile()?.classList.contains("pending-mark")).toBe(false);
    expect(document.querySelector(".pending-mark")).toBeNull();
  });

  it("puts the cards back with no mark when a move is refused, such as a cancelled passkey", async () => {
    const { pass } = renderHeld((name) =>
      name === "organize.createRoomAndMove"
        ? { ok: false, error: { code: "refused", message: "Passkey confirmation did not finish." } }
        : undefined,
    );
    await groupWikiAndHandbook();
    expect(folderGhost()).toBeTruthy();
    pass();
    expect(await screen.findByText("Passkey confirmation did not finish.")).toBeTruthy();
    await waitFor(() => expect(document.querySelector(".pending-mark")).toBeNull());
    expect(folderGhost()).toBeNull();
    const office = await room("Office");
    expect(within(office).getByRole("button", { name: /^wiki/ })).toBeTruthy();
    expect(within(office).getByRole("button", { name: /^handbook/ })).toBeTruthy();
  });
});

describe("a Folder move", () => {
  it("keeps the Folder where it is, with a ghost and a connector, until the Worker answers", async () => {
    const { pass } = renderHeld();
    const home = await room("Home lab");
    await pick(tileOf("[data-folder='media']"), "Move to…");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Sites" }));
    expect(
      await screen.findByRole("status", { name: /^Media (is moving|waits for your passkey) into Sites$/ }),
    ).toBeTruthy();
    expect(
      within(home)
        .getByRole("button", { name: /^Folder Media/ })
        .classList.contains("pending-out"),
    ).toBe(true);
    expect(document.querySelector(".pending-link.flight")).toBeTruthy();
    pass();
    expect(await within(await room("Sites")).findByRole("button", { name: /^Folder Media/ })).toBeTruthy();
    await waitFor(() => expect(document.querySelector(".pending-link.flight")).toBeNull());
  });
});

describe("a delete", () => {
  it("keeps the card on the map as Deleting until the Worker answers, then it goes", async () => {
    const { pass } = renderHeld();
    await room("Sites");
    await pick(tileOf("[data-card='config']"), "Delete card");
    const config = tileOf("[data-card='config']");
    expect(config.classList.contains("mark-delete")).toBe(true);
    expect(config.getAttribute("aria-label")).toContain("Deleting");
    pass();
    await waitFor(() => expect(document.querySelector("[data-card='config']")).toBeNull());
  });

  it("restores the card with no mark when the delete is refused", async () => {
    const { pass } = renderHeld((name) =>
      name === "card.delete"
        ? { ok: false, error: { code: "refused", message: "Needs control on config." } }
        : undefined,
    );
    await room("Sites");
    await pick(tileOf("[data-card='config']"), "Delete card");
    expect(tileOf("[data-card='config']").classList.contains("mark-delete")).toBe(true);
    pass();
    await waitFor(() =>
      expect(tileOf("[data-card='config']").classList.contains("pending-mark")).toBe(false),
    );
  });

  it("keeps a Room on the map as Deleting until the Worker answers", async () => {
    const { pass, hold } = renderHeld();
    pass();
    await room("Games");
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "New Room" }));
    const form = await screen.findByRole("dialog", { name: "New Room" });
    await userEvent.type(within(form).getByLabelText("Name"), "Garden");
    await userEvent.click(within(form).getByRole("button", { name: "Create Room" }));
    const garden = await room("Garden");
    hold();
    await userEvent.click(within(garden).getByRole("button", { name: "Room Garden actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete room" }));
    const deleting = await screen.findByRole("status", { name: /^Garden: Deleting/ });
    expect(deleting.textContent).toContain("Deleting…");
    expect((await room("Garden")).classList.contains("mark-delete")).toBe(true);
    pass();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Room Garden" })).toBeNull());
  });
});

describe("in-place changes", () => {
  it("marks a promote and a rename until they land, and clears both", async () => {
    const { pass } = renderHeld();
    await room("Home lab");
    await pick(tileOf("[data-folder='media']"), "Turn into Room");
    expect(tileOf("[data-folder='media']").getAttribute("aria-label")).toContain("Promoting");
    // No teleport: Media is no top-level Room until the Worker answers.
    expect(screen.queryByRole("region", { name: "Room Media" })).toBeNull();
    pass();
    expect(await room("Media")).toBeTruthy();
    expect(document.querySelector(".pending-mark")).toBeNull();
  });

  it("draws a new Room as a ghost until the Worker answers, and the Undo button while it runs", async () => {
    const { step, pass } = renderHeld();
    await room("Games");
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "New Room" }));
    const form = await screen.findByRole("dialog", { name: "New Room" });
    await userEvent.type(within(form).getByLabelText("Name"), "Garden");
    await userEvent.click(within(form).getByRole("button", { name: "Create Room" }));
    expect(await screen.findByRole("status", { name: /^New Room Garden: Creating room/ })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Room Garden" })).toBeNull();
    await step();
    expect(await room("Garden")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status", { name: /^New Room Garden/ })).toBeNull());

    const undo = screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    await waitFor(() => expect(undo.disabled).toBe(false));
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Undo" }));
    expect(await screen.findByRole("button", { name: /Undoing…$/ })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(screen.getByRole("menuitem", { name: "Undoing…" })).toHaveProperty("disabled", true);
    pass();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Room Garden" })).toBeNull());
    await waitFor(() => expect(screen.queryByRole("button", { name: /^(Undo|Undoing…)$/ })).toBeNull());
    expect(screen.queryByRole("menuitem", { name: /^(Undo|Undoing…)$/ })).toBeNull();
  });
});
