// The operational panels over the Worker source: each read and action hits the parity route or plugin op that
// packages/edge/src/v3/kernel/parity.ts serves, with the body that it decodes.
import { buildGraph } from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
import { httpJobs } from "../rooms/jobs.ts";
import { BackupsPanel } from "./BackupsPanel.tsx";
import { HistoryPanel } from "./HistoryPanel.tsx";
import { LibraryPanel } from "./LibraryPanel.tsx";
import { MachinesPanel } from "./MachinesPanel.tsx";
import { PluginsPanel } from "./PluginsPanel.tsx";
import { PortsReposPanel } from "./PortsReposPanel.tsx";
import { SettingsPanel } from "./SettingsPanel.tsx";
import { httpPanelsSource as source } from "./source.ts";

afterEach(() => vi.unstubAllGlobals());

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const graph = buildGraph(demoGraph(NOW));
const noop = () => {};
const settingsProps = {
  theme: "system",
  onTheme: noop,
  pauseMode: "off",
  onPause: noop,
  onInspectPlugins: noop,
  onClose: noop,
} as const;

/** A `GET /api/plugins` answer as packages/edge/src/v3/kernel/introspect.ts writes it. */
const pluginsBody = {
  edgePlugins: [
    {
      name: "kernel",
      scope: "edge",
      enabled: true,
      cardKinds: ["place"],
      ops: [{ name: "card.move", level: "control", mode: "call" }],
    },
    {
      name: "cf-app",
      scope: "edge",
      enabled: false,
      reason: "CLOUDFLARE_API_TOKEN is not set.",
      cardKinds: [],
      ops: [],
    },
  ],
  machines: [
    {
      placeId: "studio",
      name: "studio",
      connected: true,
      protocol: "v3",
      version: "3.0.1",
      plugins: [{ name: "compose", version: "3.0.1", scope: "builtin", ops: [] }],
    },
  ],
  runtime: {
    version: "3.0.1",
    host: "kit.example.com",
    zone: "example.com",
    reconcileEnabled: true,
    daemonUpgradeEnabled: false,
    storesConfigured: true,
    backupConfigured: false,
    githubAppConfigured: false,
    cloudflareApiConfigured: false,
    connectedMachines: 1,
    totalMachines: 2,
  },
};

/** A Worker that answers `"<METHOD> <path>"` from `routes`, and records each request with its JSON body. */
function worker(routes: Readonly<Record<string, unknown>>) {
  const sent: { readonly route: string; readonly body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const route = `${init.method ?? "GET"} ${url}`;
      sent.push({ route, body: typeof init.body === "string" ? JSON.parse(init.body) : null });
      return route in routes
        ? Response.json(routes[route])
        : Response.json({ ok: false, error: { code: "not-found", message: route } }, { status: 404 });
    }),
  );
  return { sent, routes: () => sent.map((each) => each.route) };
}

/** The History panel over the Worker source, as App.tsx renders it for an admin. */
const historyProps = {
  source,
  jobs: httpJobs,
  graph,
  viewer: "you" as never,
  now: NOW,
  gateOptions: { complete: true, pauseMode: "off" as const },
  undo: async () => ({ ok: true as const, data: { changeId: "0" as never } }),
  onShowCard: noop,
  onOpenCard: noop,
  onClose: noop,
};
const job = (
  id: string,
  kind: string,
  state: string,
  summary: string | null = null,
  progress: Readonly<Record<string, unknown>> | null = null,
) => ({
  id,
  placeId: null,
  cardId: "riffle",
  kind,
  caller: "ana",
  callerName: "Ana",
  state,
  progress,
  summary,
  createdAt: NOW,
});

