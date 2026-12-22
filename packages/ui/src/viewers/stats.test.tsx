import { buildGraph, type CardId, type MemberId, type StatsOpOutput } from "@kitshn/core/client";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEMO_PREVIEW_LIMITS, demoStats } from "../panels/demo-stats.ts";
import type { StatsSource } from "../panels/source.ts";
import { canRunPassive, statsRead } from "../lib/passive.ts";
import { demoGraph } from "../rooms/demo.ts";
import { CardStats } from "./CardStats.tsx";
import { PlaceStats } from "./PlaceStats.tsx";
import { Sparkline } from "./Sparkline.tsx";

const C = (id: string) => id as CardId;
const tipOf = (element: Element | null) =>
  document.getElementById(element?.getAttribute("aria-describedby") ?? "")?.textContent;

/** The demo metrics with no wait, every machine online. */
const source = (): StatsSource => {
  const demo = demoStats(
    async () => {},
    () => C("studio"),
    () => true,
  );
  return { compose: vi.fn(demo.compose), place: vi.fn(demo.place) };
};

describe("Sparkline", () => {
  const points = [
    { at: 1000, value: 10 },
    { at: 2000, value: 80 },
    { at: 3000, value: 40 },
  ];

  it("draws a cap line, focusable deploy markers with a tooltip, and reads the value under the cursor as text", async () => {
    render(
      <Sparkline
        label="CPU"
        points={points}
        from={1000}
        to={3000}
        max={100}
        tone="info"
        format={(value) => `${value}%`}
        cap={{ value: 90, label: "Cap 90%" }}
        markers={[{ at: 2000, label: "Deploy succeeded at 10:00" }]}
      />,
    );
    expect(document.querySelector(".spark-cap")).not.toBeNull();
    expect(screen.getByText("peak 80%")).toBeTruthy();
    expect(screen.getByText("Cap 90%")).toBeTruthy();
    const marker = screen.getByRole("button", { name: "Deploy succeeded at 10:00" });
    await userEvent.tab();
    await userEvent.tab();
    expect(document.activeElement).toBe(marker);
    expect(tipOf(marker)).toBe("Deploy succeeded at 10:00");
    const plot = screen.getByRole("group", { name: /CPU chart/ });
    fireEvent.keyDown(plot, { key: "Home" });
    expect(document.querySelector(".spark-readout")?.textContent).toContain("10%");
    fireEvent.keyDown(plot, { key: "ArrowRight" });
    expect(document.querySelector(".spark-readout")?.textContent).toContain("80%");
  });

  it("says when there are no samples yet", () => {
    render(<Sparkline label="Memory" points={[]} from={0} to={1} max={1} tone="violet" format={String} />);
    expect(screen.getByText("no samples yet")).toBeTruthy();
  });
});

