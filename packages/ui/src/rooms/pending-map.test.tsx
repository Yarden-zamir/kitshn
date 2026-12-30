// The map tools of issue #416: pending move overlays, Wire chips dragged across tiers, right-click menus on Rooms,
// Folders and the canvas, and the gates on the Everyone chip and the Ports switch.
import {
  EVERYONE_MEMBER_ID,
  buildGraph,
  roomTarget,
  type CardId,
  type OpName,
  type OpResult,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import * as identity from "../ask/use-identity.ts";
import { PortsReposPanel } from "../panels/PortsReposPanel.tsx";
import { demoPanelsSource } from "../panels/demo.ts";
import { AccessMatrix } from "./AccessMatrix.tsx";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { BY_MAP } from "../map-views/view-fixture.ts";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

function renderApp(moves = false) {
  const source = demoRoomsSource({ latencyMs: 0, live: false, moves });
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { source, call };
}

const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const tier = (matrix: HTMLElement, level: string) => {
  const row = matrix.querySelector<HTMLElement>(`.tier-${level}`);
  if (!row) throw new Error(`no ${level} tier`);
  return row;
};
/** The `⏳ → Room` sticker in the marks of a card or Folder tile. */
const sticker = (selector: string) => {
  const found = document.querySelector<HTMLElement>(`${selector} .pending-sticker`);
  if (!found) throw new Error(`no pending sticker on ${selector}`);
  return found;
};
/** Right-clicks `element` and picks `item` of the menu that opens. */
async function pick(element: Element, item: string | RegExp) {
  fireEvent.contextMenu(element, { clientX: 40, clientY: 40 });
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
}

describe("card moves in flight", () => {
  /** Moves notes.html to Games from its card panel while the Worker holds the answer, and returns its release. */
  async function moveHeld(answer?: OpResult<OpName>) {
    const { source, call } = renderApp();
    await room("Games");
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const send = source.call;
    call.mockImplementationOnce(async (name, input) => {
      await held;
      return answer ?? send(name, input);
    });
    fireEvent.keyDown(screen.getByRole("button", { name: /^notes\.html/ }), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "notes.html" });
    await userEvent.click(within(panel).getByRole("button", { name: /^Move/ }));
    await userEvent.click(
      within(within(panel).getByRole("group", { name: "Move to" })).getByRole("button", { name: /^Games/ }),
    );
    return release;
  }
  // The demo owner's Wire on the top Room needs a passkey: the move waits for it from the start.
  const ghost = () => screen.queryByRole("status", { name: "notes.html waits for your passkey into Games" });
  const origin = () => screen.getByRole("button", { name: /^notes\.html, / });

  it("draws a move under way as a pending move, and lands it when the Worker answers", async () => {
    const release = await moveHeld();
    expect(ghost()).toBeTruthy();
    expect(origin().classList.contains("pending-out")).toBe(true);
    expect(origin().getAttribute("aria-label")).toContain("Moving to Games (waits for your passkey)");
    expect(document.querySelector(".pending-link.flight")).toBeTruthy();
    release();
    expect(await within(await room("Games")).findByRole("button", { name: /^notes\.html/ })).toBeTruthy();
    await waitFor(() => expect(ghost()).toBeNull());
    expect(origin().classList.contains("pending-out")).toBe(false);
    expect(document.querySelector(".pending-link.flight")).toBeNull();
  });

  it("clears a refused move and leaves the card where it was", async () => {
    const release = await moveHeld({
      ok: false,
      error: { code: "refused", message: "Needs control on Games." },
    });
    expect(ghost()).toBeTruthy();
    release();
    await waitFor(() => expect(ghost()).toBeNull());
    expect(origin().classList.contains("pending-out")).toBe(false);
    expect(within(await room("Games")).queryByRole("button", { name: /^notes\.html/ })).toBeNull();
  });
});

