import type { AskId, RoomId } from "@kitshn/core/client";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reloadView } from "../lib/reload.ts";
import { tellLate } from "../lib/map-requests.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { LiveEvent, RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { callOp, resetPasskeySession, SESSION_EXPIRED } from "../lib/op.ts";
import { App } from "./App.tsx";
import { BY_MAP } from "../map-views/view-fixture.ts";

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  // A passkey login that one test started must not answer the next one.
  resetPasskeySession();
  // A test that opens a view (`#inbox`) must not open it for the next one.
  window.history.replaceState(null, "", "/");
});

/** The demo source with no timed events, and a hook to push live events into the app. */
function renderApp() {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  let push: (event: LiveEvent) => void = () => {
    throw new Error("The app did not subscribe");
  };
  const live: RoomsSource = {
    ...source,
    subscribe(onEvent, onStatus) {
      push = onEvent;
      return source.subscribe(onEvent, onStatus);
    },
  };
  const call = vi.spyOn(live, "call");
  render(<App demo source={live} />);
  return { call, live, push: (event: LiveEvent) => act(() => push(event)) };
}

const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const tile = (name: RegExp) => screen.getByRole("button", { name });
const dialog = (name: string | RegExp) => screen.findByRole("dialog", { name });
/** Picks one item of the topbar `+` menu. */
async function openCreate(item: "New Room" | "Something else" | "Add a machine") {
  await userEvent.click(screen.getByRole("button", { name: "New" }));
  await userEvent.click(
    within(screen.getByRole("menu", { name: "New" })).getByRole("menuitem", { name: item }),
  );
}

describe("New Room and Room controls", () => {
  it("makes a public top-level Room from the topbar dialog", async () => {
    const { call } = renderApp();
    await room("Games");
    await openCreate("New Room");
    const form = await dialog("New Room");
    await userEvent.type(within(form).getByLabelText("Name"), "Garden");
    await userEvent.click(within(form).getByRole("switch", { name: /Public/ }));
    await userEvent.click(within(form).getByRole("button", { name: "Create Room" }));
    // The demo owner's Wire on the top Room needs a passkey, so the map sends it through the passkey app at once.
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "organize.createRoomAndMove",
      {
        name: "Garden",
        parentRoomId: null,
        cards: [],
        promoteWireIds: [],
        requestId: expect.any(String),
        wires: [{ who: "everyone", level: "view", ops: null, endsAt: null, needsPasskey: false, asks: null }],
      },
      { passkey: true },
    );
    expect(await room("Garden")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "New Room" })).toBeNull();
  });

  it("renames a Room through room.rename", async () => {
    const { call } = renderApp();
    await room("Games");
    await userEvent.click(screen.getByRole("button", { name: "Room Games actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Rename Games" });
    await userEvent.clear(input);
    await userEvent.type(input, "Play{Enter}");
    expect(call).toHaveBeenCalledWith("room.rename", { roomId: "games", name: "Play" }, BY_MAP);
    expect(await room("Play")).toBeTruthy();
  });
});

