// The Plugins panel over a fixed `plugins.list` answer: edge plugins with the reason of an off one, each machine with
// its protocol and plugins, the ops toggle, Refresh, and the empty and failed states.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
import { demoPanelsSource } from "./demo.ts";
import { PluginsPanel } from "./PluginsPanel.tsx";
import type { PanelsSource, PluginsList } from "./source.ts";

const LIST: PluginsList = {
  edgePlugins: [
    {
      name: "files",
      scope: "edge",
      enabled: true,
      looks: ["file", "site"],
      ops: [
        { name: "files.list", level: "view", mode: "call" },
        { name: "files.publish", level: "control", mode: "call" },
      ],
    },
    {
      name: "github",
      scope: "edge",
      enabled: false,
      reason: "GITHUB_APP_ID or GITHUB_APP_KEY is not set.",
      looks: [],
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
      os: "linux x64",
      plugins: [
        {
          name: "compose",
          version: "3.0.1",
          scope: "builtin",
          ops: [{ name: "compose.logs_live", level: "use", mode: "session" }],
        },
        {
          name: "t3",
          version: "0.9.2",
          scope: "external",
          ops: [{ name: "t3.threads", level: "use", mode: "call" }],
        },
      ],
    },
    {
      placeId: "pi",
      name: "pi",
      connected: false,
      protocol: "offline",
      version: null,
      os: null,
      plugins: [],
    },
    {
      placeId: "nas",
      name: "nas",
      connected: true,
      protocol: "legacy",
      version: "2.4.0",
      os: "linux arm64",
      plugins: [],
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
    cloudflareApiConfigured: true,
    connectedMachines: 2,
    totalMachines: 3,
  },
};

function sourceWith(plugins: PanelsSource["plugins"]): PanelsSource {
  const base = demoPanelsSource({
    wait: async () => {},
    graph: () => demoGraph(0),
    changes: () => [],
  });
  return { ...base, plugins };
}

describe("PluginsPanel", () => {
  it("shows edge plugins with the reason of an off plugin, and lists the ops of one on demand", async () => {
    render(<PluginsPanel source={sourceWith(async () => LIST)} onClose={() => {}} />);
    const edge = await screen.findByRole("region", { name: "Edge plugins" });
    const github = within(edge).getByRole("listitem", { name: "github" });
    expect(within(github).getByText("OFF")).toBeTruthy();
    expect(within(github).getByText("Off: GITHUB_APP_ID or GITHUB_APP_KEY is not set.")).toBeTruthy();
    expect(within(github).queryByRole("button")).toBeNull();

    const files = within(edge).getByRole("listitem", { name: "files" });
    expect(within(files).getByText("ON")).toBeTruthy();
    expect(within(files).getByText("site")).toBeTruthy();
    expect(within(files).queryByRole("list", { name: "Ops of files" })).toBeNull();
    await userEvent.click(within(files).getByRole("button", { name: "2 ops" }));
    const ops = within(files).getByRole("list", { name: "Ops of files" });
    const publish = within(ops).getByRole("listitem", { name: "files.publish" });
    expect(within(publish).getByText("control")).toBeTruthy();
    expect(within(publish).getByText("call")).toBeTruthy();
    await userEvent.click(within(files).getByRole("button", { name: "Hide ops" }));
    expect(within(files).queryByRole("list", { name: "Ops of files" })).toBeNull();
    expect(screen.getByText("2 of 3 machines connected")).toBeTruthy();
  });

  it("groups machine plugins by machine with status, protocol, daemon version and scope", async () => {
    render(<PluginsPanel source={sourceWith(async () => LIST)} onClose={() => {}} />);
    const studio = await screen.findByRole("group", { name: "Machine studio" });
    expect(within(studio).getByRole("img", { name: "online" })).toBeTruthy();
    expect(within(studio).getByText("V3")).toBeTruthy();
    expect(within(studio).getByText("daemon 3.0.1")).toBeTruthy();
    const t3 = within(studio).getByRole("listitem", { name: "t3" });
    expect(within(t3).getByText("EXTERNAL")).toBeTruthy();
    expect(within(t3).getByText("0.9.2")).toBeTruthy();
    const compose = within(studio).getByRole("listitem", { name: "compose" });
    expect(within(compose).getByText("BUILT-IN")).toBeTruthy();
    await userEvent.click(within(compose).getByRole("button", { name: "1 ops" }));
    expect(within(compose).getByText("session")).toBeTruthy();

    const pi = screen.getByRole("group", { name: "Machine pi" });
    expect(within(pi).getByRole("img", { name: "offline" })).toBeTruthy();
    expect(within(pi).getByText("OFFLINE")).toBeTruthy();
    expect(within(pi).getByText("Offline: the daemon reports no plugin.")).toBeTruthy();
    const nas = screen.getByRole("group", { name: "Machine nas" });
    expect(within(nas).getByText("LEGACY")).toBeTruthy();
    expect(within(nas).getByText("This machine loaded no plugin.")).toBeTruthy();
    expect(document.body.querySelectorAll("[title], select")).toHaveLength(0);
  });

  it("says so when no machine joined, and reads again on Refresh", async () => {
    const plugins = vi.fn(async () => ({ ...LIST, machines: [] }));
    render(<PluginsPanel source={sourceWith(plugins)} onClose={() => {}} />);
    expect(await screen.findByText("No machine has joined yet.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(plugins).toHaveBeenCalledTimes(2);
  });

  it("shows a refused read with Retry", async () => {
    const source = sourceWith(async () => {
      throw new Error("/api/plugins: HTTP 403");
    });
    render(<PluginsPanel source={source} onClose={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Could not load the plugins: \/api\/plugins: HTTP 403/,
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
