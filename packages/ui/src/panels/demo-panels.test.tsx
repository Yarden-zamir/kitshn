// The operational panels in `?demo=1`, opened from the topbar Panels menu and the ⌘K palette of the whole app.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { RoomsSource } from "../rooms/source.ts";

beforeEach(() => localStorage.clear());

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

describe("History", () => {
  // The demo's newest entry is 5 minutes old, so near local midnight it falls on yesterday. Only `Date` is faked:
  // the demo latency and userEvent keep their real timers.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const midday = new Date();
    midday.setHours(12, 0, 0, 0);
    vi.setSystemTime(midday);
  });
  afterEach(() => vi.useRealTimers());

  const rows = (panel: HTMLElement) =>
    within(within(panel).getByRole("list", { name: "History" }))
      .getAllByRole("listitem")
      .map((item) => item.getAttribute("aria-label"));

  it("lists changes, jobs and Asks by day, and filters by search, category and status", async () => {
    renderApp();
    const panel = await openPanel("History");
    await within(panel).findByRole("listitem", { name: "Granted Everyone VIEW on trek-site" });
    expect(within(panel).getByText("Today")).toBeTruthy();
    expect(rows(panel)).toEqual(
      expect.arrayContaining([
        "Ran an Action on riffle",
        "Asked to run compose.deploy on riffle",
        "Backed up riffle",
        "Created Room Games",
      ]),
    );

    await userEvent.type(within(panel).getByRole("searchbox", { name: "Search History" }), "trek");
    expect(rows(panel)).toEqual(["Granted Everyone VIEW on trek-site"]);
    await userEvent.click(within(panel).getByRole("button", { name: "Clear search" }));

    const categories = within(panel).getByRole("group", { name: "Category" });
    await userEvent.click(within(categories).getByRole("button", { name: /^Failures/ }));
    // A failed and a lost run, a failed deploy, a denied and an expired Ask, a failed backup; never the Ask that its
    // caller canceled.
    await waitFor(() =>
      expect(rows(panel).sort()).toEqual([
        "Asked to run exec.run on riffle",
        "Asked to run values.set on config",
        "Backed up photos",
        "Deployed riffle",
        "Ran a command on riffle",
        "Ran a command on riffle",
      ]),
    );
    await userEvent.click(within(categories).getByRole("button", { name: "All" }));
    const status = within(panel).getByRole("group", { name: "Filter by status" });
    await userEvent.click(within(status).getByRole("button", { name: "Running, 3" }));
    await waitFor(() =>
      expect(rows(panel)).toEqual([
        "Ran an Action on riffle",
        "Asked to run compose.deploy on riffle",
        "Asked to run exec.run on studio",
      ]),
    );
    await userEvent.click(within(panel).getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(rows(panel).length).toBeGreaterThan(10));
  });

  it("filters by target and actor, and points at the card on the map", async () => {
    renderApp();
    const panel = await openPanel("History");
    await within(panel).findByRole("listitem", { name: "Granted Everyone VIEW on trek-site" });
    await userEvent.click(within(panel).getByRole("button", { name: "Target: All ▾" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "minecraft" }));
    await waitFor(() =>
      expect(rows(panel)).toEqual(["Granted sam CONTROL on minecraft", "Backed up minecraft"]),
    );
    await userEvent.click(within(panel).getByRole("button", { name: "Show on map" }));
    expect(
      within(screen.getByRole("region", { name: "Room Games" }))
        .getByRole("button", { name: /^minecraft/ })
        .classList.contains("lit"),
    ).toBe(true);
    await userEvent.click(within(panel).getByRole("button", { name: "Clear" }));
    await userEvent.click(within(panel).getByRole("button", { name: "Actor: All ▾" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "dana" }));
    await waitFor(() => expect(rows(panel)).toEqual(["Granted sam CONTROL on minecraft"]));
    // A card chip inside History opens the card panel.
    const grant = within(panel).getByRole("listitem", { name: "Granted sam CONTROL on minecraft" });
    await userEvent.click(within(grant).getByRole("button", { name: "minecraft" }));
    expect(await screen.findByRole("dialog", { name: "minecraft" })).toBeTruthy();
  });

  it("shows the access diff of a change, and undoes it after a preview of what the Undo gives back", async () => {
    const { call } = renderApp();
    const panel = await openPanel("History");
    await within(panel).findByRole("listitem", { name: "Granted Everyone VIEW on trek-site" });
    await userEvent.click(
      within(panel).getByRole("button", { name: "Details of Granted Everyone VIEW on trek-site" }),
    );
    const diff = await within(panel).findByRole("region", { name: "Access diff" });
    expect(within(diff).getByText("Who gained and lost access")).toBeTruthy();
    expect(within(diff).getByText("Everyone")).toBeTruthy();

    await userEvent.click(
      within(panel).getByRole("button", { name: "Undo Granted Everyone VIEW on trek-site" }),
    );
    expect(await within(panel).findByText("Who gains and loses access if you undo it")).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith("change.undo", expect.anything());
    await userEvent.click(within(panel).getByRole("button", { name: "Confirm Undo" }));
    expect(call).toHaveBeenCalledWith("change.undo", { changeId: "change-seed-2" });
    expect(await within(panel).findByRole("listitem", { name: "Undid a change" })).toBeTruthy();
    const undone = within(panel).getByRole("listitem", { name: "Granted Everyone VIEW on trek-site" });
    expect(within(undone).getAllByText("UNDONE").length).toBeGreaterThan(0);
    expect(
      within(undone).queryByRole("button", { name: "Undo Granted Everyone VIEW on trek-site" }),
    ).toBeNull();
  });

  it("opens the output of a failed run and the trusted text of an Ask", async () => {
    renderApp();
    const panel = await openPanel("History");
    await within(panel).findByRole("listitem", { name: "Granted Everyone VIEW on trek-site" });
    // The failed run: the lost one has the same name but a stored summary that is no error.
    const run = within(panel)
      .getAllByRole("listitem", { name: "Ran a command on riffle" })
      .find((item) => within(item).queryByText("EXIT 3") !== null)!;
    await userEvent.click(within(run).getByRole("button", { name: "Output of Ran a command on riffle" }));
    expect(within(run).getByRole("region", { name: "Error" })).toBeTruthy();
    // The Session viewer ends on the exit code, beside the row tag.
    await waitFor(() =>
      expect(within(run).getAllByText("EXIT 3", { exact: true }).length).toBeGreaterThan(1),
    );

    const ask = within(panel).getByRole("listitem", { name: "Asked to run compose.deploy on riffle" });
    await userEvent.click(
      within(ask).getByRole("button", { name: "Details of Asked to run compose.deploy on riffle" }),
    );
    expect(within(ask).getByText("Caller's note")).toBeTruthy();
    expect(within(ask).getByRole("link", { name: "Open Approval ↗" }).getAttribute("href")).toBe(
      "/ask/ask-deploy",
    );
    // Opening another entry closes the first: one detail at a time.
    expect(within(run).queryByRole("region", { name: "Error" })).toBeNull();
  });

  it("moves with the keyboard, and Escape closes the detail before the panel", async () => {
    renderApp();
    const panel = await openPanel("History");
    await within(panel).findByRole("listitem", { name: "Granted Everyone VIEW on trek-site" });
    await userEvent.keyboard("/");
    expect(document.activeElement).toBe(within(panel).getByRole("searchbox", { name: "Search History" }));
    await userEvent.keyboard("{ArrowDown}");
    const first = within(panel).getByRole("button", { name: "Details of Ran an Action on riffle" });
    expect(document.activeElement).toBe(first);
    await userEvent.keyboard("j");
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Details of Asked to run compose.deploy on riffle",
    );
    await userEvent.keyboard("k");
    expect(document.activeElement).toBe(first);
    // ⌘K belongs to the app: it does not move the row.
    await userEvent.keyboard("{Meta>}j{/Meta}");
    expect(document.activeElement).toBe(first);
    await userEvent.keyboard("{Enter}");
    expect(first.getAttribute("aria-expanded")).toBe("true");
    await userEvent.keyboard("{Escape}");
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("dialog", { name: "History" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "History" })).toBeNull();
  });

  it("opens from a card panel on that card", async () => {
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    await userEvent.click(
      within(screen.getByRole("region", { name: "Room Games" })).getByRole("button", { name: /^minecraft/ }),
    );
    const card = await screen.findByRole("dialog", { name: "minecraft" });
    await userEvent.click(within(card).getByRole("button", { name: "History" }));
    const panel = screen.getByRole("dialog", { name: "History" });
    expect(within(panel).getByRole("button", { name: "Remove card filter minecraft" })).toBeTruthy();
    await waitFor(() =>
      expect(rows(panel)).toEqual(["Granted sam CONTROL on minecraft", "Backed up minecraft"]),
    );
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
    expect(within(studio).getByRole("img", { name: "online" })).toBeTruthy();
    expect(within(studio).getByText("3.0.0")).toBeTruthy();
    expect(
      within(within(panel).getByRole("listitem", { name: "pi" })).getByRole("img", { name: "offline" }),
    ).toBeTruthy();

    await userEvent.click(within(panel).getByRole("button", { name: "+ Add machine" }));
    const join = await screen.findByRole("dialog", { name: "Add a machine" });
    await userEvent.type(within(join).getByLabelText("Name (optional)"), "garage");
    await userEvent.click(within(join).getByRole("button", { name: "Make join command" }));
    const command = await within(join).findByLabelText("Join command");
    expect(command.textContent).toBe(
      `curl -fsSL ${window.location.origin}/join | sh -s -- kjt_demo0001 ${window.location.origin}`,
    );
    expect(within(join).getByText(/shows only once/)).toBeTruthy();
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

  it("adds and removes a machine label, and History names the change", async () => {
    renderApp();
    const panel = await openPanel("Machines");
    const studio = await within(panel).findByRole("listitem", { name: "studio" });
    await userEvent.click(within(studio).getByRole("button", { name: "Details of studio" }));
    const labels = () =>
      within(within(studio).getByRole("list", { name: "Labels of studio" }))
        .queryAllByRole("button")
        .map((button) => button.getAttribute("aria-label"));
    expect(labels()).toEqual(["Remove label deploy", "Remove label docker"]);

    await userEvent.type(within(studio).getByLabelText("New label for studio"), "gpu{Enter}");
    await waitFor(() =>
      expect(labels()).toEqual(["Remove label deploy", "Remove label docker", "Remove label gpu"]),
    );
    // A label that is already there adds nothing.
    await userEvent.type(within(studio).getByLabelText("New label for studio"), "docker{Enter}");
    expect(labels()).toHaveLength(3);

    await userEvent.click(within(studio).getByRole("button", { name: "Remove label docker" }));
    await waitFor(() => expect(labels()).toEqual(["Remove label deploy", "Remove label gpu"]));

    const history = await openPanel("History");
    expect(
      await within(history).findByRole("listitem", { name: "Set labels on studio: deploy, gpu" }),
    ).toBeTruthy();
  });

  it("resets the key of a machine only after a confirm, and shows the rekey command once", async () => {
    renderApp();
    const panel = await openPanel("Machines");
    const pi = await within(panel).findByRole("listitem", { name: "pi" });
    await userEvent.click(within(pi).getByRole("button", { name: "Details of pi" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key…" }));
    expect(within(pi).getByText("Forget the key of pi and close its connection now?")).toBeTruthy();
    await userEvent.click(within(pi).getByRole("button", { name: "Cancel" }));
    expect(within(pi).queryByLabelText("Rekey command of pi")).toBeNull();

    await userEvent.click(within(pi).getByRole("button", { name: "Reset key…" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key" }));
    expect((await within(pi).findByLabelText("Rekey command of pi")).textContent).toBe(
      "kitshn rekey kjr_demo0001",
    );
    expect(within(pi).getByText(/closed until it rekeys/)).toBeTruthy();
    expect(within(pi).getByRole("button", { name: "Copy the rekey command" })).toBeTruthy();
    await userEvent.click(within(pi).getByRole("button", { name: "Done" }));
    expect(within(pi).queryByLabelText("Rekey command of pi")).toBeNull();
  });
});

describe("one machine view", () => {
  it("shows plugins and cards in the Machines panel details, and keeps Remove off while cards run there", async () => {
    renderApp();
    const panel = await openPanel("Machines");
    const studio = await within(panel).findByRole("listitem", { name: "studio" });
    await userEvent.click(within(studio).getByRole("button", { name: "Details of studio" }));
    const detail = within(studio).getByRole("group", { name: "Machine studio" });
    expect(await within(detail).findByRole("list", { name: "Loaded plugins" })).toBeTruthy();
    expect(within(detail).getByText("daemon 3.0.0")).toBeTruthy();
    const cards = within(detail).getByRole("region", { name: "Cards on studio" });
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
    expect(within(detail).getByRole("list", { name: "Labels of studio" })).toBeTruthy();
    expect(await within(detail).findByRole("list", { name: "Loaded plugins" })).toBeTruthy();
    expect(within(detail).getByRole("button", { name: "Reset key…" })).toBeTruthy();
    // The Access Matrix of the card stays under its machine view.
    expect(within(panel).getByRole("dialog", { name: "Access for studio" })).toBeTruthy();
    const cards = within(detail).getByRole("region", { name: "Cards on studio" });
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
    ).toEqual(["trek-site", "handbook", "notes.html", "trip.mp4"]);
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

    const asks = await within(panel).findByRole("listitem", { name: "Asks" });
    await userEvent.click(within(asks).getByRole("button", { name: "Snooze 1h" }));
    expect(await within(asks).findByText(/^Snoozed until/)).toBeTruthy();
    const feed = within(panel).getByRole("list", { name: "Feed" });
    expect(within(feed).getByText("MUTED")).toBeTruthy();
    await userEvent.click(within(asks).getByRole("button", { name: "Unmute" }));
    expect(await within(asks).findByText("On")).toBeTruthy();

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
      name: "Show site favicons on tiles",
    }) as HTMLInputElement;
    expect(favicons.checked).toBe(true);
    await userEvent.click(favicons);
    await userEvent.click(within(display).getByRole("button", { name: "Hand" }));
    await userEvent.click(
      within(within(display).getByRole("group", { name: "Overview mode below" })).getByRole("button", {
        name: "65%",
      }),
    );
    await userEvent.click(
      within(within(display).getByRole("group", { name: "Live previews above" })).getByRole("button", {
        name: "100%",
      }),
    );
    const stored = {
      favicons: false,
      livePreviews: true,
      tooltips: true,
      defaultPanMode: "hand",
      overviewBelow: 0.65,
      livePreviewsAbove: 1,
      pendingOnMap: true,
      envAlerts: true,
    };
    expect(JSON.parse(localStorage.getItem("kitshn.ui.prefs") ?? "null")).toEqual(stored);
    expect(events).toBe(4);
    window.removeEventListener("kitshn-ui-prefs", listen);

    await userEvent.click(within(display).getByRole("button", { name: "Reset defaults" }));
    expect(JSON.parse(localStorage.getItem("kitshn.ui.prefs") ?? "null")).toMatchObject({
      favicons: true,
      defaultPanMode: "select",
      overviewBelow: 0.55,
      livePreviewsAbove: 0.65,
    });
    await userEvent.click(favicons);
    await userEvent.click(within(display).getByRole("button", { name: "Hand" }));

    await userEvent.click(within(display).getByRole("button", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(within(display).getByRole("button", { name: "Dark" }).getAttribute("aria-pressed")).toBe("true");

    await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
    const again = await openPanel("Settings");
    expect(
      (within(again).getByRole("switch", { name: "Show site favicons on tiles" }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    expect(within(again).getByRole("button", { name: "Hand" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the runtime flags and jumps to Plugins, and opens the Pause dialog", async () => {
    renderApp();
    const panel = await openPanel("Settings");
    const runtime = within(panel).getByRole("region", { name: "Runtime and Worker" });
    expect(await within(runtime).findByText("3.0.0-demo")).toBeTruthy();
    expect(
      within(within(runtime).getByRole("listitem", { name: "Daemon auto-upgrade" })).getByText("OFF"),
    ).toBeTruthy();
    expect(within(runtime).getByText("2 / 3")).toBeTruthy();
    await userEvent.click(within(runtime).getByRole("button", { name: "Inspect plugins →" }));
    expect(await screen.findByRole("dialog", { name: "Plugins" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();

    const settings = await openPanel("Settings");
    await userEvent.click(within(settings).getByRole("button", { name: "Pause or lock down…" }));
    expect(await screen.findByRole("dialog", { name: "Pause kitshn" })).toBeTruthy();
  });
});

describe("panel menu", () => {
  it("opens a panel from ⌘K", async () => {
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    await userEvent.type(within(palette).getByRole("combobox"), "open library");
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "Library" })).toBeTruthy();
  });

  it("hides the admin panels and Sign out everywhere from a viewer who is not an admin", async () => {
    renderApp((source) => ({
      ...source,
      load: async () => ({ ...(await source.load()), admin: false }),
    }));
    await screen.findByRole("region", { name: "Room Games" });
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    const items = within(screen.getByRole("menu", { name: "Panels" })).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      // History stays: a viewer reads the jobs and Asks that they reach.
      "History",
      "Backups",
      "Library",
      "Ports & repos",
      "Settings",
    ]);
    await userEvent.click(items[4]!);
    const panel = screen.getByRole("dialog", { name: "Settings" });
    await within(panel).findByRole("list", { name: "Feed" });
    expect(within(panel).queryByRole("group", { name: "Sign out everywhere" })).toBeNull();
    expect(within(panel).queryByRole("region", { name: "Runtime and Worker" })).toBeNull();
    expect(within(panel).getByRole("region", { name: "Security and sessions" })).toBeTruthy();
  });

  it("renders no native title and no <select> in any panel or the pause dialog", async () => {
    renderApp();
    const labels = ["History", "Backups", "Machines", "Plugins", "Library", "Ports & repos", "Settings"];
    for (const label of labels) {
      const panel = await openPanel(label);
      await waitFor(() => expect(within(panel).queryByText(/^Loading/)).toBeNull());
      expect(document.body.querySelectorAll("[title], select")).toHaveLength(0);
    }
    await userEvent.click(screen.getByRole("button", { name: "■ Pause…" }));
    await screen.findByRole("dialog", { name: "Pause kitshn" });
    expect(document.body.querySelectorAll("[title], select")).toHaveLength(0);
  });
});
