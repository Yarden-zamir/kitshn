// The operational panels in `?demo=1`, opened from the topbar Panels menu of the whole app.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { showCardView } from "../lib/prefs.ts";
import { reloadView } from "../lib/reload.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { RoomsSource } from "../rooms/source.ts";

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

function renderApp(patch: (source: RoomsSource) => RoomsSource = (source) => source) {
  const source = patch(demoRoomsSource({ latencyMs: 0, live: false }));
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { call, source };
}

async function openPanel(label: string) {
  await screen.findByRole("region", { name: "Room Games" });
  await userEvent.click(screen.getByRole("button", { name: "Menu" }));
  await userEvent.click(
    within(screen.getByRole("menu", { name: "Panels" })).getByRole("menuitem", { name: label }),
  );
  return screen.getByRole("dialog", { name: label });
}

describe("Activity on one card", () => {
  it("opens from History in the card panel, and narrows to a state and a person", async () => {
    renderApp();
    const games = await screen.findByRole("region", { name: "Room Games" });
    await userEvent.click(within(games).getByRole("button", { name: /^minecraft/ }));
    const card = await screen.findByRole("dialog", { name: "minecraft" });
    await userEvent.click(within(card).getByRole("button", { name: "History" }));
    expect(window.location.hash).toBe("#activity/minecraft");
    expect(screen.queryByRole("dialog", { name: "minecraft" })).toBeNull();
    const pick = async (menu: string, choice: string) => {
      await userEvent.click(within(filters).getByRole("button", { name: menu }));
      await userEvent.click(await screen.findByRole("menuitem", { name: choice }));
    };
    const filters = await screen.findByRole("group", { name: "Filters" });
    const grant = () => screen.queryByRole("button", { name: /^dana gave sam control on minecraft/ });
    const backup = () => screen.queryByRole("button", { name: /backed up minecraft/ });
    await waitFor(() => expect(grant()).toBeTruthy());
    expect(backup()).toBeTruthy();
    await pick("Any state", "Can be undone");
    await waitFor(() => expect(backup()).toBeNull());
    expect(grant()).toBeTruthy();
    await pick("Can be undone", "Any state");
    await pick("Anybody", "dana");
    await waitFor(() => expect(backup()).toBeNull());
    await pick("minecraft", "Room Home lab");
    expect(window.location.hash).toBe("#activity/room/home-lab");
    expect(await screen.findByText("No entry matches.")).toBeTruthy();
  });

  it("opens the output of a failed run from its details", async () => {
    window.history.replaceState(null, "", "/#activity/riffle");
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: /tried to run .*manage\.py backfill/ }));
    expect(await screen.findByRole("region", { name: "Command" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Output" }));
    await waitFor(() => expect(screen.getAllByText("EXIT 3", { exact: true }).length).toBeGreaterThan(1));
  });
});

describe("Backups", () => {
  it("lists backup and restore runs by card, without deploys, and starts a backup", async () => {
    renderApp();
    const panel = await openPanel("Backups");
    const riffle = await within(panel).findByRole("region", { name: "Backups of riffle" });
    expect(within(riffle).getAllByText("backup · succeeded")).toHaveLength(2);
    expect(within(panel).queryByText(/deploy/)).toBeNull();
    expect(within(panel).getByText(/snapshot 3\.4 GB/)).toBeTruthy();
    expect(within(panel).getByText("backup · failed").className).toContain("coral");
    await userEvent.click(within(riffle).getByRole("button", { name: "Back up now" }));
    expect(await within(riffle).findByText("backup · running")).toBeTruthy();
    expect(within(panel).getByText("Backup of riffle started.")).toBeTruthy();
    await userEvent.click(within(riffle).getAllByRole("button", { name: "Restore…" })[0]!);
    await userEvent.click(within(riffle).getByRole("button", { name: "Restore" }));
    expect(await within(riffle).findByText("restore · running")).toBeTruthy();
  });
});

