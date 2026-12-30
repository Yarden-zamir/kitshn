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
import { JoinDialog, mayConnectAgain, type JoinDialogProps } from "./JoinDialog.tsx";
import { JOIN_BAR, joinStatus, progressAt, SLOW_CONNECT_MS, sshInstallCommand } from "./join-progress.ts";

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

it("takes the SSH command that the machine names, for the first setup and after a changed key", () => {
  const os = "darwin arm64";
  const command =
    'sudo /Users/sam/.local/bin/kitshn ssh install --data "/Users/sam/Library/Application Support/kitshn"';
  for (const live of [
    { os, sshFirst: { command } },
    { os, sshAgain: { command } },
  ])
    expect(sshInstallCommand(live)).toEqual({
      command,
      where:
        "Run it once on the machine, as root or as a user with sudo. Turn on Remote Login in System Settings too, if it is off.",
      own: false,
    });
  expect(sshInstallCommand({ os }).command).toBe("sudo ~/.local/bin/kitshn ssh install");
  expect(sshInstallCommand({ os: "win32 x64", sshAgain: { windows: true } }).command).toContain("kitshn.exe");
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
    // The command that the machine names wins, because its data folder makes it work for each administrator.
    const command = "sudo /home/sam/.local/bin/kitshn ssh install --data /home/sam/.local/share/kitshn";
    expect(screen.getByText(/a different administrator/)).toBeTruthy();
    online({ ...LIVE, sshFirst: { command } });
    expect(screen.getByLabelText("SSH install command").textContent).toBe(command);
    expect(screen.getByText(/as root or as a user with sudo/)).toBeTruthy();
    expect(screen.queryByText(/a different administrator/)).toBeNull();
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

describe("Connect again", () => {
  const STUDIO = "studio" as CardId;
  const base = demoGraph(NOW);
  /** The demo map after `key` came to studio; null: nobody holds the machine. */
  const withKey = (publicKey: string | null): GraphInput => ({
    ...base,
    cards: base.cards.map((card) =>
      card.id === STUDIO
        ? capabilityCard({
            id: STUDIO,
            roomId: card.roomId,
            name: "studio",
            capabilities: {
              place: {
                kind: "machine",
                machine: { key: publicKey === null ? { kind: "waiting" } : { kind: "public", publicKey } },
              },
            },
          })
        : card,
    ),
  });

  function open(viewer = "you", key: string | null = "old", pauseMode: RoomsSnapshot["pauseMode"] = "off") {
    const run = vi.fn(async () => ({
      ok: true,
      data: { token: "kjt_abc", expiresAt: NOW + 3_600_000, roomId: "machines", placeId: STUDIO },
    }));
    const element = (input: GraphInput, live: Record<string, PlaceLive>, missing: readonly string[] = []) => {
      const graph = buildGraph(input);
      const snapshot: RoomsSnapshot = {
        graph: input,
        pauseMode,
        viewer: viewer as MemberId,
        admin: viewer === "you",
        layout: EMPTY_LAYOUT,
        recipeNeeds: {},
        cardHealth: {},
        cardAlerts: {},
        siteReleases: {},
        liveMachines: live,
        placements: Object.fromEntries(
          missing.map((id) => [id, { lastDeploy: null, deployed: false, busy: false, missing: true }]),
        ),
      };
      return (
        <JoinDialog
          again={graph.cards.get(STUDIO)}
          graph={graph}
          snapshot={snapshot}
          now={NOW}
          run={run as unknown as JoinDialogProps["run"]}
          origin="https://kit.example.com"
          onClose={vi.fn()}
        />
      );
    };
    const view = render(element(withKey(key), key === null ? {} : { studio: LIVE }));
    return { run, show: (...args: Parameters<typeof element>) => view.rerender(element(...args)) };
  }

  it("waits for a new key, not for the computer that is still connected, then names the apps to deploy", async () => {
    const { run, show } = open();
    await userEvent.click(screen.getByRole("button", { name: "Make join command" }));
    expect(run).toHaveBeenCalledWith("machine.join", { placeId: STUDIO });
    expect((await screen.findByLabelText("Join command")).textContent).toContain("kjt_abc");
    expect(screen.getByText("studio stays connected until you run the command.")).toBeTruthy();
    expect(value()).toBeLessThanOrEqual(JOIN_BAR.command.cap);
    // The old computer still reports: nothing joined.
    show(withKey("old"), { studio: LIVE });
    expect(screen.queryByText(/kitshn 3\.1\.0/)).toBeNull();
    show(withKey("new"), {});
    expect(value()).toBeGreaterThanOrEqual(JOIN_BAR.registered.floor);
    show(withKey("new"), { studio: { ...LIVE, sshReady: false } }, ["riffle"]);
    expect(value()).toBe(100);
    // What the apps need comes before the optional step.
    const deploy = screen.getByText("Deploy these apps again:");
    const optional = screen.getByText("Optional: SSH");
    expect(deploy.compareDocumentPosition(optional)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByText("riffle")).toBeTruthy();
  });

  it("cuts a lost computer off only when somebody says so, and says what stops", async () => {
    const { run } = open();
    await userEvent.click(screen.getByRole("switch", { name: /Lost or stolen/ }));
    // kitshn answers for itself at once, and for Cloudflare only once that confirms.
    const promise =
      /kitshn refuses the old computer (at once|now)\. Its public addresses close as soon as Cloudflare confirms/;
    expect(screen.getByText(promise)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Cut off and make command" }));
    expect(run).toHaveBeenCalledWith("machine.join", { placeId: STUDIO, cutOff: true });
    await screen.findByLabelText("Join command");
    expect(screen.getByText(promise).textContent).toContain("is offline until you run the command");
  });

  it("offers only the cut off during a Pause, and says that the command waits for Resume", async () => {
    const { run } = open("you", "old", "pause");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Make join command" }).disabled).toBe(true);
    await userEvent.click(screen.getByRole("switch", { name: /Lost or stolen/ }));
    expect(screen.getByText(/needs you to resume kitshn first/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Cut off and make command" }));
    expect(run).toHaveBeenCalledWith("machine.join", { placeId: STUDIO, cutOff: true });
    await screen.findByLabelText("Join command");
    expect(screen.getByText(/until you resume kitshn and run the command/)).toBeTruthy();
  });

  it.each([
    ["one person", ["you"], true],
    ["two people", ["you", "robin"], false],
  ])(
    "offers the cut off on a share that asks %s: kitshn asks no more than one",
    (_who, approvers, offered) => {
      const share = { id: "sams", who: "sam", targetKind: "card", targetId: STUDIO, level: "control" };
      const input = {
        ...withKey("old"),
        wires: [...base.wires, { ...share, ops: null, asks: "you", needsPasskey: false, endsAt: null }],
      } as GraphInput;
      const graph = buildGraph(input);
      const snapshot = {
        graph: input,
        pauseMode: "off",
        viewer: "sam",
        admin: true,
        approvers: { sams: approvers },
      };
      render(
        <JoinDialog
          again={graph.cards.get(STUDIO)}
          graph={graph}
          snapshot={snapshot as unknown as RoomsSnapshot}
          now={NOW}
          run={vi.fn() as unknown as JoinDialogProps["run"]}
          origin="https://kit.example.com"
          onClose={vi.fn()}
        />,
      );
      expect(screen.queryByRole("switch") !== null).toBe(offered);
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Make join command" }).disabled).toBe(
        false,
      );
    },
  );

  it("offers no cut off when no computer holds the machine", () => {
    open("you", null);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("is there for who controls the card only", () => {
    const graph = buildGraph(base);
    const snapshot = { viewer: "you", admin: true, pauseMode: "off" } as unknown as RoomsSnapshot;
    expect(mayConnectAgain(graph, snapshot, STUDIO, NOW)).toBe(true);
    expect(mayConnectAgain(graph, { ...snapshot, pauseMode: "lockdown" }, STUDIO, NOW)).toBe(true);
    const sam = { ...snapshot, viewer: "sam" as MemberId };
    expect(mayConnectAgain(graph, sam, STUDIO, NOW)).toBe(false);
  });
});
