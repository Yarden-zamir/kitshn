import { capabilityCard } from "../rooms/capability-card.ts";
import {
  buildGraph,
  type CardId,
  type GraphInput,
  type MemberId,
  type OpName,
  type OpResult,
  type PlaceLive,
} from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
import { EMPTY_LAYOUT } from "../rooms/grid.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { JoinDialog, type JoinDialogProps } from "./JoinDialog.tsx";
import { JOIN_BAR, joinStatus, progressAt, SLOW_CONNECT_MS } from "./join-progress.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const PLACE = "p-new" as CardId;
const LIVE: PlaceLive = { version: "3.1.0", os: "linux x64", plugins: ["compose"], sshReady: false };

function setup(props: Partial<JoinDialogProps> = {}) {
  const input = demoGraph(NOW);
  const snapshot: RoomsSnapshot = {
    graph: input,
    pauseMode: "off",
    viewer: "you" as MemberId,
    admin: true,
    layout: EMPTY_LAYOUT,
    recipeNeeds: {},
    cardHealth: {},
    cardAlerts: {},
    siteReleases: {},
  };
  const run = vi.fn(
    async () =>
      ({
        ok: true,
        data: { token: "kjt_abc", expiresAt: NOW + 3_600_000, roomId: "private", placeId: PLACE },
      }) as OpResult<OpName>,
  );
  const element = (graph: GraphInput, live?: Record<string, PlaceLive>) => (
    <JoinDialog
      graph={buildGraph(graph)}
      snapshot={live === undefined ? snapshot : { ...snapshot, liveMachines: live }}
      now={NOW}
      run={run as unknown as JoinDialogProps["run"]}
      origin="https://kit.example.com"
      onClose={vi.fn()}
      {...props}
    />
  );
  const view = render(element(input));
  const joined: GraphInput = {
    ...input,
    cards: [
      ...input.cards,
      capabilityCard({
        id: PLACE,
        roomId: "private",
        name: "garage",
        capabilities: { place: { kind: "machine" } },
      }),
    ],
  };
  return {
    run,
    registered: () => view.rerender(element(joined)),
    online: (live: PlaceLive = LIVE) => view.rerender(element(joined, { [PLACE]: live })),
  };
}

const bar = () => screen.getByRole("progressbar", { name: "Join progress" });
const value = () => Number(bar().getAttribute("aria-valuenow"));

describe("join progress", () => {
  it("creeps toward the cap of a stage and never passes it, and steps only move forward", () => {
    for (const stage of ["command", "registered"] as const) {
      const { floor, cap } = JOIN_BAR[stage];
      expect(progressAt(stage, 0)).toBe(floor);
      let last = floor;
      for (const ms of [1000, 5000, 20_000, 60_000, 600_000]) {
        const next = progressAt(stage, ms);
        expect(next).toBeGreaterThan(last);
        expect(next).toBeLessThan(cap);
        last = next;
      }
    }
    // A real step lands above anything that the stage before reached.
    expect(JOIN_BAR.registered.floor).toBeGreaterThan(JOIN_BAR.command.cap);
    expect(progressAt("online", 0)).toBe(100);
  });

  it("says what may hold the first connection up once it takes long", () => {
    expect(joinStatus("registered", 1000)).toContain("Installing");
    expect(joinStatus("registered", SLOW_CONNECT_MS + 1)).toContain("You can close this dialog");
  });
});

describe("JoinDialog", () => {
  it("follows the join live: command, registered, online, and the SSH step that ticks by itself", async () => {
    const onOpenMachine = vi.fn();
    const { run, registered, online } = setup({ onOpenMachine });
    await userEvent.click(screen.getByRole("button", { name: "Make join command" }));
    expect(run).toHaveBeenCalledWith("machine.join", {});

    // Command ready: the command is open, the bar sits in the first stage.
    expect((await screen.findByLabelText("Join command")).textContent).toContain("kjt_abc");
    expect(value()).toBeLessThanOrEqual(JOIN_BAR.command.cap);
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();

    // The place card lands: the command folds into one row, and the bar jumps to the next floor.
    registered();
    expect(screen.queryByLabelText("Join command")).toBeNull();
    expect(value()).toBeGreaterThanOrEqual(JOIN_BAR.registered.floor);
    await userEvent.click(screen.getByRole("button", { name: "Show command" }));
    expect(screen.getByLabelText("Join command").textContent).toContain("kjt_abc");

    // The daemon reports: online at 100%, its version and plugins, and the optional SSH step.
    online();
    expect(value()).toBe(100);
    expect(screen.getByText(/kitshn 3\.1\.0/)).toBeTruthy();
    expect(within(screen.getByLabelText("Plugins")).getByText("compose")).toBeTruthy();
    expect(screen.getByLabelText("SSH install command").textContent).toBe(
      "sudo ~/.local/bin/kitshn ssh install",
    );
    await userEvent.click(screen.getByRole("button", { name: "Open machine" }));
    expect(onOpenMachine).toHaveBeenCalledWith(PLACE);

    online({ ...LIVE, sshReady: true });
    expect(screen.queryByLabelText("SSH install command")).toBeNull();
    expect(screen.getByText(/The SSH certificate authority matches/)).toBeTruthy();
  });

  it("names the Windows SSH command for a Windows daemon, and offers Done without a way to open the machine", async () => {
    const { registered, online } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Make join command" }));
    await screen.findByLabelText("Join command");
    registered();
    online({ ...LIVE, os: "win32 x64" });
    expect(screen.getByLabelText("SSH install command").textContent).toContain("kitshn.exe");
    expect(screen.getByText(/administrator PowerShell/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
  });
});