describe("over the Worker", () => {
  it("History keeps the local filter active while a debounced search fetch is in flight", async () => {
    const item = (id: string, summary: string) => ({
      kind: "change" as const,
      key: `change:${id}`,
      at: NOW,
      actorId: "you",
      actorName: "you",
      cardId: "riffle",
      roomId: "home-lab",
      changeId: id,
      op: summary.split(" ")[0]!,
      summary,
      undoes: null,
      undoneBy: null,
      undoable: true,
      linkedAsk: null,
    });
    const moved = item("2", "card.move riffle games");
    const created = item("1", "room.create Games");
    let resolveSearch!: (page: Awaited<ReturnType<typeof source.history>>) => void;
    const heldSearch = new Promise<Awaited<ReturnType<typeof source.history>>>((resolve) => {
      resolveSearch = resolve;
    });
    const calls: string[] = [];
    const customSource = {
      ...source,
      history: async (query: Parameters<typeof source.history>[0]) => {
        calls.push(query.q ?? "");
        if ((query.q ?? "") === "")
          return {
            items: [moved, created],
            next: null,
            includeChanges: true,
            counts: { running: 0, failed: 0 },
          };
        return heldSearch;
      },
    };
    render(<HistoryPanel {...historyProps} source={customSource} />);
    expect(await screen.findByRole("listitem", { name: "Created Room Games" })).toBeTruthy();

    await userEvent.type(screen.getByRole("searchbox"), "moved");
    // Before and after the 300ms debounce, while the Worker fetch is still pending, only the local match stays visible.
    await waitFor(() => expect(calls).toEqual(["", "moved"]));
    expect(screen.getByRole("listitem", { name: "Moved riffle to Games" })).toBeTruthy();
    expect(screen.queryByRole("listitem", { name: "Created Room Games" })).toBeNull();

    resolveSearch({ items: [moved], next: null, includeChanges: true, counts: { running: 0, failed: 0 } });
    await waitFor(() => expect(screen.getByRole("listitem", { name: "Moved riffle to Games" })).toBeTruthy());
    expect(screen.queryByRole("listitem", { name: "Created Room Games" })).toBeNull();
  });

  it("History reads /api/history, loads a change on open, pages with the cursor, and undoes through the store", async () => {
    const changeItem = (id: string, summary: string, extra = {}) => ({
      kind: "change",
      key: `change:${id}`,
      at: NOW,
      actorId: "you",
      actorName: "you",
      cardId: "riffle",
      roomId: "home-lab",
      changeId: id,
      op: summary.split(" ")[0],
      summary,
      undoes: null,
      undoneBy: null,
      undoable: true,
      linkedAsk: null,
      ...extra,
    });
    const page = (items: unknown[], next: string | null, includeChanges = true) => ({
      items,
      next,
      includeChanges,
      counts: { running: 0, failed: 1 },
    });
    const http = worker({
      "GET /api/history?limit=50": page([changeItem("2", "card.move riffle games")], "cursor-1"),
      "GET /api/history?limit=50&before=cursor-1": page([changeItem("1", "room.create Games")], null),
      "GET /api/changes/2": {
        id: "2",
        at: NOW,
        member: "you",
        memberName: "you",
        summary: "card.move riffle games",
        undoes: null,
        undoneBy: null,
        undoable: true,
        undoBlockedReason: null,
        isLatestForRows: true,
        entries: [
          {
            table: "cards",
            id: "riffle",
            before: graph.cards.get("riffle" as never),
            after: { ...graph.cards.get("riffle" as never), roomId: "games" },
          },
        ],
      },
    });
    const undo = vi.fn(async () => ({ ok: true as const, data: { changeId: "3" as never } }));
    render(<HistoryPanel {...historyProps} undo={undo} />);
    const moved = await screen.findByRole("listitem", { name: "Moved riffle to Games" });
    await userEvent.click(within(moved).getByRole("button", { name: "Details of Moved riffle to Games" }));
    expect(await within(moved).findByRole("region", { name: "Access diff" })).toBeTruthy();
    expect(within(moved).getByRole("region", { name: "Changed fields" }).textContent).toContain("roomId");
    expect(http.routes()).toContain("GET /api/changes/2");

    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("listitem", { name: "Created Room Games" })).toBeTruthy();
    expect(screen.getByText("End of history (30d jobs · 90d changes)")).toBeTruthy();

    await userEvent.click(within(moved).getByRole("button", { name: "Undo this change" }));
    await userEvent.click(within(moved).getByRole("button", { name: "Confirm Undo" }));
    expect(undo).toHaveBeenCalledWith("2");
  });

  it("History hides Map & Cards and Undoable from a viewer who reads no changes", async () => {
    worker({
      "GET /api/history?limit=50": {
        items: [],
        next: null,
        includeChanges: false,
        counts: { running: 0, failed: 0 },
      },
    });
    render(<HistoryPanel {...historyProps} />);
    expect(await screen.findByText("No entry matches.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Map & Cards" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Undoable" })).toBeNull();
    expect(screen.getByRole("button", { name: "Access & Wires" })).toBeTruthy();
  });

  it("History links the Approval page of an Ask only for a viewer who can open it", async () => {
    const ask = (id: string, readable: boolean) => ({
      kind: "ask",
      key: `ask:${id}`,
      at: NOW,
      actorId: "claude-laptop",
      actorName: "claude-laptop",
      cardId: "riffle",
      roomId: "home-lab",
      askId: id,
      state: "pending",
      canceled: false,
      readable,
      op: `op.${id}`,
      text: "compose.deploy riffle",
      intent: null,
      approverId: "dana",
      approverName: "dana",
      answeredBy: null,
      answeredByName: null,
      requestedDuration: "once",
      chosenDuration: null,
      expiresAt: NOW + 60_000,
    });
    worker({
      "GET /api/history?limit=50": {
        items: [ask("mine", true), ask("theirs", false)],
        next: null,
        includeChanges: true,
        counts: { running: 2, failed: 0 },
      },
    });
    render(<HistoryPanel {...historyProps} />);
    const mine = await screen.findByRole("listitem", { name: "Asked to run op.mine on riffle" });
    expect(within(mine).getByRole("link", { name: "Review ↗" })).toBeTruthy();
    const theirs = screen.getByRole("listitem", { name: "Asked to run op.theirs on riffle" });
    expect(within(theirs).queryByRole("link", { name: "Review ↗" })).toBeNull();
  });

  it("History asks the Worker with the deep-link card and a waited search", async () => {
    const http = worker({});
    render(<HistoryPanel {...historyProps} initialFilter={{ cardId: "riffle" as never }} />);
    await waitFor(() => expect(http.routes()).toContain("GET /api/history?limit=50&cardId=riffle"));
    expect(screen.getByRole("button", { name: "Remove card filter riffle" })).toBeTruthy();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search History" }), "deploy");
    await waitFor(() => expect(http.routes()).toContain("GET /api/history?limit=50&cardId=riffle&q=deploy"));
  });

  it("Backups lists backup and restore runs from /api/jobs and starts backup.run and backup.restore over /op", async () => {
    const http = worker({
      "GET /api/jobs": {
        jobs: [
          job("j1", "backup", "succeeded", "snapshot 2 GB", { runId: "run-1", paths: ["data", "db.dump"] }),
          job("j2", "deploy", "succeeded"),
          job("j3", "restore", "running"),
          // A backup without its report gives no restore point.
          job("j4", "backup", "succeeded", "old"),
        ],
      },
      "POST /op/backup.run": { ok: true, data: { jobId: "j5", runId: "run-5" } },
      "POST /op/backup.restore": { ok: true, data: { jobId: "j6", runId: "run-6" } },
    });
    render(<BackupsPanel source={source} graph={graph} onClose={noop} />);
    const riffle = await screen.findByRole("region", { name: "Backups of riffle" });
    expect(within(riffle).getAllByRole("listitem")).toHaveLength(3);
    expect(within(riffle).getByText(/snapshot 2 GB/)).toBeTruthy();
    // Every card on a machine shows, so it can start its first backup.
    expect(screen.getByRole("region", { name: "Backups of minecraft" })).toBeTruthy();

    await userEvent.click(within(riffle).getByRole("button", { name: "Back up now" }));
    expect(await screen.findByText("Backup of riffle started.")).toBeTruthy();
    expect(within(riffle).getAllByRole("button", { name: "Restore…" })).toHaveLength(1);
    await userEvent.click(within(riffle).getByRole("button", { name: "Restore…" }));
    await userEvent.click(within(riffle).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Restore of riffle started.")).toBeTruthy();
    expect(http.sent.filter((each) => each.route.startsWith("POST"))).toEqual([
      { route: "POST /op/backup.run", body: { cardId: "riffle" } },
      {
        route: "POST /op/backup.restore",
        body: { cardId: "riffle", runId: "run-1", paths: ["data", "db.dump"] },
      },
    ]);
  });

  it("Backups shows the Worker's refusal, such as an offline machine", async () => {
    worker({
      "GET /api/jobs": { jobs: [] },
      "POST /op/backup.run": {
        ok: false,
        error: { code: "offline", message: "The machine of riffle is not connected." },
      },
    });
    render(<BackupsPanel source={source} graph={graph} onClose={noop} />);
    const riffle = await screen.findByRole("region", { name: "Backups of riffle" });
    await userEvent.click(within(riffle).getByRole("button", { name: "Back up now" }));
    expect(
      await screen.findByText("Backup of riffle did not start: The machine of riffle is not connected."),
    ).toBeTruthy();
  });

  it("Backups says that backups are off and holds Back up now and Restore while the Worker has them off", async () => {
    const http = worker({
      "GET /api/plugins": pluginsBody,
      "GET /api/jobs": {
        jobs: [job("j1", "backup", "succeeded", "snapshot 1 GB", { runId: "run-1", paths: ["data"] })],
      },
    });
    render(<BackupsPanel source={source} graph={graph} onClose={noop} />);
    expect(await screen.findByText(/Backups are off on this kitshn/)).toBeTruthy();
    const riffle = screen.getByRole("region", { name: "Backups of riffle" });
    expect((within(riffle).getByRole("button", { name: "Back up now" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((within(riffle).getByRole("button", { name: "Restore…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(http.sent.some((each) => each.route.startsWith("POST"))).toBe(false);
  });

  it("Machines reads /api/machines, and + Add machine opens the join dialog", async () => {
    worker({
      "GET /api/machines": {
        machines: [{ id: "studio", name: "studio", roomId: "machines", online: false, version: null }],
      },
    });
    const onAdd = vi.fn();
    render(<MachinesPanel statsRead={() => "open"} source={source} onAdd={onAdd} onClose={noop} />);
    const studio = await screen.findByRole("listitem", { name: "studio" });
    expect(within(studio).getByRole("img", { name: "offline" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "+ Add machine" }));
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it("Machines shows labels and OS facts, and edits labels with place.set_labels", async () => {
    const studio = {
      id: "studio",
      name: "studio",
      roomId: "machines",
      online: true,
      version: "3.0.0",
      os: "linux/arm64",
      labels: ["deploy"],
      factLabels: ["os:linux", "arch:arm64"],
    };
    const http = worker({
      "GET /api/machines": { machines: [studio] },
      "POST /op/place.set_labels": { ok: true, data: { changeId: "c1" } },
    });
    render(<MachinesPanel statsRead={() => "open"} source={source} onAdd={noop} onClose={noop} />);
    const item = await screen.findByRole("listitem", { name: "studio" });
    await userEvent.click(within(item).getByRole("button", { name: "Details of studio" }));
    const labels = within(item).getByRole("list", { name: "Labels of studio" });
    expect(within(labels).getByText("arch:arm64")).toBeTruthy();
    // A fact label is read-only: only manual labels have a remove button.
    expect(
      within(labels)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Remove label deploy"]);

    const input = within(item).getByLabelText("New label for studio");
    await userEvent.type(input, "Bad Label");
    expect(within(item).getByRole("button", { name: "+ Add label" })).toHaveProperty("disabled", true);
    await userEvent.clear(input);
    await userEvent.type(input, "Docker{Enter}");
    await waitFor(() =>
      expect(http.sent.find((each) => each.route === "POST /op/place.set_labels")?.body).toEqual({
        placeId: "studio",
        labels: ["deploy", "docker"],
      }),
    );
    await waitFor(() => expect(http.routes().filter((r) => r === "GET /api/machines")).toHaveLength(2));

    await userEvent.click(within(item).getByRole("button", { name: "Remove label deploy" }));
    await waitFor(() =>
      expect(http.sent.at(-2)).toEqual({
        route: "POST /op/place.set_labels",
        body: { placeId: "studio", labels: [] },
      }),
    );
  });

  it("Machines sends a label edit again through the passkey app when the admin Wire needs a passkey", async () => {
    const http = worker({
      "GET /api/machines": {
        machines: [{ id: "studio", name: "studio", roomId: "machines", online: true, version: null }],
      },
      "POST /op/place.set_labels": { ok: false, error: { code: "passkey", message: "Needs a passkey." } },
      "POST /op/passkey/place.set_labels": { ok: true, data: { changeId: "c1" } },
    });
    render(<MachinesPanel statsRead={() => "open"} source={source} onAdd={noop} onClose={noop} />);
    const item = await screen.findByRole("listitem", { name: "studio" });
    await userEvent.click(within(item).getByRole("button", { name: "Details of studio" }));
    await userEvent.type(within(item).getByLabelText("New label for studio"), "gpu{Enter}");
    await waitFor(() => expect(http.routes()).toContain("POST /op/passkey/place.set_labels"));
    expect(http.sent.find((each) => each.route === "POST /op/passkey/place.set_labels")?.body).toEqual({
      placeId: "studio",
      labels: ["gpu"],
    });
    await waitFor(() =>
      expect(within(item).getByLabelText("New label for studio")).toHaveProperty("value", ""),
    );
    expect(within(item).queryByText(/Could not save/)).toBeNull();
  });

  it("Machines keeps a half-typed label when another label is removed", async () => {
    worker({
      "GET /api/machines": {
        machines: [
          {
            id: "studio",
            name: "studio",
            roomId: "machines",
            online: true,
            version: null,
            labels: ["deploy"],
          },
        ],
      },
      "POST /op/place.set_labels": { ok: true, data: { changeId: "c1" } },
    });
    render(<MachinesPanel statsRead={() => "open"} source={source} onAdd={noop} onClose={noop} />);
    const item = await screen.findByRole("listitem", { name: "studio" });
    await userEvent.click(within(item).getByRole("button", { name: "Details of studio" }));
    const input = within(item).getByLabelText("New label for studio");
    await userEvent.type(input, "doc");
    await userEvent.click(within(item).getByRole("button", { name: "Remove label deploy" }));
    await waitFor(() => expect(input).toHaveProperty("disabled", false));
    expect(within(item).getByLabelText("New label for studio")).toHaveProperty("value", "doc");
  });

  it("Machines reads an older /api/machines with no labels, and shows a refused label edit", async () => {
    worker({
      "GET /api/machines": {
        machines: [{ id: "studio", name: "studio", roomId: "machines", online: false, version: null }],
      },
      "POST /op/place.set_labels": {
        ok: false,
        error: { code: "forbidden", message: "Needs control on studio." },
      },
    });
    render(<MachinesPanel statsRead={() => "open"} source={source} onAdd={noop} onClose={noop} />);
    const item = await screen.findByRole("listitem", { name: "studio" });
    await userEvent.click(within(item).getByRole("button", { name: "Details of studio" }));
    expect(within(item).getByText("No labels yet.")).toBeTruthy();
    await userEvent.type(within(item).getByLabelText("New label for studio"), "gpu{Enter}");
    expect(await within(item).findByText("Could not save the labels: Needs control on studio.")).toBeTruthy();
    // A failed add keeps the typed label, so the admin can retry.
    expect(within(item).getByLabelText("New label for studio")).toHaveProperty("value", "gpu");
  });

  it("Library reads /api/library, deletes files through files.delete and the card through card.delete", async () => {
    const http = worker({
      "GET /api/library": {
        items: [
          {
            id: "trek-site",
            kind: "site",
            name: "trek-site",
            roomId: "sites",
            public: true,
            url: "https://trek.example.com",
            size: 2048,
          },
        ],
      },
      "POST /op/files.delete": { ok: true, data: {} },
    });
    const onOpenCard = vi.fn();
    const deleteCard = vi.fn(async () => ({ ok: true as const, data: { changeId: "c" as never } }));
    render(<LibraryPanel source={source} onOpenCard={onOpenCard} deleteCard={deleteCard} onClose={noop} />);
    const trek = await screen.findByRole("listitem", { name: "trek-site" });
    expect(within(trek).getByText("2.0 KB")).toBeTruthy();
    await userEvent.click(within(trek).getByRole("button", { name: "Open" }));
    expect(onOpenCard).toHaveBeenCalledWith("trek-site");
    await userEvent.click(within(trek).getByRole("button", { name: "Delete files…" }));
    await userEvent.click(within(trek).getByRole("button", { name: "Delete files" }));
    await screen.findByText("Deleted the files of trek-site.");
    expect(deleteCard).not.toHaveBeenCalled();
    await userEvent.click(within(trek).getByRole("button", { name: "Delete card…" }));
    await userEvent.click(within(trek).getByRole("button", { name: "Delete card" }));
    await screen.findByText("Deleted trek-site. Undo brings it back.");
    expect(deleteCard).toHaveBeenCalledWith("trek-site");
    expect(http.sent).toContainEqual({
      route: "POST /op/files.delete",
      body: { cardId: "trek-site", path: null },
    });
  });

  it("Ports & repos allows a run by id through github.rerun_on_allow and opens a door through the store", async () => {
    const http = worker({ "POST /op/github.rerun_on_allow": { ok: true, data: {} } });
    const setPublic = vi.fn(async () => null);
    render(<PortsReposPanel source={source} graph={graph} setPublic={setPublic} onClose={noop} />);
    await userEvent.click(screen.getByRole("switch", { name: "Door open" }));
    expect(setPublic).toHaveBeenCalledWith(expect.objectContaining({ id: "minecraft" }), true);
    const repo = screen.getByRole("generic", { name: "Repo example/riffle" });
    expect(await within(repo).findByText("No preview run waits.")).toBeTruthy();
    const allow = within(repo).getByRole("button", { name: "Allow run" }) as HTMLButtonElement;
    await userEvent.type(within(repo).getByRole("textbox", { name: "Run id" }), "12ab");
    expect(allow.disabled).toBe(true);
    await userEvent.clear(within(repo).getByRole("textbox", { name: "Run id" }));
    await userEvent.type(within(repo).getByRole("textbox", { name: "Run id" }), "9120044711");
    await userEvent.click(allow);
    await within(repo).findByText("Run 9120044711 reruns with the preview gate open.");
    expect(http.sent).toContainEqual({
      route: "POST /op/github.rerun_on_allow",
      body: { cardId: "riffle-gh", runId: "9120044711" },
    });
  });

  it("Settings subscribes, removes a device, mutes a kind and signs out everywhere on the parity routes", async () => {
    const device = { id: "dev-1", endpoint: "https://push.example.com/x", label: "Mac", createdAt: NOW };
    const http = worker({
      "GET /api/push": { vapidPublicKey: "BKey", devices: [device] },
      "POST /api/push/subscribe": { ok: true, data: device },
      "DELETE /api/push/dev-1": { ok: true, data: { id: "dev-1" } },
      "GET /api/notifications": {
        events: [
          {
            kind: "machine",
            id: "machine:pi",
            at: null,
            title: "pi is offline",
            placeId: "pi",
            muted: false,
          },
        ],
        mutes: {},
      },
      "POST /api/notifications/mute": { ok: true, data: { mutes: { machine: "forever" } } },
      "POST /api/sessions/sign-out-all": { ok: true, data: { revoked: ["a"], left: ["b"] } },
      "GET /api/plugins": pluginsBody,
    });
    const newDevice = {
      endpoint: "https://push.example.com/y",
      keys: { p256dh: "p", auth: "a" },
      label: "Mac",
    };
    const subscribeBrowser = vi.fn(async () => newDevice);
    const onInspectPlugins = vi.fn();
    render(
      <SettingsPanel
        source={source}
        admin
        now={NOW}
        subscribeBrowser={subscribeBrowser}
        {...settingsProps}
        onInspectPlugins={onInspectPlugins}
      />,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Subscribe this browser" }));
    expect(subscribeBrowser).toHaveBeenCalledWith("BKey");
    await screen.findByText("This browser gets pushes now.");
    await userEvent.click(
      within(screen.getByRole("listitem", { name: "Mac" })).getByRole("button", { name: "Remove" }),
    );
    await screen.findByText("Removed the device.");

    expect(await screen.findByText("pi is offline")).toBeTruthy();
    await userEvent.click(
      within(screen.getByRole("listitem", { name: "Offline machines" })).getByRole("button", {
        name: "Mute",
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Sign out everywhere…" }));
    await userEvent.click(screen.getByRole("button", { name: "Yes, sign out everywhere" }));
    expect(await screen.findByText(/Signed out of 1 sites\. 1 are left \(b\)/)).toBeTruthy();

    const runtime = screen.getByRole("region", { name: "Runtime and Worker" });
    expect(await within(runtime).findByText("kit.example.com")).toBeTruthy();
    expect(
      within(within(runtime).getByRole("listitem", { name: "Reconciler" })).getByText("ON"),
    ).toBeTruthy();
    const backups = within(runtime).getByRole("listitem", { name: "Backups" });
    expect(within(backups).getByText("OFF")).toBeTruthy();
    expect(within(backups).getByText("KITSHN_V3_BACKUP + KITSHN_BACKUP_KEY")).toBeTruthy();
    expect(within(runtime).getByText("1 / 2")).toBeTruthy();
    await userEvent.click(within(runtime).getByRole("button", { name: "Inspect plugins →" }));
    expect(onInspectPlugins).toHaveBeenCalled();

    expect(
      http.sent.filter((each) => each.route.startsWith("POST") || each.route.startsWith("DELETE")),
    ).toEqual([
      { route: "POST /api/push/subscribe", body: newDevice },
      { route: "DELETE /api/push/dev-1", body: null },
      { route: "POST /api/notifications/mute", body: { kind: "machine", until: "forever" } },
      { route: "POST /api/sessions/sign-out-all", body: null },
    ]);
  });

  it("Plugins reads /api/plugins and shows edge plugins and the plugins of each machine", async () => {
    const http = worker({ "GET /api/plugins": pluginsBody });
    render(<PluginsPanel source={source} onClose={noop} />);
    const off = await screen.findByRole("listitem", { name: "cf-app" });
    expect(within(off).getByText("Off: CLOUDFLARE_API_TOKEN is not set.")).toBeTruthy();
    const studio = screen.getByRole("group", { name: "Machine studio" });
    expect(within(studio).getByRole("listitem", { name: "compose" })).toBeTruthy();
    expect(http.routes()).toEqual(["GET /api/plugins"]);
  });

  it("Plugins refuses an answer with a broken runtime", async () => {
    worker({
      "GET /api/plugins": { ...pluginsBody, runtime: { ...pluginsBody.runtime, totalMachines: "2" } },
    });
    render(<PluginsPanel source={source} onClose={noop} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /\/api\/plugins: bad runtime totalMachines/,
    );
  });

  it("Machines resets a key with POST /api/machines/<placeId>/reset-key after a confirm", async () => {
    const http = worker({
      "GET /api/machines": {
        machines: [{ id: "my pi", name: "pi", roomId: "machines", online: true, version: "3.0.0" }],
      },
      "POST /api/machines/my%20pi/reset-key": {
        ok: true,
        data: {
          machineId: "my pi",
          code: "kjr_x",
          expiresAt: NOW + 3_600_000,
          command: "kitshn rekey kjr_x",
        },
      },
    });
    render(<MachinesPanel statsRead={() => "open"} source={source} onAdd={noop} onClose={noop} />);
    const pi = await screen.findByRole("listitem", { name: "pi" });
    await userEvent.click(within(pi).getByRole("button", { name: "Details of pi" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key…" }));
    // The panel reads the machines, their plugins and the metrics of an online one; nothing is sent before the confirm.
    expect(http.routes().toSorted()).toEqual([
      "GET /api/machines",
      "GET /api/plugins",
      "POST /op/place.stats",
    ]);
    expect(http.sent.find((each) => each.route === "POST /op/place.stats")?.body).toEqual({
      cardId: "my pi",
      window: "6h",
    });
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key" }));
    expect((await within(pi).findByLabelText("Rekey command of pi")).textContent).toBe("kitshn rekey kjr_x");
    expect(http.sent.at(-1)).toEqual({ route: "POST /api/machines/my%20pi/reset-key", body: null });
  });

  it("Machines shows the Worker's refusal of a reset", async () => {
    worker({
      "GET /api/machines": {
        machines: [{ id: "pi", name: "pi", roomId: "machines", online: false, version: null }],
      },
      "POST /api/machines/pi/reset-key": {
        ok: false,
        error: { code: "refused", message: "Only an owner of admin reads or does this." },
      },
    });
    render(<MachinesPanel statsRead={() => "open"} source={source} onAdd={noop} onClose={noop} />);
    const pi = await screen.findByRole("listitem", { name: "pi" });
    await userEvent.click(within(pi).getByRole("button", { name: "Details of pi" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key…" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key" }));
    expect((await within(pi).findByRole("alert")).textContent).toBe(
      "Could not reset the key: Only an owner of admin reads or does this.",
    );
  });

  it("Machines sends a reset again through /op/passkey/machines/* when the admin Wire needs a passkey (K-1723)", async () => {
    const passkey = {
      ok: false,
      error: { code: "passkey", message: "Your admin Wire needs a passkey login." },
    };
    const http = worker({
      "GET /api/machines": {
        machines: [{ id: "pi", name: "pi", roomId: "machines", online: true, version: "3.0.0" }],
      },
      "POST /api/machines/pi/reset-key": passkey,
      "POST /op/passkey/machines/pi/reset-key": {
        ok: true,
        data: { machineId: "pi", code: "kjr_x", expiresAt: NOW + 3_600_000, command: "kitshn rekey kjr_x" },
      },
    });
    render(<MachinesPanel statsRead={() => "open"} source={source} onAdd={noop} onClose={noop} />);
    const pi = await screen.findByRole("listitem", { name: "pi" });
    await userEvent.click(within(pi).getByRole("button", { name: "Details of pi" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key…" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key" }));
    expect((await within(pi).findByLabelText("Rekey command of pi")).textContent).toBe("kitshn rekey kjr_x");
    expect(
      http.sent.filter((each) => each.route.startsWith("POST ") && each.route !== "POST /op/place.stats"),
    ).toEqual([
      { route: "POST /api/machines/pi/reset-key", body: null },
      { route: "POST /op/passkey/machines/pi/reset-key", body: null },
    ]);
  });

  it("retries compose.stats and place.stats through /op/passkey/<op> when a Wire needs a passkey (K-1723)", async () => {
    const composeData = {
      cardId: "atuin",
      window: "6h",
      intervalMs: 60_000,
      samples: [],
      containers: [],
      health: null,
      previewLimits: null,
      deploys: [],
    };
    const placeData = {
      cardId: "studio",
      window: "6h",
      intervalMs: 60_000,
      cpuCores: 8,
      memTotalBytes: 16_000,
      samples: [],
      deploys: [],
    };
    const http = worker({
      "POST /op/compose.stats": {
        ok: false,
        error: { code: "passkey", message: "This op needs a passkey: retry on /op/passkey/compose.stats." },
      },
      "POST /op/passkey/compose.stats": { ok: true, data: composeData },
      "POST /op/place.stats": {
        ok: false,
        error: { code: "passkey", message: "This op needs a passkey: retry on /op/passkey/place.stats." },
      },
      "POST /op/passkey/place.stats": { ok: true, data: placeData },
    });
    expect(await source.stats.compose("atuin" as never, "6h")).toEqual(composeData);
    expect(await source.stats.place("studio" as never, "6h")).toEqual(placeData);
    expect(http.routes()).toEqual([
      "POST /op/compose.stats",
      "POST /op/passkey/compose.stats",
      "POST /op/place.stats",
      "POST /op/passkey/place.stats",
    ]);
  });

  it("sends compose.stats and place.stats straight to /op/passkey/<op> when the map says a passkey is needed", async () => {
    const http = worker({
      "POST /op/passkey/compose.stats": { ok: true, data: { cardId: "atuin" } },
      "POST /op/passkey/place.stats": { ok: true, data: { cardId: "studio" } },
    });
    await source.stats.compose("atuin" as never, "6h", { passkey: true });
    await source.stats.place("studio" as never, "6h", { passkey: true });
    expect(http.routes()).toEqual(["POST /op/passkey/compose.stats", "POST /op/passkey/place.stats"]);
  });

  it("does not retry compose.stats through /op/passkey on a non-passkey refusal", async () => {
    const http = worker({
      "POST /op/compose.stats": {
        ok: false,
        error: { code: "refused", message: "No Wire." },
      },
    });
    await expect(source.stats.compose("atuin" as never, "6h")).rejects.toThrow("No Wire.");
    expect(http.routes()).toEqual(["POST /op/compose.stats"]);
  });

  it("shows a failed read with Retry", async () => {
    worker({ "GET /api/library": { wrong: [] } });
    render(<LibraryPanel source={source} onOpenCard={noop} deleteCard={vi.fn()} onClose={noop} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Could not load the Library: \/api\/library: no items list/,
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
