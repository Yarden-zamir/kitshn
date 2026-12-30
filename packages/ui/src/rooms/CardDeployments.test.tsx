// The Deployments section and the "Out of date" banner of an app card (#384): the standing of each release, Restart,
// Rollback with its confirm or its "Why?" step, and the three answers of Redeploy.
import { Placements, type PlacementRecords } from "./placement.ts";
import { demoJob } from "./demo-exec.ts";
import { capabilityCard } from "./capability-card.ts";
import {
  buildGraph,
  type Card,
  type CardDeployState,
  type CardId,
  type JobId,
  type JobView,
  type JsonObject,
  type MemberId,
} from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { AppOpsSource } from "./app-ops.ts";
import { CardDeployments, DriftBanner } from "./CardDeployments.tsx";
import { demoGraph } from "./demo.ts";
import { configDriftOf, deployStateOf, deploymentRows } from "./deployments.ts";

const NOW = Date.UTC(2026, 11, 7, 12);
const YOU = "you" as MemberId;
const tags = ["20261207000000-aaaaaaa-0003", "20261206000000-bbbbbbb-0002", "20261205000000-ccccccc-0001"];
const state: CardDeployState = {
  activeRelease: tags[0]!,
  retainedReleases: tags.slice(0, 2),
  strategy: "blue-green",
  commit: null,
  at: NOW,
};

const app = (id: string, roomId: string, body: Record<string, unknown> = {}): Card =>
  capabilityCard({
    id,
    roomId,
    placeId: "studio",
    capabilities: { workload: { driver: "compose", deploy: state, ...body } as JsonObject },
  });
/** The demo map: you hold Home lab outright, and Games asks dana. */
const demo = demoGraph(NOW);
const graph = buildGraph({
  ...demo,
  cards: [
    ...demo.cards.filter((each) => each.id !== "riffle"),
    app("riffle", "home-lab"),
    app("valheim", "games"),
  ],
});
const cardOf = (id: string) => graph.cards.get(id as CardId)!;

const deployed = (index: number, kind: JobView["kind"] = "deploy"): JobView =>
  demoJob({
    jobId: `j${index}` as JobId,
    kind,
    state: "succeeded",
    cardId: "riffle" as CardId,
    placeId: "studio" as CardId,
    caller: YOU,
    callerName: "you",
    summary: null,
    exitCode: null,
    signal: null,
    createdAt: NOW - index * 3_600_000,
    endedAt: null,
    deploy: {
      releaseTag: tags[index]!,
      previousReleaseTag: tags[index + 1] ?? null,
      commit: `${"abcdef0"[index] ?? "0"}`.repeat(40),
      imageDigest: null,
      strategy: "blue-green",
      slot: "b",
      retainedReleases: tags.slice(index, index + 2),
    },
  });
const jobs = [deployed(0), deployed(1), deployed(2)];

function source() {
  return {
    diagnostics: vi.fn(),
    remove: vi.fn(),
    cardStays: vi.fn(),
    removeService: vi.fn(),
    removeSite: vi.fn(),
    teardown: vi.fn(),
    restart: vi.fn<AppOpsSource["restart"]>(async () => ({ ok: true, data: {} })),
    rollback: vi.fn<AppOpsSource["rollback"]>(async () => ({ ok: true, data: {} })),
    redeploy: vi.fn<AppOpsSource["redeploy"]>(async () => ({
      ok: true,
      data: { mode: "cli-required", command: "kitshn deploy --app web" },
    })),
  } satisfies AppOpsSource;
}

function renderDeployments(cardId: string, ops = source(), placements?: PlacementRecords) {
  const onChanged = vi.fn();
  render(
    <Placements value={placements}>
      <CardDeployments
        card={cardOf(cardId)}
        graph={graph}
        viewer={YOU}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        jobs={jobs}
        source={ops}
        onOpen={vi.fn()}
        onChanged={onChanged}
      />
    </Placements>,
  );
  return {
    ops,
    onChanged,
    rows: () => within(screen.getByRole("region", { name: "Deployments" })).getAllByRole("listitem"),
  };
}