describe("Member editor", () => {
  const openWho = async () => {
    await room("Games");
    await userEvent.click(screen.getByRole("button", { name: "Who" }));
    return screen.getByRole("dialog", { name: /^Who/ });
  };
  const members = (who: HTMLElement) => within(who).getByRole("listbox", { name: "Members" });

  it("adds a token leaf with its Access service token id", async () => {
    const { call } = renderApp();
    const who = await openWho();
    await userEvent.click(within(who).getByRole("button", { name: "+ Add member" }));
    const form = await dialog("Add someone");
    await userEvent.click(within(form).getByRole("button", { name: /Service token/ }));
    await userEvent.type(within(form).getByLabelText("Display name"), "ci-bot");
    await userEvent.type(within(form).getByLabelText("Service token client id"), "abc.access");
    await userEvent.type(within(form).getByLabelText(/Access service token id/), "tok-1");
    await userEvent.click(within(form).getByRole("button", { name: "Just create" }));
    expect(call).toHaveBeenCalledWith(
      "member.set",
      {
        memberId: null,
        name: "ci-bot",
        kind: "leaf",
        verifier: "token",
        externalId: "abc.access",
        serviceTokenId: "tok-1",
      },
      { passkey: true },
    );
    // The new Member takes the selection of the panel.
    expect(await within(members(who)).findByRole("option", { name: /^ci-bot/, selected: true })).toBeTruthy();
  });

  it("makes a set, then blocks the cycle when its member set is edited", async () => {
    const { call } = renderApp();
    const who = await openWho();
    await userEvent.click(within(who).getByRole("button", { name: "+ Add member" }));
    const form = await dialog("Add someone");
    await userEvent.click(within(form).getByRole("button", { name: /^Group/ }));
    await userEvent.type(within(form).getByLabelText("Display name"), "everyone");
    await userEvent.click(within(form).getByRole("checkbox", { name: /^family/ }));
    await userEvent.click(within(form).getByRole("checkbox", { name: /^you/ }));
    await userEvent.click(within(form).getByRole("button", { name: "Just create" }));
    expect(call).toHaveBeenCalledWith(
      "member.set",
      expect.objectContaining({ kind: "set", name: "everyone", memberIds: ["family", "you"] }),
      { passkey: true },
    );

    await userEvent.click(await within(members(who)).findByRole("option", { name: /^family/ }));
    await userEvent.click(within(who).getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit identity…" }));
    const edit = await dialog("Edit family");
    const cycle = within(edit).getByRole("checkbox", {
      name: "everyone · holds this set",
    }) as HTMLInputElement;
    expect(cycle.disabled).toBe(true);
    expect((within(edit).getByRole("checkbox", { name: "dana" }) as HTMLInputElement).checked).toBe(true);
  });
});

describe("Wire editor", () => {
  const gamesMatrix = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Games 1" }));
    return screen.getByRole("dialog", { name: "Access for Games" });
  };

  it("adds a timed, ops-scoped, asks Wire with a passkey", async () => {
    const { call } = renderApp();
    const matrix = await gamesMatrix();
    await userEvent.click(within(matrix).getByRole("button", { name: "Add a Member at USE" }));
    const editor = within(matrix).getByRole("group", { name: "New Wire" });
    await userEvent.click(
      within(within(editor).getByRole("group", { name: "Who" })).getByRole("button", {
        name: /^dana person/,
      }),
    );
    await userEvent.click(within(editor).getByRole("button", { name: "1h" }));
    await userEvent.click(within(editor).getByText("Operations, approval and passkey"));
    await userEvent.type(within(editor).getByRole("searchbox", { name: "Find an approver" }), "you");
    await userEvent.click(within(editor).getByRole("button", { name: "+ exec.run" }));
    await userEvent.type(within(editor).getByRole("textbox", { name: "Add an op" }), "compose.logs{Enter}");
    await userEvent.click(
      within(within(editor).getByRole("group", { name: "Asks" })).getByRole("button", { name: "you" }),
    );
    await userEvent.click(within(editor).getByRole("checkbox", { name: "Needs a passkey" }));
    const before = Date.now();
    await userEvent.click(within(editor).getByRole("button", { name: "Add Wire" }));
    const [, input] = call.mock.calls.find(([name]) => name === "wire.set")!;
    expect(input).toMatchObject({
      wireId: null,
      targetKind: "room",
      targetId: "games",
      who: "dana",
      level: "use",
      ops: ["exec.run", "compose.logs"],
      asks: "you",
      needsPasskey: true,
    });
    const endsAt = (input as { endsAt: number }).endsAt;
    expect(endsAt - before).toBeGreaterThanOrEqual(60 * 60_000 - 1000);
    expect(endsAt - before).toBeLessThanOrEqual(60 * 60_000 + 5000);
  });

  it("offers no passkey to a token, and rejects a bad op name", async () => {
    renderApp();
    const matrix = await gamesMatrix();
    await userEvent.click(within(matrix).getByRole("button", { name: "Add a Member at VIEW" }));
    const editor = within(matrix).getByRole("group", { name: "New Wire" });
    await userEvent.click(
      within(within(editor).getByRole("group", { name: "Who" })).getByRole("button", {
        name: /claude-laptop/,
      }),
    );
    expect(
      (within(editor).getByRole("checkbox", { name: "Needs a passkey" }) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(within(editor).getByText("Only a person can prove a passkey.")).toBeTruthy();
    await userEvent.type(within(editor).getByRole("textbox", { name: "Add an op" }), "Bad Op");
    expect(within(editor).getByText(/^An op name looks like compose\.logs\./)).toBeTruthy();
  });

  it("makes a timed Wire permanent and ends another now", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^minecraft/), { key: "Enter" });
    const matrix = screen.getByRole("dialog", { name: "Access for minecraft" });
    await userEvent.click(within(matrix).getByRole("button", { name: /^sam/ }));
    await userEvent.click(within(matrix).getByRole("button", { name: "Make permanent" }));
    expect(call).toHaveBeenLastCalledWith(
      "wire.set",
      expect.objectContaining({ wireId: "w-mc-sam", endsAt: null }),
    );

    const games = await gamesMatrix();
    await userEvent.click(within(games).getByRole("button", { name: /family/ }));
    const before = Date.now();
    await userEvent.click(within(games).getByRole("button", { name: "End now" }));
    const input = call.mock.lastCall?.[1] as { wireId: string; endsAt: number };
    expect(input.wireId).toBe("w-games-family");
    expect(input.endsAt).toBeGreaterThanOrEqual(before);
    expect(input.endsAt).toBeLessThanOrEqual(Date.now());
  });
});

describe("Store editor", () => {
  it("masks secret values until Reveal and turns previews off for the store and a key", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^secrets/), { key: "Enter" });
    const store = await screen.findByRole("region", { name: "Secrets & values of secrets" });
    const row = await within(store).findByRole("listitem", { name: "DATABASE_URL" });
    expect(within(row).getByText("••••••••")).toBeTruthy();
    expect(within(row).queryByText(/postgres:/)).toBeNull();
    await userEvent.click(within(row).getByRole("button", { name: "Reveal" }));
    expect(await within(row).findByText(/postgres:\/\/riffle/)).toBeTruthy();

    await userEvent.click(within(store).getByRole("switch", { name: "Allow in previews" }));
    // The write keeps the metadata of the keys (their expiry and tests).
    expect(call).toHaveBeenCalledWith("card.set_capability", {
      cardId: "secrets",
      capability: "values_meta",
      config: {
        allowInPreviews: false,
        keys: expect.objectContaining({
          CF_API_TOKEN: expect.objectContaining({ testAction: "test_key_c4f9q2" }),
        }),
      },
    });
    await waitFor(() =>
      expect((within(row).getByRole("checkbox", { name: "Previews" }) as HTMLInputElement).checked).toBe(
        false,
      ),
    );
    await userEvent.click(within(row).getByRole("checkbox", { name: "Previews" }));
    expect(call).toHaveBeenCalledWith("card.set_capability", {
      cardId: "secrets",
      capability: "values_meta",
      config: {
        allowInPreviews: false,
        keys: expect.objectContaining({
          DATABASE_URL: { allowInPreviews: true },
          GITHUB_TOKEN: expect.objectContaining({ testAction: "test_key_g7h2m5" }),
        }),
      },
    });
  });

  it("shows plain values and preview values of a value store, and adds and deletes keys", async () => {
    renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^config/), { key: "Enter" });
    const store = await screen.findByRole("region", { name: "Secrets & values of config" });
    const level = await within(store).findByRole("listitem", { name: "LOG_LEVEL" });
    expect(within(level).getByText("info")).toBeTruthy();
    expect(within(level).getByText("Preview value: debug")).toBeTruthy();
    expect(within(level).queryByRole("button", { name: "Reveal" })).toBeNull();

    const add = within(store).getByRole("form", { name: "Add a key" });
    await userEvent.type(within(add).getByLabelText("Key"), "bad key");
    expect(within(add).getByText("A key is a variable name, like API_TOKEN.")).toBeTruthy();
    await userEvent.clear(within(add).getByLabelText("Key"));
    await userEvent.type(within(add).getByLabelText("Key"), "REGION");
    await userEvent.type(within(add).getByLabelText("Value"), "eu");
    await userEvent.click(within(add).getByRole("button", { name: "Add key" }));
    const region = await within(store).findByRole("listitem", { name: "REGION" });
    expect(within(region).getByText("eu")).toBeTruthy();

    await userEvent.click(within(region).getByRole("button", { name: "Edit" }));
    await userEvent.click(within(region).getByRole("button", { name: "Delete key" }));
    await waitFor(() => expect(within(store).queryByRole("listitem", { name: "REGION" })).toBeNull());
  });
});