describe("pending moves on the map", () => {
  it("shows an Ask to answer as a ghost in its destination, and Approve moves the card", async () => {
    renderApp(true);
    const home = await room("Home lab");
    const ghost = await screen.findByRole("button", {
      name: /^docs waits to move into Home lab: claude-laptop/,
    });
    // The origin card dims and names the move in its own marks.
    const docs = screen.getByRole("button", {
      name: /^docs, .*Pending move to Home lab \(from claude-laptop\)$/,
    });
    expect(docs.classList.contains("pending-out")).toBe(true);
    expect(sticker("[data-card='docs']").textContent).toBe("⏳ → Home lab");
    expect(document.querySelectorAll(".pending-line")).toHaveLength(3);

    await userEvent.click(ghost);
    const dialog = await screen.findByRole("dialog", { name: "Pending move" });
    expect(within(dialog).getByRole("button", { name: "Deny" })).toBeTruthy();
    expect(within(dialog).getByRole("heading", { name: /^Move docs/ })).toBeTruthy();
    // The Why shows quoted, in its own part, as the caller's words.
    const says = within(dialog).getByRole("region", { name: "They say" });
    expect(within(says).getByText("“Serve the docs next to riffle on the home lab.”")).toBeTruthy();
    expect(within(dialog).getByRole("region", { name: "Does" }).textContent).toContain("card.move");
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve · Once" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: /^docs waits to move/ })).toBeNull());
    // The demo agent retries the approved move once the answer lands.
    expect(await within(home).findByRole("button", { name: /^docs/ })).toBeTruthy();
  });

  it("opens your own move from the connector or the origin sticker, and Cancel request withdraws it", async () => {
    const { call } = renderApp(true);
    await room("Sites");
    const hit = document.querySelectorAll(".pending-hit")[1];
    if (!hit) throw new Error("no connector of the second move");
    fireEvent.click(hit);
    const fromLine = await screen.findByRole("dialog", { name: "Pending move" });
    expect(within(fromLine).getByText("Waits for dana")).toBeTruthy();
    await userEvent.click(within(fromLine).getByRole("button", { name: "Close" }));

    await userEvent.click(sticker("[data-card='minecraft']"));
    const dialog = await screen.findByRole("dialog", { name: "Pending move" });
    expect(within(dialog).queryByRole("button", { name: /Approve/ })).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel request" }));
    expect(call).toHaveBeenCalledWith("ask.cancel", { askId: "ask-move-minecraft" });
    await waitFor(() =>
      expect(document.querySelector("[data-card='minecraft'] .pending-sticker")).toBeNull(),
    );
    expect(document.querySelector("[data-card='minecraft']")?.classList.contains("pending-out")).toBe(false);
  });

  it("dims a Folder that waits to move, and its sticker opens the Folder move", async () => {
    renderApp(true);
    const previews = await screen.findByRole("button", {
      name: "Folder Previews, 2 cards, Pending move to Games (asks dana)",
    });
    expect(previews.classList.contains("pending-out")).toBe(true);
    expect(sticker("[data-folder='previews']").textContent).toBe("⏳ → Games");

    await userEvent.click(sticker("[data-folder='previews']"));
    const dialog = await screen.findByRole("dialog", { name: "Pending move" });
    expect(within(dialog).getByText("Waits for dana")).toBeTruthy();
    // The sticker click opens no Folder window.
    expect(previews.getAttribute("aria-expanded")).toBe("false");
  });

  const openLenses = async () => {
    await userEvent.click(screen.getByRole("button", { name: /^Lens: / }));
    return screen.getByRole("dialog", { name: "Lenses" });
  };

  it("hides the moves on the map from the Pending moves switch of the lens menu, and keeps the Inbox", async () => {
    renderApp(true);
    await screen.findByRole("button", { name: /^docs waits to move/ });
    const inbox = screen.getByRole("button", { name: /^Inbox/ });
    const inboxName = inbox.getAttribute("aria-label");
    const toggle = within(await openLenses()).getByRole("switch", {
      name: /^Pending moves/,
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    await userEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(screen.queryByRole("button", { name: /waits to move/ })).toBeNull();
    expect(document.querySelectorAll(".pending-line, .pending-sticker, .pending-out")).toHaveLength(0);
    expect(inbox.getAttribute("aria-label")).toBe(inboxName);

    await userEvent.click(toggle);
    expect(await screen.findByRole("button", { name: /^docs waits to move/ })).toBeTruthy();
  });

  it("shows no Pending moves switch while no move waits", async () => {
    renderApp();
    await room("Home lab");
    expect(screen.getByRole("button", { name: /^Inbox/ })).toBeTruthy();
    expect(within(await openLenses()).queryByRole("switch", { name: /^Pending moves/ })).toBeNull();
  });
});

describe("Wire chips across tiers", () => {
  it("drags a direct Wire chip onto another tier through wire.set, and keeps the click to edit", async () => {
    const { call } = renderApp();
    await pick(await room("Home lab"), "Access Matrix");
    const matrix = screen.getByRole("dialog", { name: "Access for Home lab" });
    const family = within(tier(matrix, "use")).getByRole("button", { name: /family/ });

    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: () => [family, tier(matrix, "control")],
    });
    fireEvent.pointerDown(family, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(family, { clientX: 60, clientY: -40 });
    expect(tier(matrix, "control").classList.contains("over")).toBe(true);
    expect(within(tier(matrix, "control")).getByRole("status").textContent).toContain("family → CTRL");
    fireEvent.pointerUp(family, { clientX: 60, clientY: -40 });
    fireEvent.click(family);
    Reflect.deleteProperty(document, "elementsFromPoint");

    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ wireId: "w-home-family", who: "family", level: "control" }),
    );
    expect(await within(tier(matrix, "control")).findByRole("button", { name: /family/ })).toBeTruthy();
    // The click that ends a drag opens no editor.
    expect(within(matrix).queryByRole("group", { name: /Wire/ })).toBeNull();
  });

  it("moves an inherited Wire nowhere: only direct chips drag, and a right-click moves a direct one", async () => {
    const { call } = renderApp();
    await room("Home lab");
    // Media is a Folder of Home lab, so the Home lab Wires reach it from its parent.
    await pick(document.querySelector("[data-folder='media']") ?? document.body, "Access Matrix");
    const matrix = screen.getByRole("dialog", { name: "Access for Media" });
    expect(within(tier(matrix, "use")).queryByRole("button", { name: /family/ })).toBeNull();

    await pick(within(tier(matrix, "control")).getByRole("button", { name: /dana/ }), "Move to VIEW");
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ wireId: "w-media-dana", level: "view" }),
    );
  });
});