describe("Deployments", () => {
  it("keeps history without Active or machine controls when the place differs", () => {
    const { rows } = renderDeployments("riffle", source(), {
      riffle: { deployed: true, busy: false, lastDeploy: "pi" },
    });
    expect(rows()).toHaveLength(3);
    expect(screen.queryByText("Active")).toBeNull();
    expect(screen.queryByRole("button", { name: /Restart|Rollback/ })).toBeNull();
  });
  it("marks the active, a kept and a pruned release, and restarts the active one", async () => {
    const { ops, rows, onChanged } = renderDeployments("riffle");
    const [active, kept, pruned] = rows();
    expect(within(active!).getByText("Active")).toBeTruthy();
    expect(within(active!).queryByRole("button", { name: "Rollback" })).toBeNull();
    expect(within(kept!).getByRole("button", { name: "Rollback" })).toBeTruthy();
    expect(within(pruned!).getByText("Pruned")).toBeTruthy();
    expect(within(pruned!).queryByRole("button", { name: "Rollback" })).toBeNull();
    // The short commit shows; the full one is in its tooltip.
    expect(within(active!).getByText("aaaaaaa")).toBeTruthy();

    await userEvent.click(within(active!).getByRole("button", { name: "Restart" }));
    expect(ops.restart).toHaveBeenCalledWith("riffle", { passkey: false, intent: undefined });
    expect(onChanged).toHaveBeenCalled();
  });

  it("rolls back to a kept release after a confirm that says how it switches", async () => {
    const { ops, rows } = renderDeployments("riffle");
    await userEvent.click(within(rows()[1]!).getByRole("button", { name: "Rollback" }));
    const dialog = screen.getByRole("dialog", { name: "Roll riffle back?" });
    expect(within(dialog).getByText(/only after the release passes its health check/)).toBeTruthy();
    expect(ops.rollback).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Roll back" }));
    expect(ops.rollback).toHaveBeenCalledWith("riffle", tags[1], { passkey: false });
    expect(await screen.findByText(/riffle runs release 20261206000000-bbbbbbb-0002 again/)).toBeTruthy();
  });

  it("asks why before a rollback that needs an approval, and sends the Why", async () => {
    const { ops, rows } = renderDeployments("valheim");
    await userEvent.click(within(rows()[1]!).getByRole("button", { name: /Rollback/ }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox"), "bad release");
    await userEvent.click(within(dialog).getByRole("button", { name: /Send/ }));
    expect(ops.rollback).toHaveBeenCalledWith("valheim", tags[1], { passkey: false, intent: "bad release" });
  });
});

describe("Out of date", () => {
  const riffle = cardOf("riffle");
  const drifted: Card = {
    ...riffle,
    capabilities: {
      ...riffle.capabilities,
      workload: {
        ...riffle.capabilities.workload!,
        config: { ...riffle.capabilities.workload!.config, configDrift: { since: NOW, stores: ["secrets"] } },
      },
    },
  };
  const banner = (ops: AppOpsSource, card: Card = drifted) =>
    render(
      <DriftBanner
        card={card}
        graph={graph}
        viewer={YOU}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        source={ops}
      />,
    );

  it("names the stores that changed, and shows the command when kitshn cannot redeploy by itself", async () => {
    const ops = source();
    banner(ops);
    expect(screen.getByText("Out of date")).toBeTruthy();
    expect(screen.getByText(/Its settings changed since the last deploy \(secrets\)/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Redeploy" }));
    expect(ops.redeploy).toHaveBeenCalledWith("riffle", { passkey: false, intent: undefined });
    expect(await screen.findByText("kitshn deploy --app web")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy kitshn deploy --app web" })).toBeTruthy();
  });

  it("links the workflow run that a redeploy started", async () => {
    const ops = source();
    ops.redeploy.mockResolvedValue({
      ok: true,
      data: {
        mode: "github-dispatch",
        repo: "acme/shop",
        branch: "main",
        url: "https://github.com/acme/shop/actions",
      },
    });
    banner(ops);
    await userEvent.click(screen.getByRole("button", { name: "Redeploy" }));
    expect((await screen.findByRole("link", { name: "Open the run ↗" })).getAttribute("href")).toBe(
      "https://github.com/acme/shop/actions",
    );
  });

  it("says to deploy again when another computer took over the machine of the app", () => {
    const missing = { lastDeploy: null, deployed: false, busy: false, missing: true };
    render(
      <Placements value={{ riffle: missing }}>
        <DriftBanner
          card={cardOf("riffle")}
          graph={graph}
          viewer={YOU}
          now={NOW}
          gateOptions={{ complete: true, pauseMode: "off" }}
          source={source()}
        />
      </Placements>,
    );
    expect(screen.getByText("Not on this computer yet")).toBeTruthy();
    expect(screen.getByText("Deploy the app again. This machine was set up again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Redeploy" })).toBeTruthy();
  });

  it("shows nothing for an app that is up to date", () => {
    const { container } = banner(source(), cardOf("riffle"));
    expect(container.textContent).toBe("");
  });
});

describe("the deploy model", () => {
  it("reads the release state and the drift of a body, and nothing from a body that does not fit", () => {
    expect(deployStateOf(cardOf("riffle"))).toEqual(state);
    const withWorkload = (config: object) =>
      capabilityCard({
        id: "riffle",
        roomId: "r",
        capabilities: { workload: { driver: "compose", ...config } as JsonObject },
      });
    expect(deployStateOf(withWorkload({ deploy: { activeRelease: 3 } }))).toBeNull();
    expect(configDriftOf(withWorkload({ configDrift: { since: 1, stores: [2] } }))).toBeNull();
  });

  it("marks only the newest Job of a release as active, and no release for a restart", () => {
    const redeployed = { ...deployed(0, "rollback"), jobId: "j9" as JobId };
    const restart = { ...deployed(0, "restart"), jobId: "j8" as JobId };
    expect(deploymentRows([redeployed, restart, ...jobs], state).map((row) => row.standing)).toEqual([
      "active",
      "none",
      "none",
      "retained",
      "pruned",
    ]);
  });
});