describe("App card tabs", () => {
  it("keeps the panel under Overview and opens Env & Stores and Recipe from tabs", async () => {
    renderApp();
    await room("Web apps");
    fireEvent.keyDown(tile(/^notes, compose/), { key: "Enter" });
    const env = await screen.findByRole("tab", { name: "Env & Stores 3" });
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("3 env keys block the next deploy.", { exact: false })).toBeTruthy();
    await userEvent.click(env);
    expect(await screen.findByText("Next deploy of notes fails: 3 keys need you.")).toBeTruthy();
    await userEvent.click(screen.getByRole("tab", { name: "Recipe" }));
    expect(await screen.findByText("example/Notes")).toBeTruthy();
  });

  it.each([
    "editable",
    "staging",
    "recipe",
    "recipe release",
    "empty",
    "empty view only",
    "routing",
    "view only",
    "nested set",
  ] as const)("shows replacement only on editable edge Sites (%s)", async (mode) => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    vi.spyOn(source, "load").mockResolvedValue({
      ...snapshot,
      ...(mode === "nested set"
        ? {
            graph: {
              ...snapshot.graph,
              wires: snapshot.graph.wires.map((w) =>
                w.id === "w-sites-you"
                  ? { ...w, who: snapshot.graph.members.find((m) => m.id === "owners")!.id }
                  : w,
              ),
            },
          }
        : {}),
      ...(["view only", "empty view only", "nested set"].includes(mode)
        ? { admin: false, viewer: snapshot.graph.members.find((m) => m.id === "dana")!.id }
        : {}),
      ...(mode === "recipe"
        ? {
            graph: {
              ...snapshot.graph,
              cards: snapshot.graph.cards.map((card) =>
                card.id === "trek-site"
                  ? {
                      ...card,
                      capabilities: {
                        ...card.capabilities,
                        workload: {
                          ...card.capabilities.workload!,
                          config: { ...(card.capabilities.workload!.config as object), appKey: "trek" },
                        },
                      },
                    }
                  : card,
              ),
            },
          }
        : {}),
      emptySites: ["recipe", "empty", "empty view only"].includes(mode) ? ["trek-site"] : [],
      siteReleases:
        mode === "routing"
          ? { "trek-site": { revision: "next", active: "next", state: "routing", page: true } }
          : mode === "staging"
            ? { "trek-site": { revision: "next", active: null, state: "staging", page: true } }
            : mode === "recipe release"
              ? { "trek-site": { revision: "next", active: "next", state: "confirmed", page: false } }
              : {},
    });
    render(<App demo source={source} />);
    await room("Sites");
    fireEvent.keyDown(tile(/^trek-site/), { key: "Enter" });
    await screen.findByRole("tab", { name: "Overview" });
    expect(Boolean(screen.queryByRole("region", { name: "New version" }))).toBe(
      ["editable", "nested set", "empty", "routing", "staging"].includes(mode),
    );
    if (mode === "empty")
      expect(
        screen.getByText(/^No file has arrived yet\. Publish one with: kitshn publish .* --to /),
      ).toBeTruthy();
    if (mode === "recipe")
      expect(screen.getByText("No file has arrived yet. Deploy it from its project.")).toBeTruthy();
    if (mode === "empty view only") expect(screen.getByText("No file has arrived yet.")).toBeTruthy();
    if (mode === "recipe release") expect(screen.getByText(/A recipe deploys this site/)).toBeTruthy();
  });
  it("opens the Active Site tab of a site card, and saves its config through the site source", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const configure = vi.spyOn(source.sites, "configure");
    render(<App demo source={source} />);
    await room("Sites");
    fireEvent.keyDown(tile(/^trek-site/), { key: "Enter" });
    await userEvent.click(await screen.findByRole("tab", { name: "Active Site" }));
    const access = await screen.findByRole("region", { name: "Who can open this site" });
    expect(access.textContent).toContain(
      "Anyone can view and submit to open collections. Other changes need sign-in with use.",
    );
    await userEvent.click(screen.getByRole("switch", { name: "Shared state" }));
    expect(configure).toHaveBeenCalledWith("trek-site", expect.not.objectContaining({ state: true }));
    // The change lands on the map, so the switch reads the new card body.
    await waitFor(() =>
      expect((screen.getByRole("switch", { name: "Shared state" }) as HTMLInputElement).checked).toBe(false),
    );
  });
});

