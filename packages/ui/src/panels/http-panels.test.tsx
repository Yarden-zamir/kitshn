// The operational panels over the Worker source: each read and action hits the parity route or plugin op that
// packages/edge/src/v3/kernel/parity.ts serves, with the body that it decodes.
import { buildGraph, type CardId } from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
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
      cardKinds: ["admin", "place"],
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

const change = (id: string, summary: string, extra = {}) => ({
  id,
  at: NOW,
  member: "ana",
  memberName: "Ana",
  summary,
  undoes: null,
  undoneBy: null,
  ...extra,
});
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
  it("History reads /api/changes, filters by card through ?cardId, and undoes through the store", async () => {
    const http = worker({
      "GET /api/changes": {
        changes: [change("2", "card.move riffle to games"), change("1", "room.create Games")],
        next: null,
      },
      "GET /api/changes?cardId=riffle": { changes: [change("2", "card.move riffle to games")], next: null },
    });
    const undo = vi.fn(async () => ({ ok: true as const, data: { changeId: "3" as never } }));
    render(<HistoryPanel source={source} graph={graph} undo={undo} onShowCard={noop} onClose={noop} />);
    expect(await screen.findByRole("listitem", { name: "Created Room Games" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Undo Created Room Games" }));
    expect(undo).toHaveBeenCalledWith("1");
    await userEvent.click(screen.getByRole("button", { name: "Card: all ▾" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "riffle" }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: "Created Room Games" })).toBeNull());
    expect(http.routes()).toContain("GET /api/changes?cardId=riffle");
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

  it("Machines reads /api/machines and mints a join token with POST /api/machines/join-token", async () => {
    const http = worker({
      "GET /api/machines": {
        machines: [{ id: "studio", name: "studio", roomId: "machines", online: false, version: null }],
      },
      "POST /api/machines/join-token": { ok: true, data: { token: "kjt_abc", expiresAt: NOW + 3_600_000 } },
    });
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    const studio = await screen.findByRole("listitem", { name: "studio" });
    expect(within(studio).getByRole("img", { name: "offline" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "+ Add machine" }));
    await userEvent.type(screen.getByLabelText("Name (optional)"), "pi{Enter}");
    expect((await screen.findByLabelText("Join command")).textContent).toBe(
      "curl -fsSL https://kit.example.com/join | sh -s -- kjt_abc https://kit.example.com",
    );
    expect(http.sent.at(-1)).toEqual({ route: "POST /api/machines/join-token", body: { name: "pi" } });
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
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    const item = await screen.findByRole("listitem", { name: "studio" });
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
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    const item = await screen.findByRole("listitem", { name: "studio" });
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
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    const item = await screen.findByRole("listitem", { name: "studio" });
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
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    const item = await screen.findByRole("listitem", { name: "studio" });
    expect(within(item).getByText("No labels yet.")).toBeTruthy();
    await userEvent.type(within(item).getByLabelText("New label for studio"), "gpu{Enter}");
    expect(await within(item).findByText("Could not save the labels: Needs control on studio.")).toBeTruthy();
    // A failed add keeps the typed label, so the admin can retry.
    expect(within(item).getByLabelText("New label for studio")).toHaveProperty("value", "gpu");
  });

  it("Machines shows the Worker's refusal of a join token, such as a pause", async () => {
    worker({
      "GET /api/machines": { machines: [] },
      "POST /api/machines/join-token": {
        ok: false,
        error: { code: "paused", message: "kitshn is paused, so no machine joins." },
      },
    });
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    await screen.findByText("No machine has joined yet.");
    await userEvent.click(screen.getByRole("button", { name: "+ Add machine" }));
    await userEvent.click(screen.getByRole("button", { name: "Make join command" }));
    expect(await screen.findByText("kitshn is paused, so no machine joins.")).toBeTruthy();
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
    const setPublic = vi.fn(async () => ({ ok: true as const, data: { changeId: "c" as never } }));
    render(<PortsReposPanel source={source} graph={graph} setPublic={setPublic} onClose={noop} />);
    await userEvent.click(screen.getByRole("switch", { name: "Door open" }));
    expect(setPublic).toHaveBeenCalledWith("minecraft" as CardId, true);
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
    expect(within(backups).getByText("KITSHN_BACKUP_KEY")).toBeTruthy();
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
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    const pi = await screen.findByRole("listitem", { name: "pi" });
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key…" }));
    expect(http.routes()).toEqual(["GET /api/machines"]);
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
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    const pi = await screen.findByRole("listitem", { name: "pi" });
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key…" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key" }));
    expect((await within(pi).findByRole("alert")).textContent).toBe(
      "Could not reset the key: Only an owner of admin reads or does this.",
    );
  });

  it("Machines sends a join token and a reset again through /op/passkey/machines/* when the admin Wire needs a passkey (K-1723)", async () => {
    const passkey = {
      ok: false,
      error: { code: "passkey", message: "Your admin Wire needs a passkey login." },
    };
    const http = worker({
      "GET /api/machines": {
        machines: [{ id: "pi", name: "pi", roomId: "machines", online: true, version: "3.0.0" }],
      },
      "POST /api/machines/join-token": passkey,
      "POST /op/passkey/machines/join-token": {
        ok: true,
        data: { token: "kjt_abc", expiresAt: NOW + 3_600_000 },
      },
      "POST /api/machines/pi/reset-key": passkey,
      "POST /op/passkey/machines/pi/reset-key": {
        ok: true,
        data: { machineId: "pi", code: "kjr_x", expiresAt: NOW + 3_600_000, command: "kitshn rekey kjr_x" },
      },
    });
    render(<MachinesPanel source={source} origin="https://kit.example.com" onClose={noop} />);
    const pi = await screen.findByRole("listitem", { name: "pi" });
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key…" }));
    await userEvent.click(within(pi).getByRole("button", { name: "Reset key" }));
    expect((await within(pi).findByLabelText("Rekey command of pi")).textContent).toBe("kitshn rekey kjr_x");
    await userEvent.click(screen.getByRole("button", { name: "+ Add machine" }));
    await userEvent.type(screen.getByLabelText("Name (optional)"), "pi{Enter}");
    await screen.findByLabelText("Join command");
    expect(http.sent.slice(1)).toEqual([
      { route: "POST /api/machines/pi/reset-key", body: null },
      { route: "POST /op/passkey/machines/pi/reset-key", body: null },
      { route: "POST /api/machines/join-token", body: { name: "pi" } },
      { route: "POST /op/passkey/machines/join-token", body: { name: "pi" } },
    ]);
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