describe("CardStats", () => {
  it("reads 6h on open, again on a window change and on Refresh, and never polls", async () => {
    const stats = source();
    render(<CardStats cardId={C("riffle")} title="riffle" stats={stats} health={null} read="open" />);
    expect(await screen.findByText("CPU")).toBeTruthy();
    expect(stats.compose).toHaveBeenLastCalledWith("riffle", "6h", { interactive: false });
    await userEvent.click(screen.getByRole("button", { name: "Last 24 hours" }));
    await screen.findByText("CPU");
    expect(stats.compose).toHaveBeenLastCalledWith("riffle", "24h", { interactive: false });
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(stats.compose).toHaveBeenCalledTimes(3);
    expect(screen.getAllByRole("button", { name: /^Deploy succeeded at/ }).length).toBeGreaterThan(0);
  });

  it("shows the shared cap of a preview and ties an OOM kill to its memory cap", async () => {
    const health = { state: "oom-killed", since: 1, service: "web", restarts: 2, exitCode: 137 } as const;
    render(<CardStats cardId={C("pr-88")} title="pr-88" stats={source()} health={health} read="open" />);
    const cap = await screen.findByRole("note");
    expect(cap.textContent).toContain(
      `All previews of ${DEMO_PREVIEW_LIMITS.group} share 1 CPU and 268.4 MB`,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("OOMKILLED");
    expect(status.textContent).toContain("shared memory cap of the previews (268.4 MB)");
    expect(screen.getByText("Cap 268.4 MB")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Containers of pr-88" })).getByText("OOM")).toBeTruthy();
  });

  it("says why the metrics are missing when the machine is offline", async () => {
    const stats: StatsSource = {
      compose: async () => {
        throw new Error("The machine pi is offline, or its daemon is older than metrics (protocol 4.1).");
      },
      place: async () => ({}) as StatsOpOutput<"place.stats">,
    };
    render(<CardStats cardId={C("photos")} title="photos" stats={stats} health={null} read="open" />);
    expect((await screen.findByRole("alert")).textContent).toContain("pi is offline");
  });
});

describe("PlaceStats", () => {
  it("draws CPU, memory and disk of a machine", async () => {
    const stats = source();
    render(<PlaceStats placeId={C("studio")} name="studio" stats={stats} read="open" />);
    expect(await screen.findByText("CPU · 8 cores")).toBeTruthy();
    expect(screen.getByText("Memory · 17.2 GB")).toBeTruthy();
    expect(screen.getByText("Disk · 549.8 GB")).toBeTruthy();
    expect(stats.place).toHaveBeenCalledWith("studio", "6h", { interactive: false });
  });
});

describe("passive metrics", () => {
  const now = Date.now();
  const graph = buildGraph(demoGraph(now));
  const you = "you" as MemberId;

  it("reads on open only where the Wire runs with no Ask and no passkey", () => {
    expect(canRunPassive(graph, you, C("riffle"), "compose.stats", now)).toBe(true);
    // `games` reaches you through a Wire that asks dana; `machines` needs your passkey.
    expect(canRunPassive(graph, you, C("minecraft"), "compose.stats", now)).toBe(false);
    expect(canRunPassive(graph, you, C("studio"), "place.stats", now)).toBe(false);
    expect(statsRead(graph, you, C("riffle"), "compose.stats", now)).toBe("open");
    expect(statsRead(graph, you, C("minecraft"), "compose.stats", now)).toBe("load");
    expect(statsRead(graph, you, C("studio"), "place.stats", now)).toBe("passkey");
  });

  it("reads through the passkey route on Load metrics when the Wire needs a passkey", async () => {
    const stats = source();
    render(
      <>
        <CardStats cardId={C("atuin")} title="atuin" stats={stats} health={null} read="passkey" />
        <PlaceStats placeId={C("studio")} name="studio" stats={stats} read="passkey" />
      </>,
    );
    expect(stats.compose).not.toHaveBeenCalled();
    for (const name of ["atuin", "studio"])
      await userEvent.click(
        within(screen.getByRole("region", { name: `Metrics of ${name}` })).getByRole("button", {
          name: "Load metrics",
        }),
      );
    expect(stats.compose).toHaveBeenCalledWith("atuin", "6h", { interactive: true, passkey: true });
    expect(stats.place).toHaveBeenCalledWith("studio", "6h", { interactive: true, passkey: true });
  });

  it("sends no stats request on open for an asks or passkey Wire, and reads on Load metrics", async () => {
    const stats = source();
    render(
      <>
        <CardStats cardId={C("minecraft")} title="minecraft" stats={stats} health={null} read="load" />
        <PlaceStats placeId={C("studio")} name="studio" stats={stats} read="load" />
      </>,
    );
    const card = screen.getByRole("region", { name: "Metrics of minecraft" });
    expect(card.textContent).toContain("needs an approval or your passkey");
    expect(stats.compose).not.toHaveBeenCalled();
    expect(stats.place).not.toHaveBeenCalled();
    await userEvent.click(within(card).getByRole("button", { name: "Load metrics" }));
    expect(stats.compose).toHaveBeenCalledWith("minecraft", "6h", { interactive: true, passkey: false });
    expect(stats.place).not.toHaveBeenCalled();
  });

  it("resets the Load metrics prompt when switching to another card or machine", async () => {
    const stats = source();
    const { rerender } = render(
      <>
        <CardStats cardId={C("minecraft")} title="minecraft" stats={stats} health={null} read="load" />
        <PlaceStats placeId={C("studio")} name="studio" stats={stats} read="load" />
      </>,
    );
    await userEvent.click(
      within(screen.getByRole("region", { name: "Metrics of minecraft" })).getByRole("button", {
        name: "Load metrics",
      }),
    );
    await userEvent.click(
      within(screen.getByRole("region", { name: "Metrics of studio" })).getByRole("button", {
        name: "Load metrics",
      }),
    );
    expect(stats.compose).toHaveBeenCalledTimes(1);
    expect(stats.place).toHaveBeenCalledTimes(1);

    rerender(
      <>
        <CardStats cardId={C("riffle")} title="riffle" stats={stats} health={null} read="load" />
        <PlaceStats placeId={C("pi")} name="pi" stats={stats} read="load" />
      </>,
    );
    expect(
      within(screen.getByRole("region", { name: "Metrics of riffle" })).getByRole("button", {
        name: "Load metrics",
      }),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Metrics of pi" })).getByRole("button", {
        name: "Load metrics",
      }),
    ).toBeTruthy();
    expect(stats.compose).toHaveBeenCalledTimes(1);
    expect(stats.place).toHaveBeenCalledTimes(1);
  });
});