describe("deletes", () => {
  it("deletes a card from its menu through card.delete", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.contextMenu(tile(/^minecraft/), { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete card" }));
    expect(call).toHaveBeenCalledWith("card.delete", { cardId: "minecraft" }, BY_MAP);
    await waitFor(() => expect(screen.queryByRole("button", { name: /^minecraft/ })).toBeNull());
    expect(await screen.findByText("Deleted minecraft.")).toBeTruthy();
  });

  it("deletes an empty Room through room.delete, and keeps a full Room and Private", async () => {
    const { call } = renderApp();
    await room("Games");
    await userEvent.click(screen.getByRole("button", { name: "Room Games actions" }));
    const full = screen.getByRole("menuitem", { name: /Delete room/ }) as HTMLButtonElement;
    expect(full.disabled).toBe(true);
    expect(full.textContent).toContain("Move its cards and folders out first.");
    await userEvent.click(screen.getByRole("button", { name: "Room Games actions" }));
    await userEvent.click(screen.getByRole("button", { name: "Room Private actions" }));
    const privateDelete = screen.getByRole("menuitem", { name: /Delete room/ }) as HTMLButtonElement;
    expect(privateDelete.disabled).toBe(true);
    expect(privateDelete.textContent).toContain("The Private room stays.");
    await userEvent.click(screen.getByRole("button", { name: "Room Private actions" }));

    await openCreate("New Room");
    const form = await dialog("New Room");
    await userEvent.type(within(form).getByLabelText("Name"), "Garden");
    await userEvent.click(within(form).getByRole("button", { name: "Create Room" }));
    await room("Garden");
    // The Worker answers with the real room id, which remounts the room: open its menu after that.
    const undo = screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    await waitFor(() => expect(undo.disabled).toBe(false));
    await userEvent.click(screen.getByRole("button", { name: "Room Garden actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete room" }));
    expect(call).toHaveBeenCalledWith(
      "room.delete",
      { roomId: expect.any(String) },
      { passkey: true, ...BY_MAP },
    );
    await waitFor(() => expect(screen.queryByRole("region", { name: "Room Garden" })).toBeNull());
  });
});

describe("Inbox", () => {
  it("Review on the Ask toast closes an open card panel and shows the Inbox", async () => {
    const { push } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^riffle/), { key: "Enter" });
    expect(await dialog("riffle")).toBeTruthy();
    push({ type: "ask.created", askId: "ask-deploy" });
    const toast = await screen.findByText(/claude-laptop wants to deploy riffle/);
    await userEvent.click(
      within(toast.closest(".toast") as HTMLElement).getByRole("button", { name: "Review" }),
    );
    expect(await dialog("Inbox")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "riffle" })).toBeNull();
  });
});