describe("right-click menus", () => {
  it("opens the canvas menu on empty map, and New Room from it", async () => {
    renderApp();
    await room("Home lab");
    await pick(screen.getByRole("application", { name: "Rooms map" }), "New Room");
    expect(await screen.findByRole("dialog", { name: "New Room" })).toBeTruthy();
  });

  it("gives a Room its actions, with no public shortcut: Everyone is wired as any Member", async () => {
    renderApp();
    fireEvent.contextMenu(await room("Games"), { clientX: 40, clientY: 40 });
    const menu = await screen.findByRole("menu", { name: "Room Games actions" });
    expect(within(menu).queryByRole("menuitem", { name: /public/i })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: /Delete room/ })).toHaveProperty("disabled", true);
  });

  it("renames a Folder and moves it to another Room from its menu", async () => {
    const { call } = renderApp();
    await room("Home lab");
    const media = document.querySelector("[data-folder='media']");
    if (!media) throw new Error("no Media tile");
    await pick(media, "Rename");
    const rename = await screen.findByRole("dialog", { name: "Rename Media" });
    const name = within(rename).getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Movies{Enter}");
    expect(call).toHaveBeenCalledWith("room.rename", { roomId: "media", name: "Movies" }, BY_MAP);

    await pick(media, "Move to…");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Sites" }));
    expect(call).toHaveBeenCalledWith("room.move", { roomId: "media", toParentRoomId: "sites" }, BY_MAP);
  });
});

describe("the Wires of everyone in the Access Matrix", () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);

  it("warns when anyone on the internet holds more than a view", () => {
    const input = demoGraph(now);
    const games = "games" as RoomId;
    const graphInput = {
      ...input,
      wires: [
        ...input.wires,
        {
          id: "w-games-everyone" as WireId,
          ...roomTarget(games),
          who: EVERYONE_MEMBER_ID,
          level: "use" as const,
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    };
    render(
      <AccessMatrix
        graph={buildGraph(graphInput)}
        snapshot={{
          graph: graphInput,
          pauseMode: "off",
          viewer: "you" as never,
          admin: true,
          layout: EMPTY_LAYOUT,
          recipeNeeds: {},
          cardHealth: {},
          cardAlerts: {},
          siteReleases: {},
        }}
        target={roomTarget(games)}
        now={now}
        runCall={vi.fn()}
        dropTier={null}
        highlight={null}
      />,
    );
    const use = document.querySelector<HTMLElement>(".tier-use");
    if (!use) throw new Error("no USE tier");
    expect(
      within(use)
        .getByRole("button", { name: /^Everyone/ })
        .classList.contains("everyone"),
    ).toBe(true);
    expect(screen.getByRole("note").textContent).toBe("Anyone on the internet can use Games.");
  });

  it("tags the Ports door switch with its gate, and a block turns the switch off", () => {
    const graph = buildGraph(demoGraph(now));
    const gate = { kind: "deny" as const, reason: "Needs control on Games." };
    render(
      <PortsReposPanel
        source={demoPanelsSource({
          wait: async () => {},
          graph: () => demoGraph(now),
          changes: () => [],
        })}
        graph={graph}
        setPublic={vi.fn()}
        gateOf={(card) =>
          card.id === ("minecraft" as CardId) ? gate : { kind: "allow", reason: "Allowed." }
        }
        onClose={() => {}}
      />,
    );
    expect(screen.getByLabelText("Blocked: Needs control on Games.")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Door open" })).toHaveProperty("disabled", true);
  });
});

it("a move that combined approvals keep waits as a ghost, and a tap opens its request in the Inbox", async () => {
  const request = {
    id: "r1",
    installation: "home",
    caller: "claude",
    names: { caller: "claude-laptop", target: "Docs" },
    originDevice: null,
    op: "card.move",
    target: "card:docs",
    movesTo: "home-lab",
    text: "move the card Docs to the Room Home lab",
    effects: [],
    expiresAt: Date.now() + 600_000,
    state: "pending",
    rows: [
      {
        id: "a",
        kind: "approval",
        label: "you",
        answered: false,
        validUntil: null,
        actions: ["approve"],
        nonce: "n",
      },
    ],
  };
  // One list for all renders, as the hook gives it.
  const requests = [request];
  vi.spyOn(identity, "useIdentity").mockReturnValue({
    state: "loading",
    requests,
    mine: [],
    asked: [],
    pending: ["r1"],
    count: 1,
    announce: false,
    dismiss: () => {},
    reconnect: async () => {},
  } as never);
  renderApp();
  await userEvent.click(
    await screen.findByRole("button", { name: /waits to move into .*claude-laptop asks you/ }),
  );
  expect(await screen.findByText("Inbox", { selector: "h2" })).toBeTruthy();
  expect(screen.queryByText("Pending move")).toBeNull();
});