describe("Machines", () => {
  it("shows each machine LED and makes a Linux / macOS and a Windows join command that shows once", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderApp();
    const panel = await openPanel("Machines");
    const studio = await within(panel).findByRole("listitem", { name: "studio" });
    expect(within(studio).getByRole("img", { name: "Agent connected" })).toBeTruthy();
    expect(within(studio).getByText("3.0.0")).toBeTruthy();
    expect(
      within(within(panel).getByRole("listitem", { name: "pi" })).getByRole("img", {
        name: "Agent disconnected",
      }),
    ).toBeTruthy();

    await userEvent.click(within(panel).getByRole("button", { name: "+ Add machine" }));
    const join = await screen.findByRole("dialog", { name: "Add a machine" });
    await userEvent.type(within(join).getByLabelText("Name (optional)"), "garage");
    await userEvent.click(within(join).getByRole("button", { name: "Make join command" }));
    const command = await within(join).findByLabelText("Join command");
    expect(command.textContent).toBe(
      `curl -fsSL ${window.location.origin}/join | sh -s -- kjt_demo0001 ${window.location.origin}`,
    );
    expect(within(join).getByText(/Remote commands run as the user who runs this installer/)).toBeTruthy();
    await userEvent.click(within(join).getByRole("button", { name: "Copy the join command" }));
    expect(writeText).toHaveBeenLastCalledWith(command.textContent);

    const os = within(join).getByRole("group", { name: "Operating system of the new machine" });
    await userEvent.click(within(os).getByRole("button", { name: "Windows" }));
    expect(command.textContent).toBe(
      `& ([scriptblock]::Create((irm ${window.location.origin}/join/windows.ps1))) kjt_demo0001 ${window.location.origin}`,
    );
    await userEvent.click(within(join).getByRole("button", { name: "Copy the join command" }));
    expect(writeText).toHaveBeenLastCalledWith(command.textContent);
    await userEvent.click(within(os).getByRole("button", { name: "Linux / macOS" }));
    expect(command.textContent).toMatch(/^curl -fsSL /);

    await userEvent.click(within(join).getByRole("button", { name: "Close" }));
    expect(screen.queryByLabelText("Join command")).toBeNull();
  });

  it("connects a machine again: the old computer stays until the command runs, then its apps wait for a deploy", async () => {
    renderApp();
    const panel = await openPanel("Machines");
    const studio = await within(panel).findByRole("listitem", { name: "studio" });
    await userEvent.click(within(studio).getByRole("button", { name: "Details of studio" }));
    await userEvent.click(within(studio).getByRole("button", { name: "Connect again…" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Connect studio again" }));
    expect(dialog.getByText(/studio stays connected until then/)).toBeTruthy();
    await userEvent.click(dialog.getByRole("button", { name: "Make join command" }));
    expect((await dialog.findByLabelText("Join command")).textContent).toContain("kjt_demo0001");
    expect(dialog.getByText("studio stays connected until you run the command.")).toBeTruthy();
    // The code goes when this tab reloads.
    expect(reloadView().held).toBe(true);
    await userEvent.click(dialog.getByRole("button", { name: "Close" }));
    expect(reloadView().held).toBe(false);
  });
});

describe("one machine view", () => {
  it("shows read-only sets, plugins and cards, and disables Remove while cards run there", async () => {
    renderApp();
    const panel = await openPanel("Machines");
    const studio = await within(panel).findByRole("listitem", { name: "studio" });
    await userEvent.click(within(studio).getByRole("button", { name: "Details of studio" }));
    const detail = within(studio).getByRole("group", { name: "Machine studio" });
    expect(await within(detail).findByRole("list", { name: "Loaded plugins" })).toBeTruthy();
    expect(within(detail).getByText("daemon 3.0.0")).toBeTruthy();
    const sets = within(detail).getByRole("list", { name: "Sets of studio" });
    expect(
      within(sets)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["agents", "Deploy machines", "Docker", "Linux", "Machines"]);
    expect(within(sets).queryByRole("button")).toBeNull();
    const cards = within(detail).getByRole("region", { name: "Cards configured on studio" });
    expect(within(cards).getAllByRole("button").length).toBeGreaterThan(0);
    expect((within(detail).getByRole("button", { name: "Remove…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("shows the same machine view in the card panel of a place card, and opens a card on it", async () => {
    renderApp();
    await screen.findByRole("region", { name: "Room Machines" });
    fireEvent.keyDown(screen.getByRole("button", { name: /^studio/ }), { key: "Enter" });
    const panel = await screen.findByRole("dialog", { name: "studio" });
    const detail = await within(panel).findByRole("group", { name: "Machine studio" });
    expect(within(detail).getByRole("list", { name: "Sets of studio" })).toBeTruthy();
    expect(await within(detail).findByRole("list", { name: "Loaded plugins" })).toBeTruthy();
    expect(within(detail).getByRole("button", { name: "Connect again…" })).toBeTruthy();
    // The Access Matrix of the card stays under its machine view.
    expect(within(panel).getByRole("dialog", { name: "Access for studio" })).toBeTruthy();
    const cards = within(detail).getByRole("region", { name: "Cards configured on studio" });
    const [first] = within(cards).getAllByRole("button");
    if (!first) throw new Error("studio runs no card");
    const name = first.textContent ?? "";
    await userEvent.click(first);
    expect(await screen.findByRole("dialog", { name })).toBeTruthy();
  });
});

describe("Plugins", () => {
  it("shows the edge plugins, an off plugin with its reason, and the plugins of each machine", async () => {
    renderApp();
    const panel = await openPanel("Plugins");
    const github = await within(panel).findByRole("listitem", { name: "github" });
    expect(within(github).getByText("Off: DEPLOY_OWNER_IDS is not set.")).toBeTruthy();
    const studio = within(panel).getByRole("group", { name: "Machine studio" });
    expect(within(studio).getByRole("listitem", { name: "t3" })).toBeTruthy();
    expect(within(studio).getByRole("listitem", { name: "compose" })).toBeTruthy();
    const pi = within(panel).getByRole("group", { name: "Machine pi" });
    expect(within(pi).getByText("OFFLINE")).toBeTruthy();
  });
});

describe("Library", () => {
  it("searches files and sites, opens one as a card, and deletes its files after a confirm", async () => {
    renderApp();
    const panel = await openPanel("Library");
    const list = await within(panel).findByRole("list", { name: "Files and sites" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.getAttribute("aria-label")),
    ).toEqual(["trek-site", "field-app", "handbook", "notes.html", "trip.mp4"]);
    const trek = within(list).getByRole("listitem", { name: "trek-site" });
    expect(within(trek).getByText("PUBLIC")).toBeTruthy();
    expect(within(trek).getByRole("link", { name: "https://trek.example.com" })).toBeTruthy();

    await userEvent.type(within(panel).getByRole("searchbox", { name: "Search the Library" }), "trip");
    const trip = within(list).getByRole("listitem", { name: "trip.mp4" });
    await userEvent.click(within(trip).getByRole("button", { name: "Delete files…" }));
    await userEvent.click(within(trip).getByRole("button", { name: "Delete files" }));
    expect(await within(panel).findByText("Deleted the files of trip.mp4.")).toBeTruthy();

    await userEvent.click(within(trip).getByRole("button", { name: "Open" }));
    expect(screen.getByRole("dialog", { name: "trip.mp4" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Library" })).toBeNull();
  });
});

describe("Ports & repos", () => {
  it("opens a port door with a Wire of everyone and allows a waiting preview run", async () => {
    const { call } = renderApp();
    const panel = await openPanel("Ports & repos");
    const minecraft = within(panel).getByRole("listitem", { name: "minecraft" });
    const door = within(minecraft).getByRole("switch", { name: "Door open" }) as HTMLInputElement;
    expect(door.checked).toBe(false);
    await userEvent.click(door);
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ targetKind: "card", targetId: "minecraft", who: "everyone", level: "view" }),
    );
    await waitFor(() => expect(door.checked).toBe(true));

    const repo = within(panel).getByRole("generic", { name: "Repo example/riffle" });
    const run = await within(repo).findByRole("listitem", { name: "PR #88 Fix feed paging" });
    expect(within(run).getByText(/octo-contrib/)).toBeTruthy();
    await userEvent.click(within(run).getByRole("button", { name: "Allow" }));
    expect(await within(repo).findByText("Run 9120044711 reruns with the preview gate open.")).toBeTruthy();
    expect(await within(repo).findByText("No preview run waits.")).toBeTruthy();
  });
});

describe("Settings", () => {
  it("removes a push device, snoozes and unmutes a kind, and signs out everywhere after a confirm", async () => {
    renderApp();
    const panel = await openPanel("Settings");
    const devices = await within(panel).findByRole("list", { name: "Push devices" });
    await userEvent.click(within(devices).getByRole("button", { name: "Remove" }));
    expect(await within(panel).findByText("No device gets pushes.")).toBeTruthy();

    const asks = await within(panel).findByRole("listitem", { name: "Requests" });
    await userEvent.click(within(asks).getByRole("button", { name: "Snooze 1h" }));
    expect(await within(asks).findByText(/^Snoozed until/)).toBeTruthy();
    const feed = within(panel).getByRole("list", { name: "Feed" });
    expect(within(feed).getByText("MUTED")).toBeTruthy();
    await userEvent.click(within(asks).getByRole("button", { name: "Unmute" }));
    expect(await within(asks).findByText("On")).toBeTruthy();

    const again = within(panel).getByRole("group", { name: "Ring again about the same thing" });
    const after = (name: string) => within(again).getByRole("button", { name });
    expect(after("After 6 hours").getAttribute("aria-pressed")).toBe("true");
    expect(within(panel).getByText(/rings your phone once in 6 hours\./).textContent).toContain(
      "Health and the card always show the state at once.",
    );
    await userEvent.click(after("Each time"));
    expect(await within(panel).findByText(/^Your phone rings each time/)).toBeTruthy();

    await userEvent.click(within(panel).getByRole("button", { name: "Sign out everywhere…" }));
    await userEvent.click(within(panel).getByRole("button", { name: "Yes, sign out everywhere" }));
    expect(await within(panel).findByText("Signed out of 3 sites.")).toBeTruthy();
  });

  it("keeps the display preferences in kitshn.ui.prefs and tells the map with kitshn-ui-prefs", async () => {
    renderApp();
    let events = 0;
    const listen = () => (events += 1);
    window.addEventListener("kitshn-ui-prefs", listen);
    const panel = await openPanel("Settings");
    const display = within(panel).getByRole("region", { name: "Map and display" });
    const favicons = within(display).getByRole("switch", {
      name: "Show favicons for automatic icons",
    }) as HTMLInputElement;
    const snap = within(display).getByRole("switch", { name: "Snap rooms to grid" }) as HTMLInputElement;
    expect(favicons.checked).toBe(true);
    expect(snap.checked).toBe(false);
    await userEvent.click(favicons);
    await userEvent.click(snap);
    await userEvent.click(within(display).getByRole("button", { name: "Hand" }));
    await userEvent.click(
      within(within(display).getByRole("group", { name: "Overview mode below" })).getByRole("button", {
        name: "55%",
      }),
    );
    await userEvent.click(
      within(within(display).getByRole("group", { name: "Live previews above" })).getByRole("button", {
        name: "100%",
      }),
    );
    const stored = {
      screen: null,
      roomsViews: {},
      cardViews: [],
      wantedViews: [],
      knowsViews: false,
      favicons: false,
      livePreviews: true,
      tooltips: true,
      snapRoomsToGrid: true,
      defaultPanMode: "hand",
      overviewBelow: 0.55,
      livePreviewsAbove: 1,
      pendingOnMap: true,
      envAlerts: true,
    };
    expect(JSON.parse(localStorage.getItem("kitshn.ui.prefs") ?? "null")).toEqual(stored);
    expect(events).toBe(5);
    window.removeEventListener("kitshn-ui-prefs", listen);

    act(() => showCardView("machines", true));
    await userEvent.click(within(display).getByRole("button", { name: "Reset defaults" }));
    expect(JSON.parse(localStorage.getItem("kitshn.ui.prefs") ?? "null")).toMatchObject({
      // A view that they added is no setting of the display.
      cardViews: ["machines"],
      favicons: true,
      snapRoomsToGrid: false,
      defaultPanMode: "select",
      overviewBelow: 0.65,
      livePreviewsAbove: 0.65,
    });
    expect(snap.checked).toBe(false);
    await userEvent.click(favicons);
    await userEvent.click(snap);
    await userEvent.click(within(display).getByRole("button", { name: "Hand" }));

    await userEvent.click(within(display).getByRole("button", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(within(display).getByRole("button", { name: "Dark" }).getAttribute("aria-pressed")).toBe("true");

    await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
    const again = await openPanel("Settings");
    expect(
      (within(again).getByRole("switch", { name: "Show favicons for automatic icons" }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    expect(
      (within(again).getByRole("switch", { name: "Snap rooms to grid" }) as HTMLInputElement).checked,
    ).toBe(true);
    expect(within(again).getByRole("button", { name: "Hand" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the state of the installation and jumps to Plugins, and opens the Pause dialog", async () => {
    renderApp();
    const panel = await openPanel("Settings");
    const runtime = within(panel).getByRole("region", { name: "This installation" });
    expect(await within(runtime).findByText("3.0.0-demo")).toBeTruthy();
    expect(
      within(runtime).getByRole("button", { name: /Machines do not update themselves 2 of 3/ }),
    ).toBeTruthy();
    expect(await within(runtime).findByRole("button", { name: /1 app without a backup/ })).toBeTruthy();
    // They are states, not switches.
    expect(within(runtime).queryByRole("switch")).toBeNull();
    await userEvent.click(within(runtime).getByRole("button", { name: "Inspect plugins →" }));
    expect(await screen.findByRole("dialog", { name: "Plugins" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();

    const settings = await openPanel("Settings");
    await userEvent.click(within(settings).getByRole("button", { name: "Pause or lock down…" }));
    expect(await screen.findByRole("dialog", { name: "Pause kitshn" })).toBeTruthy();
  });
});

describe("Copies", () => {
  const owners = async (admin: boolean, viewer?: string) => {
    renderApp((source) => ({
      ...source,
      load: async () => {
        const snapshot = await source.load();
        return { ...snapshot, admin, viewer: (viewer ?? snapshot.viewer) as typeof snapshot.viewer };
      },
    }));
    const panel = await openPanel("Settings");
    await within(panel).findByRole("list", { name: "Feed" });
    return within(panel).queryByRole("region", { name: "Copies" });
  };

  it("shows for an owner in person, also when their Wire asks for a passkey", async () => {
    expect(await owners(true)).toBeTruthy();
    cleanup();
    expect(await owners(false)).toBeTruthy();
  });

  it("shows for nobody else, not even for an admin who does not own kitshn", async () => {
    expect(await owners(false, "sam")).toBeNull();
    cleanup();
    expect(await owners(true, "sam")).toBeNull();
  });
});

describe("panel menu", () => {
  it("tells an owner whose share needs an approval why Machines and Plugins stay closed, and reads neither", async () => {
    const read = vi.fn(() => Promise.reject(new Error("refused")));
    renderApp((source) => ({
      ...source,
      panels: { ...source.panels, machines: read, plugins: read },
      load: async () => {
        const all = await source.load();
        const asks = all.graph.members.find(({ id }) => id !== all.viewer)!.id;
        const wires = all.graph.wires.map((wire) => (wire.targetId === "kitshn" ? { ...wire, asks } : wire));
        return { ...all, admin: false, graph: { ...all.graph, wires } };
      },
    }));
    await screen.findByRole("region", { name: "Room Games" });
    for (const name of ["Machines", "Plugins"]) {
      await userEvent.click(screen.getByRole("button", { name: "Menu" }));
      await userEvent.click(screen.getByRole("menuitem", { name }));
      const panel = screen.getByRole("dialog", { name });
      expect(within(panel).getByText(/^Your share asks for more than your own passkey/)).toBeTruthy();
      expect(within(panel).queryByRole("button", { name: "Retry" })).toBeNull();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("says in the menus what a viewer may not do, and why", async () => {
    renderApp((source) => ({
      ...source,
      load: async () => ({ ...(await source.load()), viewer: "dana" as never, admin: false }),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Actions for riffle" }));
    const card = within(screen.getByRole("menu", { name: /riffle/ }));
    for (const name of [/^Rename or edit notes/, /^Move to…/, /^Delete card/]) {
      const item = card.getByRole("menuitem", { name });
      expect(item).toHaveProperty("disabled", true);
      expect(item.textContent).toMatch(/Needs control on/);
    }
    expect(card.queryByRole("menuitem", { name: /Change icon/ })).toBeNull();
    expect(card.getByRole("menuitem", { name: "Open" })).toHaveProperty("disabled", false);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    const room = screen.getByRole("menuitem", { name: /^New Room/ });
    expect([room.hasAttribute("disabled"), room.textContent]).toEqual([
      true,
      expect.stringContaining("Needs control on"),
    ]);
  });

  it("hides the panels of an owner and Sign out everywhere from a viewer who is no owner", async () => {
    renderApp((source) => ({
      ...source,
      load: async () => ({ ...(await source.load()), viewer: "dana" as never, admin: false }),
    }));
    await screen.findByRole("region", { name: "Room Games" });
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    const items = within(screen.getByRole("menu", { name: "Panels" })).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Command palette⌘K",
      "Show as List",
      "Who",
      "Library",
      "Backups",
      "Ports & repos",
      "Settings",
    ]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    const panel = screen.getByRole("dialog", { name: "Settings" });
    await within(panel).findByRole("list", { name: "Feed" });
    expect(within(panel).queryByRole("group", { name: "Sign out everywhere" })).toBeNull();
    expect(within(panel).queryByRole("region", { name: "This installation" })).toBeNull();
    expect(within(panel).getByRole("region", { name: "Security and sessions" })).toBeTruthy();
  });
});