describe("card menu", () => {
  async function customIcon(name = /^config,/) {
    const card = await screen.findByRole("button", { name });
    fireEvent.contextMenu(card, { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Change icon…" }));
    const editor = within(await dialog("Card icon"));
    await userEvent.click(editor.getByRole("button", { name: "Custom" }));
    return editor;
  }

  async function uploadIcon(file: File, name?: RegExp) {
    const editor = await customIcon(name);
    fireEvent.change(editor.getByLabelText("Icon file"), { target: { files: [file] } });
    await userEvent.click(editor.getByRole("button", { name: "Save icon" }));
    return editor;
  }

  it("blocks uploads and saves when Pause starts with the picker open", async () => {
    const { live, push } = renderApp();
    const editor = await customIcon();
    const upload = editor.getByRole("button", { name: "Upload image" });
    expect(upload.hasAttribute("disabled")).toBe(false);
    vi.spyOn(live, "load").mockResolvedValue({ ...(await live.load()), pauseMode: "pause" });
    push({ type: "graph.changed", changeId: null });
    await waitFor(() => expect(upload.hasAttribute("disabled")).toBe(true));
    expect(editor.getByRole("button", { name: "Save icon" }).hasAttribute("disabled")).toBe(true);
  });

  it("stages 100 KB through the passkey route and reloads the demo map only after applying the icon", async () => {
    const { live, call } = renderApp();
    await room("Machines");
    const load = vi.spyOn(live, "load");
    const bytes = Uint8Array.from({ length: 100_000 }, (_, index) => index);
    await uploadIcon(new File([bytes], "icon.webp", { type: "image/webp" }), /^studio,/);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Card icon" })).toBeNull());
    expect(call.mock.calls).toEqual([
      [
        "card.stage_icon",
        { cardId: "studio", contentType: "image/webp", base64: Buffer.from(bytes).toString("base64") },
        { passkey: true },
      ],
      ["card.set_data", { cardId: "studio", icon: expect.stringMatching(/^image:blob:/) }, { passkey: true }],
    ]);
    expect(load).toHaveBeenCalledOnce();
    expect(
      tile(/^studio,/)
        .querySelector("img")
        ?.getAttribute("src"),
    ).toMatch(/^blob:/);
  });

  const file = () => new File(["same"], "icon.png", { type: "image/png" });
  const stage = ["card.stage_icon", { cardId: "config", contentType: "image/png", base64: "c2FtZQ==" }];

  it("retries with a passkey and stops at upload approval or failure", async () => {
    const { call } = renderApp();
    call
      .mockResolvedValueOnce({ ok: false, error: { code: "passkey", message: "Confirm." } })
      .mockResolvedValueOnce({ ok: false, askId: "ask-upload" as AskId });
    const editor = await uploadIcon(file());
    expect((await editor.findByRole("alert")).textContent).toBe(
      "Upload requested. After approval, save this image again.",
    );
    expect(screen.queryByText(/After them, select it here again/)).toBeNull();
    expect(call.mock.calls).toEqual([stage, [...stage, { passkey: true }]]);
    call.mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: "Invalid image." } });
    await userEvent.click(editor.getByRole("button", { name: "Save icon" }));
    await editor.findByText("Invalid image.");
    expect(call.mock.calls).toEqual([stage, [...stage, { passkey: true }], stage]);
  });

  it("reuses the approved image after reopening the picker and a temporary failure", async () => {
    const { live, call } = renderApp();
    await room("Sites");
    const load = vi.spyOn(live, "load");
    const icon = "image:" + crypto.randomUUID();
    call
      .mockResolvedValueOnce({ ok: true, data: { icon } })
      .mockResolvedValueOnce({ ok: false, askId: "ask-icon" as AskId });
    const editor = await uploadIcon(file());
    await editor.findByText("Approval requested. After approval, save the same file again in this tab.");
    expect(load).not.toHaveBeenCalled();
    await userEvent.click(editor.getByRole("button", { name: "Cancel" }));
    call.mockResolvedValueOnce({ ok: false, error: { code: "internal", message: "Try again" } });
    const reopened = await uploadIcon(file());
    await reopened.findByText("Try again");
    await userEvent.click(reopened.getByRole("button", { name: "Save icon" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Card icon" })).toBeNull());
    expect(call.mock.calls).toEqual([stage, ...Array(3).fill(["card.set_data", { cardId: "config", icon }])]);
    expect(load).toHaveBeenCalledOnce();
  });

  it("discards an invalid staged image and never applies a malformed upload response", async () => {
    const { call } = renderApp();
    const icon = "image:" + crypto.randomUUID();
    call
      .mockResolvedValueOnce({ ok: true, data: { icon } })
      .mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: "Image expired." } })
      .mockResolvedValueOnce({ ok: true, data: { icon: "builtin" } });
    const editor = await uploadIcon(file());
    await editor.findByText("Image expired.");
    await userEvent.click(editor.getByRole("button", { name: "Save icon" }));
    await editor.findByText("Kitshn did not return an image.");
    expect(call.mock.calls).toEqual([stage, ["card.set_data", { cardId: "config", icon }], stage]);
  });

  it("renames a card from the panel heading and keeps the name editor current", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^riffle/), { key: "Enter" });
    const panel = await dialog("riffle");
    fireEvent.doubleClick(within(panel).getByText("riffle", { selector: "h2 span" }));
    const input = within(panel).getByRole("textbox", { name: "Rename card" });
    fireEvent.change(input, { target: { value: "  Reading list " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("card.set_data", { cardId: "riffle", name: "Reading list" }),
    );
    const updated = await dialog("Reading list");
    expect((within(updated).getByLabelText("Name") as HTMLInputElement).value).toBe("Reading list");
  });
  it("holds the page while somebody renames a card in its heading", async () => {
    renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^config/), { key: "Enter" });
    const panel = await dialog("config");
    expect(reloadView().held).toBe(false);
    fireEvent.doubleClick(within(panel).getByText("config", { selector: "h2 span" }));
    expect(reloadView().held).toBe(true);
    fireEvent.keyDown(within(panel).getByRole("textbox", { name: "Rename card" }), { key: "Escape" });
    expect(reloadView().held).toBe(false);
  });
  it("opens on right-click with Open, Rename, Access Matrix, Move to… and Copy address, and no public shortcut", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.contextMenu(tile(/^riffle/), { clientX: 40, clientY: 40 });
    const menu = screen.getByRole("menu", { name: "riffle actions" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Open",
      "Rename or edit notes",
      "Change icon…",
      "Access Matrix",
      "Move to…",
      "View history",
      "Copy card ID",
      "Copy address",
      "Delete card",
    ]);
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: "Actions for riffle" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));
    const move = await dialog("Move riffle to…");
    // The dialog shows the access of the card as it is, read only, until a pill previews a move.
    expect(within(move).getByRole("group", { name: "Access after the change" })).toBeTruthy();
    expect(within(move).queryByRole("button", { name: /^Add a Member/ })).toBeNull();
    await userEvent.click(within(move).getByRole("button", { name: /^Games/ }));
    // Games asks dana: an empty Why sends the move with no intent.
    await userEvent.click(within(await dialog("Ask dana")).getByRole("button", { name: "Send request" }));
    expect(call).toHaveBeenCalledWith("card.move", { cardId: "riffle", toRoomId: "games" }, BY_MAP);
    // The move waits for dana as a pending Ask: its ghost shows in Games and the card stays.
    expect(await screen.findByRole("button", { name: /^riffle waits to move into Games/ })).toBeTruthy();

    fireEvent.contextMenu(tile(/^riffle, /), { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Access Matrix" }));
    expect(await dialog("Access for riffle")).toBeTruthy();
  });

  it("copies the stable ID of a named card", async () => {
    const user = userEvent.setup();
    renderApp();
    await room("Games");
    fireEvent.contextMenu(tile(/^Anthropic API/), { clientX: 40, clientY: 40 });
    await user.click(screen.getByRole("menuitem", { name: "Copy card ID" }));
    expect(await navigator.clipboard.readText()).toBe("anthropic-7f3a1b");
  });

  it("disables Copy address for a card with no address", async () => {
    renderApp();
    await room("Games");
    fireEvent.contextMenu(tile(/^secrets/), { clientX: 40, clientY: 40 });
    expect((screen.getByRole("menuitem", { name: "Copy address" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("topbar + menu", () => {
  it("lists what a person wants to do, and opens New Member for an invite", async () => {
    renderApp();
    await room("Games");
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    expect(
      within(screen.getByRole("menu", { name: "New" }))
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Put a page online",
      "Run an app",
      "Add a machine",
      "Invite someone",
      "New Room",
      "New Screen",
      "Something else",
    ]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Invite someone" }));
    expect(await dialog("Add someone")).toBeTruthy();
  });

  it("defaults Add machine to Private for a passkey-gated owner, omits roomId for Private, and passes chosen roomId", async () => {
    const { call } = renderApp();
    await room("Games");
    await openCreate("Add a machine");
    const form = await dialog("Add a machine");
    // Even though the demo owner's kitshn Wire needs a passkey, Private stays selected by default.
    expect(
      within(within(form).getByRole("group", { name: "Room" })).getByRole("button", {
        name: "Private",
        expanded: false,
      }),
    ).toBeTruthy();
    await userEvent.type(within(form).getByLabelText("Name (optional)"), "garage{Enter}");
    expect(call).toHaveBeenLastCalledWith("machine.join", { name: "garage" }, { passkey: true });
    expect((await within(form).findByLabelText("Join command")).textContent).toContain("kjt_demo0001");
    expect(within(form).getByText(/lands in Private/)).toBeTruthy();
    await userEvent.click(within(form).getByRole("button", { name: "Close" }));

    await openCreate("Add a machine");
    const again = await dialog("Add a machine");
    await userEvent.click(within(again).getByRole("button", { name: "Private" }));
    await userEvent.click(
      within(within(again).getByRole("group", { name: "Room" })).getByRole("button", { name: "Machines" }),
    );
    await userEvent.click(within(again).getByRole("button", { name: "Make join command" }));
    expect(call).toHaveBeenLastCalledWith("machine.join", { roomId: "machines" }, { passkey: true });
    expect(await within(again).findByText(/lands in Machines/)).toBeTruthy();
  });

  it("opens the new machine on the map from the join dialog once it is online", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    try {
      renderApp();
      await room("Games");
      await openCreate("Add a machine");
      const form = await dialog("Add a machine");
      await userEvent.type(within(form).getByLabelText("Name (optional)"), "garage{Enter}");
      await within(form).findByLabelText("Join command");
      // The demo join: the place card lands, then its daemon reports online.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await userEvent.click(await within(form).findByRole("button", { name: "Open machine" }));
      expect(screen.queryByRole("dialog", { name: "Add a machine" })).toBeNull();
      expect(await dialog("garage")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a refusal in Add machine and closes on an Ask", async () => {
    const { call } = renderApp();
    await room("Games");
    call.mockResolvedValueOnce({ ok: false, error: { code: "paused", message: "kitshn is paused." } });
    await openCreate("Add a machine");
    const form = await dialog("Add a machine");
    await userEvent.click(within(form).getByRole("button", { name: "Make join command" }));
    expect(await within(form).findByText("kitshn is paused.")).toBeTruthy();

    call.mockResolvedValueOnce({ ok: false, askId: "ask-join-1" as AskId });
    await userEvent.click(within(form).getByRole("button", { name: "Make join command" }));
    expect(screen.queryByRole("dialog", { name: "Add a machine" })).toBeNull();
  });

  it("defaults New Card to Private for a passkey-gated owner, creates in a chosen Room, and opens its panel", async () => {
    const { call } = renderApp();
    await room("Games");
    await openCreate("Something else");
    const form = await dialog("New Card");
    // The browser puts the cursor into the first field of a modal.
    expect(form.querySelector("input, button")).toBe(within(form).getByLabelText("Name"));
    expect(
      within(within(form).getByRole("group", { name: "Room" })).getByRole("button", {
        name: "Private",
        expanded: false,
      }),
    ).toBeTruthy();
    await userEvent.click(
      within(within(form).getByRole("group", { name: "Preset" })).getByRole("button", { name: "Vault" }),
    );
    await userEvent.type(within(form).getByLabelText("Name"), "flags");
    await userEvent.click(within(form).getByRole("button", { name: "Private" }));
    await userEvent.click(
      within(within(form).getByRole("group", { name: "Room" })).getByRole("button", { name: "Games" }),
    );
    await userEvent.click(within(form).getByRole("button", { name: "Create card" }));
    expect(call).toHaveBeenCalledWith("card.create", {
      name: "flags",
      roomId: "games",
      placeId: null,
      capabilities: { values_meta: {} },
    });
    expect(await dialog("flags")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "New Card" })).toBeNull();
  });

  it("creates an API proxy card with its name, and its panel offers the proxy config", async () => {
    const { call } = renderApp();
    await room("Games");
    await openCreate("Something else");
    const form = await dialog("New Card");
    await userEvent.click(
      within(within(form).getByRole("group", { name: "Preset" })).getByRole("button", { name: "API proxy" }),
    );
    await userEvent.type(within(form).getByLabelText("Name"), "OpenAI API");
    await userEvent.click(within(form).getByRole("button", { name: "Create card" }));
    expect(call).toHaveBeenCalledWith(
      "card.create",
      {
        name: "OpenAI API",
        roomId: "private",
        placeId: null,
        capabilities: { proxy: {} },
      },
      { passkey: true },
    );
    const panel = await dialog("OpenAI API");
    expect(within(panel).getByText("Not configured")).toBeTruthy();
    expect(within(panel).getByRole("form", { name: "Proxy config" })).toBeTruthy();
  });

  it("checks File paths before it sends", async () => {
    const { call } = renderApp();
    await room("Games");
    await openCreate("Something else");
    const form = await dialog("New Card");
    const nameField = within(form).getByLabelText("Name");
    const submit = within(form).getByRole("button", { name: "Create card" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    // Invalid relative paths are refused for File cards.
    await userEvent.click(within(form).getByRole("button", { name: "File" }));
    await userEvent.clear(nameField);
    await userEvent.type(nameField, "../secret");
    expect(submit.disabled).toBe(true);
    await userEvent.clear(nameField);
    await userEvent.type(nameField, "dir/");
    expect(submit.disabled).toBe(true);

    expect(call.mock.calls.map(([name]) => name)).not.toContain("card.create");
  });
});

describe("topbar menu", () => {
  it("keeps the status on the logo and in the open menu across a reconnect", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const subscribe = vi.spyOn(source, "subscribe");
    render(<App demo={false} source={source} />);
    await room("Games");
    const brand = screen.getByRole("button", { name: "Kitshn map" });
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    const menu = within(screen.getByRole("menu", { name: "Panels" }));
    const onStatus = subscribe.mock.calls[0]![1];
    for (const [state, label] of [
      ["open", "Live"],
      ["closed", "Offline"],
      ["connecting", "Reconnecting…"],
    ] as const) {
      act(() => onStatus(state));
      expect(within(brand).getByRole("img", { name: label })).toBeTruthy();
      expect(document.getElementById(brand.getAttribute("aria-describedby")!)?.textContent).toContain(label);
      expect(menu.getByText(label).querySelector(".dot")?.getAttribute("aria-hidden")).toBe("true");
      expect(menu.queryByRole("img", { name: label })).toBeNull();
    }
  });

  it("skips section headings with the keyboard and returns focus to Menu", async () => {
    renderApp();
    await room("Games");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    const trigger = screen.getByRole("button", { name: "Menu" });
    await userEvent.click(trigger);
    const menu = within(screen.getByRole("menu", { name: "Panels" }));
    expect(menu.getByText("Demo")).toBeTruthy();
    const workspace = within(menu.getByRole("group", { name: "Workspace" }));
    const system = within(menu.getByRole("group", { name: "System" }));
    expect(system.getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    expect(menu.queryByRole("menuitem", { name: "Undo" })).toBeNull();
    expect(document.activeElement).toBe(menu.getByRole("menuitem", { name: "Command palette" }));
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(menu.getByRole("menuitem", { name: "Show as List" }));
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(workspace.getByRole("menuitem", { name: "Who" }));
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(menu.getByRole("menuitem", { name: "Pause or lock down…" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("returns to Menu after opening the palette over a menu item", async () => {
    renderApp();
    await room("Games");
    const trigger = screen.getByRole("button", { name: "Menu" });
    await userEvent.click(trigger);
    await userEvent.keyboard("{ArrowDown}");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await dialog("Command palette");
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("keeps keyboard focus on Menu when Undo disappears", async () => {
    renderApp();
    await room("Games");
    await openCreate("New Room");
    const form = await dialog("New Room");
    await userEvent.type(within(form).getByLabelText("Name"), "Garden");
    await userEvent.click(within(form).getByRole("button", { name: "Create Room" }));
    await room("Garden");
    const undo = await screen.findByRole("button", { name: "Undo" });
    act(() => undo.focus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(undo.isConnected).toBe(false));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Menu" }));
  });
});

describe("⌘K palette", () => {
  it("opens with ⌘K, filters Rooms, cards, Members and actions, and runs the highlighted one", async () => {
    renderApp();
    await room("Games");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await dialog("Command palette");
    const find = within(palette).getByRole("combobox");
    expect(document.activeElement).toBe(find);
    await userEvent.type(find, "new room");
    expect(
      within(palette)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["New Room"]);
    await userEvent.keyboard("{Enter}");
    expect(await dialog("New Room")).toBeTruthy();
  });

  it("ranks a panel whose name is the query above one that only lists it as a keyword", async () => {
    renderApp();
    await room("Games");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await dialog("Command palette");
    await userEvent.type(within(palette).getByRole("combobox"), "Machines");
    const options = within(palette)
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(options[0]).toBe("Open Machines");
    expect(options).toContain("Open Who");
    expect(within(palette).getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");
  });

  it("opens the Plugins panel with Open Plugins", async () => {
    renderApp();
    await room("Games");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await dialog("Command palette");
    await userEvent.type(within(palette).getByRole("combobox"), "open plugins");
    expect(
      within(palette)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Open Plugins"]);
    await userEvent.keyboard("{Enter}");
    const panel = await dialog("Plugins");
    expect(await within(panel).findByRole("region", { name: "Edge plugins" })).toBeTruthy();
  });

  it("groups the entries under headings, each with an icon", async () => {
    renderApp();
    await room("Games");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await dialog("Command palette");
    const groups = within(palette)
      .getAllByRole("group")
      .map((group) => group.getAttribute("aria-label"));
    // An empty query shows at most 50 entries, so the last heading may fall past the cut.
    expect(groups.slice(0, 5)).toEqual(["Manage", "Views", "Panels", "Rooms", "Open · Cards"]);
    for (const option of within(palette).getAllByRole("option"))
      expect(option.querySelector(".palette-icon")?.firstElementChild).toBeTruthy();
    const query = within(palette).getByRole("combobox");
    for (const heading of ["Manage", "Open · Cards"]) {
      fireEvent.change(query, { target: { value: heading } });
      expect(within(palette).getByRole("group", { name: heading })).toBeTruthy();
    }
    fireEvent.change(query, { target: { value: "sam" } });
    expect(
      within(palette)
        .getAllByRole("group")
        .map((group) => group.getAttribute("aria-label")),
    ).toEqual(["Members"]);
  });

  it("moves with the arrow keys and highlights a Member", async () => {
    renderApp();
    await room("Games");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const palette = await dialog("Command palette");
    await userEvent.type(within(palette).getByRole("combobox"), "sam");
    const options = within(palette).getAllByRole("option");
    expect(options.map((option) => option.getAttribute("aria-selected"))).toEqual(["true"]);
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect((await room("Games")).classList.contains("lit")).toBe(true);
    expect((await room("Machines")).classList.contains("dim")).toBe(true);
  });
});

describe("live jobs and passkey toasts", () => {
  it("shows a badge on the card and announces a card-less job in a persistent live region", async () => {
    const { push } = renderApp();
    await room("Games");
    const progress = screen.getByRole("status", { name: "Background activity" });
    expect(progress.textContent).toBe("");
    push({
      type: "job.updated",
      jobId: "j1",
      state: "running",
      cardId: "riffle",
      kind: "deploy",
      progress: "layer 2/4",
    });
    const riffle = tile(/^riffle/);
    expect(riffle.getAttribute("aria-label")).toMatch(/deploy · running$/);
    expect(within(riffle).getByText("deploy · running").className).toContain("info");
    expect(within(riffle).getByText("layer 2/4")).toBeTruthy();
    push({
      type: "job.updated",
      jobId: "j1",
      state: "failed",
      cardId: "riffle",
      kind: "deploy",
      progress: "pull failed",
    });
    expect(within(tile(/^riffle/)).getByText("deploy · failed").className).toContain("coral");

    push({
      type: "job.updated",
      jobId: "j2",
      state: "queued",
      cardId: null,
      kind: "exec.run",
      progress: null,
    });
    expect(within(progress).getByText("1 job running")).toBeTruthy();
    push({
      type: "job.updated",
      jobId: "j2",
      state: "succeeded",
      cardId: null,
      kind: "exec.run",
      progress: null,
    });
    expect(screen.getByRole("status", { name: "Background activity" })).toBe(progress);
    expect(progress.textContent).toBe("");
  });

  it("offers a Confirm passkey toast action that handles both a blocked popup and a completed handshake", async () => {
    const { call } = renderApp();
    await room("Games");
    call.mockRejectedValueOnce(
      new Error("Passkey confirmation needed: allow popups or open /op/passkey/start in a new tab."),
    );
    await openCreate("New Room");
    const form = await dialog("New Room");
    await userEvent.type(within(form).getByLabelText("Name"), "Locked");
    await userEvent.click(within(form).getByRole("button", { name: "Create Room" }));

    const confirm = await screen.findByRole("button", { name: "Confirm passkey" });
    const toast = confirm.closest(".toast") as HTMLElement;
    expect(toast).toBeTruthy();
    const open = vi.spyOn(window, "open").mockReturnValueOnce(null);
    await userEvent.click(confirm);
    expect(open).toHaveBeenCalledWith(
      "/op/passkey/start?popup=1",
      "kitshn-passkey",
      "popup,width=520,height=680",
    );
    expect(await within(toast).findByText(/Confirm your passkey first: allow popups/i)).toBeTruthy();

    open.mockImplementationOnce(() => {
      queueMicrotask(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: window.location.origin,
            data: { type: "kitshn:passkey-ready" },
          }),
        );
      });
      return { closed: false, close: vi.fn() } as unknown as Window;
    });
    await userEvent.click(within(toast).getByRole("button", { name: "Confirm passkey" }));
    expect(await within(toast).findByText("Passkey confirmed — retry your change.")).toBeTruthy();
  });
});

describe("login prompts", () => {
  /** A fetch of `path` that redirects to Access once, then answers ok. Every other path goes to the real fetch. */
  function redirectOnce(path: string) {
    const real = globalThis.fetch;
    let redirected = false;
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (input !== path) return real(input, init);
      if (redirected) return new Response(JSON.stringify({ ok: true, data: {} }));
      redirected = true;
      return { type: "opaqueredirect", status: 0 } as Response;
    });
  }
  const ready = (type: string) =>
    window.dispatchEvent(new MessageEvent("message", { origin: window.location.origin, data: { type } }));

  it("opens the passkey popup only on Confirm passkey, then retries the waiting request", async () => {
    renderApp();
    await room("Games");
    const fetch = redirectOnce("/op/passkey/pause.set");
    const open = vi
      .spyOn(window, "open")
      .mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
    const call = callOp("pause.set", { paused: true }, { passkey: true });
    const prompt = await dialog("Confirm your passkey");
    expect(
      within(prompt).getByText("Your passkey confirmation is needed to finish this action."),
    ).toBeTruthy();
    expect(document.activeElement).toBe(within(prompt).getByRole("button", { name: "Confirm passkey" }));
    expect(open).not.toHaveBeenCalled();

    await userEvent.click(within(prompt).getByRole("button", { name: "Confirm passkey" }));
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "/op/passkey/start?popup=1",
      "kitshn-passkey",
      "popup,width=520,height=680",
    );
    expect(within(prompt).getByRole("link", { name: "Open passkey page" })).toBeTruthy();
    await act(() => ready("kitshn:passkey-ready"));
    expect(await call).toEqual({ ok: true, data: {} });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirm your passkey" })).toBeNull());
    expect(fetch.mock.calls.filter(([url]) => url === "/op/passkey/pause.set")).toHaveLength(2);
  });

  it("shows an expired session as a Sign in dialog above an open modal, and Cancel or close fails the request with no popup", async () => {
    renderApp();
    await room("Games");
    await openCreate("New Room");
    await dialog("New Room");
    redirectOnce("/op/pause.set");
    const open = vi.spyOn(window, "open");
    const call = callOp("pause.set", { paused: true }).catch((error: unknown) => error);
    const prompt = await dialog("Sign in again");
    expect(
      within(prompt).getByText("Your login session expired. Sign in to finish this action."),
    ).toBeTruthy();
    expect(within(prompt).getByRole("button", { name: "Sign in" })).toBeTruthy();
    await userEvent.click(within(prompt).getByRole("button", { name: "Cancel" }));
    expect(await call).toMatchObject({ status: 401, message: SESSION_EXPIRED });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Sign in again" })).toBeNull());
    expect(open).not.toHaveBeenCalled();

    redirectOnce("/op/passkey/pause.set");
    const closed = callOp("pause.set", { paused: true }, { passkey: true }).catch((error: unknown) => error);
    const passkey = await dialog("Confirm your passkey");
    fireEvent(passkey, new Event("close"));
    expect(await closed).toMatchObject({ status: 401, message: "Passkey confirmation cancelled." });
    expect(open).not.toHaveBeenCalled();
  });
});

describe("a map without a Card", () => {
  /** What somebody without control over the map sees. */
  async function visit(rooms: RoomsSnapshot["graph"]["rooms"]) {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const load = async () => {
      const snapshot = await source.load();
      const members = snapshot.graph.members.filter(({ id }) => id === snapshot.viewer);
      return { ...snapshot, admin: false, graph: { cards: [], rooms, members, wires: [] } };
    };
    render(<App demo source={{ ...source, load }} />);
    await screen.findByRole("button", { name: "Fit" });
  }
  const said = () => screen.queryByText("Nothing is shared with you yet.");

  it("says that nothing is shared, with no Room on it", async () => {
    await visit([]);
    expect(said()).toBeTruthy();
  });
  it("says nothing over an empty Room that somebody shared", async () => {
    await visit([{ id: "shed" as RoomId, name: "Shed", parentRoomId: null }]);
    expect(await screen.findByRole("button", { name: /^Shed/ })).toBeTruthy();
    expect(said()).toBeNull();
  });
});

it("says on the map how a change ended whose dialog somebody left", async () => {
  renderApp();
  await room("Games");
  act(() => tellLate("The change that you did not wait for went through."));
  expect(await screen.findByText("The change that you did not wait for went through.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByText(/did not wait for/)).toBeNull();
});
